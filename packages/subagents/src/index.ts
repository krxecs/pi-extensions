import type { Stats } from "node:fs";
import { lstat, readFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import {
  detectSupportedImageMimeTypeFromFile,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { ChildCapacity } from "./capacity.js";
import {
  checked,
  methodParams,
  parseToolResult,
  parseToolSpawn,
  parseToolSteer,
  resultToolParams,
  runError,
  spawnToolParams,
  steerToolParams,
  validateJSON,
  validateJsonPayload,
  workflowCommandParams,
  workflowParams,
} from "./contract.js";
import { MAX_PLAN_STEPS } from "./definitions.js";
import { claimRequestBus, subscribeRequests } from "./event-api.js";
import { publishFacade } from "./facade.js";
import { type PlannerConfig, plannerArgsWithNoTools } from "./planner.js";
import {
  type ChildRecord,
  type Config,
  DEFAULT_DIRECT_RECORD_TTL_MS,
  MAX_TIMEOUT_MS,
  type ProfileContext,
  RunFailure,
  RunService,
} from "./service.js";
import {
  type ConsentPrompt,
  JOURNAL_QUOTA_DEFAULT_BYTES,
  MAX_WORKFLOW_IMAGE_BYTES,
  MAX_WORKFLOW_IMAGES,
  type PlanningAccess,
  type PreparedLaunch,
  RESULT_LIMIT_DEFAULT_BYTES,
  STEP_DEADLINE_DEFAULT_MS,
  type WorkflowReply,
  WorkflowService,
} from "./workflow.js";

export type {
  Method,
  MethodResults,
  Params,
  Reply,
  Request,
  ResumeResult,
  WorkflowRequest,
} from "./contract.js";
export type { ResumeOptions, SpawnOptions, SubagentRecord, SubagentsService } from "./facade.js";
export { getSubagentsService } from "./facade.js";
export type { ChildRecord, RunTerminal, RunUpdate } from "./service.js";
export { RunFailure, VERIFIED_REFERENCE_CHANNELS } from "./service.js";
export type { RawPiRpc, RunError, RunErrorCode } from "./transport.js";
export type { WorkflowReply } from "./workflow.js";
export { JOURNAL_QUOTA_DEFAULT_BYTES } from "./workflow.js";
export type ForegroundConfig = Config;

const workflowActions = new Set<string>(["launch", "status", "results", "stop", "continue"]);
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const invalidWorkflowImages = () =>
  new RunFailure("invalid_request", "Workflow image attachments are invalid or exceed the limit");

type ClipboardImageCandidate = { filePath: string; stat: Stats };

async function findClipboardImageFiles(
  text: string,
): Promise<{ classificationText: string; candidates: ClipboardImageCandidate[]; tmpReal: string }> {
  if (!text.includes("pi-clipboard-")) {
    return { classificationText: text, candidates: [], tmpReal: "" };
  }
  const tmpDir = tmpdir();
  const tmpReal = await realpath(tmpDir);
  const prefixes = [...new Set([tmpDir, tmpReal])].map(escapeRegExp);
  const pattern = new RegExp(
    `(?:${prefixes.join("|")})[/\\\\]pi-clipboard-[A-Za-z0-9-]+\\.(?:png|jpe?g|gif|webp)(?=$|[\\s"'\`,.;:!?()\\[\\]{}])`,
    "g",
  );
  const candidates: ClipboardImageCandidate[] = [];
  const matchedSpans: Array<{ start: number; end: number }> = [];
  for (const match of text.matchAll(pattern)) {
    const filePath = match[0];
    const index = match.index ?? 0;
    try {
      const stat = await lstat(filePath);
      candidates.push({ filePath, stat });
      matchedSpans.push({ start: index, end: index + filePath.length });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      throw error;
    }
  }
  if (matchedSpans.length === 0) return { classificationText: text, candidates, tmpReal };
  let classificationText = "";
  let cursor = 0;
  for (const span of matchedSpans) {
    classificationText += text.slice(cursor, span.start);
    cursor = span.end;
  }
  classificationText += text.slice(cursor);
  return {
    classificationText: classificationText.replace(/\s+/g, " ").trim(),
    candidates,
    tmpReal,
  };
}

async function readClipboardImages(
  candidates: ClipboardImageCandidate[],
  tmpReal: string,
  existingCount: number,
): Promise<ImageContent[]> {
  if (candidates.length === 0) return [];
  if (existingCount + candidates.length > MAX_WORKFLOW_IMAGES) throw invalidWorkflowImages();
  const images: ImageContent[] = [];
  for (const { filePath, stat } of candidates) {
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_WORKFLOW_IMAGE_BYTES)
      throw invalidWorkflowImages();
    const resolved = await realpath(filePath);
    if (path.dirname(resolved) !== tmpReal) throw invalidWorkflowImages();
    const mimeType = await detectSupportedImageMimeTypeFromFile(resolved);
    if (!mimeType || !/^image\/(?:png|jpe?g|gif|webp)$/.test(mimeType))
      throw invalidWorkflowImages();
    const data = (await readFile(resolved)).toString("base64");
    images.push({ type: "image", data, mimeType });
  }
  return images;
}
const reply = (value: unknown, failure = false) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value) }],
  details: value,
  ...(failure ? { isError: true } : {}),
});
const toolResult = (operation: () => Promise<unknown> | unknown) =>
  Promise.resolve()
    .then(operation)
    .then(
      (value) => reply(value),
      (cause) => reply({ error: runError(cause) }, true),
    );

/**
 * The /ultracode parser. `on` and `off` alone toggle session routing; everything
 * else is a one-off launch request, trimmed and preserved verbatim.
 */
const parseUltracode = (args: string) => {
  const trimmed = args.trim();
  if (!trimmed) return { kind: "empty" as const };
  const firstEnd = trimmed.search(/\s/);
  const first = firstEnd === -1 ? trimmed : trimmed.slice(0, firstEnd);
  if (first === "on" && firstEnd === -1) return { kind: "on" as const };
  if (first === "off" && firstEnd === -1) return { kind: "off" as const };
  return { kind: "request" as const, request: trimmed };
};

/**
 * Deterministic session-routing classification. Explicit multi-step or broad-scope
 * work is a workflow candidate; questions and single small edits stay in normal Pi;
 * everything else is ambiguous and asks the user before either route starts. This is
 * a heuristic boundary, not a semantic guarantee: the consent checkpoint still stands
 * between any workflow classification and dispatch.
 */
const classifySessionRequest = (text: string): "normal" | "workflow" | "ambiguous" => {
  const trimmed = text.trim();
  if (!trimmed || trimmed.startsWith("/")) return "normal";
  const lower = trimmed.toLowerCase();
  // Quoted spans are literal text being discussed, not instructions: strip
  // double-quoted spans and space-delimited single-quoted spans (contractions
  // like "don't" stay intact) so a quoted heading cannot trigger signals.
  const subject = lower.replace(/"[^"]*"|(?<=\s)'[^']*'(?=[\s.,;:!?]|$)/g, " ");
  // A politeness lead ("please fix ...") does not change the imperative.
  const lead = subject.replace(/^(?:(?:please|kindly)[\s,]+)+/, "");
  const listItems = subject.split("\n").filter((line) => /^\s*(-|•|\d+[.)])\s+/.test(line)).length;
  const strongSignals =
    listItems >= 2 ||
    /\b(and then|after that|followed by)\b/.test(subject) ||
    /\b(across|throughout|entire|whole)\b[^.!?]*\b(codebase|repository|repo|project|modules?|packages?|files?)\b/.test(
      subject,
    );
  const buildNoun =
    /\b(implement|build|create|design|develop|ship)\b[^.!?]*\b(system|feature|plugin|extension|integration|workflow|service|cli|app|application|platform)\b/.test(
      subject,
    );
  const ACTION_WORDS = "add|implement|create|fix|update|remove|write|refactor|migrate|test";
  const EDIT_STARTERS = "fix|change|rename|update|remove|delete|add|bump|correct|adjust|tweak|set";
  const hasTwoActionWords = new RegExp(
    `\\b(?:${ACTION_WORDS})\\b[^.!?]*\\b(?:${ACTION_WORDS})\\b`,
  ).test(subject);
  const smallEdit =
    lead.split(/\s+/).length <= 12 && new RegExp(`^(?:${EDIT_STARTERS})\\b`).test(lead);
  const firstImperative = new RegExp(`^(?:${EDIT_STARTERS}|${ACTION_WORDS})\\b`).test(lead);
  // A question is never routed to a planner, however many workflow keywords it
  // contains: questions stay in normal Pi. Length alone never routes either.
  if (
    /\?$/.test(trimmed) ||
    /^(what|how|why|when|where|who|whom|which|can|could|would|should|is|are|do|does|did|explain|describe|summarize)\b/.test(
      lower,
    )
  )
    return "normal";
  // A coordinated second imperative ("fix the test and migrate ...", "fix the
  // test, then migrate ...", "..., and carefully migrate ...", or a second
  // imperative sentence) is at least ambiguous and must ask first.
  const coordinatedImperative = new RegExp(
    `\\b(?:and|then)\\s+(?:\\w+ly\\s+)?(?:${ACTION_WORDS})\\b|[.!?,;]\\s+(?:\\w+ly\\s+)?(?:${ACTION_WORDS})\\b|—\\s*(?:\\w+ly\\s+)?(?:${ACTION_WORDS})\\b`,
  ).test(lead);
  if (strongSignals) return "workflow";
  // An unqualified request to change all items is not necessarily a small edit.
  if (firstImperative && /\b(?:all|every)\s+\w+/i.test(lead)) return "ambiguous";
  // A coordinated second imperative after any leading imperative verb
  // ("rename the column, then migrate the database") must ask first, even
  // when neither signal below matched.
  if (coordinatedImperative && firstImperative) return "ambiguous";
  if (buildNoun || hasTwoActionWords) {
    if (smallEdit) {
      // A lone small edit stays normal even when it names a built thing
      // ("change the build service label") or its second action word is a noun
      // ("fix the update button label", "fix the test name"). A coordinated
      // second imperative already returned "ambiguous" above.
      return "normal";
    }
    return "workflow";
  }
  if (smallEdit) return "normal";
  return "ambiguous";
};

/**
 * JSON-quote a result-reference part for the consent display, escaping every
 * non-printable-ASCII code unit as \uXXXX so invisible characters (e.g. U+200B)
 * stay visible and distinct instead of rendering like their absence.
 */
const quotedRefPart = (value: string): string =>
  JSON.stringify(value).replace(
    /[^\x20-\x7E]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

/** The plan and enforceable limits shown for consent before first dispatch. */
const describePreparedLaunch = (prepared: PreparedLaunch): string => {
  const { limits } = prepared;
  return [
    "Workflow plan (nothing dispatched yet)",
    `Scope: ${prepared.scope}`,
    "Steps:",
    ...prepared.steps.map((step, index) =>
      [
        `${index + 1}. ${step.id} (profile: ${step.profile}${
          step.settings.profileIdentity !== undefined
            ? ` [${step.settings.profileIdentity.source} file]`
            : ""
        }; depends on: ${step.dependsOn.join(", ") || "none"})`,
        `   ${step.prompt}`,
        `   cwd: ${step.settings.cwd}`,
        `   tools: ${
          step.settings.tools === undefined
            ? "profile defaults"
            : `allow [${(step.settings.tools.allow ?? []).join(", ")}] deny [${(step.settings.tools.deny ?? []).join(", ")}]`
        }`,
        `   step deadline: ${step.settings.timeoutMs} ms`,
        ...(step.resultRefs !== undefined && step.resultRefs.length > 0
          ? [
              `   resultRefs: ${step.resultRefs.map((ref) => (ref.key === undefined ? quotedRefPart(ref.stepId) : `${quotedRefPart(ref.stepId)} key ${quotedRefPart(ref.key)}`)).join(", ")}`,
            ]
          : []),
        ...(step.outputSchema !== undefined
          ? [`   outputSchema: ${JSON.stringify(step.outputSchema)}`]
          : []),
      ].join("\n"),
    ),
    `Limits: at most ${limits.maxSteps} steps per plan; ${limits.parallelSteps} parallel steps per run; ${limits.activeRuns} active workflow runs; ${limits.childSlots} child slots; ${limits.capacityWaitMs} ms capacity wait; ${limits.stepDeadlineMs} ms per-step deadline; ${limits.resultLimitBytes} bytes per serialized result; ${limits.abortGraceMs} ms abort grace; ${limits.journalQuotaBytes} bytes journal quota`,
    "Tool policy is declarative, not a sandbox. Approving starts the workflow in the background.",
  ].join("\n");
};

function profileContextOf(ctx: ExtensionContext | undefined): ProfileContext {
  return {
    cwd: typeof ctx?.cwd === "string" && ctx.cwd.length > 0 ? ctx.cwd : process.cwd(),
    projectTrusted: ctx?.isProjectTrusted?.() === true,
  };
}

function registerTools(
  pi: ExtensionAPI,
  service: RunService,
  session: (ctx: ExtensionContext) => string,
) {
  pi.registerTool({
    name: "subagent",
    label: "Subagent",
    description:
      "Run a coding task using a trusted named profile. Set foreground:false to retrieve it later by ID.",
    parameters: spawnToolParams,
    execute(_callId, input, signal, onUpdate, ctx) {
      return toolResult(async () => {
        const params = parseToolSpawn(input);
        const parent = session(ctx);
        const spawned = service.spawn(
          parent,
          params.profile,
          params.prompt,
          (phase, text, current) =>
            onUpdate?.({
              content: [
                {
                  type: "text",
                  text: text ?? (phase === "starting" ? params.description || phase : phase),
                },
              ],
              details: current,
            }),
          profileContextOf(ctx),
        );
        if (params.foreground === false) return spawned;
        const abort = () => service.abort(parent, spawned.id);
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) abort();
        try {
          return await service.settle(parent, spawned.id);
        } finally {
          signal?.removeEventListener("abort", abort);
        }
      }).then((result) =>
        (result.details as ChildRecord)?.status === "failed" ? reply(result.details, true) : result,
      );
    },
  });
  pi.registerTool({
    name: "get_subagent_result",
    label: "Get subagent result",
    description:
      "Retrieve a parent-session child record, optionally waiting without cancelling it.",
    parameters: resultToolParams,
    execute(_id, input, signal, _onUpdate, ctx) {
      return toolResult(() => {
        const { id, timeoutMs } = parseToolResult(input);
        return service.wait(session(ctx), [id], { timeoutMs, signal });
      });
    },
  });
  pi.registerTool({
    name: "steer_subagent",
    label: "Steer subagent",
    description: "Steer a running child; acceptance does not prove delivery.",
    parameters: steerToolParams,
    execute(_id, input, _signal, _onUpdate, ctx) {
      return toolResult(() => {
        const { id, message } = parseToolSteer(input);
        return service.steer(session(ctx), id, message);
      });
    },
  });
  pi.registerTool({
    name: "abort_subagent",
    label: "Abort subagent",
    description: "Request cancellation of a child.",
    parameters: methodParams.abort,
    execute(_id, input, _signal, _onUpdate, ctx) {
      return toolResult(() =>
        service.abort(session(ctx), validateJsonPayload(methodParams.abort, input).id),
      );
    },
  });
}

/** Profiles are trusted host configuration, never supplied by the model. */
export function createSubagentsExtension(config: Config) {
  const childSlots = config.childSlots ?? 4;
  const timeoutMs = config.timeoutMs ?? 600_000;
  const abortGraceMs = config.abortGraceMs ?? 30_000;
  const directRecordTtlMs = config.directRecordTtlMs ?? DEFAULT_DIRECT_RECORD_TTL_MS;
  if (!Number.isSafeInteger(childSlots) || childSlots < 1 || childSlots > 64)
    throw new Error("Invalid child slot limit");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS)
    throw new Error("Invalid child deadline");
  if (!Number.isSafeInteger(abortGraceMs) || abortGraceMs < 1 || abortGraceMs > 60_000)
    throw new Error("Invalid abort grace");
  if (!Number.isSafeInteger(directRecordTtlMs) || directRecordTtlMs < 1)
    throw new Error("Invalid direct record retention TTL");
  const plannerDeadlineMs = config.plannerDeadlineMs ?? 30_000;
  if (
    !Number.isSafeInteger(plannerDeadlineMs) ||
    plannerDeadlineMs < 1 ||
    plannerDeadlineMs > MAX_TIMEOUT_MS
  )
    throw new Error("Invalid planner deadline");
  const capacityWaitMs = config.capacityWaitMs ?? 60_000;
  if (
    !Number.isSafeInteger(capacityWaitMs) ||
    capacityWaitMs < 1 ||
    capacityWaitMs > MAX_TIMEOUT_MS
  )
    throw new Error("Invalid capacity wait");
  const maxSteps = config.maxSteps ?? MAX_PLAN_STEPS;
  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1 || maxSteps > 64)
    throw new Error("Invalid workflow step limit");
  const stepDeadlineMs = config.stepDeadlineMs ?? STEP_DEADLINE_DEFAULT_MS;
  if (
    !Number.isSafeInteger(stepDeadlineMs) ||
    stepDeadlineMs < 1 ||
    stepDeadlineMs > MAX_TIMEOUT_MS
  )
    throw new Error("Invalid workflow step deadline");
  const resultLimitBytes = config.resultLimitBytes ?? RESULT_LIMIT_DEFAULT_BYTES;
  if (
    !Number.isSafeInteger(resultLimitBytes) ||
    resultLimitBytes < 1 ||
    resultLimitBytes > 64 * 1024 * 1024
  )
    throw new Error("Invalid workflow result limit");
  const parallelSteps = config.parallelSteps ?? 2;
  // Parallelism beyond the maximum plan size has no effect, so the bound is the plan cap.
  if (!Number.isSafeInteger(parallelSteps) || parallelSteps < 1 || parallelSteps > maxSteps)
    throw new Error("Invalid workflow parallel steps");
  const activeRuns = config.activeRuns ?? 2;
  if (!Number.isSafeInteger(activeRuns) || activeRuns < 1 || activeRuns > 64)
    throw new Error("Invalid workflow active runs");
  const journalQuotaBytes = config.journalQuotaBytes ?? JOURNAL_QUOTA_DEFAULT_BYTES;
  // Hosts may tighten the shipped 100 MiB journal quota, but every override stays within a
  // validated positive upper bound.
  if (
    !Number.isSafeInteger(journalQuotaBytes) ||
    journalQuotaBytes < 1 ||
    journalQuotaBytes > 10 * 1024 * 1024 * 1024
  )
    throw new Error("Invalid journal quota");
  // Planner profiles are trusted host configuration. `ultracodePlannerProfile` keeps the
  // shipped shortcut explicit without enabling model-facing instruction launches by default.
  if (
    config.plannerProfile !== undefined &&
    config.ultracodePlannerProfile !== undefined &&
    config.plannerProfile !== config.ultracodePlannerProfile
  )
    throw new Error("Workflow and ultracode planner profiles must match");
  const plannerProfileName = config.plannerProfile ?? config.ultracodePlannerProfile;
  let planner: PlannerConfig | undefined;
  if (plannerProfileName !== undefined) {
    const plannerProfile = config.profiles[plannerProfileName];
    if (!plannerProfile) throw new Error("Invalid planner profile");
    if (plannerArgsWithNoTools(plannerProfile.args) === undefined)
      throw new Error(
        "Planner profile arguments must parse --no-tools and must not load extensions",
      );
    planner = {
      name: plannerProfileName,
      profile: plannerProfile,
      deadlineMs: plannerDeadlineMs,
    };
  }
  return (pi: ExtensionAPI): void => {
    const registerCommand = pi.registerCommand?.bind(pi);
    const releaseBus = claimRequestBus(pi.events);
    if (!releaseBus) return;
    // One shared pool bounds direct calls and workflow steps together; direct callers fail
    // fast while workflow steps wait opportunistically.
    const capacity = new ChildCapacity(childSlots);
    let active: { id: string; ctx: ExtensionContext } | undefined;
    let unloaded = false;
    const isCurrentSession = (owner: typeof active): owner is NonNullable<typeof active> =>
      !unloaded && owner !== undefined && active === owner;
    // Session routing is in-memory and session-local: every session_start (startup,
    // /new, /resume, /fork, reload) resets it to off.
    let sessionMode = false;
    const parent = () => {
      try {
        if (active && active.ctx.sessionManager.getSessionId() === active.id) return active;
      } catch {
        // Pi invalidates extension contexts when replacing the session runtime.
      }
      throw new RunFailure("invalid_state", "No current parent session context");
    };
    const service = new RunService(pi, config, capacity, () => profileContextOf(parent().ctx));
    const workflows = new WorkflowService(
      config.profiles,
      abortGraceMs,
      planner,
      capacity,
      capacityWaitMs,
      parallelSteps,
      activeRuns,
      journalQuotaBytes,
      maxSteps,
      stepDeadlineMs,
      resultLimitBytes,
      config.discoverPromptProfiles ?? false,
    );
    const session = (ctx: ExtensionContext) => {
      if (unloaded) throw new RunFailure("invalid_state", "Subagent extension is unloaded");
      const manager = ctx.sessionManager;
      const id = manager.getSessionId();
      if (!id) throw new RunFailure("invalid_state", "No current parent session context");
      const store = manager as Partial<Parameters<typeof service.attachSession>[1]>;
      if (store.getEntries && store.appendCustomEntry)
        service.attachSession(id, {
          getEntries: store.getEntries.bind(manager),
          appendCustomEntry: store.appendCustomEntry.bind(manager),
        });
      return id;
    };
    // Tools resolve the parent from their own call context; the request bus and
    // facade resolve the cached active session (parent above). The two can only
    // diverge when a tool executes outside the active session, which Pi does not
    // do: tool calls are dispatched by the session whose runtime issued them.
    async function workflow(
      input: unknown,
      ctx: ExtensionContext,
      signal?: AbortSignal,
      options: {
        human?: boolean;
        planningAccess?: PlanningAccess;
        consent?: ConsentPrompt;
        images?: ImageContent[];
      } = {},
    ): Promise<WorkflowReply> {
      const human = options.human ?? false;
      const planningAccess =
        options.planningAccess ?? (config.plannerProfile !== undefined ? "enabled" : "disabled");
      const action =
        input && typeof input === "object" && "action" in input && typeof input.action === "string"
          ? input.action.slice(0, 256)
          : "";
      try {
        // Workflow admission follows the contract's 128-level strict-JSON limit; the
        // direct-call facade keeps its tighter depth for untrusted tool payloads.
        validateJSON(input, 128);
        if (
          input &&
          typeof input === "object" &&
          "version" in input &&
          typeof input.version === "number" &&
          Number.isSafeInteger(input.version) &&
          input.version !== 1
        )
          throw new RunFailure("unsupported_version", "Unsupported workflow version");
        if (action && !workflowActions.has(action) && !(human && action === "recover"))
          throw new RunFailure("unsupported_method", "Unsupported workflow action");
        const request = checked(human ? workflowCommandParams : workflowParams, input);
        return await workflows.action(
          request,
          ctx,
          session(ctx),
          signal,
          planningAccess,
          options.consent,
          options.images,
        );
      } catch (cause) {
        return { version: 1, action, ok: false, error: runError(cause) };
      }
    }
    // Fire-and-forget settle observer for a launched run: reports the durable final
    // status once, never retries or replays, and never throws into its caller. Used by
    // both the explicit /ultracode launch and session-triggered launches.
    const watchRun = (runId: string, ctx: ExtensionContext, owner = active) => {
      void workflows
        .settledStatus(runId, ctx)
        .then((status) => {
          if (!isCurrentSession(owner)) return;
          try {
            if (!status) {
              ctx.ui.notify(
                JSON.stringify({
                  version: 1,
                  action: "status",
                  ok: false,
                  error: { code: "unknown_run", message: "Workflow status is unavailable" },
                }),
                "error",
              );
              return;
            }
            const report = {
              version: 1,
              action: "status" as const,
              ok: true as const,
              result: status,
            };
            if (status.state === "completed") {
              ctx.ui.notify(JSON.stringify(report), "info");
              return;
            }
            if (status.state === "stopped") {
              ctx.ui.notify(
                `${JSON.stringify(report)}\nThe workflow was stopped; work may already have had effects. Nothing was retried or replayed automatically. Inspect attempts with /workflow.`,
                "info",
              );
              return;
            }
            ctx.ui.notify(
              `${JSON.stringify(report)}\nThe run ended in state ${status.state}; work may already have had effects. Nothing was retried or replayed automatically. Inspect attempts with /workflow.`,
              "error",
            );
          } catch {
            // The session runtime may have been replaced before the run settled; the
            // durable journal remains the report of record.
          }
        })
        .catch((cause) => {
          if (!isCurrentSession(owner)) return;
          try {
            ctx.ui.notify(
              `${JSON.stringify({
                version: 1,
                action: "status",
                ok: false,
                error: runError(cause),
              })}\nThe run was launched and work may already have had effects, but its final status is unavailable above. Nothing was retried or replayed automatically. Inspect attempts with /workflow.`,
              "error",
            );
          } catch {
            // The session runtime may have been replaced; the durable journal remains the report of record.
          }
        });
    };
    const consentPrompt =
      (ctx: ExtensionContext, imageCount = 0): ConsentPrompt =>
      async (prepared) => {
        ctx.ui.notify(
          `${describePreparedLaunch(prepared)}${imageCount ? `\n${imageCount} attached image(s) will be retained in the workflow journal and supplied to every workflow step.` : ""}`,
          "info",
        );
        const choice = await ctx.ui.select("Run this workflow?", [
          "Decline workflow",
          "Approve workflow",
        ]);
        return choice === "Approve workflow";
      };
    const isSuccessfulLaunch = (
      response: WorkflowReply,
    ): response is Extract<WorkflowReply, { ok: true; action: "launch" }> =>
      response.ok && response.action === "launch";
    // The one-off project launch shared by /ultracode and session routing; callers
    // keep their own consent and notification handling around it.
    const launchOneOff = (
      instructions: string,
      ctx: ExtensionContext,
      consent?: ConsentPrompt,
      images?: ImageContent[],
    ) =>
      workflow(
        {
          version: 1,
          action: "launch",
          params: { scope: "project", source: { kind: "oneOff", instructions, inputs: {} } },
        },
        ctx,
        undefined,
        { human: true, planningAccess: "enabled", consent, images },
      );
    // One session-triggered launch attempt. The original prompt has not reached normal
    // Pi; declined or failed launches are reported without fallback or automatic replay.
    const launchSessionWorkflow = async (
      text: string,
      ctx: ExtensionContext,
      images?: ImageContent[],
      clipboard?: { candidates: ClipboardImageCandidate[]; tmpReal: string },
    ) => {
      const owner = active;
      let resolvedImages = images;
      if (clipboard && clipboard.candidates.length > 0) {
        try {
          const pasted = await readClipboardImages(
            clipboard.candidates,
            clipboard.tmpReal,
            images?.length ?? 0,
          );
          if (!isCurrentSession(owner)) return;
          resolvedImages = [...(images ?? []), ...pasted];
        } catch (cause) {
          if (!isCurrentSession(owner)) return;
          const failure: WorkflowReply = {
            version: 1,
            action: "launch",
            ok: false,
            error: runError(cause),
          };
          ctx.ui.notify(
            `${JSON.stringify(failure)}\nNo workflow steps started; nothing is retried or replayed automatically.`,
            "error",
          );
          return;
        }
      }
      if (resolvedImages?.length)
        ctx.ui.notify(
          `${resolvedImages.length} attached image(s) will be sent to the planner before coding consent.`,
          "info",
        );
      const response = await launchOneOff(
        text,
        ctx,
        consentPrompt(ctx, resolvedImages?.length),
        resolvedImages,
      );
      if (!isCurrentSession(owner)) return;
      if (isSuccessfulLaunch(response)) {
        try {
          ctx.ui.notify(JSON.stringify(response), "info");
        } catch {
          // The journal remains the report of record; a failed notification must not
          // fall through to replaying the original through normal Pi.
        }
        watchRun(response.result.id, ctx, owner);
        return;
      }
      ctx.ui.notify(
        `${JSON.stringify(response)}\nNo workflow steps started; nothing is retried or replayed automatically.`,
        "error",
      );
    };
    const unpublish = publishFacade(service, () => parent().id);
    const unsubscribe = subscribeRequests(pi.events, service, parent);
    pi.on("session_start", async (_event, ctx) => {
      active = undefined;
      sessionMode = false;
      ctx.ui?.setStatus?.("ultracode", undefined);
      active = { id: session(ctx), ctx };
      await workflows.recover(ctx);
    });
    // Route only top-level interactive input; extension and streaming input continues untouched.
    pi.on("input", async (event, ctx) => {
      if (unloaded || !sessionMode) return { action: "continue" };
      if (event.source !== "interactive" || event.streamingBehavior !== undefined)
        return { action: "continue" };
      if (!ctx.hasUI) return { action: "continue" };
      try {
        const owner = active;
        const { classificationText, candidates, tmpReal } = await findClipboardImageFiles(
          event.text,
        );
        if (unloaded || active !== owner) return { action: "handled" };
        const route = classifySessionRequest(classificationText);
        if (route === "normal") return { action: "continue" };
        if (route === "ambiguous") {
          const choice = await ctx.ui.select(
            "Ultracode session mode: run this request as a workflow or in normal Pi?",
            ["Use normal Pi", "Run as workflow", "Cancel"],
          );
          if (unloaded || active !== owner) return { action: "handled" };
          if (choice === "Use normal Pi") return { action: "continue" };
          if (choice !== "Run as workflow") return { action: "handled" };
        }
        await launchSessionWorkflow(event.text, ctx, event.images, { candidates, tmpReal });
        return { action: "handled" };
      } catch {
        try {
          ctx.ui.notify(
            "Ultracode session routing failed before dispatch; nothing was started and the request was not sent to normal Pi. Retype the request, or turn routing off with /ultracode off.",
            "error",
          );
        } catch {
          // The prompt stays consumed even if the failure cannot be reported.
        }
        return { action: "handled" };
      }
    });
    pi.on("session_shutdown", async () => {
      unloaded = true;
      active = undefined;
      unsubscribe?.();
      releaseBus();
      unpublish();
      await Promise.all([service.shutdown(), workflows.shutdown()]);
    });
    registerTools(pi, service, session);
    pi.registerTool({
      name: "workflow",
      label: "Workflow",
      description:
        "Launch, inspect, retrieve results from, or stop a version-1 workflow from a saved definition or one-off instructions.",
      parameters: workflowParams,
      async execute(_id, input, signal, _onUpdate, ctx) {
        const response = await workflow(input, ctx, signal);
        return reply(response, !response.ok);
      },
    });
    registerCommand?.("workflow", {
      description: "Control a workflow using a JSON version-1 action envelope",
      handler: async (args, ctx) => {
        let response: WorkflowReply;
        try {
          response = await workflow(JSON.parse(args), ctx, undefined, { human: true });
        } catch {
          response = {
            version: 1,
            action: "",
            ok: false,
            error: { code: "invalid_request", message: "Expected a JSON workflow action" },
          };
        }
        ctx.ui.notify(JSON.stringify(response), response.ok ? "info" : "error");
      },
    });
    registerCommand?.("ultracode", {
      description: "Launch one background workflow from an explicit request",
      handler: async (args, ctx) => {
        const parsed = parseUltracode(args);
        if (parsed.kind === "on") {
          sessionMode = true;
          ctx.ui.setStatus?.("ultracode", "session mode on");
          ctx.ui.notify(
            "Ultracode session mode is on for this session. Substantive requests will ask before running as a workflow; use /ultracode off to turn it off.",
            "info",
          );
          return;
        }
        if (parsed.kind === "off") {
          sessionMode = false;
          ctx.ui.setStatus?.("ultracode", undefined);
          ctx.ui.notify("Ultracode session mode is off for this session.", "info");
          return;
        }
        let response: WorkflowReply;
        if (parsed.kind === "request") response = await launchOneOff(parsed.request, ctx);
        else
          response = {
            version: 1,
            action: "launch",
            ok: false,
            error: { code: "invalid_request", message: "Expected a request to launch" },
          };
        ctx.ui.notify(
          response.ok
            ? JSON.stringify(response)
            : `${JSON.stringify(response)}\nNo workflow steps started; nothing is retried or replayed automatically.`,
          response.ok ? "info" : "error",
        );
        if (isSuccessfulLaunch(response)) watchRun(response.result.id, ctx);
      },
    });
  };
}
export default function subagents(pi: ExtensionAPI): void {
  createSubagentsExtension({
    profiles: { coding: { cwd: process.cwd() } },
    ultracodePlannerProfile: "coding",
    discoverPromptProfiles: true,
  })(pi);
}

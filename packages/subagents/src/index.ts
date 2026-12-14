import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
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
  RunFailure,
  RunService,
} from "./service.js";
import {
  type ConsentPrompt,
  JOURNAL_QUOTA_DEFAULT_BYTES,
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
 * The /ultracode parser. `on` and `off` alone toggle session routing; `skip <request>`
 * sends one request through normal Pi without changing the mode. Everything else is a
 * one-off launch request, trimmed and preserved verbatim; a bare `skip` carries no
 * request text after it, so it is not the reserved `skip <request>` form and launches
 * as the request "skip".
 */
const parseUltracode = (args: string) => {
  const trimmed = args.trim();
  if (!trimmed) return { kind: "empty" as const };
  const firstEnd = trimmed.search(/\s/);
  const first = firstEnd === -1 ? trimmed : trimmed.slice(0, firstEnd);
  // The skipped request keeps its internal whitespace and newlines verbatim.
  if (first === "skip" && firstEnd !== -1)
    return { kind: "skip" as const, request: trimmed.slice(firstEnd).trim() };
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
        `${index + 1}. ${step.id} (profile: ${step.profile}; depends on: ${step.dependsOn.join(", ") || "none"})`,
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
    const service = new RunService(pi, config, capacity);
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
    );
    let active: { id: string; ctx: ExtensionContext } | undefined;
    let unloaded = false;
    // Session routing is in-memory and session-local: every session_start (startup,
    // /new, /resume, /fork, reload) resets it to off.
    let sessionMode = false;
    // When the last prompt entered the input hooks (any source). sendNormalPi
    // waits out a quiet window after it, because Pi counts neither pending
    // prompt preflights in isIdle nor exposes them any other way.
    let lastPromptAt = 0;
    // Foreign prompt submissions whose input hooks ran but whose run has not
    // started yet (agent_start resolves one; our own handled returns resolve
    // theirs). sendNormalPi waits while any are in flight: a foreign
    // preflight held open in a later hook would otherwise pass the streaming
    // check together with our send and one of the two runs would be rejected.
    let foreignPreflights = 0;
    // Input-handler invocations currently running (ours included). The
    // sendNormalPi escape never fires while one is active, so a prompt held
    // in our own hooks (e.g. at a select) can never be timed out.
    let inputHandlersActive = 0;
    // Exact texts of our in-flight normal-Pi resubmissions, kept until our input
    // hook observes them (or a short safety window expires) so async earlier hooks
    // cannot make ownResubmission miss and leak a foreignPreflights count.
    const pendingOwnSends: string[] = [];
    const resolveForeignPreflight = () => {
      foreignPreflights = Math.max(0, foreignPreflights - 1);
    };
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
    // facade resolve the cached active session (parent below). The two can only
    // diverge when a tool executes outside the active session, which Pi does not
    // do: tool calls are dispatched by the session whose runtime issued them.
    const parent = () => {
      try {
        if (active && active.ctx.sessionManager.getSessionId() === active.id) return active;
      } catch {
        // Pi invalidates extension contexts when replacing the session runtime.
      }
      throw new RunFailure("invalid_state", "No current parent session context");
    };
    async function workflow(
      input: unknown,
      ctx: ExtensionContext,
      signal?: AbortSignal,
      options: {
        human?: boolean;
        planningAccess?: PlanningAccess;
        consent?: ConsentPrompt;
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
        );
      } catch (cause) {
        return { version: 1, action, ok: false, error: runError(cause) };
      }
    }
    // Exactly one normal-Pi resubmission. Pi 1.7.0 rejects prompt submission while
    // compaction or a branch summary runs (even queued delivery), and its extension
    // sendUserMessage returns void — failures are reported through the runtime's
    // error channel, so a rejected send can neither be caught nor retried here.
    // Idle excludes compaction, branch summaries, and streaming alike, so wait for
    // idle first and then send exactly once. The followUp delivery also covers a
    // stream that starts during prompt preflight (which isIdle does not count):
    // without it Pi would reject the submission once the hooks return. Two
    // preflights can still overlap at run start (each passes the streaming check
    // before either starts), so the wait also requires no foreign preflight in
    // flight, no queued messages, and a quiet window since the last prompt
    // entered the hooks. Pi exposes no preflight enumeration for submissions
    // whose hooks have not reached our handler yet; the quiet window covers
    // those, and the counter covers every submission that has.
    const QUIET_MS = 250;
    const sendNormalPi = async (
      ctx: { isIdle: () => boolean; hasPendingMessages: () => boolean },
      text: string,
      owner = active,
    ): Promise<void> => {
      const sessionAlive = () => !unloaded && owner !== undefined && active === owner;
      const isQuietIdle = () =>
        ctx.isIdle() && !ctx.hasPendingMessages() && Date.now() - lastPromptAt >= QUIET_MS;
      let foreignBlockedMs = 0;
      while (sessionAlive() && (!isQuietIdle() || foreignPreflights > 0)) {
        // A submission a later hook handled while idle resolves with no run,
        // no settle, and no other observable completion, so its count can
        // never clear. After 2s idle, unpending, quiet, and with no input
        // handler of ours active, reset leaked counts rather than block the
        // send forever. Accepted residual: a foreign preflight still held
        // inside a later hook beyond that window loses its count — blocking
        // every later send indefinitely would violate the exactly-one
        // guarantee outright.
        if (foreignPreflights > 0 && inputHandlersActive === 0 && isQuietIdle()) {
          foreignBlockedMs += 100;
          if (foreignBlockedMs > 2000) foreignPreflights = 0;
        } else {
          foreignBlockedMs = 0;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (!sessionAlive()) return;
      pendingOwnSends.push(text);
      let sent = false;
      try {
        await pi.sendUserMessage(text, { deliverAs: "followUp" });
        sent = true;
      } catch {
        // A host that throws instead of queueing has dropped the request; resending
        // could duplicate it if the failure was reported only after queueing.
      }
      if (!sent) {
        const idx = pendingOwnSends.indexOf(text);
        if (idx !== -1) pendingOwnSends.splice(idx, 1);
      } else {
        setTimeout(() => {
          const idx = pendingOwnSends.indexOf(text);
          if (idx !== -1) pendingOwnSends.splice(idx, 1);
        }, 2_000).unref();
      }
    };
    // Normal Pi after a decline or failure is a separate explicit choice, never a
    // default. The dialog names the run and quotes the original request so
    // concurrent failures cannot be confused with each other.
    const offerNormalPiChoice = async (
      text: string,
      ctx: ExtensionContext,
      runId?: string,
      owner = active,
    ) => {
      if (unloaded || owner === undefined || active !== owner) return;
      const excerpt = text.length > 80 ? `${text.slice(0, 77)}...` : text;
      const heading =
        runId === undefined
          ? "Send this request through normal Pi instead?"
          : `Send the request for workflow ${runId} through normal Pi instead?`;
      const choice = await ctx.ui.select(`${heading}\n"${excerpt}"`, ["Use normal Pi", "Cancel"]);
      if (unloaded || active !== owner) return;
      if (choice === "Use normal Pi") await sendNormalPi(ctx, text, owner);
    };
    // Fire-and-forget settle observer for a launched run: reports the durable final
    // status once, never retries or replays, and never throws into its caller. Used by
    // both the explicit /ultracode launch and session-triggered launches. Session-
    // triggered launches additionally offer normal Pi afterwards as a separate choice.
    const watchRun = (
      runId: string,
      ctx: ExtensionContext,
      offerNormalPi?: (failedRunId: string) => Promise<void>,
      owner = active,
    ) => {
      void workflows
        .settledStatus(runId, ctx)
        .then((status) => {
          if (unloaded || owner === undefined || active !== owner) return;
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
              if (offerNormalPi) void offerNormalPi(runId).catch(() => {});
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
              `${JSON.stringify(report)}\nThe run ended in state ${status.state}; work may already have had effects. Nothing was retried or replayed automatically. Inspect attempts with /workflow; resubmitting in normal Pi is a separate choice.`,
              "error",
            );
            if (offerNormalPi) void offerNormalPi(runId).catch(() => {});
          } catch {
            // The session runtime may have been replaced before the run settled; the
            // durable journal remains the report of record.
          }
        })
        .catch((cause) => {
          if (unloaded || owner === undefined || active !== owner) return;
          try {
            ctx.ui.notify(
              `${JSON.stringify({
                version: 1,
                action: "status",
                ok: false,
                error: runError(cause),
              })}\nThe run was launched and work may already have had effects, but its final status is unavailable above. Nothing was retried or replayed automatically. Inspect attempts with /workflow; resubmitting in normal Pi is a separate choice.`,
              "error",
            );
          } catch {
            // The session runtime may have been replaced; the durable journal remains the report of record.
          }
          if (offerNormalPi) void offerNormalPi(runId).catch(() => {});
        });
    };
    const consentPrompt =
      (ctx: ExtensionContext): ConsentPrompt =>
      async (prepared) => {
        ctx.ui.notify(describePreparedLaunch(prepared), "info");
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
    // keep their own consent, notification, and fallback handling around it.
    const launchOneOff = (instructions: string, ctx: ExtensionContext, consent?: ConsentPrompt) =>
      workflow(
        {
          version: 1,
          action: "launch",
          params: { scope: "project", source: { kind: "oneOff", instructions, inputs: {} } },
        },
        ctx,
        undefined,
        { human: true, planningAccess: "enabled", consent },
      );
    // One session-triggered launch attempt. The original prompt has not reached normal
    // Pi; a declined or failed launch offers normal Pi as a separate explicit choice
    // and resubmits the original exactly once only when that choice is made.
    const launchSessionWorkflow = async (text: string, ctx: ExtensionContext) => {
      const owner = active;
      const response = await launchOneOff(text, ctx, consentPrompt(ctx));
      if (unloaded || owner === undefined || active !== owner) return;
      if (isSuccessfulLaunch(response)) {
        try {
          ctx.ui.notify(JSON.stringify(response), "info");
        } catch {
          // The journal remains the report of record; a failed notification must not
          // fall through to replaying the original through normal Pi.
        }
        watchRun(
          response.result.id,
          ctx,
          (failedRunId) => offerNormalPiChoice(text, ctx, failedRunId, owner),
          owner,
        );
        return;
      }
      ctx.ui.notify(
        `${JSON.stringify(response)}\nNo workflow steps started; nothing is retried or replayed automatically.`,
        "error",
      );
      await offerNormalPiChoice(text, ctx, undefined, owner);
    };
    const unpublish = publishFacade(service, () => parent().id);
    const unsubscribe = subscribeRequests(pi.events, service, config, parent);
    // A run start resolves one foreign preflight counted by the input handler.
    pi.on("agent_start", () => {
      resolveForeignPreflight();
    });
    // Queued submissions resolve during their run and later-hook-handled ones
    // by the next settle; run-starting ones already resolved at agent_start.
    // Drain any remainder so a leaked count cannot block sendNormalPi forever.
    pi.on("agent_settled", () => {
      foreignPreflights = 0;
    });
    pi.on("session_start", async (_event, ctx) => {
      active = undefined;
      sessionMode = false;
      pendingOwnSends.length = 0;
      ctx.ui?.setStatus?.("ultracode", undefined);
      active = { id: session(ctx), ctx };
      await workflows.recover(ctx);
    });
    // Session routing intercepts only top-level interactive prompts delivered while
    // idle. RPC prompts (child processes included), extension deliveries (including
    // `skip` resubmissions), steering/follow-up deliveries during streaming, and
    // image prompts always continue to normal Pi untouched.
    pi.on("input", async (event, ctx) => {
      inputHandlersActive += 1;
      try {
        lastPromptAt = Date.now();
        let ownResubmission = false;
        if (event.source === "extension") {
          const ownIndex = pendingOwnSends.indexOf(event.text);
          if (ownIndex !== -1) {
            pendingOwnSends.splice(ownIndex, 1);
            ownResubmission = true;
          }
        }
        // Streaming deliveries queue into the active run and (while it runs) never
        // start a run of their own, so no agent_start will resolve them; counting
        // them would leak a phantom preflight that blocks sendNormalPi forever.
        if (!ownResubmission && event.streamingBehavior === undefined) foreignPreflights += 1;
        // Resolve this submission's preflight at most once: the catch below must
        // not consume another pending submission's count after the pre-launch
        // resolution already resolved this one.
        let preflightResolved = false;
        const resolvePreflightOnce = () => {
          if (preflightResolved) return;
          preflightResolved = true;
          resolveForeignPreflight();
        };
        if (unloaded || !sessionMode) return { action: "continue" };
        if (event.source !== "interactive" || event.streamingBehavior !== undefined)
          return { action: "continue" };
        if (event.images && event.images.length > 0) return { action: "continue" };
        if (!ctx.hasUI) return { action: "continue" };
        try {
          const owner = active;
          const route = classifySessionRequest(event.text);
          if (route === "normal") return { action: "continue" };
          if (route === "ambiguous") {
            const choice = await ctx.ui.select(
              "Ultracode session mode: run this request as a workflow or in normal Pi?",
              ["Use normal Pi", "Run as workflow", "Cancel"],
            );
            if (unloaded || active !== owner) {
              resolvePreflightOnce();
              return { action: "handled" };
            }
            if (choice === "Use normal Pi") return { action: "continue" };
            if (choice !== "Run as workflow") {
              resolvePreflightOnce();
              return { action: "handled" };
            }
          }
          // Routing is decided: this prompt is handled whichever way the launch
          // ends, so resolve its preflight before launching — decline/failure
          // offers resubmit through sendNormalPi from inside the launch.
          resolvePreflightOnce();
          // Release this invocation's active slot while launching so decline/
          // failure offers resubmitting through sendNormalPi are not blocked
          // by our own presence; this submission's count is already resolved.
          inputHandlersActive -= 1;
          try {
            await launchSessionWorkflow(event.text, ctx);
          } finally {
            inputHandlersActive += 1;
          }
          return { action: "handled" };
        } catch {
          // A routing failure must never silently send the prompt to normal Pi:
          // consume it, start nothing, and let the user retype or turn routing off.
          // launchSessionWorkflow guards every post-launch step, so a run that
          // already launched can never be replayed through this path either.
          try {
            ctx.ui.notify(
              "Ultracode session routing failed before dispatch; nothing was started and the request was not sent to normal Pi. Retype the request, or turn routing off with /ultracode off.",
              "error",
            );
          } catch {
            // The prompt stays consumed even if the failure cannot be reported.
          }
          resolvePreflightOnce();
          return { action: "handled" };
        }
      } finally {
        inputHandlersActive -= 1;
      }
    });
    pi.on("session_shutdown", async () => {
      unloaded = true;
      active = undefined;
      pendingOwnSends.length = 0;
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
            "Ultracode session mode is on for this session. Substantive requests will ask before running as a workflow; use /ultracode skip <request> to send one request through normal Pi.",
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
        if (parsed.kind === "skip") {
          // Exactly one request through normal Pi; the mode does not change. The
          // extension source keeps this delivery out of session routing itself.
          await sendNormalPi(ctx, parsed.request);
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
            : `${JSON.stringify(response)}\nNo workflow steps started; nothing is retried or replayed automatically. Normal Pi remains an explicit separate choice.`,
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
  })(pi);
}

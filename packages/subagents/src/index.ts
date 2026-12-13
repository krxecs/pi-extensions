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
  JOURNAL_QUOTA_DEFAULT_BYTES,
  type PlanningAccess,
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
 * The /ultracode parser. `on`, `off`, and `skip <request>` are session-routing forms
 * reserved for the routing issue: they are refused here rather than launched as request
 * text. Everything else is the request, trimmed and preserved verbatim; a bare `skip`
 * carries no request text after it, so it is not the reserved `skip <request>` form
 * and launches as the request "skip".
 */
const parseUltracode = (args: string) => {
  const trimmed = args.trim();
  if (!trimmed) return { kind: "empty" as const };
  const [first, ...rest] = trimmed.split(/\s+/);
  if (first === "skip" && rest.length > 0) return { kind: "reserved" as const };
  if ((first === "on" || first === "off") && rest.length === 0)
    return { kind: "reserved" as const };
  return { kind: "request" as const, request: trimmed };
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
      options: { human?: boolean; planningAccess?: PlanningAccess } = {},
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
        return await workflows.action(request, ctx, session(ctx), signal, planningAccess);
      } catch (cause) {
        return { version: 1, action, ok: false, error: runError(cause) };
      }
    }
    const unpublish = publishFacade(service, () => parent().id);
    const unsubscribe = subscribeRequests(pi.events, service, config, parent);
    pi.on("session_start", async (_event, ctx) => {
      active = undefined;
      active = { id: session(ctx), ctx };
      await workflows.recover(ctx);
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
        let response: WorkflowReply;
        if (parsed.kind === "request")
          response = await workflow(
            {
              version: 1,
              action: "launch",
              params: {
                scope: "project",
                source: { kind: "oneOff", instructions: parsed.request, inputs: {} },
              },
            },
            ctx,
            undefined,
            { human: true, planningAccess: "enabled" },
          );
        else
          response = {
            version: 1,
            action: "launch",
            ok: false,
            error:
              parsed.kind === "reserved"
                ? {
                    code: "unsupported_capability",
                    message:
                      "Session routing is not available; /ultracode launches one explicit request only",
                  }
                : { code: "invalid_request", message: "Expected a request to launch" },
          };
        ctx.ui.notify(
          response.ok
            ? JSON.stringify(response)
            : `${JSON.stringify(response)}\nNo workflow steps started; nothing is retried or replayed automatically. Normal Pi remains an explicit separate choice.`,
          response.ok ? "info" : "error",
        );
        if (response.ok && response.action === "launch") {
          const runId = response.result.id;
          void workflows
            .settledStatus(runId, ctx)
            .then((status) => {
              if (unloaded) return;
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
              const completed = status.state === "completed";
              const message = completed
                ? JSON.stringify(report)
                : `${JSON.stringify(report)}\nThe run ended in state ${status.state}; work may already have had effects. Nothing was retried or replayed automatically. Inspect attempts with /workflow; resubmitting in normal Pi is a separate choice.`;
              try {
                ctx.ui.notify(message, completed ? "info" : "error");
              } catch {
                // The session runtime may have been replaced before the run settled; the
                // durable journal remains the report of record.
              }
            })
            .catch((cause) => {
              if (unloaded) return;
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
            });
        }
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

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  methodParams,
  resultToolParams,
  runError,
  spawnToolParams,
  steerToolParams,
  validateJsonPayload,
  validateToolResult,
  validateToolSpawn,
  validateToolSteer,
  workflowParams,
} from "./contract.js";
import { claimRequestBus, subscribeRequests } from "./event-api.js";
import { publishFacade } from "./facade.js";
import {
  type ChildRecord,
  type Config,
  DEFAULT_DIRECT_RECORD_TTL_MS,
  MAX_TIMEOUT_MS,
  RunFailure,
  RunService,
} from "./service.js";
import { WorkflowService } from "./workflow.js";

export type { Method, MethodResults, Params, Reply, Request, ResumeResult } from "./contract.js";
export type { ResumeOptions, SpawnOptions, SubagentRecord, SubagentsService } from "./facade.js";
export { getSubagentsService } from "./facade.js";
export type { ChildRecord, RunTerminal, RunUpdate } from "./service.js";
export { RunFailure, VERIFIED_REFERENCE_CHANNELS } from "./service.js";
export type { RawPiRpc, RunError, RunErrorCode } from "./transport.js";
export type ForegroundConfig = Config;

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
        const params = validateToolSpawn(input);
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
        const { id, timeoutMs } = validateToolResult(input);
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
        const { id, message } = validateToolSteer(input);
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
  return (pi: ExtensionAPI): void => {
    const releaseBus = claimRequestBus(pi.events);
    if (!releaseBus) return;
    const service = new RunService(pi, config);
    const workflows = new WorkflowService(config.profiles);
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
      await service.shutdown();
    });
    registerTools(pi, service, session);
    pi.registerTool({
      name: "workflow",
      label: "Workflow",
      description:
        "Launch, inspect, retrieve results from, or stop a versioned single-step predeclared workflow.",
      parameters: workflowParams,
      execute(_id, input, _signal, _onUpdate, ctx) {
        return toolResult(async () => {
          const request = validateJsonPayload(workflowParams, input);
          const parent = session(ctx);
          try {
            return {
              version: 1,
              action: request.action,
              ok: true,
              result: await workflows.action(request, ctx, parent),
            };
          } catch (cause) {
            const error = runError(cause);
            return { version: 1, action: request.action, ok: false, error };
          }
        });
      },
    });
    if (typeof pi.registerCommand === "function")
      pi.registerCommand("workflow", {
        description: "Control a workflow using a JSON version-1 action envelope",
        handler: async (args, ctx) => {
          try {
            const request = validateJsonPayload(workflowParams, JSON.parse(args));
            const result = await workflows.action(request, ctx, session(ctx));
            ctx.ui.notify(
              JSON.stringify({ version: 1, action: request.action, ok: true, result }),
              "info",
            );
          } catch (cause) {
            const error = runError(cause);
            ctx.ui.notify(
              JSON.stringify({ version: 1, action: "unknown", ok: false, error }),
              "error",
            );
          }
        },
      });
  };
}
export default function subagents(pi: ExtensionAPI): void {
  createSubagentsExtension({ profiles: { coding: { cwd: process.cwd() } } })(pi);
}

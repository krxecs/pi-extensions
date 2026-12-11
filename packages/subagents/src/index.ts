import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  checked,
  methodParams,
  resultToolParams,
  runError,
  spawnToolParams,
  steerToolParams,
  validateJSON,
  validateToolSpawn,
} from "./contract.js";
import { claimRequestBus, subscribeRequests } from "./event-api.js";
import { publishFacade } from "./facade.js";
import {
  type ChildRecord,
  type Config,
  DEFAULT_DIRECT_RECORD_TTL_MS,
  RunFailure,
  RunService,
} from "./service.js";

export type { Method, MethodResults, Params, Reply, Request, ResumeResult } from "./contract.js";
export type { ResumeOptions, SpawnOptions, SubagentRecord, SubagentsService } from "./facade.js";
export { getSubagentsService } from "./facade.js";
export type { ChildRecord, RunTerminal, RunUpdate } from "./service.js";
export { RunFailure } from "./service.js";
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
        validateJSON(input);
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
        validateJSON(input);
        const params = checked(resultToolParams, input);
        const parent = session(ctx);
        if ("agent_id" in params) {
          if (!params.wait) return service.wait(parent, [params.agent_id], 0, signal);
          const timeout = params.timeout === undefined ? null : Math.ceil(params.timeout * 1000);
          return service.wait(parent, [params.agent_id], timeout, signal);
        }
        return service.wait(parent, [params.id], params.timeoutMs ?? 0, signal);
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
        validateJSON(input);
        const params = checked(steerToolParams, input);
        const id = "agent_id" in params ? params.agent_id : params.id;
        return service.steer(session(ctx), id, params.message);
      });
    },
  });
  pi.registerTool({
    name: "abort_subagent",
    label: "Abort subagent",
    description: "Request cancellation of a child.",
    parameters: methodParams.abort,
    execute(_id, input, _signal, _onUpdate, ctx) {
      return toolResult(() => {
        validateJSON(input);
        return service.abort(session(ctx), checked(methodParams.abort, input).id);
      });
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
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3_600_000)
    throw new Error("Invalid child deadline");
  if (!Number.isSafeInteger(abortGraceMs) || abortGraceMs < 1 || abortGraceMs > 60_000)
    throw new Error("Invalid abort grace");
  if (!Number.isSafeInteger(directRecordTtlMs) || directRecordTtlMs < 1)
    throw new Error("Invalid direct record retention TTL");
  return (pi: ExtensionAPI): void => {
    const releaseBus = claimRequestBus(pi.events);
    if (!releaseBus) return;
    const service = new RunService(pi, config);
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
    pi.on("session_start", (_event, ctx) => {
      active = undefined;
      active = { id: session(ctx), ctx };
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
  };
}
export default function subagents(pi: ExtensionAPI): void {
  createSubagentsExtension({ profiles: { coding: { cwd: process.cwd() } } })(pi);
}

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  capabilities,
  checked,
  correlationField,
  type Method,
  type MethodResults,
  methodParams,
  type Reply,
  requestEnvelope,
  runError,
  validateJSON,
  validateSpawn,
} from "./contract.js";
import { type Config, RunFailure, type RunService } from "./service.js";

function dispatch(
  service: RunService,
  config: Config,
  session: string,
  method: Method,
  params: unknown,
) {
  switch (method) {
    case "ping":
      checked(methodParams.ping, params);
      return {
        contractVersion: 1,
        implementation: "@pixt/subagents",
      } satisfies MethodResults["ping"];
    case "capabilities":
      checked(methodParams.capabilities, params);
      return capabilities(config);
    case "spawn": {
      const { profile, prompt } = validateSpawn(params);
      return service.spawn(session, profile, prompt);
    }
    case "getRecord":
      return service.getRecord(session, checked(methodParams.getRecord, params).id);
    case "listAgents":
      checked(methodParams.listAgents, params);
      return { records: service.listAgents(session) };
    case "abort":
      return service.abort(session, checked(methodParams.abort, params).id);
    case "steer": {
      const { id, message } = checked(methodParams.steer, params);
      return service.steer(session, id, message);
    }
    case "resume": {
      const { id } = checked(methodParams.resume, params);
      return {
        kind: "refused",
        reason: service.resumeRefusal(session, id),
      } satisfies MethodResults["resume"];
    }
    case "wait": {
      const { ids, timeoutMs } = checked(methodParams.wait, params);
      return service.wait(session, ids, timeoutMs);
    }
  }
}

// Pi gives each extension its own API wrapper over a shared synchronous bus.
// Probe the bus itself so separately loaded copies cannot both register a responder.
export function claimRequestBus(events: ExtensionAPI["events"]) {
  const channel = "@pixt/subagents:direct-v1:owner";
  let occupied = false;
  events.emit(channel, () => {
    occupied = true;
  });
  if (occupied) return;
  const release = events.on(channel, (ack: unknown) => {
    if (typeof ack === "function") ack();
  });
  return () => release?.();
}

type Parent = { id: string };
export function subscribeRequests(
  events: ExtensionAPI["events"],
  service: RunService,
  config: Config,
  parent: () => Parent,
) {
  const seen = new Map<string, Set<string>>();
  return events.on("multiagent:v1:request", async (input: unknown) => {
    const requestId = correlationField(input, "requestId");
    if (!requestId) return;
    const method = correlationField(input, "method") ?? "";
    const base = { version: 1, requestId, method } as const;
    let active: Parent | undefined;
    let reply: Reply;
    try {
      active = parent();
    } catch {
      // Still validate and correlate a request when the parent is unavailable.
    }
    const key = active?.id ?? "";
    let ids = seen.get(key);
    if (!ids) {
      ids = new Set();
      seen.set(key, ids);
    }
    if (ids.has(requestId)) return;
    ids.add(requestId);
    try {
      validateJSON(input);
      const envelope = checked(requestEnvelope, input);
      if (envelope.version !== 1)
        throw new RunFailure("unsupported_version", "Unsupported contract version");
      if (!Object.hasOwn(methodParams, method))
        throw new RunFailure("unsupported_method", "Unknown method");
      if (!active || parent() !== active)
        throw new RunFailure("invalid_state", "No current parent session context");
      const dispatched = dispatch(service, config, active.id, method as Method, envelope.params);
      const result = dispatched instanceof Promise ? await dispatched : dispatched;
      if (dispatched instanceof Promise && parent() !== active)
        throw new RunFailure("invalid_state", "Parent session changed");
      if (Buffer.byteLength(JSON.stringify({ ...base, ok: true, result })) > 1024 * 1024)
        throw new RunFailure(
          "result_invalid",
          "Reply would exceed 1 MiB; request individual records",
        );
      // dispatch selects the result type using this same validated method.
      reply = { ...base, ok: true, result } as Reply;
    } catch (cause) {
      reply = { ...base, ok: false, error: runError(cause) };
    }
    events.emit("multiagent:v1:reply", reply);
  });
}

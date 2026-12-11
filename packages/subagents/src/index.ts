import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  type ChildRecord,
  type Config,
  DEFAULT_DIRECT_RECORD_TTL_MS,
  RunFailure,
  RunService,
} from "./service.js";

export type { ChildRecord } from "./service.js";
export type ForegroundConfig = Config;
const defaultConfig = (): Config => ({
  profiles: { coding: { cwd: process.cwd() } },
  childSlots: 4,
  timeoutMs: 600_000,
});
const idParams = Type.Object(
  { id: Type.String({ minLength: 1 }) },
  { additionalProperties: false },
);
const rejectUnknownFields = (value: Record<string, unknown>, allowed: string[]) => {
  if (Object.keys(value).some((key) => !allowed.includes(key)))
    throw new RunFailure("invalid_request", "Unexpected request field");
};
const unsupportedOverrides = (value: Record<string, unknown>) =>
  ["model", "thinking", "maxTurns", "timeoutMs"].some((key) => key in value);
const identifier = (value: unknown) => {
  if (typeof value !== "string" || !value || value.length > 256)
    throw new RunFailure("invalid_request", "Invalid run ID");
  return value;
};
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
      (cause) =>
        reply(
          {
            error:
              cause instanceof RunFailure
                ? { code: cause.code, message: cause.message }
                : { code: "internal_error", message: String(cause) },
          },
          true,
        ),
    );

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
    const service = new RunService(pi, config);
    let activeSessionId = "";
    const attach = (ctx: {
      sessionManager: {
        getSessionId(): string;
        getEntries?: () => Array<{ type?: string; customType?: string; data?: unknown }>;
        appendCustomEntry?: (customType: string, data?: unknown) => string;
      };
    }) => {
      activeSessionId = ctx.sessionManager.getSessionId();
      if (ctx.sessionManager.getEntries && ctx.sessionManager.appendCustomEntry)
        service.attachSession(
          activeSessionId,
          ctx.sessionManager as Parameters<typeof service.attachSession>[1],
        );
      return activeSessionId;
    };
    pi.on("session_start", (_event, ctx) => {
      attach(ctx);
    });
    const session = (ctx: { sessionManager: Parameters<typeof attach>[0]["sessionManager"] }) =>
      attach(ctx);
    pi.registerTool({
      name: "subagent",
      label: "Subagent",
      description:
        "Run a coding task using a trusted named profile. Set foreground:false to retrieve it later by ID.",
      parameters: Type.Object(
        {
          profile: Type.String({ minLength: 1 }),
          prompt: Type.String({ minLength: 1, maxLength: 65536 }),
          description: Type.Optional(Type.String({ maxLength: 1024 })),
          foreground: Type.Optional(Type.Boolean()),
          model: Type.Optional(Type.String()),
          thinking: Type.Optional(Type.String()),
          maxTurns: Type.Optional(Type.Number()),
          timeoutMs: Type.Optional(Type.Number()),
        },
        { additionalProperties: false },
      ),
      async execute(_callId, params, signal, onUpdate, ctx) {
        return toolResult(async () => {
          if (unsupportedOverrides(params))
            throw new RunFailure("unsupported_capability", "Per-spawn overrides are not supported");
          const { id, record } = service.spawn(
            session(ctx),
            params.profile,
            params.prompt,
            (phase, text, current) =>
              onUpdate?.({
                content: [{ type: "text", text: text ?? phase }],
                details: current,
              }),
          );
          if (params.foreground === false) return { id, record };
          const abort = () => service.abort(session(ctx), id);
          signal?.addEventListener("abort", abort, { once: true });
          if (signal?.aborted) abort();
          try {
            return await service.settle(session(ctx), id);
          } finally {
            signal?.removeEventListener("abort", abort);
          }
        }).then((result) => {
          if ((result.details as ChildRecord)?.status === "failed")
            return reply(result.details, true);
          return result;
        });
      },
    });
    pi.registerTool({
      name: "get_subagent_result",
      label: "Get subagent result",
      description:
        "Retrieve a parent-session child record, optionally waiting without cancelling it.",
      parameters: Type.Object(
        {
          id: Type.String({ minLength: 1 }),
          timeoutMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 3_600_000 })),
        },
        { additionalProperties: false },
      ),
      execute(_id, params, _signal, _onUpdate, ctx) {
        return toolResult(() => service.wait(session(ctx), [params.id], params.timeoutMs ?? 0));
      },
    });
    pi.registerTool({
      name: "steer_subagent",
      label: "Steer subagent",
      description: "Steer a running child; acceptance does not prove delivery.",
      parameters: Type.Object(
        {
          id: Type.String({ minLength: 1 }),
          message: Type.String({ minLength: 1, maxLength: 65536 }),
        },
        { additionalProperties: false },
      ),
      execute(_id, params, _signal, _onUpdate, ctx) {
        return toolResult(() => service.steer(session(ctx), params.id, params.message));
      },
    });
    pi.registerTool({
      name: "abort_subagent",
      label: "Abort subagent",
      description: "Request cancellation of a child.",
      parameters: idParams,
      execute(_id, params, _signal, _onUpdate, ctx) {
        return toolResult(() => service.abort(session(ctx), params.id));
      },
    });
    const seenRequests = new Map<string, Set<string>>();
    pi.events.on("multiagent:v1:request", async (input: unknown) => {
      if (!input || typeof input !== "object") return;
      const request = input as Record<string, unknown>;
      const requestId = request.requestId;
      if (typeof requestId !== "string" || !requestId || requestId.length > 256) return;
      const method = typeof request.method === "string" ? request.method : "";
      const sessionRequests = seenRequests.get(activeSessionId) ?? new Set<string>();
      seenRequests.set(activeSessionId, sessionRequests);
      if (sessionRequests.has(requestId)) return;
      sessionRequests.add(requestId);
      if (sessionRequests.size > 4096) {
        const oldest = sessionRequests.values().next().value;
        if (oldest) sessionRequests.delete(oldest);
      }
      const base = { version: 1, requestId, method };
      const emit = (value: Record<string, unknown>) =>
        pi.events.emit("multiagent:v1:reply", { ...base, ...value });
      try {
        rejectUnknownFields(request, ["version", "requestId", "method", "params"]);
        if (request.version !== 1)
          throw new RunFailure("unsupported_version", "Unsupported contract version");
        const params = request.params;
        if (!params || typeof params !== "object" || Array.isArray(params))
          throw new RunFailure("invalid_request", "Parameters must be an object");
        const p = params as Record<string, unknown>;
        const allowed: Record<string, string[]> = {
          ping: [],
          capabilities: [],
          spawn: [
            "profile",
            "prompt",
            "description",
            "foreground",
            "model",
            "thinking",
            "maxTurns",
            "timeoutMs",
          ],
          getRecord: ["id"],
          listAgents: [],
          wait: ["ids", "timeoutMs"],
          steer: ["id", "message"],
          abort: ["id"],
          resume: ["id", "prompt"],
        };
        if (allowed[method]) rejectUnknownFields(p, allowed[method]);
        if (!activeSessionId)
          throw new RunFailure("invalid_state", "No active parent session context on event bus");
        const sessionId = activeSessionId;
        let result: object;
        switch (method) {
          case "ping":
            result = { contractVersion: 1, implementation: "@pixt/subagents" };
            break;
          case "capabilities":
            result = {
              profiles: Object.fromEntries(
                Object.keys(config.profiles).map((name) => [
                  name,
                  {
                    operations: ["spawn", "getRecord", "listAgents", "abort", "steer", "wait"],
                    unsupported: {
                      resume: "Ephemeral Pi RPC child session cannot be restored",
                      model: "Per-spawn model selection is not verified on Pi 1.7.0",
                      thinking: "Per-spawn thinking selection is not verified on Pi 1.7.0",
                      maxTurns: "Transport cannot enforce a turn count",
                      timeoutMs: "Per-spawn deadline override is not supported",
                    },
                    referenceEvents: [],
                  },
                ]),
              ),
            };
            break;
          case "spawn": {
            if (
              typeof p.profile !== "string" ||
              typeof p.prompt !== "string" ||
              (p.foreground !== undefined && typeof p.foreground !== "boolean") ||
              (p.description !== undefined &&
                (typeof p.description !== "string" || p.description.length > 1024))
            )
              throw new RunFailure("invalid_request", "Invalid spawn parameters");
            if (unsupportedOverrides(p))
              throw new RunFailure(
                "unsupported_capability",
                "Per-spawn overrides are not supported",
              );
            result = service.spawn(sessionId, p.profile, p.prompt);
            break;
          }
          case "getRecord":
            result = service.getRecord(sessionId, identifier(p.id));
            break;
          case "listAgents":
            result = { records: service.listAgents(sessionId) };
            break;
          case "wait": {
            if (
              p.ids !== undefined &&
              (!Array.isArray(p.ids) ||
                p.ids.length > 64 ||
                p.ids.some((id) => typeof id !== "string" || !id || id.length > 256))
            )
              throw new RunFailure("invalid_request", "Invalid wait IDs");
            result = await service.wait(
              sessionId,
              p.ids as string[] | undefined,
              p.timeoutMs as number | undefined,
            );
            break;
          }
          case "steer": {
            if (typeof p.message !== "string")
              throw new RunFailure("invalid_request", "Invalid steer message");
            result = await service.steer(sessionId, identifier(p.id), p.message);
            break;
          }
          case "abort":
            result = service.abort(sessionId, identifier(p.id));
            break;
          case "resume": {
            service.getRecord(sessionId, identifier(p.id));
            if (typeof p.prompt !== "string" || !p.prompt)
              throw new RunFailure("invalid_request", "Invalid resume prompt");
            result = {
              kind: "refused",
              reason: service.resumeRefusal(sessionId, identifier(p.id)),
            };
            break;
          }
          default:
            throw new RunFailure("unsupported_method", "Unknown method");
        }
        emit({ ok: true, result });
      } catch (cause) {
        emit({
          ok: false,
          error:
            cause instanceof RunFailure
              ? { code: cause.code, message: cause.message }
              : { code: "internal_error", message: String(cause) },
        });
      }
    });
  };
}
export default function subagents(pi: ExtensionAPI): void {
  createSubagentsExtension(defaultConfig())(pi);
}

import { type Static, type TSchema, Type } from "typebox";
import { Value } from "typebox/value";
import { isJsonNumber } from "./object.js";
import {
  type ChildRecord,
  type Config,
  JSON_BUDGET_BYTES,
  MAX_TEXT_LENGTH,
  MAX_TIMEOUT_MS,
  RunFailure,
  VERIFIED_REFERENCE_CHANNELS,
} from "./service.js";
import type { RunError } from "./transport.js";

const object = <T extends Record<string, TSchema>>(properties: T) =>
  Type.Object(properties, { additionalProperties: false });
const ID_MAX_LENGTH = 256;
// The reference get_subagent_result accepts seconds up to setTimeout's ceiling
// (2,147,483.647); Pi derives its cap from the one-hour wait/deadline ceiling.
// The narrower bound is a published gap, not parity.
export const MAX_RESULT_TIMEOUT_SECONDS = MAX_TIMEOUT_MS / 1000;
const id = Type.String({ minLength: 1, maxLength: ID_MAX_LENGTH });
const text = Type.String({ minLength: 1, maxLength: MAX_TEXT_LENGTH });
const timeout = Type.Integer({ minimum: 0, maximum: MAX_TIMEOUT_MS });
const description = Type.String({ maxLength: 1024 });
const spawnOptions = {
  description: Type.Optional(description),
  foreground: Type.Optional(Type.Boolean()),
};
export const stepOverrideReasons = {
  model: "Per-spawn model selection is not verified on Pi 1.7.0",
  thinking: "Per-spawn thinking selection is not verified on Pi 1.7.0",
  maxTurns: "Transport cannot enforce a turn count",
  timeoutMs: "Per-spawn deadline override is not supported",
};
// Single inventory of advertised unsupported operations. validateSpawn and the
// facade enforce the subsets that can actually arrive as spawn options.
const unsupportedReasons = {
  ...stepOverrideReasons,
  resume: "Ephemeral Pi RPC child session cannot be restored",
  cwd: "Workspace is fixed by the trusted profile",
  tools: "Tool selection is fixed by the trusted profile",
  inheritContext: "Parent context inheritance is not supported",
  bypassQueue: "Direct calls reject at capacity",
  workspaceProvider: "Workspace is fixed by the trusted profile",
} as const;
// Options the facade rejects early, before spending the JSON budget on them.
export const facadeSpawnRejects = [
  "model",
  "thinkingLevel",
  "maxTurns",
  "inheritContext",
  "bypassQueue",
] as const;
const workflowScope = Type.Union([Type.Literal("project"), Type.Literal("user")]);
// Launches select exactly one source: a saved definition or one-off instructions. Saved
// definitions are validated from the definition store before any lease or dispatch;
// instruction sources go through the bounded planner first.
const savedSource = object({
  kind: Type.Literal("saved"),
  name: id,
  inputs: Type.Record(Type.String(), Type.Unknown()),
});
// One-off launches declare no input schema; inputs are accepted as a bounded JSON object.
const oneOffSource = object({
  kind: Type.Literal("oneOff"),
  instructions: text,
  inputs: Type.Record(Type.String(), Type.Unknown()),
});
const launchSource = Type.Union([savedSource, oneOffSource]);
// Run settings resolve between profile defaults and step settings; same shape as step settings.
const runSettings = object({
  cwd: Type.Optional(Type.String({ minLength: 1 })),
  tools: Type.Optional(
    object({
      allow: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 256 }))),
      deny: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 256 }))),
    }),
  ),
});
const workflowAction = <A extends string, P extends TSchema>(action: A, params: P) =>
  object({ version: Type.Literal(1), action: Type.Literal(action), params });
export const workflowParams = Type.Union([
  workflowAction(
    "launch",
    object({ scope: workflowScope, source: launchSource, settings: Type.Optional(runSettings) }),
  ),
  workflowAction("status", object({ id })),
  workflowAction(
    "results",
    object({
      id,
      stepId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
      attemptId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
      cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })),
    }),
  ),
  workflowAction("stop", object({ id })),
  workflowAction("continue", object({ id })),
]);
export type WorkflowRequest = Static<typeof workflowParams>;
// Human-only recovery decision for an uncertain attempt. The model-facing tool schema
// deliberately excludes recover: models cannot attest results or authorize retries.
export const workflowCommandParams = Type.Union([
  workflowParams,
  workflowAction(
    "recover",
    object({
      id,
      stepId: Type.String({ minLength: 1, maxLength: 256 }),
      attemptId: Type.String({ minLength: 1, maxLength: 256 }),
      decision: Type.Union([
        Type.Literal("abandon"),
        Type.Literal("attest"),
        Type.Literal("retry"),
      ]),
      actor: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
      evidence: Type.Optional(Type.String({ minLength: 1, maxLength: 65536 })),
      result: Type.Optional(Type.String()),
      acknowledgeDuplicateEffects: Type.Optional(Type.Boolean()),
    }),
  ),
]);
export type WorkflowCommand = Static<typeof workflowCommandParams>;
export const emptyParams = object({});
export const methodParams = {
  ping: emptyParams,
  capabilities: emptyParams,
  spawn: object({
    profile: id,
    prompt: text,
    ...spawnOptions,
    model: Type.Optional(id),
    thinking: Type.Optional(
      Type.Union([
        Type.Literal("off"),
        Type.Literal("minimal"),
        Type.Literal("low"),
        Type.Literal("medium"),
        Type.Literal("high"),
        Type.Literal("xhigh"),
      ]),
    ),
    maxTurns: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
    timeoutMs: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_TIMEOUT_MS })),
  }),
  getRecord: object({ id }),
  listAgents: emptyParams,
  abort: object({ id }),
  steer: object({ id, message: text }),
  resume: object({ id, prompt: text }),
  wait: object({
    ids: Type.Optional(Type.Array(id, { maxItems: 64 })),
    timeoutMs: Type.Optional(timeout),
  }),
};
export const spawnToolParams = Type.Union([
  object({ profile: id, prompt: text, ...spawnOptions }),
  object({
    subagent_type: id,
    prompt: text,
    description,
    run_in_background: Type.Optional(Type.Boolean()),
  }),
]);
export const resultToolParams = Type.Union([
  object({ id, timeoutMs: Type.Optional(timeout) }),
  object({
    agent_id: id,
    wait: Type.Optional(Type.Boolean()),
    timeout: Type.Optional(
      Type.Number({ exclusiveMinimum: 0, maximum: MAX_RESULT_TIMEOUT_SECONDS }),
    ),
  }),
]);
export const steerToolParams = Type.Union([
  methodParams.steer,
  object({ agent_id: id, message: text }),
]);
export const requestEnvelope = object({
  version: Type.Integer(),
  requestId: id,
  method: id,
  params: Type.Record(Type.String(), Type.Unknown()),
});
export type Method = keyof typeof methodParams;
export type Params<M extends Method> = Static<(typeof methodParams)[M]>;
export type Request = {
  [M in Method]: { version: 1; requestId: string; method: M; params: Params<M> };
}[Method];
// Both resume paths refuse: an ephemeral Pi RPC child session cannot be restored.
export type ResumeResult = { kind: "refused"; reason: string };
export type MethodResults = {
  ping: { contractVersion: 1; implementation: string };
  capabilities: ReturnType<typeof capabilities>;
  spawn: { id: string; record: ChildRecord };
  getRecord: ChildRecord;
  listAgents: { records: ChildRecord[] };
  abort: { accepted: boolean; record: ChildRecord };
  steer: { accepted: boolean };
  resume: ResumeResult;
  wait: { timedOut: boolean; records: ChildRecord[] };
};
export type Reply =
  | {
      [M in Method]: {
        version: 1;
        requestId: string;
        method: M;
        ok: true;
        result: MethodResults[M];
      };
    }[Method]
  | { version: 1; requestId: string; method: string; ok: false; error: RunError };

export function capabilities(config: Pick<Config, "profiles">) {
  return {
    profiles: Object.fromEntries(
      Object.keys(config.profiles).map((name) => [
        name,
        {
          operations: profileOperations,
          overrides: ["description", "foreground"] as const,
          unsupported: unsupportedReasons,
          referenceEvents: VERIFIED_REFERENCE_CHANNELS,
        },
      ]),
    ),
  };
}

// Profiles support these methods over the direct bus; ping/capabilities are
// host-level and resume is refused, so they are not profile operations.
export const profileOperations = [
  "spawn",
  "getRecord",
  "listAgents",
  "abort",
  "steer",
  "wait",
] as const satisfies readonly Method[];

export function checked<S extends TSchema>(schema: S, value: unknown): Static<S> {
  if (!Value.Check(schema, value))
    throw new RunFailure("invalid_request", "Invalid request fields");
  return value;
}

export function validateJsonPayload<S extends TSchema>(schema: S, value: unknown): Static<S> {
  validateJSON(value);
  return checked(schema, value);
}

export type ResultToolCall = { id: string; timeoutMs: number | null };

// The reference-shaped branch maps agent_id/wait/timeout onto the same wait
// the native id/timeoutMs branch uses; null means wait until settlement.
export function parseToolResult(value: unknown): ResultToolCall {
  const params = validateJsonPayload(resultToolParams, value);
  if (!("agent_id" in params)) return { id: params.id, timeoutMs: params.timeoutMs ?? 0 };
  if (!params.wait) return { id: params.agent_id, timeoutMs: 0 };
  return {
    id: params.agent_id,
    timeoutMs: params.timeout === undefined ? null : Math.ceil(params.timeout * 1000),
  };
}

export function parseToolSteer(value: unknown) {
  const params = validateJsonPayload(steerToolParams, value);
  return "agent_id" in params ? { id: params.agent_id, message: params.message } : params;
}

export function rejectOptions(value: Record<string, unknown>, options: readonly string[]) {
  const unsupported = options.find((key) => Object.hasOwn(value, key));
  if (unsupported)
    throw new RunFailure("unsupported_capability", `Unsupported option: ${unsupported}`);
}

export function parseToolSpawn(value: unknown) {
  try {
    const params = validateJsonPayload(spawnToolParams, value);
    return "subagent_type" in params
      ? {
          profile: params.subagent_type,
          prompt: params.prompt,
          description: params.description,
          foreground: params.run_in_background !== true,
        }
      : params;
  } catch {
    // Preserve the explicit refusal for the old native tool overrides.
    validateSpawn(value);
    throw new RunFailure("invalid_request", "Invalid tool arguments");
  }
}

export function validateSpawn(value: unknown) {
  const params = checked(methodParams.spawn, value);
  rejectOptions(params, Object.keys(stepOverrideReasons));
  return params;
}

export function runError(cause: unknown): RunError {
  return cause instanceof RunFailure
    ? {
        code: cause.code,
        message: cause.message,
        ...(cause.details === undefined ? {} : { details: structuredClone(cause.details) }),
      }
    : { code: "internal_error", message: "Direct subagent operation failed" };
}

export function safeId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= ID_MAX_LENGTH;
}

// Inspect own data only: callers on the in-process bus can send values JSON cannot represent.
export function correlationField(value: unknown, key: "requestId" | "method"): string | undefined {
  const field: unknown =
    value && typeof value === "object"
      ? Object.getOwnPropertyDescriptor(value, key)?.value
      : undefined;
  return safeId(field) ? field : undefined;
}
export function validateJSON(value: unknown, maxDepth = 8) {
  let budget = JSON_BUDGET_BYTES;
  const visit = (item: unknown, depth: number): boolean => {
    if (--budget < 0) return false;
    if (typeof item === "string") {
      budget -= Buffer.byteLength(item);
      return budget >= 0;
    }
    if (typeof item === "number") return isJsonNumber(item);
    if (item === null || typeof item === "boolean") return true;
    if (!item || typeof item !== "object") return false;
    const array = Array.isArray(item);
    const proto = Object.getPrototypeOf(item);
    if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null)
      return false;
    // Depth counts container levels with the root at level 1, as the workflow contract pins.
    if (depth >= maxDepth) return false;
    const keys = Reflect.ownKeys(item);
    if (array && keys.length !== item.length + 1) return false;
    return keys.every((key, index) => {
      if (array && key === "length") return true;
      if (typeof key !== "string" || (array && key !== String(index))) return false;
      const field = Object.getOwnPropertyDescriptor(item, key);
      return (
        !!field?.enumerable &&
        "value" in field &&
        visit(key, depth + 1) &&
        visit(field.value, depth + 1)
      );
    });
  };
  if (!visit(value, 0) || Buffer.byteLength(JSON.stringify(value)) > JSON_BUDGET_BYTES)
    throw new RunFailure("invalid_request", "Expected a JSON payload of at most 512 KiB");
}

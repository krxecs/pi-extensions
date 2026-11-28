import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  type Outcome,
  type Profile,
  type RunError,
  type RunErrorCode,
  runChild,
} from "./transport.js";

export type ChildRecord = {
  id: string;
  profile: string;
  parentSessionId: string;
  status: "starting" | "running" | "completed" | "failed";
  createdAt: string;
  updatedAt: string;
  restoration: { eligible: false; reason: string };
  outcome?: Outcome;
};
export type ForegroundConfig = {
  profiles: Record<string, Profile>;
  childSlots?: number;
  timeoutMs?: number;
};
const error = (code: RunErrorCode, message: string): RunError => ({ code, message });
const defaultConfig = (): ForegroundConfig => ({
  profiles: { coding: { cwd: process.cwd() } },
  childSlots: 4,
  timeoutMs: 600_000,
});

/** Profiles are trusted host configuration, never supplied by the model. */
export function createSubagentsExtension(config: ForegroundConfig) {
  const childSlots = config.childSlots ?? 4;
  const timeoutMs = config.timeoutMs ?? 600_000;
  if (!Number.isSafeInteger(childSlots) || childSlots < 1 || childSlots > 64)
    throw new Error("Invalid child slot limit");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3_600_000)
    throw new Error("Invalid child deadline");
  return (pi: ExtensionAPI): void => {
    let active = 0;
    pi.registerTool({
      name: "subagent",
      label: "Subagent",
      description:
        "Run one foreground coding task using a trusted named profile. No directory, executable, tool or per-call model/turn overrides.",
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
          executable: Type.Optional(Type.String()),
          cliPath: Type.Optional(Type.String()),
          cwd: Type.Optional(Type.String()),
          tools: Type.Optional(Type.Unknown()),
        },
        { additionalProperties: false },
      ),
      async execute(_callId, params, signal, onUpdate, ctx) {
        const reply = (record?: ChildRecord, failure?: RunError) => ({
          content: [{ type: "text" as const, text: JSON.stringify(record ?? { error: failure }) }],
          details: record ?? { error: failure },
          ...(failure || record?.status === "failed" ? { isError: true } : {}),
        });
        if (params.foreground === false)
          return reply(
            undefined,
            error("unsupported_capability", "Background spawn is not supported"),
          );
        if (
          params.model !== undefined ||
          params.thinking !== undefined ||
          params.maxTurns !== undefined ||
          params.timeoutMs !== undefined ||
          params.executable !== undefined ||
          params.cliPath !== undefined ||
          params.cwd !== undefined ||
          params.tools !== undefined
        )
          return reply(
            undefined,
            error("unsupported_capability", "Per-spawn overrides are not supported"),
          );
        const profile = config.profiles[params.profile];
        if (!profile) return reply(undefined, error("invalid_request", "Unknown profile"));
        if (active >= childSlots)
          return reply(undefined, error("capacity_exceeded", "All child slots are occupied"));
        active++;
        const now = new Date().toISOString();
        const record: ChildRecord = {
          id: randomUUID(),
          profile: params.profile,
          parentSessionId: ctx.sessionManager.getSessionId(),
          status: "starting",
          createdAt: now,
          updatedAt: now,
          restoration: { eligible: false, reason: "Ephemeral RPC session cannot be restored" },
        };
        let sequence = 0;
        const update = (phase: string, text?: string) => {
          sequence++;
          pi.events.emit("multiagent:v1:run:update", {
            version: 1,
            id: record.id,
            parentSessionId: record.parentSessionId,
            transport: "pi-rpc",
            sequence,
            phase,
            ...(text ? { progress: text } : {}),
          });
          onUpdate?.({ content: [{ type: "text", text: text ?? phase }], details: record });
        };
        try {
          record.status = "running";
          update("starting");
          record.outcome = await runChild(
            profile,
            params.prompt,
            timeoutMs,
            signal ?? new AbortController().signal,
            (progress) => update(progress.phase, progress.text),
          );
          record.status = record.outcome.error ? "failed" : "completed";
        } catch (cause) {
          record.outcome = { kind: "uncertain", error: error("internal_error", String(cause)) };
          record.status = "failed";
        } finally {
          active--;
          record.updatedAt = new Date().toISOString();
          pi.events.emit("multiagent:v1:run:terminal", {
            version: 1,
            id: record.id,
            parentSessionId: record.parentSessionId,
            transport: "pi-rpc",
            sequence: ++sequence,
            phase: "terminal",
            status: record.status,
            ...(record.outcome?.result !== undefined ? { result: record.outcome.result } : {}),
            ...(record.outcome?.error ? { error: record.outcome.error } : {}),
            capabilities: { referenceEvents: [] },
          });
        }
        return reply(record);
      },
    });
  };
}

export default function subagents(pi: ExtensionAPI): void {
  createSubagentsExtension(defaultConfig())(pi);
}

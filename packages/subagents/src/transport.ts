import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ImageContent } from "@earendil-works/pi-ai";
import { isObjectLike } from "./object.js";

/**
 * The closed set of failure codes. The list exists once: `RunErrorCode` is
 * derived from it, and the restore boundary validates stored codes against it,
 * so the type and the runtime guard cannot drift apart.
 */
export const RUN_ERROR_CODES = [
  "invalid_request",
  "unsupported_version",
  "unsupported_method",
  "unsupported_capability",
  "unknown_run",
  "unauthorized",
  "invalid_state",
  "capacity_exceeded",
  "capacity_wait_expired",
  "deadline_exceeded",
  "ui_blocked",
  "startup_failed",
  "transport_lost",
  "lease_conflict",
  "human_decision_required",
  "result_invalid",
  "result_unavailable",
  "planner_failed",
  "consent_declined",
  "internal_error",
] as const;
export type RunErrorCode = (typeof RUN_ERROR_CODES)[number];
export type RunError = { code: RunErrorCode; message: string; details?: Record<string, unknown> };
export type Outcome = { kind: "observed" | "uncertain"; result?: string; error?: RunError };
export type RawPiRpc = {
  transport: "pi-rpc";
  data:
    | { type: "response"; command: "prompt" | "steer"; success: true }
    | { type: "message_update" | "message_end" | "agent_end" }
    | { type: "tool_execution_start" | "tool_execution_update" | "tool_execution_end" }
    | { type: "extension_ui_request"; method: "confirm" };
};
export type Progress = {
  phase:
    | "running"
    | "assistant"
    | "assistant_delta"
    | "tool_start"
    | "tool_update"
    | "tool_end"
    | "agent_end"
    | "steer_accepted"
    | "ui_confirmed";
  text?: string;
  raw: RawPiRpc;
};
const toolPhases = {
  tool_execution_start: "tool_start",
  tool_execution_update: "tool_update",
  tool_execution_end: "tool_end",
} as const;
export type Profile = {
  cwd: string;
  args?: readonly string[];
  env?: NodeJS.ProcessEnv;
  cliPath?: string;
  allowConfirm?: boolean;
  /** Literal text appended to the child's system prompt via a private temporary file. */
  appendSystemPrompt?: string;
};
export type ChildControl = {
  steer(message: string): Promise<boolean>;
  abort(): void;
};
export const defaultCliPath = join(
  dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent/rpc-entry"))),
  "cli.js",
);
const maxRecord = 1024 * 1024;
const directResultLimitBytes = 64 * 1024;
const maxProgress = 64;
const graceMs = 1000;
const rpcEvents = new Set([
  "agent_start",
  "agent_end",
  "agent_settled",
  "queue_update",
  "turn_start",
  "turn_end",
  "message_start",
  "message_update",
  "message_end",
  "tool_execution_start",
  "tool_execution_update",
  "tool_execution_end",
  "bash_execution_update",
  "auto_retry_start",
  "auto_retry_end",
  "compaction_start",
  "compaction_end",
  "summarization_retry_scheduled",
  "summarization_retry_attempt_start",
  "summarization_retry_finished",
  "extension_error",
]);

export async function runChild(
  profile: Profile,
  prompt: string,
  timeoutMs: number,
  signal: AbortSignal,
  onProgress: (progress: Progress) => void,
  onControl?: (control: ChildControl) => void,
  abortGraceMs = 30_000,
  maxResultBytes = directResultLimitBytes,
  images?: ImageContent[],
): Promise<Outcome> {
  // Pi echoes the submitted user blocks in RPC events; budget their validated bytes too.
  const imageBytes = images ? Buffer.byteLength(JSON.stringify(images)) : 0;
  const maxRecordBytes = Math.max(maxRecord, maxResultBytes + 64 * 1024) + imageBytes;
  let promptTempDir: string | undefined;
  const appendArgs: string[] = [];
  if (profile.appendSystemPrompt !== undefined && profile.appendSystemPrompt.length > 0) {
    try {
      promptTempDir = await mkdtemp(join(tmpdir(), "pixt-prompt-"));
      const promptFile = join(promptTempDir, "system-prompt.md");
      await writeFile(promptFile, profile.appendSystemPrompt, { encoding: "utf8", mode: 0o600 });
      appendArgs.push("--append-system-prompt", promptFile);
    } catch (error) {
      if (promptTempDir) await rm(promptTempDir, { recursive: true, force: true }).catch(() => {});
      return { kind: "observed", error: { code: "startup_failed", message: String(error) } };
    }
  }
  const cleanupPromptTemp = async () => {
    if (!promptTempDir) return;
    const dir = promptTempDir;
    promptTempDir = undefined;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  };
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(
      process.execPath,
      [
        profile.cliPath ?? defaultCliPath,
        "--mode",
        "rpc",
        "--no-session",
        "--no-extensions",
        "--no-mcp",
        "--no-skills",
        "--no-prompt-templates",
        "--no-themes",
        "--no-context-files",
        ...appendArgs,
        ...(profile.args ?? []),
      ],
      {
        cwd: resolve(profile.cwd),
        env: profile.env ?? process.env,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
  } catch (error) {
    await cleanupPromptTemp();
    return { kind: "observed", error: { code: "startup_failed", message: String(error) } };
  }
  let dispatched = false;
  let terminal = false;
  let response: "state" | "prompt" | undefined;
  const steering = new Map<string, (accepted: boolean) => void>();
  let aborting = false;
  const abortCommands = new Map<string, "clear_queue" | "abort">();
  let abortTimer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  let handled = false;
  let assistant: Record<string, unknown> | undefined;
  let toolError: string | undefined;
  let text = "";
  let resultTooLarge = false;
  let count = 0;
  let buffer = Buffer.alloc(0);
  let failure: RunError | undefined;
  let closing = false;
  let closed = false;
  let exited = false;
  let exitDrain: ReturnType<typeof setTimeout> | undefined;
  const childExit = new Promise<void>((resolve) => child.once("exit", resolve));
  const childClosed = new Promise<void>((resolve) =>
    child.once("close", () => {
      closed = true;
      if (exitDrain) clearTimeout(exitDrain);
      resolve();
    }),
  );
  let done!: () => void;
  const completion = new Promise<void>((resolve) => {
    done = resolve;
  });
  const fail = (code: RunErrorCode, message: string) => {
    if (!terminal) {
      failure = { code, message: message.slice(0, 512) };
      terminal = true;
      done();
    }
  };
  const finishAfterSettlement = () => {
    if (settled && !response && !closing) {
      closing = true;
      child.stdin.end();
    }
  };
  const progress = (phase: Progress["phase"], data: RawPiRpc["data"], value?: string) => {
    if (count++ < maxProgress) {
      try {
        const text = value?.slice(0, 2048).replace(/[\uD800-\uDBFF]$/u, "");
        onProgress({ phase, ...(text ? { text } : {}), raw: { transport: "pi-rpc", data } });
      } catch {
        // An observer cannot crash the stdout reader or orphan its child.
      }
    }
  };
  const processRecord = (record: unknown) => {
    if (!isObjectLike(record) || typeof record.type !== "string") {
      fail("transport_lost", "Invalid RPC envelope");
      return;
    }
    if (record.type === "extension_ui_request") {
      if (typeof record.id !== "string" || typeof record.method !== "string") {
        fail("transport_lost", "Invalid UI request");
        return;
      }
      if (
        ["notify", "setStatus", "setWidget", "setTitle", "set_editor_text"].includes(record.method)
      )
        return;
      if (record.method === "confirm" && profile.allowConfirm === true) {
        send({ type: "extension_ui_response", id: record.id, confirmed: true });
        progress("ui_confirmed", { type: "extension_ui_request", method: "confirm" });
        return;
      }
      send({ type: "extension_ui_response", id: record.id, cancelled: true });
      fail("ui_blocked", `Unattended ${record.method} request refused`);
      return;
    }
    if (record.type === "response") {
      if (typeof record.id === "string" && steering.has(record.id)) {
        const resolveSteer = steering.get(record.id);
        steering.delete(record.id);
        resolveSteer?.(record.command === "steer" && record.success === true);
        if (record.command === "steer" && record.success === true) {
          progress("steer_accepted", { type: "response", command: "steer", success: true });
        }
        return;
      }
      if (typeof record.id === "string" && abortCommands.has(record.id)) {
        const expectedCommand = abortCommands.get(record.id);
        abortCommands.delete(record.id);
        if (record.command !== expectedCommand || typeof record.success !== "boolean") {
          fail("transport_lost", "Unmatched abort RPC response");
          return;
        }
        if (expectedCommand === "abort") child.stdin.end();
        return;
      }
      const expected =
        response === "state" ? "get_state" : response === "prompt" ? "prompt" : undefined;
      if (
        !expected ||
        record.id !== requestId ||
        record.command !== expected ||
        typeof record.success !== "boolean"
      ) {
        fail("transport_lost", "Unmatched RPC response");
        return;
      }
      response = undefined;
      if (!record.success) {
        if (expected === "prompt") dispatched = false; // Conclusive rejection, not a dispatched run.
        fail(
          "invalid_request",
          typeof record.error === "string" ? record.error : "RPC command rejected",
        );
        return;
      }
      if (expected === "get_state") {
        if (!isObjectLike(record.data)) {
          fail("transport_lost", "Invalid state response");
          return;
        }
        if (!aborting) issue("prompt", { message: prompt, ...(images?.length ? { images } : {}) });
      } else {
        if (!isObjectLike(record.data) || typeof record.data.disposition !== "string") {
          fail("transport_lost", "Invalid prompt disposition");
          return;
        }
        if (record.data.disposition === "handled") {
          handled = true;
          // Drain any final evidence before classifying a handled command.
          if (settled) finishAfterSettlement();
          else {
            closing = true;
            child.stdin.end();
          }
          return;
        }
        if (record.data.disposition !== "started") {
          fail("transport_lost", "Unknown prompt disposition");
          return;
        }
        progress("running", { type: "response", command: "prompt", success: true });
        finishAfterSettlement();
      }
      return;
    }
    if (record.type === "message_update") {
      const delta = record.assistantMessageEvent;
      if (isObjectLike(delta) && delta.type === "text_delta" && typeof delta.delta === "string")
        progress("assistant_delta", { type: "message_update" }, delta.delta);
    } else if (Object.hasOwn(toolPhases, record.type)) {
      const type = record.type as keyof typeof toolPhases;
      progress(
        toolPhases[type],
        { type },
        typeof record.toolName === "string" ? record.toolName : undefined,
      );
    } else if (record.type === "message_end") {
      if (!isObjectLike(record.message) || typeof record.message.role !== "string") {
        fail("transport_lost", "Invalid message event");
        return;
      }
      const message = record.message;
      if (message.role === "assistant") {
        assistant = message;
        text = Array.isArray(message.content)
          ? message.content
              .filter(
                (part) =>
                  isObjectLike(part) && part.type === "text" && typeof part.text === "string",
              )
              .map((part) => (part as { text: string }).text)
              .join("")
          : "";
        resultTooLarge = Buffer.byteLength(JSON.stringify(text), "utf8") > maxResultBytes;
        progress("assistant", { type: "message_end" }, text);
      } else if (message.role === "toolResult" && message.isError === true) {
        toolError = "Final tool failed";
      }
    } else if (record.type === "agent_settled") {
      settled = true;
      finishAfterSettlement();
    } else if (record.type === "agent_end") {
      progress("agent_end", { type: "agent_end" });
    } else if (!rpcEvents.has(record.type)) {
      fail("transport_lost", "Unknown RPC event");
    }
  };
  let requestId = "";
  const send = (record: Record<string, unknown>) => {
    try {
      if (child.stdin.destroyed || !child.stdin.write(`${JSON.stringify(record)}\n`)) {
        if (child.stdin.destroyed) fail("transport_lost", "RPC stdin closed");
        // Node buffers bounded commands until drain; stdout continues to be consumed.
      }
    } catch {
      fail("transport_lost", "RPC stdin failed");
    }
  };
  const issue = (command: "get_state" | "prompt", data: Record<string, unknown> = {}) => {
    requestId = randomUUID();
    response = command === "get_state" ? "state" : "prompt";
    if (command === "prompt") dispatched = true; // A write attempt may have reached Pi.
    send({ id: requestId, type: command, ...data });
  };
  child.stdout.on("data", (chunk: Buffer) => {
    let offset = 0;
    while (offset < chunk.length && !terminal) {
      const newline = chunk.indexOf(10, offset);
      const end = newline < 0 ? chunk.length : newline;
      const segment = chunk.subarray(offset, end);
      if (buffer.length + segment.length > maxRecordBytes) {
        fail("transport_lost", "RPC record too large");
        break;
      }
      if (newline < 0) {
        buffer = buffer.length ? Buffer.concat([buffer, segment]) : Buffer.from(segment);
        break;
      }
      const bytes = buffer.length ? Buffer.concat([buffer, segment]) : segment;
      buffer = Buffer.alloc(0);
      try {
        const line = new TextDecoder("utf-8", { fatal: true }).decode(
          bytes.subarray(0, bytes.at(-1) === 13 ? -1 : undefined),
        );
        processRecord(JSON.parse(line));
      } catch {
        fail("transport_lost", "Malformed RPC JSONL");
      }
      offset = newline + 1;
    }
  });
  child.stdout.on("end", () => {
    if (!terminal && (buffer.length || response || (!settled && !handled)))
      fail("transport_lost", buffer.length ? "Truncated RPC JSONL" : "RPC stdout ended");
  });
  child.stdout.on("error", () => fail("transport_lost", "RPC stdout failed"));
  child.stdin.on("error", () => fail("transport_lost", "RPC stdin failed"));
  child.stderr.on("data", () => {}); // Drain stderr; never parse it as protocol.
  child.on("error", (error) => fail("startup_failed", String(error)));
  child.on("exit", (code, signal) => {
    exited = true;
    if (!aborting && (code !== 0 || signal)) {
      fail("transport_lost", "RPC child exited abnormally");
      return;
    }
    // The direct child has exited, but descendants may keep its pipes open.
    exitDrain = setTimeout(() => {
      if (closed || terminal) return;
      if (aborting) {
        terminal = true;
        done();
        return;
      }
      if (response || buffer.length || (!settled && !handled))
        fail("transport_lost", "RPC child exited before complete settlement");
      else if (handled && !settled)
        fail("result_unavailable", "Prompt was handled without an observable final assistant");
      else {
        terminal = true;
        done();
      }
    }, graceMs);
  });
  child.on("close", () => {
    if (terminal) return;
    if (aborting) {
      terminal = true;
      done();
      return;
    }
    if (response || buffer.length || (!settled && !handled))
      fail("transport_lost", "RPC child exited before complete settlement");
    else if (handled && !settled)
      fail("result_unavailable", "Prompt was handled without an observable final assistant");
    else {
      terminal = true;
      done();
    }
  });
  const deadline = setTimeout(
    () => fail("deadline_exceeded", "Child deadline exceeded"),
    timeoutMs,
  );
  const abort = () => {
    if (terminal || aborting) return;
    aborting = true;
    failure = {
      code: "invalid_state",
      message: "Child cancellation requested; effects may have occurred",
    };
    for (const command of ["clear_queue", "abort"] as const) {
      const id = randomUUID();
      abortCommands.set(id, command);
      send({ id, type: command });
    }
    abortTimer = setTimeout(
      () => fail("invalid_state", "Child cancellation grace expired"),
      abortGraceMs,
    );
    // Closing stdin gives Pi a chance to shut down without waiting for a hung abort reply.
    setTimeout(() => {
      if (!child.stdin.destroyed) child.stdin.end();
    }, 100).unref();
  };
  onControl?.({
    steer: (message) => {
      if (terminal || aborting || !dispatched || settled) return Promise.resolve(false);
      const id = randomUUID();
      return new Promise<boolean>((resolveSteer) => {
        steering.set(id, resolveSteer);
        send({ id, type: "steer", message });
      });
    },
    abort,
  });
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  else issue("get_state");
  await completion;
  clearTimeout(deadline);
  if (abortTimer) clearTimeout(abortTimer);
  signal.removeEventListener("abort", abort);
  for (const resolveSteer of steering.values()) resolveSteer(false);
  steering.clear();
  let outcome: Outcome = failure
    ? { kind: dispatched ? "uncertain" : "observed", error: failure }
    : !settled || !assistant
      ? {
          kind: "uncertain",
          error: { code: "result_unavailable", message: "No final assistant at settlement" },
        }
      : assistant.stopReason !== "stop" || assistant.errorMessage || toolError || resultTooLarge
        ? {
            kind: "observed",
            error: {
              code: "result_invalid",
              message: String(
                assistant.errorMessage ||
                  toolError ||
                  (resultTooLarge ? "Serialized assistant result exceeds byte limit" : undefined) ||
                  assistant.stopReason ||
                  "Final assistant failed",
              ).slice(0, 512),
            },
          }
        : { kind: "observed", result: text };
  if (!closed) {
    child.stdin.end();
    if (!exited) {
      const awaitExit = async () => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const didExit = await Promise.race([
          Promise.race([childExit, childClosed]).then(() => true),
          new Promise<false>((resolve) => {
            timer = setTimeout(() => resolve(false), graceMs);
          }),
        ]);
        if (timer) clearTimeout(timer);
        return didExit;
      };
      if (!(await awaitExit())) {
        child.kill("SIGKILL");
        if (!(await awaitExit()) && (!outcome.error || aborting)) {
          outcome = {
            kind: dispatched ? "uncertain" : "observed",
            error: { code: "transport_lost", message: "RPC child cleanup incomplete" },
          };
        }
      }
    }
    if (exitDrain) clearTimeout(exitDrain);
    child.stdout.destroy();
    child.stderr.destroy();
    child.stdin.destroy();
  }
  await cleanupPromptTemp();
  return outcome;
}

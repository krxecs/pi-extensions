import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type RunError = { code: string; message: string };
export type Outcome = { kind: "observed" | "uncertain"; result?: string; error?: RunError };
export type Progress = { phase: string; text?: string };
export type Profile = {
  cwd: string;
  args?: readonly string[];
  env?: NodeJS.ProcessEnv;
  cliPath?: string;
};
const cliPath = join(
  dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent/rpc-entry"))),
  "cli.js",
);
const maxRecord = 1024 * 1024;
const maxProgress = 64;
const graceMs = 1000;
const rpcEvents = new Set([
  "agent_start",
  "agent_end",
  "agent_settled",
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
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export async function runChild(
  profile: Profile,
  prompt: string,
  timeoutMs: number,
  signal: AbortSignal,
  onProgress: (progress: Progress) => void,
): Promise<Outcome> {
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(
      process.execPath,
      [
        profile.cliPath ?? cliPath,
        "--mode",
        "rpc",
        "--no-session",
        "--no-extensions",
        "--no-mcp",
        "--no-skills",
        "--no-prompt-templates",
        "--no-themes",
        "--no-context-files",
        ...(profile.args ?? []),
      ],
      {
        cwd: resolve(profile.cwd),
        env: profile.env ?? process.env,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
  } catch (error) {
    return { kind: "observed", error: { code: "startup_failed", message: String(error) } };
  }
  let dispatched = false;
  let terminal = false;
  let response: "state" | "prompt" | undefined;
  let settled = false;
  let assistant: Record<string, unknown> | undefined;
  let toolError: string | undefined;
  let text = "";
  let count = 0;
  let buffer = Buffer.alloc(0);
  let failure: RunError | undefined;
  let closing = false;
  let closed = false;
  let exited = false;
  const reaped = new Promise<void>((resolve) =>
    child.once("close", () => {
      closed = true;
      resolve();
    }),
  );
  let done!: () => void;
  const completion = new Promise<void>((resolve) => {
    done = resolve;
  });
  const fail = (code: string, message: string) => {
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
  const progress = (phase: string, value?: string) => {
    if (count++ < maxProgress) {
      try {
        onProgress({ phase, ...(value ? { text: value.slice(0, 2048) } : {}) });
      } catch {
        // An observer cannot crash the stdout reader or orphan its child.
      }
    }
  };
  const processRecord = (record: unknown) => {
    if (!object(record) || typeof record.type !== "string") {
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
      send({ type: "extension_ui_response", id: record.id, cancelled: true });
      fail("ui_blocked", `Unattended ${record.method} request refused`);
      return;
    }
    if (record.type === "response") {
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
        if (!object(record.data)) {
          fail("transport_lost", "Invalid state response");
          return;
        }
        issue("prompt", { message: prompt });
      } else {
        if (!object(record.data) || record.data.disposition !== "started") {
          if (object(record.data) && record.data.disposition === "handled") dispatched = false;
          fail("invalid_request", "Prompt was not started");
          return;
        }
        progress("running");
        finishAfterSettlement();
      }
      return;
    }
    if (record.type === "message_end") {
      if (!object(record.message) || typeof record.message.role !== "string") {
        fail("transport_lost", "Invalid message event");
        return;
      }
      const message = record.message;
      if (message.role === "assistant") {
        assistant = message;
        text = Array.isArray(message.content)
          ? message.content
              .filter(
                (part) => object(part) && part.type === "text" && typeof part.text === "string",
              )
              .map((part) => (part as { text: string }).text)
              .join("")
              .slice(0, maxRecord)
          : "";
        progress("assistant", text);
      } else if (message.role === "toolResult") {
        toolError = message.isError === true ? "Final tool failed" : undefined;
      }
    } else if (record.type === "agent_settled") {
      settled = true;
      finishAfterSettlement();
    } else if (record.type === "agent_end") {
      progress("agent_end");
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
    if (terminal) return;
    buffer = Buffer.concat([buffer, chunk]);
    if (buffer.length > maxRecord && !buffer.includes(10)) {
      fail("transport_lost", "RPC record too large");
      return;
    }
    let newline = buffer.indexOf(10);
    while (newline >= 0 && !terminal) {
      const bytes = buffer.subarray(0, newline);
      buffer = buffer.subarray(newline + 1);
      if (bytes.length > maxRecord) {
        fail("transport_lost", "RPC record too large");
        break;
      }
      try {
        const line = new TextDecoder("utf-8", { fatal: true }).decode(
          bytes.subarray(0, bytes.at(-1) === 13 ? -1 : undefined),
        );
        processRecord(JSON.parse(line));
      } catch {
        fail("transport_lost", "Malformed RPC JSONL");
      }
      newline = buffer.indexOf(10);
    }
  });
  child.stdout.on("end", () => {
    if (!terminal && (buffer.length || !settled || response))
      fail("transport_lost", buffer.length ? "Truncated RPC JSONL" : "RPC stdout ended");
  });
  child.stdout.on("error", () => fail("transport_lost", "RPC stdout failed"));
  child.stdin.on("error", () => fail("transport_lost", "RPC stdin failed"));
  child.stderr.on("data", () => {}); // Drain stderr; never parse it as protocol.
  child.on("error", (error) => fail("startup_failed", String(error)));
  child.on("exit", () => {
    exited = true;
  });
  child.on("close", () => {
    if (terminal) return;
    if (!settled || response || buffer.length)
      fail("transport_lost", "RPC child exited before complete settlement");
    else {
      terminal = true;
      done();
    }
  });
  const deadline = setTimeout(
    () => fail("deadline_exceeded", "Child deadline exceeded"),
    timeoutMs,
  );
  const abort = () => fail("deadline_exceeded", "Child cancelled");
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  else issue("get_state");
  await completion;
  clearTimeout(deadline);
  signal.removeEventListener("abort", abort);
  const outcome: Outcome = failure
    ? { kind: dispatched ? "uncertain" : "observed", error: failure }
    : !settled || !assistant
      ? {
          kind: "uncertain",
          error: { code: "result_unavailable", message: "No final assistant at settlement" },
        }
      : assistant.stopReason !== "stop" || assistant.errorMessage || toolError
        ? {
            kind: "observed",
            error: {
              code: "result_invalid",
              message: String(
                assistant.errorMessage ||
                  toolError ||
                  assistant.stopReason ||
                  "Final assistant failed",
              ).slice(0, 512),
            },
          }
        : { kind: "observed", result: text };
  if (!closed) {
    child.stdin.end();
    const term = setTimeout(() => {
      if (!exited) child.kill("SIGKILL");
    }, graceMs);
    try {
      await reaped;
    } finally {
      clearTimeout(term);
    }
  }
  return outcome;
}

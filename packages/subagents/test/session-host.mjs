// Cross-process test host: runs one subagents action in a real Pi host, with optional
// interception around durable boundaries for fault-injection tests (background.test.mjs).
//
// Usage: node session-host.mjs <mode> <cwd> <sessionDir> <agentDir> <sessionFile> <runId>
// agentDir becomes PI_CODING_AGENT_DIR for the child profile. runId identifies the run
// for inspect/continue/read modes. sessionFile is opened by SessionManager only in
// restore mode; every other mode creates a fresh session and ignores it.
//
// Modes:
//   spawn                       launch a background subagent, wait until its child record
//                               is running, print {id, status, sessionId, sessionFile}
//   isolate                     read runId via get_subagent_result, print
//                               {sessionId, details, resume, referenceEvents}
//   restore                     isolate, plus send a multiagent resume request and report
//                               the reply
//   workflow-spawn              launch the "crash-window" saved definition, print
//                               {id, sessionFile}, stay alive
//   workflow-spawn-intent       workflow-spawn plus child-process interception: blocks at
//                               the dispatch boundary after writing <cwd>/intent-ready
//   workflow-spawn-observation  workflow-spawn plus fs.rename interception: blocks before
//                               an observed result is durably journaled, after writing
//                               <cwd>/observation-ready
//   workflow-continue           continue runId with spawn intercepted like intent mode; in
//                               the crash flow it never prints (the parent polls instead)
//   workflow-inspect            run status+stop for runId, print {status, stop}
//
// Crash protocol: the parent spawns this detached, polls the signal file (intent-ready
// carries the journal filename; observation-ready carries the observation JSON), then
// SIGKILLs the detached process group. Blocked modes never print, so the parent must not
// await their first stdout line.
import childProcess from "node:child_process";
import { readdirSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { savedDefinition, writeSavedDefinition } from "./saved-definitions.mjs";

const [mode, cwd, sessionDir, agentDir, sessionFile, runId] = process.argv.slice(2);
const workflowSpawn = mode.startsWith("workflow-spawn");
const workflowContinue = mode === "workflow-continue";
const workflowRoot = path.join(cwd, ".pixt", "workflows");
if (mode === "workflow-spawn-intent" || workflowContinue) {
  const spawn = childProcess.spawn;
  childProcess.spawn = (command, args, options) => {
    if (args?.includes("rpc")) {
      const journal = readdirSync(workflowRoot).find((file) => file.endsWith(".json"));
      writeFileSync(path.join(cwd, "intent-ready"), journal);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    }
    return spawn(command, args, options);
  };
} else if (mode === "workflow-spawn-observation") {
  const rename = fs.rename;
  fs.rename = async (from, to) => {
    if (path.dirname(to) === workflowRoot && to.endsWith(".json")) {
      const journal = JSON.parse(await fs.readFile(from, "utf8"));
      // Journals carry unified per-step attempts; legacy single-attempt journals normalize
      // to the same lookup.
      const attempts = journal.attempts ?? [journal.attempt];
      const observation = attempts.at(-1)?.observation;
      if (observation?.kind === "observed") {
        await fs.writeFile(path.join(cwd, "observation-ready"), JSON.stringify(observation));
        return new Promise(() => {});
      }
    }
    return rename(from, to);
  };
}
syncBuiltinESMExports();
const { createSubagentsExtension } = await import("../dist/index.mjs");
const tools = new Map();
const handlers = new Map();
const events = new Map();
const emitted = [];
const manager =
  mode === "spawn" ||
  mode === "isolate" ||
  workflowSpawn ||
  workflowContinue ||
  mode === "workflow-inspect"
    ? SessionManager.create(cwd, sessionDir)
    : SessionManager.open(sessionFile);
manager.appendMessage({
  role: "user",
  content: "separate process fixture",
  timestamp: Date.now(),
});
const profile = {
  cwd,
  env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
  args: ["--provider", "smoke", "--model", "smoke-model"],
};
createSubagentsExtension({ profiles: { coding: profile }, abortGraceMs: 300 })({
  registerTool(tool) {
    tools.set(tool.name, tool);
  },
  on(name, handler) {
    handlers.set(name, handler);
  },
  events: {
    on(name, handler) {
      events.set(name, handler);
    },
    emit(name, value) {
      emitted.push({ name, value });
      events.get(name)?.(value);
    },
  },
});
const ctx = { cwd, isProjectTrusted: () => true, sessionManager: manager };
await handlers.get("session_start")({}, ctx);
if (workflowSpawn) {
  await writeSavedDefinition(
    cwd,
    savedDefinition({ name: "crash-window", stepId: "crash-window" }),
  );
  const result = await tools.get("workflow").execute(
    "workflow-spawn",
    {
      version: 1,
      action: "launch",
      params: {
        scope: "project",
        source: { kind: "saved", name: "crash-window", inputs: {} },
      },
    },
    new AbortController().signal,
    undefined,
    ctx,
  );
  console.log(
    JSON.stringify({ id: result.details.result.id, sessionFile: manager.getSessionFile() }),
  );
  setInterval(() => {}, 60_000);
} else if (workflowContinue) {
  // Continue an existing run; the spawn interception parks the controller at the
  // dispatch boundary so the parent can SIGKILL mid-dispatch.
  const result = await tools
    .get("workflow")
    .execute(
      "workflow-continue",
      { version: 1, action: "continue", params: { id: runId } },
      new AbortController().signal,
      undefined,
      ctx,
    );
  console.log(JSON.stringify({ details: result.details, sessionFile: manager.getSessionFile() }));
  setInterval(() => {}, 60_000);
} else if (mode === "workflow-inspect") {
  const result = await tools
    .get("workflow")
    .execute(
      "workflow-inspect",
      { version: 1, action: "status", params: { id: runId } },
      new AbortController().signal,
      undefined,
      ctx,
    );
  const stopped = await tools
    .get("workflow")
    .execute(
      "workflow-stop",
      { version: 1, action: "stop", params: { id: runId } },
      new AbortController().signal,
      undefined,
      ctx,
    );
  console.log(JSON.stringify({ status: result.details.result, stop: stopped.details }));
} else if (mode === "spawn") {
  const started = await tools
    .get("subagent")
    .execute(
      "spawn",
      { profile: "coding", prompt: "Reply BACKGROUND_OK", foreground: false },
      new AbortController().signal,
      undefined,
      ctx,
    );
  const id = started.details.id;
  let status;
  for (let i = 0; i < 200; i++) {
    const active = manager
      .getEntries()
      .findLast(
        (entry) =>
          entry.type === "custom" &&
          entry.customType === "pixt-subagents:child-record:v1" &&
          entry.data?.id === id,
      );
    status = active?.data.status;
    if (status === "running") break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  if (status !== "running") throw new Error(`Active record was not persisted: ${status}`);
  console.log(
    JSON.stringify({
      id,
      status,
      sessionId: manager.getSessionId(),
      sessionFile: manager.getSessionFile(),
    }),
  );
  setInterval(() => {}, 60_000);
} else {
  const result = await tools
    .get("get_subagent_result")
    .execute("read", { id: runId, timeoutMs: 0 }, new AbortController().signal, undefined, ctx);
  let resume;
  if (mode === "restore") {
    const requestId = crypto.randomUUID();
    await events.get("multiagent:v1:request")({
      version: 1,
      requestId,
      method: "resume",
      params: { id: runId, prompt: "never replay" },
    });
    resume = emitted.find(
      (event) => event.name === "multiagent:v1:reply" && event.value.requestId === requestId,
    )?.value?.result;
  }
  console.log(
    JSON.stringify({
      sessionId: manager.getSessionId(),
      details: result.details,
      resume,
      referenceEvents: emitted.filter((event) => event.name.startsWith("subagents:")),
    }),
  );
}

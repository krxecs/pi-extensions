import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createSubagentsExtension } from "../dist/index.mjs";

const [mode, cwd, sessionDir, agentDir, sessionFile, runId] = process.argv.slice(2);
const tools = new Map();
const handlers = new Map();
const events = new Map();
const emitted = [];
const manager =
  mode === "spawn" || mode === "isolate" || mode === "workflow-spawn" || mode === "workflow-inspect"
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
if (mode === "workflow-spawn") {
  const result = await tools.get("workflow").execute(
    "workflow-spawn",
    {
      version: 1,
      action: "launch",
      params: {
        scope: "project",
        plan: {
          version: 1,
          scope: "project",
          inputs: {},
          steps: [
            { id: "crash-window", prompt: "Reply BACKGROUND_OK", profile: "coding", dependsOn: [] },
          ],
        },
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
  console.log(JSON.stringify({ status: result.details.result }));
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

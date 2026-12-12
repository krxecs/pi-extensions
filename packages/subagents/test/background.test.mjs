import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, test } from "vitest";
import { createSubagentsExtension } from "../dist/index.mjs";
import { removeDirectory } from "./cleanup.mjs";
import { expectPiDifferential } from "./differential.mjs";
import { savedDefinition, writeSavedDefinition } from "./saved-definitions.mjs";
import { writeSmokeProvider } from "./smoke-provider.mjs";

// Mirrors the launch resolution: the harness profile configures no explicit CLI, so a launch
// freezes the default RPC entry CLI. Seeded journals carry the same resolved absolute path,
// because takeover dispatches with the frozen value verbatim.
const defaultCliPath = path.join(
  path.dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent/rpc-entry"))),
  "cli.js",
);

async function fixture(delayMs = 0) {
  const directory = await mkdtemp(path.join(tmpdir(), "background-"));
  const agentDir = path.join(directory, "agent");
  await mkdir(agentDir);
  let requests = 0;
  const server = createServer((_req, res) => {
    requests++;
    res.writeHead(200, { "content-type": "text/event-stream" });
    setTimeout(
      () =>
        res.end(
          `data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "smoke-model", choices: [{ index: 0, delta: { role: "assistant", content: "BACKGROUND_OK" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        ),
      delayMs,
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  await writeSmokeProvider(agentDir, server.address().port);
  return {
    directory,
    agentDir,
    requests: () => requests,
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      await removeDirectory(directory);
    },
  };
}
function host(profile, config = {}, persistedEntries = [], trusted = true) {
  const entries = () =>
    Array.isArray(persistedEntries) ? persistedEntries : persistedEntries.getEntries();
  const append = (customType, data) => {
    if (Array.isArray(persistedEntries)) {
      persistedEntries.push({ type: "custom", customType, data });
      return String(persistedEntries.length);
    }
    return persistedEntries.appendCustomEntry(customType, data);
  };
  const tools = new Map();
  const commands = new Map();
  const events = [];
  const handlers = new Map();
  createSubagentsExtension({ profiles: { coding: profile }, abortGraceMs: 300, ...config })({
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
    registerCommand(name, command) {
      commands.set(name, command);
    },
    on(name, handler) {
      handlers.set(name, handler);
    },
    events: {
      on(name, handler) {
        handlers.set(name, handler);
      },
      emit(name, value) {
        events.push({ name, value });
      },
    },
  });
  const ctx = { sessionManager: { getSessionId: () => "parent-1" } };
  return {
    async command(name, text) {
      let notification;
      await commands.get(name).handler(text, {
        ...ctx,
        cwd: profile.cwd,
        isProjectTrusted: () => trusted,
        ui: {
          notify: (message) => {
            notification = JSON.parse(message);
          },
        },
      });
      return notification;
    },
    events,
    persistedEntries,
    async start(sessionId = "parent-1") {
      await handlers.get("session_start")(
        {},
        {
          cwd: profile.cwd,
          isProjectTrusted: () => true,
          sessionManager: {
            getSessionId: () => sessionId,
            getEntries: entries,
            appendCustomEntry: append,
          },
        },
      );
    },
    async call(name, params, sessionId = "parent-1") {
      return tools.get(name).execute("call", params, new AbortController().signal, undefined, {
        cwd: profile.cwd,
        isProjectTrusted: () => trusted,
        sessionManager: {
          getSessionId: () => sessionId,
          getEntries: entries,
          appendCustomEntry: append,
        },
      });
    },
    async bus(method, params = {}, parent = ctx.sessionManager.getSessionId()) {
      const manager = {
        getSessionId: () => parent,
        getEntries: entries,
        appendCustomEntry: append,
      };
      await handlers.get("session_start")({}, { sessionManager: manager });
      const requestId = crypto.randomUUID();
      await handlers.get("multiagent:v1:request")({ version: 1, requestId, method, params });
      return events.findLast(
        (event) => event.name === "multiagent:v1:reply" && event.value.requestId === requestId,
      ).value;
    },
    async request(input, parent = "parent-1") {
      await handlers.get("session_start")(
        {},
        {
          sessionManager: {
            getSessionId: () => parent,
            getEntries: entries,
            appendCustomEntry: append,
          },
        },
      );
      await handlers.get("multiagent:v1:request")(input);
      return events.filter(
        (e) => e.name === "multiagent:v1:reply" && e.value.requestId === input.requestId,
      );
    },
  };
}
const args = ["--provider", "smoke", "--model", "smoke-model"];
const processHostScript = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "session-host.mjs",
);
function startProcessHost(
  mode,
  cwd,
  sessionDir,
  agentDir,
  sessionFile = "-",
  runId = "-",
  detached = false,
) {
  const child = spawn(
    process.execPath,
    [processHostScript, mode, cwd, sessionDir, agentDir, sessionFile, runId],
    {
      stdio: ["ignore", "pipe", "pipe"],
      detached,
    },
  );
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
  const firstLine = new Promise((resolve, reject) => {
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      output += chunk;
      const newline = output.indexOf("\n");
      if (newline >= 0) resolve(JSON.parse(output.slice(0, newline)));
    });
    child.once("error", reject);
    child.once("exit", (code, signal) =>
      reject(
        new Error(`Process host exited before reporting readiness (${code ?? signal}): ${stderr}`),
      ),
    );
  });
  return { child, firstLine, getStderr: () => stderr };
}
async function runProcessHost(...args) {
  const processHost = startProcessHost(...args);
  const result = await processHost.firstLine;
  const [code, signal] = await once(processHost.child, "exit");
  expect(code, `${signal ?? "process exited"}: ${processHost.getStderr()}`).toBe(0);
  return result;
}

test("a predeclared workflow journals intent and keeps full results out of status", {
  timeout: 15000,
}, async () => {
  const f = await fixture(1500);
  try {
    const h = host({
      cwd: f.directory,
      env: { ...process.env, PI_CODING_AGENT_DIR: f.agentDir },
      args,
    });
    await writeSavedDefinition(f.directory, savedDefinition());
    const launched = await h.call("workflow", {
      version: 1,
      action: "launch",
      params: { scope: "project", source: { kind: "saved", name: "only", inputs: {} } },
    });
    expect(launched.details.ok).toBe(true);
    const { id } = launched.details.result;
    const runningStatus = await h.call("workflow", {
      version: 1,
      action: "status",
      params: { id },
    });
    expect(runningStatus.details.result.state).toBe("active");
    await h.start("competing-controller");
    const stillRunning = await h.call("workflow", { version: 1, action: "status", params: { id } });
    expect(stillRunning.details.result.state).toBe("active");
    let status;
    for (let i = 0; i < 300; i++) {
      status = await h.call("workflow", {
        version: 1,
        action: "status",
        params: { id },
      });
      if (status.details.result?.state === "completed") break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(status.details.result.state).toBe("completed");
    expect(status.details.result.steps[0]).not.toHaveProperty("result");
    const results = await h.call("workflow", {
      version: 1,
      action: "results",
      params: { id },
    });
    expect(results.details.result.items[0].result).toBe("BACKGROUND_OK");
    const journal = JSON.parse(
      await readFile(path.join(f.directory, ".pixt", "workflows", `${id}.json`), "utf8"),
    );
    expect(journal.attempts[0].intentAt).toBeTruthy();
    expect(journal.attempts[0].state).toBe("succeeded_observed");

    // execute() persists its final journal write after the drivers settle and releases the
    // lease strictly afterwards. Rewinding before that release lets the controller's final
    // write overwrite the surgery, so recovery would honestly report the completed run
    // instead of the simulated crash window.
    let released = false;
    for (let i = 0; i < 500 && !released; i++) {
      released = (await readdir(path.join(f.directory, ".pixt", "workflows"))).some(
        (name) => name.startsWith(`${id}.lease.`) && name.endsWith(".released"),
      );
      if (!released) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(released).toBe(true);

    // Simulate restart after durable dispatch intent but before terminal observation.
    journal.state = "active";
    journal.attempts[0].state = "running";
    delete journal.attempts[0].observation;
    await writeFile(
      path.join(f.directory, ".pixt", "workflows", `${id}.json`),
      JSON.stringify(journal),
    );
    await h.start("restarted-session");
    const recovered = await h.call("workflow", { version: 1, action: "status", params: { id } });
    expect(recovered.details).toMatchObject({ ok: true });
    expect(recovered.details.result.state).toBe("interrupted");
    expect(recovered.details.result.steps[0].state).toBe("uncertain");
    expect(recovered.details.result.steps[0].attemptId).toBe(journal.attempts[0].id);
    const repeatedStop = await h.call("workflow", { version: 1, action: "stop", params: { id } });
    expect(repeatedStop.details.result.state).toBe("interrupted");
  } finally {
    await f.close();
  }
});

test("a Pi host crash after workflow dispatch restores uncertainty without retry", {
  timeout: 20000,
}, async () => {
  const f = await fixture(5000);
  const workspace = path.join(f.directory, "workflow-crash-project");
  const sessionDir = path.join(f.directory, "workflow-crash-sessions");
  await mkdir(workspace);
  const parentProcess = startProcessHost(
    "workflow-spawn",
    workspace,
    sessionDir,
    f.agentDir,
    "-",
    "-",
    true,
  );
  try {
    const started = await parentProcess.firstLine;
    for (let i = 0; i < 500 && f.requests() === 0; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(f.requests()).toBeGreaterThan(0);
    const journalPath = path.join(workspace, ".pixt", "workflows", `${started.id}.json`);
    const beforeCrash = JSON.parse(await readFile(journalPath, "utf8"));
    expect(beforeCrash.attempts[0].intentAt).toBeTruthy();
    expect(beforeCrash.attempts[0].state).toBe("running");
    const competingController = await runProcessHost(
      "workflow-inspect",
      workspace,
      sessionDir,
      f.agentDir,
      "-",
      started.id,
    );
    expect(competingController.status.state).toBe("active");
    expect(competingController.stop).toMatchObject({
      ok: false,
      error: { code: "lease_conflict" },
    });

    const exited = once(parentProcess.child, "exit");
    process.kill(-parentProcess.child.pid, "SIGKILL");
    await exited;
    const requestCount = f.requests();
    const recovered = await runProcessHost(
      "workflow-inspect",
      workspace,
      sessionDir,
      f.agentDir,
      started.sessionFile,
      started.id,
    );
    expect(recovered.status.state).toBe("interrupted");
    expect(recovered.status.steps[0].state).toBe("uncertain");
    expect(recovered.status.steps[0].attemptId).toBe(beforeCrash.attempts[0].id);
    expect(recovered.stop.result.state).toBe("interrupted");
    expect(f.requests()).toBe(requestCount);
  } finally {
    if (parentProcess.child.exitCode === null && parentProcess.child.signalCode === null) {
      const exited = once(parentProcess.child, "exit");
      process.kill(-parentProcess.child.pid, "SIGKILL");
      await exited;
    }
    await f.close();
  }
});

test("a crash during continue dispatch leaves uncertain work that only a human decision can resume", {
  timeout: 20000,
}, async () => {
  const f = await fixture(5000);
  const workspace = path.join(f.directory, "workflow-continue-project");
  const sessionDir = path.join(f.directory, "workflow-continue-sessions");
  await mkdir(workspace);
  const root = await realpath(workspace);
  const id = "f5a06b1c-3e5d-4f2a-af0d-0c9d8e7f6a5b";
  // Seed an interrupted run whose single step was never dispatched.
  const workflowsDir = path.join(root, ".pixt", "workflows");
  await mkdir(workflowsDir, { recursive: true });
  await writeFile(
    path.join(workflowsDir, `${id}.json`),
    JSON.stringify({
      version: 1,
      id,
      scope: "project",
      origin: { sessionId: "old-session", cwd: root },
      state: "interrupted",
      plan: {
        version: 1,
        scope: "project",
        inputs: {},
        inputSchema: { type: "object", properties: {} },
        steps: [{ id: "only", prompt: "Reply BACKGROUND_OK", profile: "coding", dependsOn: [] }],
      },
      attempts: [
        {
          id: "attempt-only",
          stepId: "only",
          state: "pending",
          generation: 1,
          effectiveSettings: {
            profile: "coding",
            cwd: root,
            cliPath: defaultCliPath,
            customArguments: true,
            environment: "configured",
            allowConfirm: false,
            timeoutMs: 600_000,
            abortGraceMs: 300,
          },
        },
      ],
      createdAt: "2026-12-12T00:00:00.000Z",
      updatedAt: "2026-12-12T00:00:00.000Z",
    }),
  );
  const parentProcess = startProcessHost(
    "workflow-continue",
    workspace,
    sessionDir,
    f.agentDir,
    "-",
    id,
    true,
  );
  // The host parks at the dispatch boundary; never await its first line.
  parentProcess.firstLine.catch(() => {});
  try {
    const intentPath = path.join(workspace, "intent-ready");
    let journaled = false;
    for (let i = 0; i < 500 && !journaled; i++) {
      try {
        await readFile(intentPath, "utf8");
        journaled = true;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    expect(journaled).toBe(true);
    const beforeCrash = JSON.parse(await readFile(path.join(workflowsDir, `${id}.json`), "utf8"));
    expect(beforeCrash.state).toBe("active");
    expect(beforeCrash.attempts[0]).toMatchObject({ id: "attempt-only", state: "running" });
    expect(beforeCrash.attempts[0].intentAt).toBeTruthy();
    const exited = once(parentProcess.child, "exit");
    process.kill(-parentProcess.child.pid, "SIGKILL");
    await exited;
    // The provider never saw the request: the crash landed inside the dispatch boundary.
    expect(f.requests()).toBe(0);
    // A fresh controller recovers the crash window; the stranded attempt is uncertain and
    // continue only offers human recovery controls instead of silently redispatching.
    const h = host({
      cwd: workspace,
      env: { ...process.env, PI_CODING_AGENT_DIR: f.agentDir },
      args,
    });
    await h.start("recovered-controller");
    const recovered = await h.call("workflow", { version: 1, action: "status", params: { id } });
    expect(recovered.details.result.state).toBe("interrupted");
    expect(recovered.details.result.steps[0].state).toBe("uncertain");
    expect(recovered.details.result.steps[0].attemptId).toBe("attempt-only");
    const continued = await h.call("workflow", { version: 1, action: "continue", params: { id } });
    expect(continued.details).toMatchObject({
      version: 1,
      action: "continue",
      ok: false,
      error: { code: "human_decision_required" },
    });
    expect(f.requests()).toBe(0);
    // A human attests the stranded attempt with the result verified out-of-band; the
    // recovered run then completes from the attested output without any further dispatch.
    const attested = await h.command(
      "workflow",
      JSON.stringify({
        version: 1,
        action: "recover",
        params: {
          id,
          stepId: "only",
          attemptId: "attempt-only",
          decision: "attest",
          actor: "alice",
          evidence: "verified the provider transcript by hand",
          result: "BACKGROUND_OK",
        },
      }),
    );
    expect(attested).toMatchObject({ version: 1, action: "recover", ok: true });
    const resumed = await h.call("workflow", { version: 1, action: "continue", params: { id } });
    expect(resumed.details.ok).toBe(true);
    const final = await h.call("workflow", { version: 1, action: "status", params: { id } });
    expect(final.details.result.state).toBe("completed");
    expect(final.details.result.steps[0]).toMatchObject({ state: "succeeded_attested" });
    // Cross-session recovery: the attested run completed without dispatching again.
    expect(f.requests()).toBe(0);
  } finally {
    if (parentProcess.child.exitCode === null && parentProcess.child.signalCode === null) {
      const exited = once(parentProcess.child, "exit");
      process.kill(-parentProcess.child.pid, "SIGKILL");
      await exited;
    }
    await f.close();
  }
});

test("a crash after the observation is produced but before its durable write strands the attempt", {
  timeout: 20000,
}, async () => {
  const f = await fixture();
  const workspace = path.join(f.directory, "workflow-observation-project");
  const sessionDir = path.join(f.directory, "workflow-observation-sessions");
  await mkdir(workspace);
  const parentProcess = startProcessHost(
    "workflow-spawn-observation",
    workspace,
    sessionDir,
    f.agentDir,
    "-",
    "-",
    true,
  );
  try {
    const started = await parentProcess.firstLine;
    // The child really ran and produced the result; the journal write for the observed
    // outcome blocks at the rename boundary, and the host is killed there.
    const observationPath = path.join(workspace, "observation-ready");
    let observed = false;
    for (let i = 0; i < 500 && !observed; i++) {
      try {
        await readFile(observationPath, "utf8");
        observed = true;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    expect(observed).toBe(true);
    expect(f.requests()).toBe(1);
    const journalPath = path.join(workspace, ".pixt", "workflows", `${started.id}.json`);
    const beforeCrash = JSON.parse(await readFile(journalPath, "utf8"));
    expect(beforeCrash.attempts[0]).toMatchObject({ state: "running" });
    expect(beforeCrash.attempts[0].intentAt).toBeTruthy();
    expect(beforeCrash.attempts[0].observation).toBeUndefined();
    const exited = once(parentProcess.child, "exit");
    process.kill(-parentProcess.child.pid, "SIGKILL");
    await exited;
    // Recovery strands the dispatched attempt: the result existed out-of-band but was
    // never durably observed, so it stays uncertain and is never retried. This is the
    // observation-boundary window, distinct from the dispatch-boundary crash above
    // where the provider never saw the request at all.
    const recovered = await runProcessHost(
      "workflow-inspect",
      workspace,
      sessionDir,
      f.agentDir,
      started.sessionFile,
      started.id,
    );
    expect(recovered.status.state).toBe("interrupted");
    expect(recovered.status.steps[0].state).toBe("uncertain");
    expect(f.requests()).toBe(1);
  } finally {
    if (parentProcess.child.exitCode === null && parentProcess.child.signalCode === null) {
      const exited = once(parentProcess.child, "exit");
      process.kill(-parentProcess.child.pid, "SIGKILL");
      await exited;
    }
    await f.close();
  }
});

test("workflow stop journals one cancellation request and does not retry a dispatched step", {
  timeout: 15000,
}, async () => {
  const f = await fixture(3500);
  try {
    const h = host({
      cwd: f.directory,
      env: { ...process.env, PI_CODING_AGENT_DIR: f.agentDir },
      args,
    });
    await writeSavedDefinition(f.directory, savedDefinition());
    const launched = await h.command("workflow", JSON.stringify(launchWorkflow));
    expect(launched).toMatchObject({ ok: true, action: "launch" });
    await expect.poll(f.requests, { timeout: 4500 }).toBe(1);
    const { id } = launched.result;
    const stop = { version: 1, action: "stop", params: { id } };
    const [human, tool] = await Promise.all([
      h.command("workflow", JSON.stringify(stop)),
      h.call("workflow", stop),
    ]);
    expect(human).toMatchObject({
      ok: true,
      result: { state: "stopped", steps: [{ state: "uncertain" }] },
    });
    expect(tool.details).toEqual(human);
    const journal = JSON.parse(
      await readFile(path.join(f.directory, ".pixt", "workflows", `${id}.json`), "utf8"),
    );
    expect(journal.attempts[0].cancellationRequestedAt).toEqual(expect.any(String));
    expect((await h.call("workflow", stop)).details).toEqual(human);
    const results = await h.call("workflow", { version: 1, action: "results", params: { id } });
    expect(results.details.result.items).toMatchObject([
      { unavailable: true, provenance: "uncertain", error: { code: "invalid_state" } },
    ]);
    expect(f.requests()).toBe(1);
  } finally {
    await f.close();
  }
});

const launchWorkflow = {
  version: 1,
  action: "launch",
  params: { scope: "project", source: { kind: "saved", name: "only", inputs: {} } },
};

test("workflow bounds serialized results separately from RPC framing", {
  timeout: 15000,
}, async () => {
  const f = await fixture();
  try {
    const script = path.join(f.directory, "rpc.cjs");
    await writeFile(
      script,
      `
      const readline = require('node:readline');
      const emit = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
      readline.createInterface({ input: process.stdin }).on('line', (line) => {
        const { id, type, message } = JSON.parse(line);
        const data = type === 'prompt' ? { disposition: 'started' } : {};
        emit({ type: 'response', id, command: type, success: true, data });
        if (type === 'prompt') {
          const text = 'x'.repeat(Number(message) - 2);
          emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }] } });
          emit({ type: 'agent_settled' });
        }
      });`,
    );
    const h = host({
      cwd: f.directory,
      cliPath: script,
      args: ["private-argument"],
      env: { TOKEN: "private-environment-value" },
    });
    const limit = 1024 * 1024;
    for (const bytes of [limit, limit + 1]) {
      await writeSavedDefinition(f.directory, savedDefinition({ prompt: String(bytes) }));
      const { id } = (await h.call("workflow", launchWorkflow)).details.result;
      const status = { version: 1, action: "status", params: { id } };
      await expect
        .poll(async () => (await h.call("workflow", status)).details.result.state)
        .toBe(bytes === limit ? "completed" : "failed");
      const summary = (await h.call("workflow", status)).details.result;
      expect(summary.steps[0].provenance).not.toHaveProperty("result");
      expect(summary.effectiveSettings).toMatchObject({
        cliPath: script,
        customArguments: true,
        environment: "configured",
        abortGraceMs: 300,
      });
      const journal = await readFile(
        path.join(f.directory, ".pixt", "workflows", `${id}.json`),
        "utf8",
      );
      expect(journal).not.toContain("private-argument");
      expect(journal).not.toContain("private-environment-value");
      const results = await h.call("workflow", { ...status, action: "results" });
      const [result] = results.details.result.items;
      expect(result.provenance).toBe("observed");
      if (bytes === limit) expect(Buffer.byteLength(JSON.stringify(result.result))).toBe(limit);
      else expect(result).toMatchObject({ unavailable: true, error: { code: "result_invalid" } });
    }
  } finally {
    await f.close();
  }
});

test("workflow command and tool reject the same malformed actions and untrusted project launches", async () => {
  const f = await fixture();
  try {
    const h = host({ cwd: f.directory }, {}, [], false);
    for (const [input, code] of [
      [{ ...launchWorkflow, version: 2 }, "unsupported_version"],
      // continue is a supported action now, but launch params do not match its envelope.
      [{ ...launchWorkflow, action: "continue" }, "invalid_request"],
      [
        { ...launchWorkflow, params: { ...launchWorkflow.params, cwd: f.directory } },
        "invalid_request",
      ],
      [launchWorkflow, "unauthorized"],
    ]) {
      const command = await h.command("workflow", JSON.stringify(input));
      expect(command).toMatchObject({
        version: 1,
        action: input.action,
        ok: false,
        error: { code },
      });
      expect((await h.call("workflow", input)).details).toEqual(command);
    }
    const outside = path.join(f.directory, "outside");
    await mkdir(outside);
    await symlink(outside, path.join(f.directory, ".pixt"), "dir");
    const trusted = host({ cwd: f.directory });
    expect((await trusted.call("workflow", launchWorkflow)).details.error.code).toBe(
      "unauthorized",
    );
    expect(f.requests()).toBe(0);
  } finally {
    await f.close();
  }
});

for (const window of ["intent", "observation"]) {
  test(`workflow recovery after the ${window} crash window never retries`, {
    timeout: 15000,
  }, async () => {
    const f = await fixture();
    const parent = startProcessHost(
      `workflow-spawn-${window}`,
      f.directory,
      path.join(f.directory, "sessions"),
      f.agentDir,
      "-",
      "-",
      true,
    );
    const exited = once(parent.child, "exit");
    void parent.firstLine.catch(() => {});
    try {
      let marker;
      await expect
        .poll(
          async () => {
            marker = await readFile(path.join(f.directory, `${window}-ready`), "utf8").catch(
              () => undefined,
            );
            return marker;
          },
          { timeout: 8000 },
        )
        .toBeTruthy();
      const id = window === "intent" ? marker.slice(0, -5) : (await parent.firstLine).id;
      expect(f.requests()).toBe(window === "intent" ? 0 : 1);
      if (window === "observation") expect(JSON.parse(marker).result).toBe("BACKGROUND_OK");
      const journalFile = path.join(f.directory, ".pixt", "workflows", `${id}.json`);
      const before = JSON.parse(await readFile(journalFile, "utf8"));
      expect(before.attempts[0]).toMatchObject({ state: "running", intentAt: expect.any(String) });
      expect(before.attempts[0]).not.toHaveProperty("observation");
      process.kill(-parent.child.pid, "SIGKILL");
      await exited;
      // Both controllers try to recover the same orphan. Only one generation may win.
      await Promise.all(
        ["first", "second"].map((name) =>
          runProcessHost(
            "workflow-inspect",
            f.directory,
            path.join(f.directory, name),
            f.agentDir,
            "-",
            id,
          ),
        ),
      );
      const after = JSON.parse(await readFile(journalFile, "utf8"));
      expect(after).toMatchObject({
        state: "interrupted",
        attempts: [
          {
            id: before.attempts[0].id,
            state: "uncertain",
            generation: before.attempts[0].generation + 1,
          },
        ],
      });
      expect(f.requests()).toBe(window === "intent" ? 0 : 1);
    } finally {
      if (parent.child.exitCode === null && parent.child.signalCode === null)
        process.kill(-parent.child.pid, "SIGKILL");
      await exited;
      await f.close();
    }
  });
}

test("foreground waits for settlement at the maximum configured deadline", {
  timeout: 8000,
}, async () => {
  const f = await fixture();
  try {
    const h = host(
      { cwd: f.directory, env: { ...process.env, PI_CODING_AGENT_DIR: f.agentDir }, args },
      { timeoutMs: 3_600_000, abortGraceMs: 60_000 },
    );
    const result = await h.call("subagent", { profile: "coding", prompt: "Reply BACKGROUND_OK" });
    expect(result.details.status).toBe("completed");
  } finally {
    await f.close();
  }
});

test("real Pi background child retains its outcome; wait timeout never cancels it", {
  timeout: 15000,
}, async () => {
  const f = await fixture();
  try {
    const h = host({
      cwd: f.directory,
      env: { ...process.env, PI_CODING_AGENT_DIR: f.agentDir },
      args,
    });
    const launched = await h.call("subagent", {
      profile: "coding",
      prompt: "Reply BACKGROUND_OK",
      foreground: false,
    });
    const { id } = launched.details;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    const short = await h.call("get_subagent_result", { id, timeoutMs: 0 });
    expect(short.details.timedOut).toBe(true);
    const result = await h.call("get_subagent_result", { id, timeoutMs: 10000 });
    expect(result.details.timedOut).toBe(false);
    expect(result.details.records[0].outcome.result).toBe("BACKGROUND_OK");
    expectPiDifferential("success", h.events, {
      status: result.details.records[0].status,
      outcomeKind: result.details.records[0].outcome.kind,
    });
    expect((await h.bus("getRecord", { id })).result.outcome.kind).toBe("observed");
    expect(h.events.filter((event) => event.name === "multiagent:v1:run:terminal")).toHaveLength(1);
    expect(
      h.events
        .filter((event) => event.name.startsWith("multiagent:v1:run:"))
        .map((event) => event.value.sequence),
    ).toStrictEqual(
      h.events.filter((event) => event.name.startsWith("multiagent:v1:run:")).map((_, i) => i + 1),
    );
    expect((await h.call("get_subagent_result", { id }, "other-parent")).details.error.code).toBe(
      "unknown_run",
    );
  } finally {
    await f.close();
  }
});

test("a separate Pi host process restores records and isolates a switched session", {
  timeout: 15000,
}, async () => {
  const f = await fixture(5000);
  const workspace = path.join(f.directory, "process-workspace");
  const sessionDir = path.join(f.directory, "process-sessions");
  await mkdir(workspace);
  const parentProcess = startProcessHost("spawn", workspace, sessionDir, f.agentDir);
  try {
    const started = await parentProcess.firstLine;
    const restored = await runProcessHost(
      "restore",
      workspace,
      sessionDir,
      f.agentDir,
      started.sessionFile,
      started.id,
    );
    expect(started.status).toBe("running");
    expect(restored.sessionId).toBe(started.sessionId);
    expect(restored.details.records[0].status).toBe("interrupted");
    expect(restored.details.records[0].outcome.kind).toBe("uncertain");
    expect(restored.resume.kind).toBe("refused");
    expect(restored.resume.reason).toMatch(/Ephemeral RPC session cannot be restored/);
    expectPiDifferential("restart", restored.referenceEvents, {
      status: restored.details.records[0].status,
      outcomeKind: restored.details.records[0].outcome.kind,
      resumeKind: restored.resume.kind,
    });

    const isolated = await runProcessHost(
      "isolate",
      workspace,
      sessionDir,
      f.agentDir,
      "-",
      started.id,
    );
    expect(isolated.sessionId).not.toBe(started.sessionId);
    expect(isolated.details.error.code).toBe("unknown_run");
  } finally {
    if (parentProcess.child.exitCode === null && parentProcess.child.signalCode === null) {
      const exited = once(parentProcess.child, "exit");
      parentProcess.child.kill("SIGKILL");
      await exited;
    }
    await f.close();
  }
});

test("restore selects the latest entry by identity and degrades a malformed outcome", {
  timeout: 15000,
}, async () => {
  const f = await fixture();
  try {
    const entry = (data) => ({
      type: "custom",
      customType: "pixt-subagents:child-record:v1",
      data,
    });
    const base = {
      profile: "coding",
      parentSessionId: "parent-1",
      restoration: { eligible: false, reason: "fixture" },
      locator: { cwd: f.directory },
    };
    const recent = (msAgo) => new Date(Date.now() - msAgo).toISOString();
    const h = host(
      { cwd: f.directory, env: { ...process.env, PI_CODING_AGENT_DIR: f.agentDir }, args },
      {},
      [
        entry({
          ...base,
          id: "identity",
          status: "running",
          createdAt: recent(5000),
          updatedAt: recent(5000),
        }),
        entry({
          ...base,
          id: "identity",
          status: "completed",
          createdAt: recent(5000),
          updatedAt: recent(1000),
          outcome: { kind: "bogus", error: { code: "invalid_request", message: "m" } },
        }),
        entry({
          ...base,
          id: "unknown-code",
          status: "completed",
          createdAt: recent(5000),
          updatedAt: recent(1000),
          outcome: { kind: "observed", error: { code: "not_a_real_code", message: "m" } },
        }),
      ],
    );
    // The newer entry wins by identity even when its outcome is malformed: a
    // structurally valid terminal record must not lose to an older active one,
    // which restore would convert to interrupted and silently resurrect.
    const identity = await h.bus("getRecord", { id: "identity" });
    expect(identity.result?.status, JSON.stringify(identity)).toBe("completed");
    expect(identity.result?.outcome).toBeUndefined();
    // Error codes outside the closed set fail validation explicitly, so the
    // record restores with its outcome dropped instead of carrying a code the
    // Outcome type says cannot exist.
    const unknownCode = await h.bus("getRecord", { id: "unknown-code" });
    expect(unknownCode.result?.status).toBe("completed");
    expect(unknownCode.result?.outcome).toBeUndefined();
  } finally {
    await f.close();
  }
});

test("session file reopen restores an active child as interrupted and refuses unsafe resume", {
  timeout: 15000,
}, async () => {
  const f = await fixture(5000);
  try {
    const workspace = path.join(f.directory, "workspace");
    await mkdir(workspace);
    const sessionDir = path.join(f.directory, "sessions");
    const parent = SessionManager.create(workspace, sessionDir);
    parent.appendMessage({ role: "user", content: "parent fixture", timestamp: Date.now() });
    const sessionFile = parent.getSessionFile();
    expect(sessionFile).toBeTruthy();
    const profile = {
      cwd: workspace,
      env: { ...process.env, PI_CODING_AGENT_DIR: f.agentDir },
      args,
    };
    const parentSessionId = parent.getSessionId();
    const beforeRestart = host(profile, {}, parent);
    const spawned = await beforeRestart.call(
      "subagent",
      { profile: "coding", prompt: "Reply BACKGROUND_OK", foreground: false },
      parentSessionId,
    );
    const { id } = spawned.details;
    for (
      let i = 0;
      i < 200 &&
      !parent
        .getEntries()
        .some(
          (entry) =>
            entry.type === "custom" &&
            entry.customType === "pixt-subagents:child-record:v1" &&
            entry.data?.status === "running",
        );
      i++
    )
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(
      parent
        .getEntries()
        .some(
          (entry) =>
            entry.type === "custom" &&
            entry.customType === "pixt-subagents:child-record:v1" &&
            entry.data?.status === "running",
        ),
    ).toBe(true);

    const reopened = SessionManager.open(sessionFile);
    const afterRestart = host(profile, {}, reopened);
    const restored = await afterRestart.bus("getRecord", { id }, parentSessionId);
    expect(reopened.getSessionId()).toBe(parentSessionId);
    expect(restored.result?.status, JSON.stringify(restored)).toBe("interrupted");
    expect(restored.result.outcome.kind).toBe("uncertain");
    expect(restored.result.outcome.error.message).toMatch(/outcome is uncertain/);
    const refused = await afterRestart.bus(
      "resume",
      { id, prompt: "do not replay" },
      parentSessionId,
    );
    expect(refused.result.kind).toBe("refused");
    expect(refused.result.reason).toMatch(/Ephemeral RPC session cannot be restored/);
    const missingProfile = host(profile, { profiles: {} }, reopened);
    const profileRefusal = await missingProfile.bus(
      "resume",
      { id, prompt: "resume" },
      parentSessionId,
    );
    expect(profileRefusal.result.reason).toMatch(/Profile 'coding' is not configured/);
    expect((await afterRestart.bus("getRecord", { id }, "other-parent")).error.code).toBe(
      "unknown_run",
    );
    expect(
      reopened
        .getEntries()
        .filter(
          (entry) =>
            entry.type === "custom" &&
            entry.customType === "pixt-subagents:child-record:v1" &&
            entry.data?.id === id,
        ).length >= 3,
    ).toBe(true);
    await beforeRestart.call("abort_subagent", { id }, parentSessionId);
    await beforeRestart.call("get_subagent_result", { id, timeoutMs: 7000 }, parentSessionId);
    await rm(workspace, { recursive: true, force: true });
    const missingWorkspace = host(profile, {}, SessionManager.open(sessionFile));
    const workspaceRefusal = await missingWorkspace.bus(
      "resume",
      { id, prompt: "resume" },
      parentSessionId,
    );
    expect(workspaceRefusal.result.reason).toMatch(/Original workspace is missing/);

    const latestRecord = parent
      .getEntries()
      .filter(
        (entry) => entry.type === "custom" && entry.customType === "pixt-subagents:child-record:v1",
      )
      .findLast((entry) => entry.data?.id === id).data;
    parent.appendCustomEntry("pixt-subagents:child-record:v1", {
      ...latestRecord,
      updatedAt: "2000-01-01T00:00:00.000Z",
    });
    parent.appendCustomEntry("pixt-subagents:child-record:v1", {
      ...latestRecord,
      id: "invalid-timestamp",
      updatedAt: "not a date",
    });
    const expiredHost = host(profile, {}, SessionManager.open(sessionFile));
    expect((await expiredHost.bus("listAgents", {}, parentSessionId)).result.records).toHaveLength(
      0,
    );

    parent.appendCustomEntry("pixt-subagents:child-record:v1", {
      ...latestRecord,
      id: "loaded-expiry",
      updatedAt: new Date().toISOString(),
    });
    const loadedExpiryHost = host(
      profile,
      { directRecordTtlMs: 150 },
      SessionManager.open(sessionFile),
    );
    expect(
      (await loadedExpiryHost.bus("listAgents", {}, parentSessionId)).result.records,
    ).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(
      (await loadedExpiryHost.bus("listAgents", {}, parentSessionId)).result.records,
    ).toHaveLength(0);
    expect(
      (await loadedExpiryHost.bus("getRecord", { id: "loaded-expiry" }, parentSessionId)).error
        .code,
    ).toBe("unknown_run");
  } finally {
    await f.close();
  }
});

test("invalid bus input cannot dispatch, and request IDs are scoped to parent session", async () => {
  const h = host({ cwd: process.cwd() });
  const input = {
    version: 1,
    requestId: "same-id",
    method: "spawn",
    params: { profile: "coding", prompt: "never run", description: 42 },
  };
  const first = await h.request(input);
  expect(first[0].value.error.code).toBe("invalid_request");
  expect(h.events.filter((e) => e.name === "multiagent:v1:run:terminal")).toHaveLength(0);
  expect(await h.request(input)).toHaveLength(1);
  const other = await h.request(input, "other-parent");
  expect(other).toHaveLength(2);
  expect(other[1].value.error.code).toBe("invalid_request");
  expect((await h.bus("capabilities")).result.profiles.coding.unsupported.resume.length > 0).toBe(
    true,
  );
});

test("real Pi acknowledges a running steer without equating it with delivery", {
  timeout: 15000,
}, async () => {
  const f = await fixture(1500);
  try {
    const h = host({
      cwd: f.directory,
      env: { ...process.env, PI_CODING_AGENT_DIR: f.agentDir },
      args,
    });
    const { id } = (
      await h.call("subagent", { profile: "coding", prompt: "first", foreground: false })
    ).details;
    // Boot the child before steering: on loaded runners the RPC session starts
    // slower than the steer budget alone allows.
    for (let i = 0; i < 200 && !h.events.some((e) => e.value.phase === "running"); i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(h.events.some((e) => e.value.phase === "running")).toBe(true);
    let response;
    for (let i = 0; i < 80; i++) {
      response = await h.call("steer_subagent", { id, message: "second" });
      if (response.details.accepted) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(
      response.details.accepted,
      JSON.stringify({
        response: response.details,
        events: h.events.map((e) => e.value).filter((e) => e.phase),
      }),
    ).toBe(true);
    expect(h.events.some((e) => e.value.phase === "steer_accepted")).toBe(true);
    expectPiDifferential(
      "steer",
      h.events,
      {
        piAccepted: response.details.accepted,
      },
      { steerOutcome: "accepted" },
    );
    const result = await h.call("get_subagent_result", { id, timeoutMs: 10000 });
    expect(result.details.timedOut).toBe(false);
    expect(h.events.filter((e) => e.name === "multiagent:v1:run:terminal")).toHaveLength(1);
  } finally {
    await f.close();
  }
});

test("real Pi abort after prompt acceptance leaves an uncertain stopped record", {
  timeout: 15000,
}, async () => {
  const f = await fixture(3000);
  try {
    const h = host({
      cwd: f.directory,
      env: { ...process.env, PI_CODING_AGENT_DIR: f.agentDir },
      args,
    });
    const { id } = (
      await h.call("subagent", { profile: "coding", prompt: "work", foreground: false })
    ).details;
    for (let i = 0; i < 200 && !h.events.some((e) => e.value.phase === "running"); i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(h.events.some((e) => e.value.phase === "running")).toBe(true);
    expect((await h.call("abort_subagent", { id })).details.accepted).toBe(true);
    const result = await h.call("get_subagent_result", { id, timeoutMs: 8000 });
    expect(result.details.timedOut).toBe(false);
    expect(result.details.records[0].status).toBe("stopped");
    expect(result.details.records[0].outcome.kind).toBe("uncertain");
    expectPiDifferential("abort", h.events, {
      status: result.details.records[0].status,
      outcomeKind: result.details.records[0].outcome.kind,
    });
  } finally {
    await f.close();
  }
});

for (const mode of ["accepted", "rejected", "forced", "cooperative", "late", "mismatch"]) {
  test(`owned RPC process: ${mode} control is distinct from outcome`, {
    timeout: 8000,
  }, async () => {
    const f = await fixture();
    try {
      const script = path.join(f.directory, "rpc.cjs");
      await writeFile(
        script,
        `const fs=require('node:fs');
        let pending=''; process.stdin.on('data', chunk=>{pending+=chunk; let i;
          while((i=pending.indexOf('\\n'))>=0){const r=JSON.parse(pending.slice(0,i));pending=pending.slice(i+1);
            const reply=(data={},success=true)=>process.stdout.write(JSON.stringify({type:'response',id:r.id,command:r.type,success,data})+'\\n');
            if(r.type==='get_state') reply();
            if(r.type==='prompt'){reply({disposition:'started'});fs.writeFileSync('ready','1');}
            if(r.type==='steer') {reply({disposition:'queued'},${mode !== "rejected"});
              if(${mode === "accepted"}) setTimeout(()=>{process.stdout.write(JSON.stringify({type:'turn_start'})+'\\n');},40);}
            if(r.type==='clear_queue') reply();
            if(r.type==='abort') {if(${mode === "mismatch"})process.stdout.write(JSON.stringify({type:'response',id:'wrong-id',command:'abort',success:true})+'\\n');else reply(); if(${mode === "cooperative"}) process.exit(0);
              if(${mode === "late"}) setTimeout(()=>{fs.writeFileSync('late-seen','1');process.stdout.write(JSON.stringify({type:'agent_settled'})+'\\n')},150);}
          }
        });
        if(${mode !== "cooperative"}) setInterval(()=>{},10000);`,
      );
      const h = host({ cwd: f.directory, cliPath: script }, { timeoutMs: 1500 });
      const { id } = (
        await h.call("subagent", { profile: "coding", prompt: "work", foreground: false })
      ).details;
      for (let i = 0; i < 100; i++) {
        try {
          await readFile(path.join(f.directory, "ready"));
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 10));
        }
      }
      if (mode === "accepted" || mode === "rejected") {
        const steering = await h.call("steer_subagent", { id, message: "change" });
        expect(steering.details.accepted).toBe(mode === "accepted" ? true : undefined);
        if (mode === "rejected") expect(steering.details.error.code).toBe("unsupported_capability");
        if (mode === "accepted") {
          await new Promise((r) => setTimeout(r, 100));
          expect(h.events.some((e) => e.value.phase === "steer_delivered")).toBe(false);
        }
      }
      const aborted = await h.call("abort_subagent", { id });
      expect(aborted.details.accepted).toBe(true);
      const result = await h.call("get_subagent_result", { id, timeoutMs: 3000 });
      expect(result.details.timedOut).toBe(false);
      expect(result.details.records[0].status).toBe("stopped");
      expect(result.details.records[0].outcome.kind).toBe("uncertain");
      if (mode === "mismatch")
        expect(result.details.records[0].outcome.error.code).toBe("transport_lost");
      if (mode === "late")
        expect(await readFile(path.join(f.directory, "late-seen"), "utf8")).toBe("1");
      expect(h.events.filter((e) => e.name === "multiagent:v1:run:terminal")).toHaveLength(1);
      expect((await h.call("steer_subagent", { id, message: "too late" })).details.error.code).toBe(
        "invalid_state",
      );
    } finally {
      await f.close();
    }
  });
}

test("wait deadlines and unsupported turn limits remain distinct", { timeout: 8000 }, async () => {
  const f = await fixture();
  try {
    const script = path.join(f.directory, "idle.cjs");
    await writeFile(
      script,
      `process.stdin.on('data',d=>{const r=JSON.parse(d.toString());process.stdout.write(JSON.stringify({type:'response',id:r.id,command:r.type,success:true,data:r.type==='prompt'?{disposition:'started'}:{}})+'\\n')});setInterval(()=>{},10000);`,
    );
    const h = host({ cwd: f.directory, cliPath: script }, { timeoutMs: 250 });
    expect(
      (await h.call("subagent", { profile: "coding", prompt: "x", maxTurns: 1, foreground: false }))
        .details.error.code,
    ).toBe("unsupported_capability");
    const { id } = (await h.call("subagent", { profile: "coding", prompt: "x", foreground: false }))
      .details;
    expect((await h.call("get_subagent_result", { id, timeoutMs: 0 })).details.timedOut).toBe(true);
    const result = await h.call("get_subagent_result", { id, timeoutMs: 3000 });
    expect(result.details.records[0].outcome.error.code).toBe("deadline_exceeded");
    expect(result.details.records[0].outcome.kind).toBe("uncertain");
  } finally {
    await f.close();
  }
});

test("a real Pi child behind a blocked RPC abort is force-reaped", { timeout: 15000 }, async () => {
  const f = await fixture(3000);
  const cli = path.join(
    path.dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent/rpc-entry"))),
    "cli.js",
  );
  try {
    const wrapper = path.join(f.directory, "blocked.cjs");
    await writeFile(
      wrapper,
      `const {spawn}=require('node:child_process');const fs=require('node:fs');
      fs.writeFileSync('owned.pid',String(process.pid));
      const child=spawn(process.execPath,[${JSON.stringify(cli)},...process.argv.slice(2)],{cwd:process.cwd(),env:process.env,stdio:['pipe','pipe','pipe']});
      child.stdout.pipe(process.stdout);child.stderr.pipe(process.stderr);
      let buffer='';process.stdin.on('data',chunk=>{buffer+=chunk;let i;while((i=buffer.indexOf('\\n'))>=0){const line=buffer.slice(0,i+1);buffer=buffer.slice(i+1);const command=JSON.parse(line);if(command.type!=='clear_queue'&&command.type!=='abort') child.stdin.write(line);}});
      process.on('SIGTERM',()=>{});setInterval(()=>{},10000);`,
    );
    const h = host(
      {
        cwd: f.directory,
        cliPath: wrapper,
        env: { ...process.env, PI_CODING_AGENT_DIR: f.agentDir },
        args,
      },
      { abortGraceMs: 250 },
    );
    const { id } = (
      await h.call("subagent", { profile: "coding", prompt: "work", foreground: false })
    ).details;
    for (let i = 0; i < 200 && !h.events.some((e) => e.value.phase === "running"); i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(h.events.some((e) => e.value.phase === "running")).toBe(true);
    expect((await h.call("abort_subagent", { id })).details.accepted).toBe(true);
    const result = await h.call("get_subagent_result", { id, timeoutMs: 6000 });
    expect(result.details.records[0].outcome.kind).toBe("uncertain");
    expect(result.details.records[0].status).toBe("stopped");
    const pid = Number(await readFile(path.join(f.directory, "owned.pid"), "utf8"));
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
  } finally {
    await f.close();
  }
});

test("hung UI transport is bounded and never reports success", { timeout: 8000 }, async () => {
  const f = await fixture();
  try {
    const script = path.join(f.directory, "hung-ui.cjs");
    await writeFile(
      script,
      `let pending='';process.stdin.on('data',chunk=>{pending+=chunk;let i;while((i=pending.indexOf('\\n'))>=0){const r=JSON.parse(pending.slice(0,i));pending=pending.slice(i+1);if(r.type==='get_state')process.stdout.write(JSON.stringify({type:'response',id:r.id,command:r.type,success:true,data:{}})+'\\n');if(r.type==='prompt'){process.stdout.write(JSON.stringify({type:'response',id:r.id,command:'prompt',success:true,data:{disposition:'started'}})+'\\n');process.stdout.write(JSON.stringify({type:'extension_ui_request',id:'ui-hung',method:'editor'})+'\\n')}}});setInterval(()=>{},10000);`,
    );
    const h = host({ cwd: f.directory, cliPath: script }, { abortGraceMs: 200 });
    const { id } = (
      await h.call("subagent", { profile: "coding", prompt: "ask", foreground: false })
    ).details;
    const result = await h.call("get_subagent_result", { id, timeoutMs: 3000 });
    expect(result.details.timedOut).toBe(false);
    expect(result.details.records[0].outcome.error.code).toBe("ui_blocked");
    expect(result.details.records[0].outcome.kind).toBe("uncertain");
  } finally {
    await f.close();
  }
});

test("opted-in confirmation still refuses nonboolean UI", { timeout: 15000 }, async () => {
  const f = await fixture();
  try {
    const extension = path.join(f.directory, "ui.mjs");
    await writeFile(
      extension,
      `export default function(pi){pi.registerCommand('ask',{description:'select', handler: async (_args,ctx)=>{await ctx.ui.select('Choose',['yes','no'])}})}`,
    );
    const h = host({
      cwd: f.directory,
      env: { ...process.env, PI_CODING_AGENT_DIR: f.agentDir },
      args: ["--extension", extension, ...args],
      allowConfirm: true,
    });
    const { id } = (
      await h.call("subagent", { profile: "coding", prompt: "/ask", foreground: false })
    ).details;
    const result = await h.call("get_subagent_result", { id, timeoutMs: 10000 });
    expect(result.details.records[0].outcome.error.code).toBe("ui_blocked");
  } finally {
    await f.close();
  }
});

test("real Pi confirms only for an opted-in profile, without running any untrusted tool", {
  timeout: 20000,
}, async () => {
  const f = await fixture();
  try {
    const extension = path.join(f.directory, "ui.mjs");
    await writeFile(
      extension,
      `export default function(pi){pi.registerCommand('ask',{description:'confirm', handler: async (_args,ctx)=>{
      if(await ctx.ui.confirm('Approve?','Proceed?')) ctx.ui.notify('confirmed');
    }});}`,
    );
    const h = host({
      cwd: f.directory,
      env: { ...process.env, PI_CODING_AGENT_DIR: f.agentDir },
      args: ["--extension", extension, ...args],
      allowConfirm: true,
    });
    const result = await h.call("subagent", {
      profile: "coding",
      prompt: "/ask",
      foreground: false,
    });
    const final = await h.call("get_subagent_result", { id: result.details.id, timeoutMs: 10000 });
    expect(final.details.records[0].outcome.error?.code).not.toBe("ui_blocked");
    expect(h.events.some((e) => e.value.phase === "ui_confirmed")).toBe(true);
  } finally {
    await f.close();
  }
});

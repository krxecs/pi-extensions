import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { createSubagentsExtension } from "../dist/index.mjs";
import { removeDirectory } from "./cleanup.mjs";
import { savedDefinition, writeSavedDefinition } from "./saved-definitions.mjs";
import { writeSmokeProvider } from "./smoke-provider.mjs";
import { sse } from "./sse.mjs";

// Mirrors the launch resolution: the harness profile configures no explicit CLI, so a launch
// freezes the default RPC entry CLI. Seeded journals carry the same resolved absolute path,
// because takeover dispatches with the frozen value verbatim.
const defaultCliPath = path.join(
  path.dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent/rpc-entry"))),
  "cli.js",
);

/** Extracts the user prompt text from a captured provider request body. */
const promptText = (body) => {
  const parsed = JSON.parse(body);
  const message = parsed.messages.at(-1);
  return message.content.map((part) => part.text ?? "").join("");
};
/** Fixture server routing requests by a `[route:<name>]` marker in the prompt body. */
async function fixture({ routes = {} } = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), "continuation-"));
  const agentDir = path.join(directory, "agent");
  await mkdir(agentDir);
  const bodies = [];
  const gates = new Map();
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      bodies.push(body);
      const route =
        Object.keys(routes).find((name) => body.includes(`[route:${name}]`)) ?? "default";
      // A gated route holds the response until its gate resolves, keeping the run active
      // so tests can observe concurrent controllers and repeated stop/continue.
      const gate = gates.get(route);
      if (gate) await gate.promise;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(sse(routes[route]?.content ?? "BACKGROUND_OK"));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  await writeSmokeProvider(agentDir, server.address().port);
  return {
    directory,
    agentDir,
    bodies,
    requests: () => bodies.length,
    /** Holds the named route until the returned release function is called. */
    gate(name) {
      let release;
      const promise = new Promise((resolve) => {
        release = resolve;
      });
      gates.set(name, { promise });
      return release;
    },
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      await removeDirectory(directory);
    },
  };
}

function host(fixtureDirectory, config = {}, ctxOverrides = {}) {
  const tools = new Map();
  const handlers = new Map();
  const commands = new Map();
  const entries = [];
  const profile = {
    cwd: fixtureDirectory,
    env: { ...process.env, PI_CODING_AGENT_DIR: path.join(fixtureDirectory, "agent") },
    args: ["--provider", "smoke", "--model", "smoke-model"],
  };
  createSubagentsExtension({
    profiles: { coding: profile },
    abortGraceMs: 300,
    ...config,
  })({
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
    registerCommand(name, command) {
      commands.set(name, command);
    },
    on(event, handler) {
      handlers.set(event, handler);
    },
    events: { on() {}, emit() {} },
  });
  const context = () => ({
    cwd: profile.cwd,
    isProjectTrusted: () => true,
    ...ctxOverrides,
    sessionManager: {
      getSessionId: () => "parent-1",
      getEntries: () => entries,
      appendCustomEntry: (customType, data) => {
        entries.push({ type: "custom", customType, data });
        return String(entries.length);
      },
    },
  });
  return {
    async call(input) {
      return tools.get("workflow").execute("call", input, undefined, undefined, context());
    },
    async command(name, text) {
      let notification;
      await commands.get(name).handler(text, {
        ...context(),
        ui: {
          notify: (message) => {
            notification = JSON.parse(message);
          },
        },
      });
      return notification;
    },
    async sessionStart() {
      await handlers.get("session_start")?.(undefined, context());
    },
  };
}

const step = (id, prompt, extra = {}) => ({
  id,
  prompt,
  profile: "coding",
  dependsOn: [],
  ...extra,
});

const STAMP = "2026-12-12T00:00:00.000Z";

/** Seeds an interrupted journal on disk and returns its run id. */
async function seedJournal(
  directory,
  { id, state, steps, attempts, settings: settingsOverride, cwdRequest },
) {
  const root = await realpath(directory);
  const workflowsDir = path.join(root, ".pixt", "workflows");
  await mkdir(workflowsDir, { recursive: true });
  // Multi-step journals carry per-attempt settings frozen at launch resolution; the seed
  // mirrors that shape so takeover revalidation has the frozen snapshot to check.
  const settings = {
    profile: "coding",
    cwd: root,
    // Launch freezes the resolved absolute CLI path; takeover dispatches with it verbatim.
    cliPath: defaultCliPath,
    customArguments: true,
    environment: "configured",
    allowConfirm: false,
    timeoutMs: 600_000,
    abortGraceMs: 300,
    ...settingsOverride,
  };
  const journal = {
    version: 1,
    id,
    scope: "project",
    origin: { sessionId: "old-session", cwd: root },
    cwdRequest,
    state,
    plan: {
      version: 1,
      scope: "project",
      inputs: {},
      inputSchema: { type: "object", properties: {} },
      steps,
    },
    attempts: attempts.map((attempt) => ({ ...attempt, effectiveSettings: settings })),
    createdAt: STAMP,
    updatedAt: STAMP,
  };
  await writeFile(path.join(workflowsDir, `${id}.json`), JSON.stringify(journal));
  return { root, workflowsDir, journal };
}

const continueRequest = (id) => ({ version: 1, action: "continue", params: { id } });
const statusRequest = (id) => ({ version: 1, action: "status", params: { id } });

async function until(fn, { attempts = 400, interval = 25 } = {}) {
  let last;
  for (let attempt = 0; attempt < attempts; attempt++) {
    last = await fn();
    if (last) return last;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  return last;
}

const terminal = (state) => !["active", "stopping"].includes(state);
async function settledStatus(h, id) {
  return until(async () => {
    const status = await h.call(statusRequest(id));
    return terminal(status.details.result?.state) ? status.details.result : undefined;
  });
}

test("human recover retry requires an explicit duplicate-effect acknowledgment and queues a new attempt", {
  timeout: 20000,
}, async () => {
  const f = await fixture();
  try {
    const id = "9f4a0b5c-7e9d-4f6a-ab5d-4c3d2e1f0a9b";
    await seedJournal(f.directory, {
      id,
      state: "interrupted",
      steps: [step("a", "first"), step("b", "second", { dependsOn: ["a"] })],
      attempts: [
        {
          id: "attempt-a",
          stepId: "a",
          state: "uncertain",
          intentAt: STAMP,
          generation: 1,
          observation: {
            kind: "uncertain",
            error: { code: "transport_lost", message: "Controller lost after dispatch intent" },
          },
        },
        { id: "attempt-b", stepId: "b", state: "pending", generation: 1 },
      ],
    });
    const h = host(f.directory);
    const retryParams = {
      id,
      stepId: "a",
      attemptId: "attempt-a",
      decision: "retry",
    };
    // Without the acknowledgment the decision is refused with the duplicate-effect warning.
    const refused = await h.command(
      "workflow",
      JSON.stringify({ version: 1, action: "recover", params: retryParams }),
    );
    expect(refused).toMatchObject({
      version: 1,
      action: "recover",
      ok: false,
      error: { code: "invalid_request" },
    });
    expect(refused.error.message).toContain("duplicate side effects");
    expect(f.requests()).toBe(0);
    // With the acknowledgment a fresh pending attempt is queued and the original evidence
    // is preserved; continue then redispatches the step.
    const retried = await h.command(
      "workflow",
      JSON.stringify({
        version: 1,
        action: "recover",
        params: { ...retryParams, acknowledgeDuplicateEffects: true },
      }),
    );
    expect(retried).toMatchObject({ version: 1, action: "recover", ok: true });
    // The success response restates the duplicate-effect warning even when the
    // acknowledgment is supplied in the same command.
    expect(retried.result.notice).toContain("duplicate side effects");
    expect(retried.result.notice).toContain("call continue");
    const journal = JSON.parse(
      await readFile(path.join(f.directory, ".pixt", "workflows", `${id}.json`), "utf8"),
    );
    expect(journal.attempts.find((attempt) => attempt.id === "attempt-a")).toMatchObject({
      state: "uncertain",
    });
    const queued = journal.attempts.filter((attempt) => attempt.stepId === "a");
    expect(queued).toHaveLength(2);
    expect(queued[1]).toMatchObject({ state: "pending" });
    // The model cannot reach the retry decision either.
    expect(
      (await h.call({ version: 1, action: "recover", params: retryParams })).details.error.code,
    ).toBe("unsupported_method");
    const continued = await h.call(continueRequest(id));
    expect(continued.details.ok).toBe(true);
    const settled = await settledStatus(h, id);
    expect(settled.state).toBe("completed");
    // The retried step dispatched exactly once more, plus the dependent step.
    expect(f.requests()).toBe(2);
  } finally {
    await f.close();
  }
});

test("human recover abandon closes an uncertain attempt and fails the run without redispatch", {
  timeout: 20000,
}, async () => {
  const f = await fixture();
  try {
    const id = "a05b1c6d-8f0e-4a7b-bc6e-5d4e3f2a1b0c";
    await seedJournal(f.directory, {
      id,
      state: "interrupted",
      steps: [step("a", "first"), step("b", "second", { dependsOn: ["a"] })],
      attempts: [
        {
          id: "attempt-a",
          stepId: "a",
          state: "uncertain",
          intentAt: STAMP,
          generation: 1,
          observation: {
            kind: "uncertain",
            error: { code: "transport_lost", message: "Controller lost after dispatch intent" },
          },
        },
        { id: "attempt-b", stepId: "b", state: "pending", generation: 1 },
      ],
    });
    const h = host(f.directory);
    const abandoned = await h.command(
      "workflow",
      JSON.stringify({
        version: 1,
        action: "recover",
        params: { id, stepId: "a", attemptId: "attempt-a", decision: "abandon" },
      }),
    );
    expect(abandoned).toMatchObject({ version: 1, action: "recover", ok: true });
    const status = await h.call(statusRequest(id));
    expect(status.details.result.state).toBe("failed");
    expect(status.details.result.steps[0]).toMatchObject({ id: "a", state: "abandoned" });
    const journal = JSON.parse(
      await readFile(path.join(f.directory, ".pixt", "workflows", `${id}.json`), "utf8"),
    );
    expect(journal.attempts.find((attempt) => attempt.id === "attempt-a")).toMatchObject({
      state: "abandoned",
    });
    // Continue on an abandoned run redispatches nothing; the run settles back to failed.
    const continued = await h.call(continueRequest(id));
    expect(continued.details.ok).toBe(true);
    const settled = await settledStatus(h, id);
    expect(settled.state).toBe("failed");
    expect(settled.steps[0]).toMatchObject({ id: "a", state: "abandoned" });
    expect(f.requests()).toBe(0);
  } finally {
    await f.close();
  }
});

test("continue refuses while this controller owns a live run and repeated stop/continue never redispatch", {
  timeout: 20000,
}, async () => {
  const f = await fixture({ routes: { slow: { content: "SLOW_RESULT" } } });
  const release = f.gate("slow");
  await writeSavedDefinition(f.directory, savedDefinition({ prompt: "[route:slow] slow step" }));
  const h = host(f.directory);
  const launched = await h.call({
    version: 1,
    action: "launch",
    params: { scope: "project", source: { kind: "saved", name: "only", inputs: {} } },
  });
  expect(launched.details.ok).toBe(true);
  const { id } = launched.details.result;
  // The run is active and parked at the gated provider boundary.
  await until(() => f.requests() === 1);
  // Continue against a live lease held by this controller is refused.
  const refused = await h.call(continueRequest(id));
  expect(refused.details).toMatchObject({
    version: 1,
    action: "continue",
    ok: false,
    error: { code: "invalid_state" },
  });
  // Stop commits cancellation; after settle, repeated stop and continue never redispatch.
  await h.call({ version: 1, action: "stop", params: { id } });
  release();
  const settled = await settledStatus(h, id);
  expect(terminal(settled.state)).toBe(true);
  await h.call({ version: 1, action: "stop", params: { id } });
  const again = await h.call(continueRequest(id));
  if (again.details.ok)
    expect(["completed", "failed", "stopped"]).toContain(again.details.result.state);
  expect(f.requests()).toBe(1);
});

test("a stale controller cannot write or dispatch after its lease is fenced", {
  timeout: 20000,
}, async () => {
  const f = await fixture({ routes: { slow: { content: "SLOW_RESULT" } } });
  const release = f.gate("slow");
  await writeSavedDefinition(f.directory, savedDefinition({ prompt: "[route:slow] slow step" }));
  const h = host(f.directory);
  const launched = await h.call({
    version: 1,
    action: "launch",
    params: { scope: "project", source: { kind: "saved", name: "only", inputs: {} } },
  });
  expect(launched.details.ok).toBe(true);
  const { id } = launched.details.result;
  await until(() => f.requests() === 1);
  const journalPath = path.join(f.directory, ".pixt", "workflows", `${id}.json`);
  const journalDir = path.dirname(journalPath);
  const running = JSON.parse(await readFile(journalPath, "utf8"));
  expect(running.state).toBe("active");
  expect(running.attempts[0]).toMatchObject({ state: "running", generation: 1 });
  // A competing controller fences the stale one: a newer generation lease file exists.
  await writeFile(path.join(journalDir, `${id}.lease.2`), "2147483647");
  // The stale controller's stop cannot persist: its generation is fenced.
  const stop = await h.call({ version: 1, action: "stop", params: { id } });
  expect(stop.details).toMatchObject({
    version: 1,
    action: "stop",
    ok: false,
    error: { code: "lease_conflict" },
  });
  // The fenced journal is untouched: no cancellation was journaled.
  const afterStop = JSON.parse(await readFile(journalPath, "utf8"));
  expect(afterStop.attempts[0].state).toBe("running");
  expect(afterStop.attempts[0].cancellationRequestedAt).toBeUndefined();
  // The late observation also cannot land: releasing the gate yields nothing durable.
  release();
  await new Promise((resolve) => setTimeout(resolve, 500));
  const afterSettle = JSON.parse(await readFile(journalPath, "utf8"));
  expect(afterSettle.attempts[0].state).toBe("running");
  expect(afterSettle.attempts[0].observation).toBeUndefined();
  expect(f.requests()).toBe(1);
  // A fresh controller takes over the fenced run: the dispatched attempt has no durable
  // observation, so the takeover strands it to uncertain and only a human can decide.
  const h2 = host(f.directory);
  const continued = await h2.call(continueRequest(id));
  expect(continued.details).toMatchObject({
    version: 1,
    action: "continue",
    ok: false,
    error: { code: "human_decision_required" },
  });
  const afterTakeover = JSON.parse(await readFile(journalPath, "utf8"));
  expect(afterTakeover.state).toBe("interrupted");
  expect(afterTakeover.attempts[0]).toMatchObject({ state: "uncertain" });
  expect(f.requests()).toBe(1);
});

test("a session without scope authorization cannot read or continue another session's run", {
  timeout: 20000,
}, async () => {
  const f = await fixture();
  try {
    const id = "9f4a2c1e-7b3d-4e5f-8a6b-1c2d3e4f5a6b";
    await seedJournal(f.directory, {
      id,
      state: "interrupted",
      steps: [step("a", "first")],
      attempts: [
        {
          id: "attempt-a",
          stepId: "a",
          state: "uncertain",
          intentAt: STAMP,
          generation: 1,
          observation: { kind: "error", error: { code: "transport_lost", message: "lost" } },
        },
      ],
    });
    // The same project, but a session that is no longer trusted: its scope search
    // covers user scope only, so the project-scoped journal is invisible without
    // leaking whether it exists.
    const untrusted = host(f.directory, {}, { isProjectTrusted: () => false });
    const untrustedStatus = await untrusted.call(statusRequest(id));
    expect(untrustedStatus.details).toMatchObject({ ok: false, error: { code: "unknown_run" } });
    const untrustedContinue = await untrusted.call(continueRequest(id));
    expect(untrustedContinue.details).toMatchObject({
      ok: false,
      error: { code: "unknown_run" },
    });
    // A session in a different project: the journal is invisible to its scope search.
    const otherDirectory = path.join(f.directory, "other-project");
    await mkdir(otherDirectory);
    const outsider = host(otherDirectory);
    const outsiderStatus = await outsider.call(statusRequest(id));
    expect(outsiderStatus.details).toMatchObject({ ok: false, error: { code: "unknown_run" } });
    const outsiderContinue = await outsider.call(continueRequest(id));
    expect(outsiderContinue.details).toMatchObject({ ok: false, error: { code: "unknown_run" } });
    expect(f.requests()).toBe(0);
  } finally {
    await f.close();
  }
});

test("continue on a journal leased by a live controller fails with lease_conflict", {
  timeout: 20000,
}, async () => {
  const f = await fixture();
  try {
    const id = "b16c2d7e-9a1f-4b8c-cd7f-6e5f4a3b2c1d";
    await seedJournal(f.directory, {
      id,
      state: "interrupted",
      steps: [step("a", "first")],
      attempts: [{ id: "attempt-a", stepId: "a", state: "pending", generation: 1 }],
    });
    // Hand a live lease to this very process: another controller owns the run.
    const workflowsDir = path.join(f.directory, ".pixt", "workflows");
    await writeFile(path.join(workflowsDir, `${id}.lease.1`), String(process.pid));
    const h = host(f.directory);
    const refused = await h.call(continueRequest(id));
    expect(refused.details).toMatchObject({
      version: 1,
      action: "continue",
      ok: false,
      error: { code: "lease_conflict" },
    });
    expect(f.requests()).toBe(0);
  } finally {
    await f.close();
  }
});

test("continue rejects a run whose frozen workspace no longer resolves", {
  timeout: 20000,
}, async () => {
  const f = await fixture();
  try {
    const id = "c27d3e8f-0b2a-4c9d-de8a-7f6a5b4c3d2e";
    await seedJournal(f.directory, {
      id,
      state: "interrupted",
      steps: [step("a", "first")],
      attempts: [{ id: "attempt-a", stepId: "a", state: "pending", generation: 1 }],
      settings: { cwd: path.join(f.directory, "vanished") },
    });
    const h = host(f.directory);
    const refused = await h.call(continueRequest(id));
    expect(refused.details).toMatchObject({
      version: 1,
      action: "continue",
      ok: false,
      error: { code: "unauthorized" },
    });
    expect(f.requests()).toBe(0);
  } finally {
    await f.close();
  }
});

test("continue rejects a run whose profile is no longer configured", {
  timeout: 20000,
}, async () => {
  const f = await fixture();
  try {
    const id = "d38e4f9a-1c3b-4d0e-ef9b-8a7b6c5d4e3f";
    await seedJournal(f.directory, {
      id,
      state: "interrupted",
      steps: [step("a", "first")],
      attempts: [{ id: "attempt-a", stepId: "a", state: "pending", generation: 1 }],
    });
    const h = host(f.directory, { profiles: {} });
    const refused = await h.call(continueRequest(id));
    expect(refused.details).toMatchObject({
      version: 1,
      action: "continue",
      ok: false,
      error: { code: "invalid_request" },
    });
    expect(f.requests()).toBe(0);
  } finally {
    await f.close();
  }
});

test("continue rejects unavailable frozen tools before redispatch", {
  timeout: 20000,
}, async () => {
  const f = await fixture();
  try {
    const id = "0e5f6a1b-3c4d-4e2f-ab1c-0d9e8f7a6b5c";
    await seedJournal(f.directory, {
      id,
      state: "interrupted",
      steps: [step("a", "first")],
      attempts: [{ id: "attempt-a", stepId: "a", state: "pending", generation: 1 }],
      settings: { tools: { allow: ["unavailable-tool"] } },
    });
    const h = host(f.directory);
    const refused = await h.call(continueRequest(id));

    expect(refused.details).toMatchObject({
      version: 1,
      action: "continue",
      ok: false,
      error: { code: "invalid_request", message: "Unavailable workflow tool: unavailable-tool" },
    });
    const journal = JSON.parse(
      await readFile(path.join(f.directory, ".pixt", "workflows", `${id}.json`), "utf8"),
    );
    expect(journal.state).toBe("interrupted");
    expect(journal.attempts[0].state).toBe("pending");
    expect(f.requests()).toBe(0);
  } finally {
    await f.close();
  }
});

test("takeover applies frozen profile tool filters instead of changed profile arguments", {
  timeout: 20000,
}, async () => {
  const f = await fixture();
  try {
    const id = "1f6a7b2c-4d5e-4f30-bc2d-1e0f9a8b7c6d";
    await seedJournal(f.directory, {
      id,
      state: "interrupted",
      steps: [step("a", "first")],
      attempts: [{ id: "attempt-a", stepId: "a", state: "pending", generation: 1 }],
      settings: { tools: { deny: ["read"] } },
    });
    const profile = {
      cwd: f.directory,
      env: { ...process.env, PI_CODING_AGENT_DIR: f.agentDir },
      args: ["--provider", "smoke", "--model", "smoke-model", "--exclude-tools", "write"],
    };
    const h = host(f.directory, { profiles: { coding: profile } });
    const continued = await h.call(continueRequest(id));
    expect(continued.details).toMatchObject({ ok: true, action: "continue" });
    const settled = await settledStatus(h, id);
    expect(settled.state).toBe("completed");
    const journal = JSON.parse(
      await readFile(path.join(f.directory, ".pixt", "workflows", `${id}.json`), "utf8"),
    );
    expect(journal.attempts[0].effectiveSettings.tools).toEqual({ deny: ["read"] });
    const request = JSON.parse(f.bodies[0]);
    const toolNames = request.tools.map(({ function: tool }) => tool.name);
    expect(toolNames).not.toContain("read");
    expect(toolNames).toContain("write");
  } finally {
    await f.close();
  }
});

test("continue normalizes a stranded dispatched attempt to uncertain and demands a human decision", {
  timeout: 20000,
}, async () => {
  const f = await fixture();
  try {
    const id = "e49f5a0b-2d4c-4e1f-fa0c-9b8c7d6e5f4a";
    await seedJournal(f.directory, {
      id,
      state: "active",
      steps: [step("a", "first")],
      // The crash signature: intent recorded, attempt running, no terminal observation.
      attempts: [
        { id: "attempt-a", stepId: "a", state: "running", intentAt: STAMP, generation: 1 },
      ],
    });
    const h = host(f.directory);
    const refused = await h.call(continueRequest(id));
    expect(refused.details).toMatchObject({
      version: 1,
      action: "continue",
      ok: false,
      error: { code: "human_decision_required" },
    });
    const journal = JSON.parse(
      await readFile(path.join(f.directory, ".pixt", "workflows", `${id}.json`), "utf8"),
    );
    expect(journal.attempts[0]).toMatchObject({ state: "uncertain" });
    expect(f.requests()).toBe(0);
  } finally {
    await f.close();
  }
});

test("human recover attests an uncertain attempt, preserves the original evidence, and continue resumes from the attested output", {
  timeout: 20000,
}, async () => {
  const f = await fixture();
  try {
    const id = "8e3f9a4b-6d8c-4e5f-af4c-3b2c1d0e9f8a";
    await seedJournal(f.directory, {
      id,
      state: "interrupted",
      steps: [
        step("a", "first"),
        step("b", "consume", { dependsOn: ["a"], resultRefs: [{ stepId: "a" }] }),
      ],
      attempts: [
        {
          id: "attempt-a",
          stepId: "a",
          state: "uncertain",
          intentAt: STAMP,
          generation: 1,
          observation: {
            kind: "uncertain",
            error: { code: "transport_lost", message: "Controller lost after dispatch intent" },
          },
        },
        { id: "attempt-b", stepId: "b", state: "pending", generation: 1 },
      ],
    });
    const h = host(f.directory);
    const envelope = {
      version: 1,
      action: "recover",
      params: {
        id,
        stepId: "a",
        attemptId: "attempt-a",
        decision: "attest",
        actor: "alice",
        evidence: "checked the provider dashboard by hand",
        result: "RESULT_A",
      },
    };
    const recovered = await h.command("workflow", JSON.stringify(envelope));
    expect(recovered).toMatchObject({ version: 1, action: "recover", ok: true });
    // The model-facing tool cannot attest: the same envelope is unsupported there.
    expect((await h.call(envelope)).details).toEqual({
      version: 1,
      action: "recover",
      ok: false,
      error: { code: "unsupported_method", message: "Unsupported workflow action" },
    });
    const status = await h.call(statusRequest(id));
    expect(status.details.result.state).toBe("interrupted");
    expect(status.details.result.steps).toMatchObject([
      {
        id: "a",
        state: "succeeded_attested",
        attestation: { actor: "alice", evidence: "checked the provider dashboard by hand" },
      },
      { id: "b", state: "pending" },
    ]);
    // Status reports the attested provenance separately and keeps the full attempt history,
    // so the original uncertainty stays inspectable by attempt id.
    expect(status.details.result.steps[0].provenance).toEqual({ kind: "attested" });
    const history = status.details.result.steps[0].attempts;
    expect(history).toHaveLength(2);
    expect(history[0]).toMatchObject({
      id: "attempt-a",
      state: "uncertain",
      error: { code: "transport_lost" },
    });
    expect(history[1]).toMatchObject({
      state: "succeeded_attested",
      attestation: { actor: "alice" },
    });
    const journal = JSON.parse(
      await readFile(path.join(f.directory, ".pixt", "workflows", `${id}.json`), "utf8"),
    );
    // The original uncertain attempt stays as preserved evidence.
    expect(journal.attempts.find((attempt) => attempt.id === "attempt-a")).toMatchObject({
      state: "uncertain",
    });
    const attested = journal.attempts.find((attempt) => attempt.state === "succeeded_attested");
    expect(attested).toMatchObject({
      stepId: "a",
      attestation: { actor: "alice", evidence: "checked the provider dashboard by hand" },
      observation: { kind: "observed", result: "RESULT_A" },
    });
    expect(typeof attested.attestation.attestedAt).toBe("string");
    // Continue reuses the attested output and dispatches only the dependent step.
    const continued = await h.call(continueRequest(id));
    expect(continued.details.ok).toBe(true);
    const settled = await settledStatus(h, id);
    expect(settled.state).toBe("completed");
    expect(f.requests()).toBe(1);
    const results = await h.call({ version: 1, action: "results", params: { id } });
    expect(results.details.result.items).toMatchObject([
      { stepId: "a", provenance: "attested", result: "RESULT_A" },
      { stepId: "b", provenance: "observed" },
    ]);
  } finally {
    await f.close();
  }
});

test("continue reports uncertain attempts as pending human-decision controls without dispatching", {
  timeout: 20000,
}, async () => {
  const f = await fixture();
  try {
    const id = "7d2e8f3a-5c7b-4d4e-9e3f-2a1b0c9d8e7f";
    await seedJournal(f.directory, {
      id,
      state: "interrupted",
      steps: [
        step("a", "first"),
        step("b", "consume", { dependsOn: ["a"], resultRefs: [{ stepId: "a" }] }),
      ],
      attempts: [
        {
          id: "attempt-a",
          stepId: "a",
          state: "uncertain",
          intentAt: STAMP,
          generation: 1,
          observation: {
            kind: "uncertain",
            error: { code: "transport_lost", message: "Controller lost after dispatch intent" },
          },
        },
        { id: "attempt-b", stepId: "b", state: "pending", generation: 1 },
      ],
    });
    const h = host(f.directory);
    const continued = await h.call(continueRequest(id));
    expect(continued.details.ok).toBe(false);
    expect(continued.details.error.code).toBe("human_decision_required");
    expect(continued.details.error.details).toMatchObject({
      pendingControls: [
        { stepId: "a", attemptId: "attempt-a", options: ["abandon", "attest", "retry"] },
      ],
    });
    // Nothing dispatched and the run keeps its interrupted state and evidence.
    expect(f.requests()).toBe(0);
    const status = await h.call(statusRequest(id));
    expect(status.details.result.state).toBe("interrupted");
    expect(status.details.result.steps).toMatchObject([
      { id: "a", state: "uncertain" },
      { id: "b", state: "pending" },
    ]);
  } finally {
    await f.close();
  }
});

test("continue redispatches pending steps of an interrupted run and reuses verified outputs", {
  timeout: 20000,
}, async () => {
  const f = await fixture({ routes: { b: { content: "RESULT_B" } } });
  try {
    const id = "5c1d9a2e-4b6f-4a3c-8d2e-1f0a9b8c7d6e";
    await seedJournal(f.directory, {
      id,
      state: "interrupted",
      steps: [
        step("a", "first"),
        step("b", "consume XYZQ", { dependsOn: ["a"], resultRefs: [{ stepId: "a" }] }),
      ],
      attempts: [
        {
          id: "attempt-a",
          stepId: "a",
          state: "succeeded_observed",
          intentAt: STAMP,
          generation: 1,
          observation: { kind: "observed", result: "RESULT_A" },
        },
        { id: "attempt-b", stepId: "b", state: "pending", generation: 1 },
      ],
    });
    const h = host(f.directory);
    const continued = await h.call(continueRequest(id));
    expect(continued.details.ok).toBe(true);
    expect(continued.details.result).toMatchObject({ state: "active" });
    const status = await settledStatus(h, id);
    expect(status.state).toBe("completed");
    expect(status.steps).toMatchObject([
      { id: "a", state: "succeeded_observed", attemptId: "attempt-a" },
      { id: "b", state: "succeeded_observed", attemptId: "attempt-b" },
    ]);
    // Only the never-dispatched dependent reached the provider, with the verified result.
    expect(f.requests()).toBe(1);
    const prompt = promptText(f.bodies[0]);
    expect(prompt).toContain("consume XYZQ");
    expect(prompt).toContain('"value":"RESULT_A"');
  } finally {
    await f.close();
  }
});

test("continue never dispatches the pending siblings of a failed run", {
  timeout: 20000,
}, async () => {
  const f = await fixture();
  try {
    const id = "b7d2c4e6-8f0a-4b1c-9d3e-5f7a9c1e3b5d";
    await seedJournal(f.directory, {
      id,
      state: "failed",
      steps: [step("a", "first"), step("b", "independent sibling")],
      attempts: [
        {
          id: "attempt-a",
          stepId: "a",
          state: "failed_observed",
          intentAt: STAMP,
          generation: 1,
          observation: {
            kind: "observed",
            error: { code: "result_invalid", message: "Result did not match the schema" },
          },
        },
        { id: "attempt-b", stepId: "b", state: "pending", generation: 1 },
      ],
    });
    const h = host(f.directory);
    // A failed run is a terminal verdict: continue reports it without dispatching the
    // never-dispatched sibling, which would carry real side effects for a doomed run.
    const continued = await h.call(continueRequest(id));
    expect(continued.details.ok).toBe(true);
    expect(continued.details.result.state).toBe("failed");
    expect(f.requests()).toBe(0);
    expect((await settledStatus(h, id)).state).toBe("failed");
    expect(f.requests()).toBe(0);
  } finally {
    await f.close();
  }
});

test("recover attest rejects a result that violates the step output schema", {
  timeout: 20000,
}, async () => {
  const f = await fixture();
  try {
    const id = "c9e4a6b8-0d2f-4e3a-b5c7-1d9f3a5b7c9e";
    await seedJournal(f.directory, {
      id,
      state: "interrupted",
      steps: [
        step("a", "first", {
          outputSchema: {
            type: "object",
            properties: { answer: { type: "string" } },
            required: ["answer"],
            additionalProperties: false,
          },
        }),
      ],
      attempts: [
        {
          id: "attempt-a",
          stepId: "a",
          state: "uncertain",
          intentAt: STAMP,
          generation: 1,
          observation: {
            kind: "uncertain",
            error: { code: "transport_lost", message: "Controller lost after dispatch intent" },
          },
        },
      ],
    });
    const h = host(f.directory);
    const envelope = (result) =>
      JSON.stringify({
        version: 1,
        action: "recover",
        params: {
          id,
          stepId: "a",
          attemptId: "attempt-a",
          decision: "attest",
          actor: "alice",
          evidence: "hand-checked the provider transcript",
          result,
        },
      });
    // Dependents consume attested results through resultRefs, so an attestation must be
    // schema-conforming just like an observed result.
    const rejected = await h.command("workflow", envelope("not the schema"));
    expect(rejected).toMatchObject({
      version: 1,
      action: "recover",
      ok: false,
      error: { code: "result_invalid" },
    });
    // The rejected attestation leaves no new attempt: the original evidence stands.
    const journal = JSON.parse(
      await readFile(path.join(f.directory, ".pixt", "workflows", `${id}.json`), "utf8"),
    );
    expect(journal.attempts).toHaveLength(1);
    expect(journal.attempts[0]).toMatchObject({ id: "attempt-a", state: "uncertain" });
    expect(f.requests()).toBe(0);
    const accepted = await h.command("workflow", envelope(JSON.stringify({ answer: "42" })));
    expect(accepted).toMatchObject({ version: 1, action: "recover", ok: true });
  } finally {
    await f.close();
  }
});

test("continue re-resolves a run-level cwd override recorded at launch", {
  timeout: 20000,
}, async () => {
  const f = await fixture();
  try {
    const id = "d1f3b5c7-2e4a-4f6b-8d0c-3e5a7b9c1d3f";
    await mkdir(path.join(f.directory, "workdir"), { recursive: true });
    const root = await realpath(f.directory);
    await seedJournal(f.directory, {
      id,
      state: "interrupted",
      cwdRequest: "workdir",
      steps: [step("a", "workdir probe")],
      attempts: [{ id: "attempt-a", stepId: "a", state: "pending", generation: 1 }],
      settings: { cwd: path.join(root, "workdir") },
    });
    const h = host(f.directory);
    // The launch recorded the run-level cwd request in the journal, so takeover re-resolves
    // the same request and the dispatch fence accepts the frozen workspace.
    const continued = await h.call(continueRequest(id));
    expect(continued.details.ok).toBe(true);
    const settled = await settledStatus(h, id);
    expect(settled.state).toBe("completed");
    expect(f.requests()).toBe(1);
  } finally {
    await f.close();
  }
});

const SUBAGENTS_EXT_URL = new URL("../dist/index.mjs", import.meta.url).href;

const CONTROLLER_WORKER_SOURCE = `
import { readFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { createInterface } from "node:readline";

const crashWindow = process.env.CRASH_WINDOW;
if (crashWindow) {
  const req = createRequire(import.meta.url);
  const fsp = req("node:fs/promises");
  const origRename = fsp.rename;
  let tripped = false;
  fsp.rename = async (src, dest) => {
    if (!tripped && dest.endsWith(".json") && !dest.includes(".lease.")) {
      const journal = JSON.parse(readFileSync(src, "utf8"));
      if (
        crashWindow === "intent-before-dispatch" &&
        journal.attempts?.some((a) => a.state === "running" && a.intentAt && !a.observation)
      ) {
        tripped = true;
        await origRename(src, dest);
        process.kill(process.pid, "SIGKILL");
      }
      if (
        crashWindow === "observation-before-durable-write" &&
        journal.attempts?.some(
          (a) => a.state === "succeeded_observed" && a.observation?.kind === "observed",
        )
      ) {
        tripped = true;
        process.kill(process.pid, "SIGKILL");
      }
    }
    return origRename(src, dest);
  };
  syncBuiltinESMExports();
}

const { createSubagentsExtension } = await import(process.env.SUBAGENTS_EXT_URL);
const directory = process.env.WORK_DIR;
const agentDir = process.env.AGENT_DIR;
const sessionId = process.env.SESSION_ID ?? "controller-session";
const tools = new Map();
const commands = new Map();
const entries = [];
const profile = {
  cwd: directory,
  env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
  args: ["--provider", "smoke", "--model", "smoke-model"],
};
createSubagentsExtension({ profiles: { coding: profile }, abortGraceMs: 300 })({
  registerTool(tool) {
    tools.set(tool.name, tool);
  },
  registerCommand(name, command) {
    commands.set(name, command);
  },
  on() {},
  events: { on() {}, emit() {} },
});
const context = () => ({
  cwd: directory,
  isProjectTrusted: () => true,
  sessionManager: {
    getSessionId: () => sessionId,
    getEntries: () => entries,
    appendCustomEntry: (customType, data) => {
      entries.push({ type: "custom", customType, data });
      return String(entries.length);
    },
  },
});

const rl = createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  const { seq, op, payload } = JSON.parse(line);
  try {
    let result;
    if (op === "call") {
      result = await tools.get("workflow").execute("call", payload, undefined, undefined, context());
    } else if (op === "command") {
      let notification;
      await commands.get(payload.name).handler(payload.text, {
        ...context(),
        ui: {
          notify: (message) => {
            notification = JSON.parse(message);
          },
        },
      });
      result = notification;
    }
    process.stdout.write(JSON.stringify({ seq, ok: true, result }) + "\\n");
  } catch (error) {
    process.stdout.write(
      JSON.stringify({
        seq,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }) + "\\n",
    );
  }
});
`;

async function spawnController(directory, agentDir, { sessionId = "parent-1", crashWindow } = {}) {
  const workerPath = path.join(
    directory,
    `controller-${sessionId}-${Date.now()}-${Math.random().toString(16).slice(2)}.mjs`,
  );
  await writeFile(workerPath, CONTROLLER_WORKER_SOURCE);
  const child = spawn(process.execPath, [workerPath], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      SUBAGENTS_EXT_URL,
      WORK_DIR: directory,
      AGENT_DIR: agentDir,
      SESSION_ID: sessionId,
      ...(crashWindow ? { CRASH_WINDOW: crashWindow } : {}),
    },
  });
  let seq = 0;
  const pending = new Map();
  let exited = false;
  const exitPromise = new Promise((resolve) => {
    child.once("exit", (code, signal) => {
      exited = true;
      for (const [, entry] of pending) {
        entry.reject(new Error(`Controller exited (${code ?? signal})`));
      }
      pending.clear();
      resolve({ code, signal });
    });
  });
  const rl = createInterface({ input: child.stdout });
  rl.on("line", (line) => {
    const msg = JSON.parse(line);
    const entry = pending.get(msg.seq);
    if (!entry) return;
    pending.delete(msg.seq);
    if (msg.ok) entry.resolve(msg.result);
    else entry.reject(new Error(msg.error));
  });
  const send = (op, payload) =>
    new Promise((resolve, reject) => {
      if (exited) {
        reject(new Error("Controller already exited"));
        return;
      }
      const id = ++seq;
      pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ seq: id, op, payload })}\n`);
    });
  return {
    pid: child.pid,
    exitPromise,
    call: (input) => send("call", input),
    command: (name, text) => send("command", { name, text }),
    async crash() {
      if (!exited) child.kill("SIGKILL");
      return exitPromise;
    },
    async close() {
      if (!exited) {
        child.kill("SIGKILL");
        await exitPromise;
      }
    },
  };
}

async function waitForStaleCrashJournal(directory) {
  return until(async () => {
    const wfDir = path.join(directory, ".pixt", "workflows");
    const entries = await readdir(wfDir).catch(() => []);
    const runJson = entries.find((name) => name.endsWith(".json"));
    if (!runJson) return undefined;
    const journal = JSON.parse(await readFile(path.join(wfDir, runJson), "utf8"));
    return journal.attempts?.[0]?.intentAt ? { id: journal.id, journal } : undefined;
  });
}

async function raceTakeoverForDecision(id, c2, c3) {
  const race = await Promise.all([c2.call(continueRequest(id)), c3.call(continueRequest(id))]);
  expect(race.some((r) => r.details.error?.code === "human_decision_required")).toBe(true);
  for (const r of race) {
    expect(r.details.ok).toBe(false);
    expect(["human_decision_required", "lease_conflict"]).toContain(r.details.error?.code);
  }
}

test("real controller crashes at intent-before-dispatch, dispatch-before-observation, and observation-before-durable-write recover safely across stale leases and competing controllers", {
  timeout: 60000,
}, async () => {
  // 1. Crash at intent-before-dispatch: intent durable, 0 provider requests, stale lease left on disk.
  {
    const f = await fixture({
      routes: { stepA: { content: "RESULT_A" }, stepB: { content: "RESULT_B" } },
    });
    const controllers = [];
    try {
      await writeSavedDefinition(
        f.directory,
        savedDefinition({
          steps: [
            step("a", "[route:stepA] step a"),
            step("b", "[route:stepB] step b", { dependsOn: ["a"], resultRefs: [{ stepId: "a" }] }),
          ],
        }),
      );
      const c1 = await spawnController(f.directory, f.agentDir, {
        sessionId: "c1-intent",
        crashWindow: "intent-before-dispatch",
      });
      controllers.push(c1);
      const launched = await c1.call({
        version: 1,
        action: "launch",
        params: { scope: "project", source: { kind: "saved", name: "only", inputs: {} } },
      });
      expect(launched.details.ok).toBe(true);
      await c1.exitPromise;
      expect(f.requests()).toBe(0);
      const found = await waitForStaleCrashJournal(f.directory);
      expect(found.journal.state).toBe("active");
      expect(found.journal.attempts[0]).toMatchObject({ state: "running", generation: 1 });
      expect(
        await readFile(path.join(f.directory, ".pixt", "workflows", `${found.id}.lease.1`), "utf8"),
      ).toBe(String(c1.pid));

      const c2 = await spawnController(f.directory, f.agentDir, { sessionId: "c2-restart" });
      const c3 = await spawnController(f.directory, f.agentDir, { sessionId: "c3-competing" });
      controllers.push(c2, c3);
      await raceTakeoverForDecision(found.id, c2, c3);
      expect(f.requests()).toBe(0);

      const retried = await c2.command(
        "workflow",
        JSON.stringify({
          version: 1,
          action: "recover",
          params: {
            id: found.id,
            stepId: "a",
            attemptId: found.journal.attempts[0].id,
            decision: "retry",
            acknowledgeDuplicateEffects: true,
          },
        }),
      );
      expect(retried.ok).toBe(true);
      const releaseA = f.gate("stepA");
      const activeRace = await Promise.all([
        c2.call(continueRequest(found.id)),
        c3.call(continueRequest(found.id)),
      ]);
      expect(activeRace.filter((r) => r.details.ok)).toHaveLength(1);
      expect(activeRace.filter((r) => r.details.error?.code === "lease_conflict")).toHaveLength(1);
      const winner = activeRace[0].details.ok ? c2 : c3;
      await until(() => f.requests() === 1);
      releaseA();
      const settled = await settledStatus(winner, found.id);
      expect(settled.state).toBe("completed");
      expect(f.requests()).toBe(2);
    } finally {
      await Promise.all(controllers.map((c) => c.close()));
      await f.close();
    }
  }

  // 2. Crash at dispatch-before-observation: real Pi RPC child in flight, controller SIGKILLed.
  {
    const f = await fixture({
      routes: { slow: { content: "SLOW_OK" }, stepB: { content: "FINAL_OK" } },
    });
    const controllers = [];
    let releaseSlow;
    let releaseB;
    try {
      await writeSavedDefinition(
        f.directory,
        savedDefinition({
          steps: [
            step("a", "[route:slow] first"),
            step("b", "[route:stepB] second", { dependsOn: ["a"], resultRefs: [{ stepId: "a" }] }),
          ],
        }),
      );
      releaseSlow = f.gate("slow");
      const c1 = await spawnController(f.directory, f.agentDir, { sessionId: "c1-dispatch" });
      controllers.push(c1);
      const launched = await c1.call({
        version: 1,
        action: "launch",
        params: { scope: "project", source: { kind: "saved", name: "only", inputs: {} } },
      });
      expect(launched.details.ok).toBe(true);
      const { id } = launched.details.result;
      await until(() => f.requests() === 1);
      await c1.crash();
      releaseSlow();

      const c2 = await spawnController(f.directory, f.agentDir, { sessionId: "c2-restart" });
      const c3 = await spawnController(f.directory, f.agentDir, { sessionId: "c3-competing" });
      controllers.push(c2, c3);
      await raceTakeoverForDecision(id, c2, c3);
      expect(f.requests()).toBe(1);

      const afterTakeover = JSON.parse(
        await readFile(path.join(f.directory, ".pixt", "workflows", `${id}.json`), "utf8"),
      );
      const attested = await c2.command(
        "workflow",
        JSON.stringify({
          version: 1,
          action: "recover",
          params: {
            id,
            stepId: "a",
            attemptId: afterTakeover.attempts[0].id,
            decision: "attest",
            actor: "alice",
            evidence: "verified dispatched child outcome",
            result: "ATTESTED_A",
          },
        }),
      );
      expect(attested.ok).toBe(true);
      releaseB = f.gate("stepB");
      const resumeRace = await Promise.all([
        c2.call(continueRequest(id)),
        c3.call(continueRequest(id)),
      ]);
      expect(resumeRace.filter((r) => r.details.ok)).toHaveLength(1);
      expect(resumeRace.filter((r) => r.details.error?.code === "lease_conflict")).toHaveLength(1);
      const winner = resumeRace[0].details.ok ? c2 : c3;
      await until(() => f.requests() === 2);
      releaseB();
      const settled = await settledStatus(winner, id);
      expect(settled.state).toBe("completed");
      expect(f.requests()).toBe(2);
    } finally {
      releaseSlow?.();
      releaseB?.();
      await Promise.all(controllers.map((c) => c.close()));
      await f.close();
    }
  }

  // 3. Crash at observation-before-durable-write: observation received from Pi, SIGKILL before journal rename.
  {
    const f = await fixture({
      routes: { stepA: { content: "OBS_A" }, stepB: { content: "OBS_B" } },
    });
    const controllers = [];
    try {
      await writeSavedDefinition(
        f.directory,
        savedDefinition({
          steps: [
            step("a", "[route:stepA] first"),
            step("b", "[route:stepB] second", { dependsOn: ["a"], resultRefs: [{ stepId: "a" }] }),
          ],
        }),
      );
      const c1 = await spawnController(f.directory, f.agentDir, {
        sessionId: "c1-obs",
        crashWindow: "observation-before-durable-write",
      });
      controllers.push(c1);
      const launched = await c1.call({
        version: 1,
        action: "launch",
        params: { scope: "project", source: { kind: "saved", name: "only", inputs: {} } },
      });
      expect(launched.details.ok).toBe(true);
      const { id } = launched.details.result;
      await c1.exitPromise;
      expect(f.requests()).toBe(1);
      const onDisk = JSON.parse(
        await readFile(path.join(f.directory, ".pixt", "workflows", `${id}.json`), "utf8"),
      );
      expect(onDisk.state).toBe("active");
      expect(onDisk.attempts[0]).toMatchObject({ state: "running", generation: 1 });
      expect(onDisk.attempts[0].observation).toBeUndefined();

      const c2 = await spawnController(f.directory, f.agentDir, { sessionId: "c2-restart" });
      const c3 = await spawnController(f.directory, f.agentDir, { sessionId: "c3-competing" });
      controllers.push(c2, c3);
      await raceTakeoverForDecision(id, c2, c3);
      expect(f.requests()).toBe(1);
      const afterTakeover = JSON.parse(
        await readFile(path.join(f.directory, ".pixt", "workflows", `${id}.json`), "utf8"),
      );
      expect(afterTakeover.attempts[0].generation).toBeGreaterThanOrEqual(2);
      expect(afterTakeover.attempts[0].state).toBe("uncertain");
    } finally {
      await Promise.all(controllers.map((c) => c.close()));
      await f.close();
    }
  }
});

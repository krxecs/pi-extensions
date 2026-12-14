import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { createSubagentsExtension } from "../dist/index.mjs";
import { removeDirectory } from "./cleanup.mjs";
import { savedDefinition, writeSavedDefinition } from "./saved-definitions.mjs";
import { writeSmokeProvider } from "./smoke-provider.mjs";
import { sse } from "./sse.mjs";

const PLAN_MARK = "PLAN_MARK";
const PLAN_STEPS = [
  { id: "only", prompt: "Reply BACKGROUND_OK", profile: "coding", dependsOn: [] },
];
const PLAN_CONTENT = JSON.stringify({ steps: PLAN_STEPS });

async function fixture({ plannerDelayMs = 0, plannerContent = PLAN_CONTENT } = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), "planner-workflow-"));
  const agentDir = path.join(directory, "agent");
  await mkdir(agentDir);
  const plannerBodies = [];
  let codingRequests = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const isPlanner = body.includes(PLAN_MARK);
      if (isPlanner) plannerBodies.push(body);
      else codingRequests++;
      const delay = isPlanner ? plannerDelayMs : 0;
      const content = isPlanner ? plannerContent : "BACKGROUND_OK";
      res.writeHead(200, { "content-type": "text/event-stream" });
      setTimeout(() => res.end(sse(content)), delay);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  await writeSmokeProvider(agentDir, server.address().port);
  return {
    directory,
    agentDir,
    plannerBodies,
    plannerRequests: () => plannerBodies.length,
    codingRequests: () => codingRequests,
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      await removeDirectory(directory);
    },
  };
}

function host(profile, { planner = false, plannerDeadlineMs, trusted = true } = {}) {
  const tools = new Map();
  const commands = new Map();
  const handlers = new Map();
  const profiles = { coding: profile };
  if (planner) profiles.planner = profile;
  createSubagentsExtension({
    profiles,
    abortGraceMs: 300,
    ...(planner ? { plannerProfile: "planner" } : {}),
    ...(plannerDeadlineMs === undefined ? {} : { plannerDeadlineMs }),
  })({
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
      on() {},
      emit() {},
    },
  });
  const context = () => ({
    cwd: profile.cwd,
    isProjectTrusted: () => trusted,
    sessionManager: { getSessionId: () => "parent-1" },
  });
  return {
    async command(text) {
      let notification;
      await commands.get("workflow").handler(text, {
        ...context(),
        ui: {
          notify: (message) => {
            notification = JSON.parse(message);
          },
        },
      });
      return notification;
    },
    async call(input) {
      return tools.get("workflow").execute("call", input, undefined, undefined, context());
    },
  };
}

const profileFor = (fixtureDirectory) => ({
  cwd: fixtureDirectory,
  env: { ...process.env, PI_CODING_AGENT_DIR: path.join(fixtureDirectory, "agent") },
  args: ["--provider", "smoke", "--model", "smoke-model"],
});

const journalPath = async (directory, id) =>
  path.join(await realpath(directory), ".pixt", "workflows", `${id}.json`);

async function waitForStatus(handle, id, attempts = 200) {
  let status;
  for (let attempt = 0; attempt < attempts; attempt++) {
    status = await handle.call({ version: 1, action: "status", params: { id } });
    if (!["queued", "active"].includes(status.details.result.state)) return status;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`workflow did not settle: ${JSON.stringify(status)}`);
}

const oneOffLaunch = (instructions, inputs = {}, extra = {}) => ({
  version: 1,
  action: "launch",
  params: { scope: "project", source: { kind: "oneOff", instructions, inputs }, ...extra },
});

const savedLaunch = (name, inputs = {}) => ({
  version: 1,
  action: "launch",
  params: { scope: "project", source: { kind: "saved", name, inputs } },
});

test("a one-off launch plans through the configured planner and freezes the plan before dispatch", {
  timeout: 20000,
}, async () => {
  const f = await fixture();
  try {
    const h = host(profileFor(f.directory), { planner: true });
    const launched = await h.call(
      oneOffLaunch(`${PLAN_MARK} summarize the repository`, { goal: "x" }),
    );
    expect(launched.details).toMatchObject({
      version: 1,
      action: "launch",
      ok: true,
      result: { scope: "project", planStatus: "ready", state: "active" },
    });
    const { id } = launched.details.result;
    const status = await waitForStatus(h, id);
    expect(status.details.result.state).toBe("completed");
    const results = await h.call({ version: 1, action: "results", params: { id } });
    expect(results.details.result.items[0]).toMatchObject({
      stepId: "only",
      provenance: "observed",
      result: "BACKGROUND_OK",
    });
    // One toolless planner request and one coding request, told apart by payload.
    expect(f.plannerRequests()).toBe(1);
    expect(f.codingRequests()).toBe(1);
    const plannerBody = JSON.parse(f.plannerBodies[0]);
    expect(plannerBody.tools ?? []).toHaveLength(0);
    const journal = JSON.parse(await readFile(await journalPath(f.directory, id), "utf8"));
    expect(journal.definition).toBeUndefined();
    expect(journal.plan).toMatchObject({
      version: 1,
      scope: "project",
      inputs: { goal: "x" },
      inputSchema: {},
      steps: PLAN_STEPS,
    });
    expect(journal.plan.steps[0]).not.toHaveProperty("settings");
  } finally {
    await f.close();
  }
});

test("a saved instructions definition plans, and its identity and snapshot survive an edit during planning", {
  timeout: 20000,
}, async () => {
  const f = await fixture({ plannerDelayMs: 400 });
  try {
    const h = host(profileFor(f.directory), { planner: true });
    const definition = savedDefinition({
      name: "guide",
      instructions: `${PLAN_MARK} summarize the repository`,
      inputSchema: { type: "object", properties: { goal: { type: "string" } }, required: ["goal"] },
    });
    const definitionFile = await writeSavedDefinition(f.directory, definition);
    const originalBytes = JSON.stringify(definition);
    // Start the launch, then edit the definition while the planner is still running.
    const launchPromise = h.command(JSON.stringify(savedLaunch("guide", { goal: "summarize" })));
    await new Promise((resolve) => setTimeout(resolve, 100));
    await writeFile(
      definitionFile,
      JSON.stringify(savedDefinition({ name: "guide", instructions: "edited after launch" })),
    );
    const launched = await launchPromise;
    expect(launched).toMatchObject({
      version: 1,
      action: "launch",
      ok: true,
      result: { scope: "project", planStatus: "ready", state: "active" },
    });
    const { id } = launched.result;
    const status = await waitForStatus(h, id);
    expect(status.details.result.state).toBe("completed");
    expect(f.plannerRequests()).toBe(1);
    expect(f.codingRequests()).toBe(1);
    const journal = JSON.parse(await readFile(await journalPath(f.directory, id), "utf8"));
    expect(journal.definition).toMatchObject({
      name: "guide",
      scope: "project",
      sha256: createHash("sha256").update(originalBytes).digest("hex"),
      snapshot: definition,
    });
    expect(journal.plan).toMatchObject({
      version: 1,
      scope: "project",
      inputs: { goal: "summarize" },
      inputSchema: definition.inputSchema,
      steps: PLAN_STEPS,
    });
  } finally {
    await f.close();
  }
});

test("invalid saved inputs are rejected before any planning request", {
  timeout: 20000,
}, async () => {
  const f = await fixture();
  try {
    const h = host(profileFor(f.directory), { planner: true });
    await writeSavedDefinition(
      f.directory,
      savedDefinition({
        name: "guide",
        instructions: `${PLAN_MARK} summarize the repository`,
        inputSchema: {
          type: "object",
          properties: { goal: { type: "string" } },
          required: ["goal"],
        },
      }),
    );
    const rejected = await h.call(savedLaunch("guide", { goal: "ok", extra: "nope" }));
    expect(rejected.details).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    expect(f.plannerRequests()).toBe(0);
    expect(f.codingRequests()).toBe(0);
    await expect(realpath(path.join(f.directory, ".pixt", "workflows"))).rejects.toThrow();
  } finally {
    await f.close();
  }
});

test("instruction launches without a configured planner are refused before dispatch", {
  timeout: 20000,
}, async () => {
  const f = await fixture();
  try {
    const h = host(profileFor(f.directory));
    await writeSavedDefinition(
      f.directory,
      savedDefinition({ name: "guide", instructions: `${PLAN_MARK} summarize the repository` }),
    );
    const rejected = await h.call(savedLaunch("guide"));
    expect(rejected.details).toMatchObject({
      ok: false,
      error: { code: "unsupported_capability" },
    });
    expect(f.plannerRequests()).toBe(0);
    expect(f.codingRequests()).toBe(0);
    await expect(realpath(path.join(f.directory, ".pixt", "workflows"))).rejects.toThrow();
  } finally {
    await f.close();
  }
});

test("malformed planner output fails the launch before any dispatch", {
  timeout: 20000,
}, async () => {
  const f = await fixture({ plannerContent: "sure, here is a plan: I will do it" });
  try {
    const h = host(profileFor(f.directory), { planner: true });
    const rejected = await h.call(oneOffLaunch(`${PLAN_MARK} summarize the repository`));
    expect(rejected.details).toMatchObject({
      ok: false,
      error: {
        code: "planner_failed",
        details: { reason: "invalid_output", attemptState: "observed" },
      },
    });
    expect(f.plannerRequests()).toBe(1);
    expect(f.codingRequests()).toBe(0);
    await expect(realpath(path.join(f.directory, ".pixt", "workflows"))).rejects.toThrow();
  } finally {
    await f.close();
  }
});

test("a planner deadline expiry fails the launch before any dispatch", {
  timeout: 20000,
}, async () => {
  const f = await fixture({ plannerDelayMs: 3000 });
  try {
    // The deadline must expire while the planner child is still answering: the fixture holds
    // the reply for 3000ms, and the child needs well over half a second to cold-start under
    // load before its first request reaches the fixture.
    const h = host(profileFor(f.directory), { planner: true, plannerDeadlineMs: 2000 });
    const rejected = await h.call(oneOffLaunch(`${PLAN_MARK} summarize the repository`));
    expect(rejected.details).toMatchObject({
      ok: false,
      error: {
        code: "planner_failed",
        details: { reason: "deadline_exceeded", attemptState: "uncertain" },
      },
    });
    expect(f.plannerRequests()).toBe(1);
    expect(f.codingRequests()).toBe(0);
    await expect(realpath(path.join(f.directory, ".pixt", "workflows"))).rejects.toThrow();
  } finally {
    await f.close();
  }
});

test("a generated plan failing validation fails the launch before any dispatch", {
  timeout: 20000,
}, async () => {
  const f = await fixture({
    plannerContent: JSON.stringify({
      steps: [{ id: "only", prompt: "Reply BACKGROUND_OK", profile: "ghost", dependsOn: [] }],
    }),
  });
  try {
    const h = host(profileFor(f.directory), { planner: true });
    const rejected = await h.call(oneOffLaunch(`${PLAN_MARK} summarize the repository`));
    expect(rejected.details).toMatchObject({
      ok: false,
      error: {
        code: "planner_failed",
        details: { reason: "invalid_plan", attemptState: "observed" },
      },
    });
    expect(f.plannerRequests()).toBe(1);
    expect(f.codingRequests()).toBe(0);
    await expect(realpath(path.join(f.directory, ".pixt", "workflows"))).rejects.toThrow();
  } finally {
    await f.close();
  }
});

test("a non-finite schema bound in planner JSON is rejected before dispatch", {
  timeout: 20000,
}, async () => {
  const f = await fixture({
    plannerContent:
      '{"steps":[{"id":"only","prompt":"Reply BACKGROUND_OK","profile":"coding","dependsOn":[],"outputSchema":{"maximum":1e999}}]}',
  });
  try {
    const h = host(profileFor(f.directory), { planner: true });
    const rejected = await h.call(oneOffLaunch(`${PLAN_MARK} summarize the repository`));
    expect(rejected.details).toMatchObject({
      ok: false,
      error: { code: "planner_failed", details: { reason: "invalid_plan" } },
    });
    expect(f.plannerRequests()).toBe(1);
    expect(f.codingRequests()).toBe(0);
    await expect(realpath(path.join(f.directory, ".pixt", "workflows"))).rejects.toThrow();
  } finally {
    await f.close();
  }
});

test("a valid multi-step plan is dispatched in dependency order", {
  timeout: 20000,
}, async () => {
  const f = await fixture({
    plannerContent: JSON.stringify({
      steps: [
        { id: "first", prompt: "Reply BACKGROUND_OK", profile: "coding", dependsOn: [] },
        { id: "second", prompt: "Reply BACKGROUND_OK", profile: "coding", dependsOn: ["first"] },
      ],
    }),
  });
  try {
    const h = host(profileFor(f.directory), { planner: true });
    const launched = await h.call(oneOffLaunch(`${PLAN_MARK} summarize the repository`));
    expect(launched.details).toMatchObject({ ok: true });
    const { id } = launched.details.result;
    const status = await waitForStatus(h, id);
    expect(status.details.result.state).toBe("completed");
    expect(status.details.result.steps).toMatchObject([
      { id: "first", state: "succeeded_observed" },
      { id: "second", state: "succeeded_observed" },
    ]);
    expect(f.plannerRequests()).toBe(1);
    expect(f.codingRequests()).toBe(2);
  } finally {
    await f.close();
  }
});

test("a nine-step plan breaches the plan cap and fails before any dispatch", {
  timeout: 20000,
}, async () => {
  const f = await fixture({
    plannerContent: JSON.stringify({
      steps: Array.from({ length: 9 }, (_, index) => ({
        id: `step-${index}`,
        prompt: "Reply BACKGROUND_OK",
        profile: "coding",
        dependsOn: [],
      })),
    }),
  });
  try {
    const h = host(profileFor(f.directory), { planner: true });
    const rejected = await h.call(oneOffLaunch(`${PLAN_MARK} summarize the repository`));
    expect(rejected.details).toMatchObject({
      ok: false,
      error: { code: "planner_failed", details: { reason: "invalid_plan" } },
    });
    expect(f.codingRequests()).toBe(0);
    await expect(realpath(path.join(f.directory, ".pixt", "workflows"))).rejects.toThrow();
  } finally {
    await f.close();
  }
});

test("one-off inputs over the UTF-8 byte bound are rejected before planning", {
  timeout: 20000,
}, async () => {
  const f = await fixture();
  try {
    const h = host(profileFor(f.directory), { planner: true });
    // 40,000 non-ASCII characters stay under the 65,536-character count but exceed 64 KiB.
    const inputs = { goal: "\u00e9".repeat(40_000) };
    const rejected = await h.call(oneOffLaunch(`${PLAN_MARK} summarize`, inputs));
    expect(rejected.details).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    expect(f.plannerRequests()).toBe(0);
    expect(f.codingRequests()).toBe(0);
    await expect(realpath(path.join(f.directory, ".pixt", "workflows"))).rejects.toThrow();
  } finally {
    await f.close();
  }
});

test("oversized one-off instructions are rejected before planning", {
  timeout: 20000,
}, async () => {
  const f = await fixture();
  try {
    const h = host(profileFor(f.directory), { planner: true });
    const rejected = await h.call(oneOffLaunch(`${PLAN_MARK} ${"x".repeat(70_000)}`));
    expect(rejected.details).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    expect(f.plannerRequests()).toBe(0);
    expect(f.codingRequests()).toBe(0);
    await expect(realpath(path.join(f.directory, ".pixt", "workflows"))).rejects.toThrow();
  } finally {
    await f.close();
  }
});

test("an untrusted project cannot plan one-off instructions", { timeout: 20000 }, async () => {
  const f = await fixture();
  try {
    const h = host(profileFor(f.directory), { planner: true, trusted: false });
    const rejected = await h.call(oneOffLaunch(`${PLAN_MARK} summarize the repository`));
    expect(rejected.details).toMatchObject({ ok: false, error: { code: "unauthorized" } });
    expect(f.plannerRequests()).toBe(0);
    expect(f.codingRequests()).toBe(0);
    await expect(realpath(path.join(f.directory, ".pixt", "workflows"))).rejects.toThrow();
  } finally {
    await f.close();
  }
});

test("planner launches beyond the in-flight cap are rejected with a capacity failure", {
  timeout: 30000,
}, async () => {
  const f = await fixture({ plannerDelayMs: 1500 });
  try {
    const h = host(profileFor(f.directory), { planner: true });
    const first = h.call(oneOffLaunch(`${PLAN_MARK} summarize the repository`));
    await new Promise((resolve) => setTimeout(resolve, 300));
    const second = h.call(oneOffLaunch(`${PLAN_MARK} summarize the repository`));
    await new Promise((resolve) => setTimeout(resolve, 300));
    const third = await h.call(oneOffLaunch(`${PLAN_MARK} summarize the repository`));
    expect(third.details).toMatchObject({
      ok: false,
      error: { code: "capacity_exceeded" },
    });
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult.details.ok).toBe(true);
    expect(secondResult.details.ok).toBe(true);
    await waitForStatus(h, firstResult.details.result.id);
    await waitForStatus(h, secondResult.details.result.id);
    expect(f.plannerRequests()).toBe(2);
    expect(f.codingRequests()).toBe(2);
  } finally {
    await f.close();
  }
});

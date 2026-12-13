import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { createSubagentsExtension } from "../dist/index.mjs";
import { plannerArgsWithNoTools } from "../src/planner.ts";
import { WorkflowService } from "../src/workflow.ts";
import { removeDirectory } from "./cleanup.mjs";
import { writeSmokeProvider } from "./smoke-provider.mjs";
import { sse } from "./sse.mjs";

const PLAN_MARK = "ULTRACODE_TEST_PLAN";
const PLAN_STEPS = [
  { id: "only", prompt: "Reply BACKGROUND_OK", profile: "coding", dependsOn: [] },
];
const PLAN_CONTENT = JSON.stringify({ steps: PLAN_STEPS });

/**
 * Fixture provider: planner children are told apart by the plan marker carried in the
 * launch instructions; coding children return one configured response.
 */
async function fixture({
  plannerContent = PLAN_CONTENT,
  codingContent = "BACKGROUND_OK",
  codingDelayMs = 0,
  plannerDelayMs = 0,
  destroyCoding = false,
} = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), "ultracode-"));
  const agentDir = path.join(directory, "agent");
  await mkdir(agentDir);
  const plannerBodies = [];
  const codingBodies = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      if (
        body.includes(PLAN_MARK) ||
        body.includes("on Linux, check the build") ||
        body.includes("skipper audits the changelog") ||
        body.includes("Instructions:\\nskip")
      ) {
        plannerBodies.push(body);
        setTimeout(() => res.end(sse(plannerContent)), plannerDelayMs);
        return;
      }
      codingBodies.push(body);
      setTimeout(() => {
        if (destroyCoding) {
          res.destroy();
          return;
        }
        if (res.destroyed || res.writableEnded) return;
        try {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(sse(codingContent));
        } catch {
          // The child may already be aborted; the connection teardown owns the rest.
        }
      }, codingDelayMs);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  await writeSmokeProvider(agentDir, server.address().port);
  return {
    directory,
    agentDir,
    plannerBodies,
    codingBodies,
    plannerRequests: () => plannerBodies.length,
    codingRequests: () => codingBodies.length,
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      await removeDirectory(directory);
    },
  };
}

const profileFor = (fixtureDirectory) => ({
  cwd: fixtureDirectory,
  env: { ...process.env, PI_CODING_AGENT_DIR: path.join(fixtureDirectory, "agent") },
  args: ["--provider", "smoke", "--model", "smoke-model"],
});

function host(
  fixtureDirectory,
  {
    trusted = true,
    planner = true,
    ultracodePlanner = false,
    codingArgs,
    plannerArgs,
    activeRuns,
    maxSteps,
    parallelSteps,
    stepDeadlineMs,
    resultLimitBytes,
  } = {},
) {
  const baseProfile = profileFor(fixtureDirectory);
  const profiles = {
    coding: { ...baseProfile, args: codingArgs ?? baseProfile.args },
    planner: { ...baseProfile, args: plannerArgs ?? baseProfile.args },
  };
  const tools = new Map();
  const commands = new Map();
  const handlers = new Map();
  const notifications = [];
  createSubagentsExtension({
    profiles,
    ...(planner ? { plannerProfile: "planner" } : {}),
    ...(ultracodePlanner ? { ultracodePlannerProfile: "planner" } : {}),
    ...(activeRuns !== undefined ? { activeRuns } : {}),
    ...(maxSteps !== undefined ? { maxSteps } : {}),
    ...(parallelSteps !== undefined ? { parallelSteps } : {}),
    ...(stepDeadlineMs !== undefined ? { stepDeadlineMs } : {}),
    ...(resultLimitBytes !== undefined ? { resultLimitBytes } : {}),
    abortGraceMs: 300,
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
    cwd: profiles.coding.cwd,
    isProjectTrusted: () => trusted,
    sessionManager: { getSessionId: () => "parent-1" },
  });
  return {
    notifications,
    async sessionStart() {
      await handlers.get("session_start")({}, context());
    },
    async command(name, text) {
      await commands.get(name).handler(text, {
        ...context(),
        ui: {
          notify: (message, severity) => notifications.push({ message, severity }),
        },
      });
    },
    async call(input) {
      return tools.get("workflow").execute("call", input, undefined, undefined, context());
    },
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(fn, { attempts = 400, interval = 25 } = {}) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const value = await fn();
    if (value !== undefined) return value;
    await sleep(interval);
  }
  throw new Error("condition never met");
}

const journalPath = async (directory, id) =>
  path.join(await realpath(directory), ".pixt", "workflows", `${id}.json`);

const TERMINAL_STATES = ["completed", "failed", "stopped", "interrupted"];

/** Failure notifications append a human line after the typed envelope; parse the first line. */
const envelope = (notification) => JSON.parse(notification.message.split("\n")[0]);

async function waitForState(h, id) {
  return until(async () => {
    const status = await h.call({ version: 1, action: "status", params: { id } });
    return TERMINAL_STATES.includes(status.details.result.state)
      ? status.details.result.state
      : undefined;
  });
}

test("planner and workflow profiles cannot load explicit extensions", async () => {
  expect(plannerArgsWithNoTools(["--extension", "./unsafe-extension.ts"])).toBeUndefined();
  expect(plannerArgsWithNoTools(["--tools", "read"])).toBeUndefined();
  expect(plannerArgsWithNoTools(["-t", "read"])).toBeUndefined();
  expect(plannerArgsWithNoTools(["--tools=read"])).toBeUndefined();

  const f = await fixture();
  try {
    const h = host(f.directory, {
      codingArgs: [...profileFor(f.directory).args, "--extension", "./unsafe-extension.ts"],
    });
    await h.command("ultracode", `${PLAN_MARK} summarize the repository`);

    expect(envelope(h.notifications[0])).toMatchObject({
      action: "launch",
      ok: false,
      error: { code: "invalid_request", message: "Workflow profiles cannot load extensions" },
    });
    expect(f.plannerRequests()).toBe(1);
    expect(f.codingRequests()).toBe(0);
    await expect(realpath(path.join(f.directory, ".pixt", "workflows"))).rejects.toThrow();
  } finally {
    await f.close();
  }
});

test("the ultracode-only planner is not exposed to the workflow tool", async () => {
  const f = await fixture();
  try {
    const h = host(f.directory, { planner: false, ultracodePlanner: true });
    const rejected = await h.call({
      version: 1,
      action: "launch",
      params: {
        scope: "project",
        source: {
          kind: "oneOff",
          instructions: `${PLAN_MARK} summarize the repository`,
          inputs: {},
        },
      },
    });

    expect(rejected.details).toMatchObject({
      ok: false,
      error: { code: "unsupported_capability" },
    });
    expect(f.plannerRequests()).toBe(0);
    expect(f.codingRequests()).toBe(0);
  } finally {
    await f.close();
  }
});

test("/ultracode launches one background workflow from the request text", {
  timeout: 20_000,
}, async () => {
  const f = await fixture({ codingDelayMs: 500 });
  try {
    const h = host(f.directory);
    await h.sessionStart();
    await h.command("ultracode", `${PLAN_MARK} summarize the repository`);
    const [launch] = h.notifications;
    expect(envelope(launch)).toMatchObject({
      version: 1,
      action: "launch",
      ok: true,
      result: { scope: "project", planStatus: "ready", state: "active" },
    });
    const { id } = envelope(launch).result;
    expect(f.plannerRequests()).toBe(1);
    expect(f.plannerBodies[0]).toContain("summarize the repository");
    // The command returns its launch approval while the child is still running, after the
    // validated plan has been frozen durably.
    expect(h.notifications).toHaveLength(1);
    await until(async () => (f.codingRequests() === 1 ? true : undefined));
    const dispatchJournal = JSON.parse(await readFile(await journalPath(f.directory, id), "utf8"));
    expect(dispatchJournal.plan).toMatchObject({ steps: PLAN_STEPS, inputs: {} });
    const settle = await until(async () =>
      h.notifications.length > 1 ? h.notifications[1] : undefined,
    );
    expect(JSON.parse(settle.message)).toMatchObject({
      version: 1,
      action: "status",
      ok: true,
      result: { id, state: "completed" },
    });
    expect(settle.severity).toBe("info");
    expect(settle.message).not.toContain("\n");
    expect(f.codingRequests()).toBe(1);
    const journal = JSON.parse(await readFile(await journalPath(f.directory, id), "utf8"));
    expect(journal.plan).toMatchObject({ steps: PLAN_STEPS, inputs: {} });
  } finally {
    await f.close();
  }
});

test("/ultracode reports usage for empty input", { timeout: 20_000 }, async () => {
  const f = await fixture();
  try {
    const h = host(f.directory);
    await h.sessionStart();
    for (const text of ["", "   "]) {
      await h.command("ultracode", text);
      const notification = h.notifications.at(-1);
      expect(envelope(notification)).toMatchObject({
        version: 1,
        action: "launch",
        ok: false,
        error: { code: "invalid_request", message: "Expected a request to launch" },
      });
      expect(notification.severity).toBe("error");
      expect(notification.message).toContain("Normal Pi remains an explicit separate choice");
    }
    expect(f.plannerRequests()).toBe(0);
    expect(f.codingRequests()).toBe(0);
    await expect(realpath(path.join(f.directory, ".pixt", "workflows"))).rejects.toThrow();
  } finally {
    await f.close();
  }
});

test("/ultracode refuses the reserved session-routing forms without dispatching", {
  timeout: 20_000,
}, async () => {
  const f = await fixture();
  try {
    const h = host(f.directory);
    await h.sessionStart();
    for (const text of ["on", "off", "skip do it"]) {
      await h.command("ultracode", text);
      const notification = h.notifications.at(-1);
      expect(envelope(notification)).toMatchObject({
        version: 1,
        action: "launch",
        ok: false,
        error: { code: "unsupported_capability" },
      });
      expect(notification.severity).toBe("error");
      expect(notification.message).toContain("Normal Pi remains an explicit separate choice");
    }
    expect(f.plannerRequests()).toBe(0);
    expect(f.codingRequests()).toBe(0);
    await expect(realpath(path.join(f.directory, ".pixt", "workflows"))).rejects.toThrow();
  } finally {
    await f.close();
  }
});

test("/ultracode launches requests that merely start with reserved words", {
  timeout: 20_000,
}, async () => {
  const f = await fixture();
  try {
    const h = host(f.directory);
    await h.sessionStart();
    for (const text of ["on Linux, check the build", "skipper audits the changelog", "skip"]) {
      await h.command("ultracode", text);
      const launch = envelope(h.notifications.at(-1));
      expect(launch).toMatchObject({
        version: 1,
        action: "launch",
        ok: true,
        result: { scope: "project", state: "active" },
      });
      expect(f.plannerBodies.at(-1)).toContain(text);
      expect(await waitForState(h, launch.result.id)).toBe("completed");
    }
    expect(f.codingRequests()).toBe(3);
  } finally {
    await f.close();
  }
});

test("/ultracode reports planner failures before any dispatch", { timeout: 20_000 }, async () => {
  const f = await fixture({ plannerContent: "sure, here is a plan: I will do it" });
  try {
    const h = host(f.directory);
    await h.sessionStart();
    await h.command("ultracode", `${PLAN_MARK} summarize the repository`);
    const notification = h.notifications.at(-1);
    expect(envelope(notification)).toMatchObject({
      version: 1,
      action: "launch",
      ok: false,
      error: {
        code: "planner_failed",
        details: { reason: "invalid_output", attemptState: "observed" },
      },
    });
    expect(notification.severity).toBe("error");
    expect(notification.message).toContain("No workflow steps started");
    expect(f.plannerRequests()).toBe(1);
    expect(f.codingRequests()).toBe(0);
    await expect(realpath(path.join(f.directory, ".pixt", "workflows"))).rejects.toThrow();
  } finally {
    await f.close();
  }
});

test("unavailable tools in a generated plan are reported as planner failures", {
  timeout: 20_000,
}, async () => {
  const f = await fixture({
    plannerContent: JSON.stringify({
      steps: [
        {
          ...PLAN_STEPS[0],
          settings: { tools: { allow: ["unavailable-tool"] } },
        },
      ],
    }),
  });
  try {
    const h = host(f.directory);
    await h.sessionStart();
    await h.command("ultracode", `${PLAN_MARK} summarize the repository`);

    expect(envelope(h.notifications[0])).toMatchObject({
      action: "launch",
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

test("/ultracode reports post-dispatch runner failure without replay", {
  timeout: 20_000,
}, async () => {
  const f = await fixture({ destroyCoding: true });
  try {
    const h = host(f.directory);
    await h.sessionStart();
    await h.command("ultracode", `${PLAN_MARK} summarize the repository`);
    const launch = envelope(h.notifications[0]);
    expect(launch).toMatchObject({ action: "launch", ok: true });
    const settled = await until(async () => h.notifications[1]);
    const report = envelope(settled);
    expect(report).toMatchObject({
      action: "status",
      ok: true,
      result: { id: launch.result.id, state: "interrupted" },
    });
    expect(settled.message).toContain("work may already have had effects");
    expect(settled.message).toContain("Nothing was retried or replayed automatically");
    expect(f.plannerRequests()).toBe(1);
    expect(f.codingRequests()).toBe(1);
    const status = await h.call({ version: 1, action: "status", params: { id: launch.result.id } });
    expect(status.details.result.steps[0]).toMatchObject({
      state: "uncertain",
      provenance: { kind: "uncertain", error: { code: "transport_lost" } },
    });
    expect(f.codingRequests()).toBe(1);
    const journal = JSON.parse(
      await readFile(await journalPath(f.directory, launch.result.id), "utf8"),
    );
    expect(journal.attempts[0]).toMatchObject({
      state: "uncertain",
      observation: { kind: "uncertain", error: { code: "transport_lost" } },
    });
  } finally {
    await f.close();
  }
});

test("/ultracode rejects a plan over the hard step limit before coding dispatch", {
  timeout: 20_000,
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
    const h = host(f.directory);
    await h.sessionStart();
    await h.command("ultracode", `${PLAN_MARK} run many steps`);
    expect(envelope(h.notifications[0])).toMatchObject({
      action: "launch",
      ok: false,
      error: { code: "planner_failed" },
    });
    expect(f.plannerRequests()).toBe(1);
    expect(f.codingRequests()).toBe(0);
  } finally {
    await f.close();
  }
});

test("/ultracode reports a post-dispatch output limit breach without replay", {
  timeout: 20_000,
}, async () => {
  const f = await fixture({ codingContent: "x".repeat(1024 * 1024 + 1) });
  try {
    const h = host(f.directory);
    await h.sessionStart();
    await h.command("ultracode", `${PLAN_MARK} summarize the repository`);
    const launch = envelope(h.notifications[0]);
    expect(launch.ok).toBe(true);
    const settled = await until(async () => h.notifications[1]);
    const report = envelope(settled);
    expect(report).toMatchObject({ action: "status", ok: true, result: { state: "failed" } });
    expect(report.result.steps[0]).toMatchObject({
      state: "failed_observed",
      provenance: { kind: "observed", error: { code: "result_invalid" } },
    });
    expect(report.result.steps[0].attempts).toHaveLength(1);
    expect(f.codingRequests()).toBeGreaterThan(0);
  } finally {
    await f.close();
  }
});

test("settledStatus includes in-memory attempt evidence when the durable journal is stale", async () => {
  const service = new WorkflowService({}, 1, undefined, {}, 1, 1, 1, 1024);
  const step = { id: "only", prompt: "work", profile: "coding", dependsOn: [] };
  const staleJournal = {
    id: "run-id",
    scope: "project",
    origin: { sessionId: "parent-1", cwd: "/tmp/project" },
    state: "active",
    plan: { version: 1, scope: "project", inputs: {}, inputSchema: {}, steps: [step] },
    attempts: [
      {
        id: "attempt-id",
        stepId: "only",
        state: "running",
        intentAt: "2026-01-01T00:00:00.000Z",
        generation: 1,
      },
    ],
  };
  const inMemoryJournal = structuredClone(staleJournal);
  inMemoryJournal.state = "interrupted";
  inMemoryJournal.attempts[0].state = "uncertain";
  inMemoryJournal.attempts[0].observation = {
    kind: "uncertain",
    error: { code: "transport_lost", message: "RPC connection lost" },
  };
  service.active.set("run-id", { journal: inMemoryJournal, done: Promise.resolve() });
  service.locate = async () => ({ location: { root: "/unused" }, journal: staleJournal });

  await expect(service.settledStatus("run-id", {})).rejects.toMatchObject({
    code: "result_unavailable",
    details: {
      id: "run-id",
      durable: false,
      state: "interrupted",
      steps: [{ state: "uncertain", provenance: { kind: "uncertain" } }],
    },
  });
});

test("settledStatus refuses a terminal journal whose dispatched attempt never settled durably", async () => {
  const service = new WorkflowService({}, 1, undefined, {}, 1, 1, 1, 1024);
  const steps = [
    { id: "a", prompt: "first", profile: "coding", dependsOn: [] },
    { id: "b", prompt: "second", profile: "coding", dependsOn: [] },
  ];
  const durableJournal = {
    id: "run-id",
    scope: "project",
    origin: { sessionId: "parent-1", cwd: "/tmp/project" },
    state: "failed",
    plan: { version: 1, scope: "project", inputs: {}, inputSchema: {}, steps },
    attempts: [
      {
        id: "attempt-a",
        stepId: "a",
        state: "failed_observed",
        generation: 1,
        observation: { kind: "observed", error: { code: "transport_lost", message: "lost" } },
      },
      // The sibling's final write failed after the run state was persisted, so the
      // durable journal still shows it dispatched and unsettled.
      {
        id: "attempt-b",
        stepId: "b",
        state: "cancellation_requested",
        intentAt: "2026-01-01T00:00:00.000Z",
        generation: 1,
      },
    ],
  };
  const inMemoryJournal = structuredClone(durableJournal);
  inMemoryJournal.attempts[1].state = "cancelled_observed";
  inMemoryJournal.attempts[1].observation = { kind: "observed" };
  service.active.set("run-id", { journal: inMemoryJournal, done: Promise.resolve() });
  service.locate = async () => ({ location: { root: "/unused" }, journal: durableJournal });

  await expect(service.settledStatus("run-id", {})).rejects.toMatchObject({
    code: "result_unavailable",
    details: {
      id: "run-id",
      durable: false,
      state: "failed",
      steps: [{ state: "failed_observed" }, { state: "cancelled_observed" }],
    },
  });

  // A never-dispatched sibling carries no child evidence, so its terminal journal
  // still reports durable status.
  const undispatched = structuredClone(durableJournal);
  undispatched.attempts[1] = { id: "attempt-b", stepId: "b", state: "pending", generation: 1 };
  service.locate = async () => ({ location: { root: "/unused" }, journal: undispatched });
  await expect(service.settledStatus("run-id", {})).resolves.toMatchObject({
    state: "failed",
    steps: [{ state: "failed_observed" }, { state: "pending" }],
  });
});

test("workflow limit overrides accept their bounds and reject one past them", async () => {
  const f = await fixture();
  try {
    host(f.directory, {
      maxSteps: 64,
      stepDeadlineMs: 3_600_000,
      resultLimitBytes: 64 * 1024 * 1024,
    });
    host(f.directory, { maxSteps: 1, parallelSteps: 1, stepDeadlineMs: 1, resultLimitBytes: 1 });
    expect(() => host(f.directory, { maxSteps: 65 })).toThrow("Invalid workflow step limit");
    expect(() => host(f.directory, { maxSteps: 0 })).toThrow("Invalid workflow step limit");
    expect(() => host(f.directory, { stepDeadlineMs: 3_600_001 })).toThrow(
      "Invalid workflow step deadline",
    );
    expect(() => host(f.directory, { stepDeadlineMs: 0 })).toThrow(
      "Invalid workflow step deadline",
    );
    expect(() => host(f.directory, { resultLimitBytes: 64 * 1024 * 1024 + 1 })).toThrow(
      "Invalid workflow result limit",
    );
    expect(() => host(f.directory, { resultLimitBytes: 0 })).toThrow(
      "Invalid workflow result limit",
    );
  } finally {
    await f.close();
  }
});

test("results paginate by cursor and limit and filter by step and attempt", {
  timeout: 20_000,
}, async () => {
  const steps = [
    { id: "a", prompt: "first", profile: "coding", dependsOn: [] },
    { id: "b", prompt: "second", profile: "coding", dependsOn: ["a"] },
  ];
  const f = await fixture({ plannerContent: JSON.stringify({ steps }) });
  try {
    const h = host(f.directory);
    await h.sessionStart();
    await h.command("ultracode", `${PLAN_MARK} summarize the repository`);
    const launch = envelope(h.notifications[0]);
    const id = launch.result.id;
    await until(async () => h.notifications[1]);
    const results = (params) => h.call({ version: 1, action: "results", params });

    const firstPage = await results({ id, limit: 1 });
    expect(firstPage.details.result.items).toHaveLength(1);
    expect(firstPage.details.result.items[0].stepId).toBe("a");
    expect(firstPage.details.result.nextCursor).toBe("1");
    const secondPage = await results({ id, cursor: firstPage.details.result.nextCursor });
    expect(secondPage.details.result.items).toHaveLength(1);
    expect(secondPage.details.result.items[0].stepId).toBe("b");
    expect(secondPage.details.result.nextCursor).toBeUndefined();

    const byStep = await results({ id, stepId: "b" });
    expect(byStep.details.result.items.map((item) => item.stepId)).toEqual(["b"]);
    const attemptId = byStep.details.result.items[0].attemptId;
    const byAttempt = await results({ id, attemptId });
    expect(byAttempt.details.result.items).toHaveLength(1);
    expect(byAttempt.details.result.items[0].attemptId).toBe(attemptId);

    const bogus = await results({ id, cursor: "not-a-cursor" });
    expect(bogus.details.error.code).toBe("invalid_request");
  } finally {
    await f.close();
  }
});

test("workflow admission accepts JSON nesting past the direct-call depth but not past 128 levels", {
  timeout: 20_000,
}, async () => {
  const f = await fixture();
  try {
    const h = host(f.directory);
    await h.sessionStart();
    const nest = (levels) => {
      let value = "leaf";
      for (let i = 0; i < levels; i++) value = { nested: value };
      return value;
    };
    const launchWith = (inputs) =>
      h.call({
        version: 1,
        action: "launch",
        params: {
          scope: "project",
          source: { kind: "oneOff", instructions: `${PLAN_MARK} summarize`, inputs },
        },
      });
    const accepted = await launchWith({ deep: nest(40) });
    expect(accepted.details.result.planStatus).toBe("ready");
    const rejected = await launchWith({ deep: nest(200) });
    expect(rejected.details.error.code).toBe("invalid_request");
    expect(f.plannerRequests()).toBe(1);
  } finally {
    await f.close();
  }
});

test("workflow journals reject unknown outcome kinds", {
  timeout: 20_000,
}, async () => {
  const f = await fixture();
  try {
    const h = host(f.directory);
    await h.sessionStart();
    await h.command("ultracode", `${PLAN_MARK} summarize the repository`);
    const launch = envelope(h.notifications[0]);
    await until(async () => (h.notifications.length > 1 ? true : undefined));

    const file = await journalPath(f.directory, launch.result.id);
    const journal = JSON.parse(await readFile(file, "utf8"));
    journal.attempts[0].observation.kind = "future-outcome";
    await writeFile(file, JSON.stringify(journal));
    const status = await h.call({
      version: 1,
      action: "status",
      params: { id: launch.result.id },
    });

    expect(status.details).toMatchObject({
      ok: false,
      error: { code: "result_unavailable" },
    });
  } finally {
    await f.close();
  }
});

test("tool policy flags must survive coding profile argument parsing", {
  timeout: 20_000,
}, async () => {
  const f = await fixture({
    plannerContent: JSON.stringify({
      steps: [{ ...PLAN_STEPS[0], settings: { tools: { allow: ["grep"] } } }],
    }),
  });
  try {
    const profile = profileFor(f.directory);
    const argCases = [
      [...profile.args, "--"],
      [...profile.args, "--name"],
      [...profile.args, "--tools", "grep", "--"],
    ];
    for (const codingArgs of argCases) {
      const h = host(f.directory, { codingArgs });
      await h.sessionStart();
      await h.command("ultracode", `${PLAN_MARK} summarize the repository`);

      expect(envelope(h.notifications.at(-1))).toMatchObject({
        action: "launch",
        ok: false,
        error: { code: "invalid_request" },
      });
      expect(f.codingRequests()).toBe(0);
      await expect(realpath(path.join(f.directory, ".pixt", "workflows"))).rejects.toThrow();
    }
    expect(f.plannerRequests()).toBe(argCases.length);
  } finally {
    await f.close();
  }
});

test("a profile tools allowlist emptied by a step deny launches with no tools", {
  timeout: 20_000,
}, async () => {
  const f = await fixture({
    plannerContent: JSON.stringify({
      steps: [{ ...PLAN_STEPS[0], settings: { tools: { deny: ["read"] } } }],
    }),
  });
  try {
    const h = host(f.directory, {
      codingArgs: [...profileFor(f.directory).args, "--tools", "read"],
    });
    await h.sessionStart();
    await h.command("ultracode", `${PLAN_MARK} summarize the repository`);
    const launch = envelope(h.notifications[0]);
    expect(launch.ok).toBe(true);
    const settled = await until(async () => h.notifications[1]);
    expect(envelope(settled)).toMatchObject({
      action: "status",
      ok: true,
      result: { state: "completed" },
    });
    expect(f.codingRequests()).toBe(1);
    const request = JSON.parse(f.codingBodies[0]);
    // With no tools enabled Pi omits the tools field from the provider request.
    expect(request.tools ?? []).toEqual([]);
    const journal = JSON.parse(
      await readFile(await journalPath(f.directory, launch.result.id), "utf8"),
    );
    expect(journal.effectiveSettings.tools).toEqual({ allow: [], deny: ["read"] });
  } finally {
    await f.close();
  }
});

test("planner profiles cannot consume the appended --no-tools argument", async () => {
  const f = await fixture();
  try {
    const profile = profileFor(f.directory);
    for (const plannerArgs of [
      [...profile.args, "--"],
      [...profile.args, "--name"],
      [...profile.args, "--no-tools", "--"],
    ])
      expect(() => host(f.directory, { plannerArgs })).toThrow(
        "Planner profile arguments must parse --no-tools and must not load extensions",
      );
    expect(f.plannerRequests()).toBe(0);
    expect(f.codingRequests()).toBe(0);
  } finally {
    await f.close();
  }
});

test("/ultracode returns a typed refusal when no trusted planner is configured", {
  timeout: 20_000,
}, async () => {
  const f = await fixture();
  try {
    const h = host(f.directory, { planner: false });
    await h.sessionStart();
    await h.command("ultracode", `${PLAN_MARK} summarize the repository`);
    expect(envelope(h.notifications[0])).toMatchObject({
      action: "launch",
      ok: false,
      error: { code: "unsupported_capability" },
    });
    expect(f.plannerRequests()).toBe(0);
    expect(f.codingRequests()).toBe(0);
  } finally {
    await f.close();
  }
});

test("/ultracode refuses untrusted projects without dispatching", { timeout: 20_000 }, async () => {
  const f = await fixture();
  try {
    const h = host(f.directory, { trusted: false });
    await h.sessionStart();
    await h.command("ultracode", `${PLAN_MARK} summarize the repository`);
    const notification = h.notifications.at(-1);
    expect(envelope(notification)).toMatchObject({
      version: 1,
      action: "launch",
      ok: false,
      error: { code: "unauthorized" },
    });
    expect(notification.severity).toBe("error");
    expect(f.plannerRequests()).toBe(0);
    expect(f.codingRequests()).toBe(0);
    await expect(realpath(path.join(f.directory, ".pixt", "workflows"))).rejects.toThrow();
  } finally {
    await f.close();
  }
});

test("concurrent planner requests stay under the planner cap", {
  timeout: 20_000,
}, async () => {
  const f = await fixture({ plannerDelayMs: 250 });
  try {
    const h = host(f.directory, { activeRuns: 4 });
    const request = {
      version: 1,
      action: "launch",
      params: {
        scope: "project",
        source: {
          kind: "oneOff",
          instructions: `${PLAN_MARK} summarize the repository`,
          inputs: {},
        },
      },
    };
    const results = await Promise.all(Array.from({ length: 3 }, () => h.call(request)));
    const accepted = results.filter(({ details }) => details.ok);
    const rejected = results.filter(({ details }) => !details.ok);

    expect(accepted).toHaveLength(2);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].details.error).toMatchObject({
      code: "capacity_exceeded",
      message: "Workflow planner is at capacity",
    });
    expect(f.plannerRequests()).toBe(2);
    await Promise.all(accepted.map(({ details }) => waitForState(h, details.result.id)));
    expect(f.codingRequests()).toBe(2);
  } finally {
    await f.close();
  }
});

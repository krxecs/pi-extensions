import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { toolSchemaShape } from "./differential.mjs";

const referenceEntry = new URL(import.meta.resolve("@gotgenes/pi-subagents"));
const { SubagentEventsObserver } = await import(
  new URL("../observation/subagent-events-observer.ts", referenceEntry)
);
const { SteerTool } = await import(new URL("../tools/steer-tool.ts", referenceEntry));
const { GetResultTool } = await import(new URL("../tools/get-result-tool.ts", referenceEntry));
const { SettingsManager } = await import(new URL("../settings.ts", referenceEntry));
const { SessionLifecycleHandler } = await import(
  new URL("../handlers/lifecycle.ts", referenceEntry)
);
const { AgentTool } = await import(new URL("../tools/agent-tool.ts", referenceEntry));
const { AgentTypeRegistry } = await import(new URL("../config/agent-types.ts", referenceEntry));
const { createChildLifecyclePublisher } = await import(
  new URL("../lifecycle/child-lifecycle.ts", referenceEntry)
);
const fixture = JSON.parse(
  await readFile(new URL("./fixtures/reference-25.0.5-events.json", import.meta.url), "utf8"),
);

const makeRecord = (overrides = {}) => ({
  id: "fixture-1",
  type: "coding",
  description: "fixture task",
  isBackground: true,
  status: "completed",
  result: "done",
  error: undefined,
  turnBudget: undefined,
  toolUses: 2,
  startedAt: 1000,
  completedAt: 1250,
  lifetimeUsage: { input: 11, output: 7, cacheWrite: 2 },
  compactionCount: 0,
  isTerminalError: () => false,
  ...overrides,
});

function observerFor(events) {
  return new SubagentEventsObserver({
    emit: (channel, data) => events.push({ channel, data }),
    appendEntry: () => {},
    notifications: {
      sendCompletion: () => {},
      sendUpdate: () => {},
      sendWorkspaceNotice: () => {},
      dispose: () => {},
    },
  });
}

// Drive one reference run through the observer: created, started, finished.
function driveRun(observer, record, kind = "initial") {
  observer.onSubagentCreated(record);
  observer.onSubagentRunStarted(record, kind);
  observer.onSubagentRunFinished(record, kind);
}

function captureReferenceChildScenario(scenario) {
  const events = [];
  const lifecycle = createChildLifecyclePublisher((channel, data) =>
    events.push({ channel, data }),
  );
  if (scenario === "steer" || scenario === "restart") return events;
  lifecycle.spawning({ agentName: "coding", parentSessionId: "parent-1" });
  lifecycle.sessionCreated({ sessionId: "child-1", parentSessionId: "parent-1" });
  lifecycle.bound({ sessionId: "child-1", parentSessionId: "parent-1" });
  if (scenario !== "failure") {
    // The runtime passes the turn budget on first-run completion.
    lifecycle.completed({
      sessionDir: "/tmp/child-1",
      agentName: "coding",
      turnBudget: { used: 2, phase: "within" },
    });
  }
  lifecycle.disposed({ sessionId: "child-1" });
  return events;
}

async function captureReferenceScenario(scenario, steerOutcome = "delivered") {
  const events = [];
  const observer = observerFor(events);
  const record = makeRecord();
  switch (scenario) {
    case "success":
      driveRun(observer, record);
      break;
    case "failure": {
      const failed = makeRecord({
        status: "error",
        result: undefined,
        error: "fixture failure",
        isTerminalError: () => true,
      });
      driveRun(observer, failed);
      break;
    }
    case "abort": {
      const stopped = makeRecord({ status: "stopped", result: undefined });
      driveRun(observer, stopped);
      break;
    }
    case "steer": {
      const steerTool = new SteerTool(
        { getRecord: () => record },
        { emit: (channel, data) => events.push({ channel, data }) },
      );
      record.steer = async () =>
        steerOutcome === "rejected"
          ? { kind: "rejected", status: "stopped" }
          : { kind: "delivered" };
      record.getContextPercent = () => null;
      await steerTool.execute("fixture-call", { agent_id: record.id, message: "change course" });
      break;
    }
    case "restart": {
      // The reference extension loads settings at session start, emitting
      // subagents:settings_loaded before the lifecycle handler runs.
      const directory = await mkdtemp(path.join(tmpdir(), "restart-"));
      try {
        new SettingsManager({
          emit: (channel, data) => events.push({ channel, data }),
          cwd: directory,
          agentDir: path.join(directory, "agent"),
        }).load();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
      const lifecycle = new SessionLifecycleHandler(
        { setSessionContext: () => {}, clearSessionContext: () => {} },
        { clearCompleted: async () => {}, abortAll: () => {}, dispose: async () => {} },
        () => {},
        () => {},
      );
      await lifecycle.handleSessionStart({}, {});
      break;
    }
    default:
      throw new Error(`Unknown reference scenario: ${scenario}`);
  }
  return events;
}

async function captureChannelTrace(scenario) {
  const events = [];
  const record = makeRecord();
  switch (scenario) {
    case "resume": {
      const observer = observerFor(events);
      observer.onSubagentRunStarted(record, "resume");
      observer.onSubagentRunFinished(record, "resume");
      break;
    }
    case "update":
      observerFor(events).onSubagentUpdate(record, "halfway there");
      break;
    case "compacted":
      observerFor(events).onSubagentCompacted(makeRecord({ compactionCount: 1 }), {
        reason: "threshold",
        tokensBefore: 150000,
      });
      break;
    case "settings": {
      const directory = await mkdtemp(path.join(tmpdir(), "settings-"));
      try {
        const manager = new SettingsManager({
          emit: (channel, data) => events.push({ channel, data }),
          cwd: directory,
          agentDir: path.join(directory, "agent"),
        });
        manager.load();
        manager.toggleMidRunUpdates();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
      break;
    }
    case "steerBuffered": {
      const steerTool = new SteerTool(
        { getRecord: () => record },
        { emit: (channel, data) => events.push({ channel, data }) },
      );
      record.steer = async () => ({ kind: "buffered" });
      await steerTool.execute("fixture-call", { agent_id: record.id, message: "queue it" });
      break;
    }
    default:
      throw new Error(`Unknown channel trace scenario: ${scenario}`);
  }
  return events;
}

function normalize(value) {
  if (value === undefined) return { $undefined: true };
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalize(item)]));
  }
  return value;
}

test("pinned reference spawn tool schema matches the checked-in argument inventory", () => {
  const referenceTool = new AgentTool(
    {},
    {
      buildSnapshot: () => ({}),
      getModelInfo: () => undefined,
      getSessionInfo: () => ({ parentSessionFile: "", parentSessionId: "" }),
    },
    { defaultMaxTurns: undefined, maxConcurrent: 1 },
    new AgentTypeRegistry(() => new Map()),
    "/tmp",
  ).toToolDefinition();
  const schema = referenceTool.parameters;
  expect(Object.keys(schema.properties).sort()).toEqual(
    fixture.toolArgumentGaps.referenceSpawn.map((name) => name.replace(/\?$/, "")).sort(),
  );
  expect(schema.required.sort()).toEqual(["description", "prompt", "subagent_type"]);
  expect(toolSchemaShape(schema)).toEqual(fixture.toolArgumentGaps.referenceSpawnTypes);
});

test("pinned reference result timeout rejects zero and accepts the timer boundary", async () => {
  const get = new GetResultTool({ getRecord: () => undefined }, {});
  const max = 2_147_483_647 / 1000;
  for (const [timeout, valid] of [
    [0, false],
    [-0.1, false],
    [0.001, true],
    [3600, true],
    [max, true],
    [max + 0.001, false],
  ]) {
    const call = get.execute("fixture", { agent_id: "missing", wait: true, timeout });
    if (valid)
      expect((await call).content[0].text, `timeout ${timeout}`).toMatch(/Agent not found/);
    else await expect(call, `timeout ${timeout}`).rejects.toThrow(/Invalid timeout/);
  }
});

test("pinned reference result and steer tool schemas match the checked-in argument inventory", () => {
  const get = new GetResultTool({ getRecord: () => undefined }, {}).toToolDefinition();
  const steer = new SteerTool(
    { getRecord: () => undefined },
    { emit: () => {} },
  ).toToolDefinition();
  expect(toolSchemaShape(get.parameters)).toEqual(fixture.toolArgumentGaps.referenceGetResultTypes);
  expect(toolSchemaShape(steer.parameters)).toEqual(fixture.toolArgumentGaps.referenceSteerTypes);
});

test("pinned reference emits the checked-in traces for the remaining reference channels", async () => {
  const traces = fixture.channelTraces;
  expect(Object.keys(traces)).toEqual([
    "resume",
    "update",
    "compacted",
    "settings",
    "steerBuffered",
  ]);
  for (const [scenario, trace] of Object.entries(traces)) {
    expect(normalize(await captureChannelTrace(scenario)), scenario).toEqual(trace.events);
  }
});

test("pinned reference observer produces the checked-in differential traces", async () => {
  const scenarios = Object.keys(fixture.referenceTraces);
  expect(scenarios).toEqual(["success", "failure", "abort", "steer", "restart"]);
  for (const scenario of scenarios) {
    expect(normalize(await captureReferenceScenario(scenario)), scenario).toEqual(
      fixture.referenceTraces[scenario].events,
    );
    expect(
      normalize(captureReferenceChildScenario(scenario)),
      `${scenario} child lifecycle`,
    ).toEqual(fixture.referenceTraces[scenario].childEvents);
  }
  expect(normalize(await captureReferenceScenario("steer", "rejected"))).toEqual(
    fixture.referenceRejectedSteerEvents,
  );
  expect(fixture.referenceTraces.steer.events).toEqual([
    { channel: "subagents:steered", data: { id: "fixture-1", message: "change course" } },
  ]);
});

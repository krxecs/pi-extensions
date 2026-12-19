import { existsSync } from "node:fs";
import { mkdir, mkdtemp, truncate, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { createSubagentsExtension, JOURNAL_QUOTA_DEFAULT_BYTES } from "../dist/index.mjs";
import { MAX_PLAN_STEPS } from "../src/definitions.ts";
import {
  DEFAULT_DIRECT_RECORD_TTL_MS,
  JSON_BUDGET_BYTES,
  MAX_TEXT_LENGTH,
  MAX_TIMEOUT_MS,
} from "../src/service.ts";
import { RESULT_LIMIT_DEFAULT_BYTES, STEP_DEADLINE_DEFAULT_MS } from "../src/workflow.ts";
import { removeDirectory } from "./cleanup.mjs";
import { savedDefinition, writeSavedDefinition } from "./saved-definitions.mjs";
import { writeSmokeProvider } from "./smoke-provider.mjs";
import { sse } from "./sse.mjs";

const realSetTimeout = globalThis.setTimeout;
const waitReal = (ms) => new Promise((resolve) => realSetTimeout(resolve, ms));
const dagDefinition = (name, steps) => savedDefinition({ name, steps });
const launchSaved = (name, inputs = {}) => ({
  version: 1,
  action: "launch",
  params: { scope: "project", source: { kind: "saved", name, inputs } },
});

async function until(check, { attempts = 400 } = {}) {
  for (let i = 0; i < attempts; i++) {
    const result = await check();
    if (result !== undefined) return result;
    await waitReal(25);
  }
  throw new Error("Timed out waiting for condition");
}

async function waitForSettled(h, id, attempts = 400) {
  return until(
    async () => {
      const s = await h.workflow({ version: 1, action: "status", params: { id } });
      return s.details.result.state !== "active" ? s.details.result : undefined;
    },
    { attempts },
  );
}

function scriptedChildScript() {
  return `
    const { createInterface } = require('node:readline');
    const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
    createInterface({ input: process.stdin }).on('line', (line) => {
      const req = JSON.parse(line);
      if (req.type === 'abort' && process.env.IGNORE_ABORT === '1') {
        setInterval(() => {}, 60000);
        return;
      }
      send({
        type: 'response',
        id: req.id,
        command: req.type,
        success: true,
        data: req.type === 'prompt' ? { disposition: 'started' } : {},
      });
      if (req.type !== 'prompt') return;
      if (process.env.PROMPT_MARKER) require('node:fs').writeFileSync(process.env.PROMPT_MARKER, '1');
      if (req.message.includes('hold')) return;
      const streamMatch = req.message.match(/stream:(\\d+):(\\d+)/);
      if (streamMatch) {
        const count = Number(streamMatch[1]);
        const len = Number(streamMatch[2]);
        for (let i = 0; i < count; i++) {
          send({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'p'.repeat(len) }] } });
        }
        send({ type: 'agent_settled' });
        return;
      }
      const bytes = Number(req.message.match(/bytes:(\\d+)/)?.[1] ?? 0);
      const text = bytes > 0 ? 'a'.repeat(bytes) : 'OK';
      send({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }] } });
      send({ type: 'agent_settled' });
    });
  `;
}

function createHost(directory, config = {}) {
  const { entries = [], sessionId = "bounds-session-1", ...extConfig } = config;
  const hooks = new Map();
  const tools = new Map();
  const commands = new Map();
  const listeners = new Map();
  const emitted = [];
  const ctx = {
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
  };
  createSubagentsExtension({
    profiles: extConfig.profiles ?? { coding: { cwd: directory } },
    ...(extConfig.abortGraceMs === undefined ? { abortGraceMs: 250 } : {}),
    ...extConfig,
  })({
    on: (name, handler) => hooks.set(name, handler),
    registerTool: (tool) => tools.set(tool.name, tool),
    registerCommand: (name, command) => commands.set(name, command),
    events: {
      on(name, handler) {
        if (!listeners.has(name)) listeners.set(name, new Set());
        const callbacks = listeners.get(name);
        callbacks.add(handler);
        return () => callbacks.delete(handler);
      },
      emit(name, value) {
        emitted.push({ name, value });
        return Promise.all([...(listeners.get(name) ?? [])].map((handler) => handler(value)));
      },
    },
  });
  return {
    ctx,
    tools,
    commands,
    emitted,
    entries,
    start: () => hooks.get("session_start")?.({}, ctx),
    shutdown: () => hooks.get("session_shutdown")?.({}, ctx),
    callTool: (name, input) => tools.get(name).execute("call", input, undefined, undefined, ctx),
    workflow: (input) => tools.get("workflow").execute("call", input, undefined, undefined, ctx),
    workflowCommand: async (input) => {
      const notifications = [];
      await commands.get("workflow").handler(JSON.stringify(input), {
        ...ctx,
        ui: {
          notify: (message) => notifications.push(message),
        },
      });
      return JSON.parse(notifications.at(-1));
    },
    bus: (requestId, method, params = {}) =>
      Promise.all(
        [...(listeners.get("multiagent:v1:request") ?? [])].map((h) =>
          h({ version: 1, requestId, method, params }),
        ),
      ),
    rawBus: (payload) =>
      Promise.all([...(listeners.get("multiagent:v1:request") ?? [])].map((h) => h(payload))),
    replies: () =>
      emitted.filter(({ name }) => name === "multiagent:v1:reply").map(({ value }) => value),
  };
}

async function gatedFixture() {
  const directory = await mkdtemp(path.join(tmpdir(), "bounds-load-"));
  const agentDir = path.join(directory, "agent");
  await mkdir(agentDir, { recursive: true });
  let requests = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const openRoutes = new Set();
  const pending = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const text = JSON.stringify(body);
    const tag = text.match(/\[gate:([^\]]+)\]/)?.[1];
    const sizeMatch = text.match(/\[size:(\d+)\]/)?.[1];
    const output = sizeMatch ? "z".repeat(Number(sizeMatch)) : `DONE:${tag ?? "ok"}`;
    requests++;
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    const finish = () => {
      inFlight--;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(sse(output));
    };
    if (!tag || openRoutes.has(tag)) {
      finish();
      return;
    }
    pending.push({ tag, finish });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  await writeSmokeProvider(agentDir, server.address().port);
  return {
    directory,
    agentDir,
    profile: {
      cwd: directory,
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
      args: ["--provider", "smoke", "--model", "smoke-model"],
    },
    requests: () => requests,
    inFlight: () => inFlight,
    maxInFlight: () => maxInFlight,
    release(tag) {
      openRoutes.add(tag);
      for (let i = pending.length - 1; i >= 0; i--) {
        if (pending[i].tag === tag) {
          const [item] = pending.splice(i, 1);
          item.finish();
        }
      }
    },
    close: async () => {
      for (const item of pending.splice(0)) item.finish();
      await new Promise((resolve) => server.close(resolve));
      await removeDirectory(directory);
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

test("every shipped numeric default and override bound accepts min/max and rejects one past", () => {
  const profiles = { coding: { cwd: tmpdir() } };
  expect(MAX_PLAN_STEPS).toBe(8);
  expect(STEP_DEADLINE_DEFAULT_MS).toBe(600_000);
  expect(RESULT_LIMIT_DEFAULT_BYTES).toBe(1024 * 1024);
  expect(JOURNAL_QUOTA_DEFAULT_BYTES).toBe(100 * 1024 * 1024);
  expect(DEFAULT_DIRECT_RECORD_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000);
  expect(MAX_TIMEOUT_MS).toBe(3_600_000);

  const bounds = [
    ["childSlots", 1, 64, {}],
    ["timeoutMs", 1, 3_600_000, {}],
    ["abortGraceMs", 1, 60_000, {}],
    ["plannerDeadlineMs", 1, 3_600_000, {}],
    ["capacityWaitMs", 1, 3_600_000, {}],
    ["maxSteps", 1, 64, { parallelSteps: 1 }],
    ["parallelSteps", 1, 8, {}],
    ["activeRuns", 1, 64, {}],
    ["stepDeadlineMs", 1, 3_600_000, {}],
    ["resultLimitBytes", 1, 64 * 1024 * 1024, {}],
    ["journalQuotaBytes", 1, 10 * 1024 * 1024 * 1024, {}],
  ];

  for (const [key, min, max, companion] of bounds) {
    expect(
      () => createSubagentsExtension({ profiles, ...companion, [key]: min }),
      `${key} min`,
    ).not.toThrow();
    expect(
      () => createSubagentsExtension({ profiles, ...companion, [key]: max }),
      `${key} max`,
    ).not.toThrow();
    expect(
      () => createSubagentsExtension({ profiles, ...companion, [key]: min - 1 }),
      `${key} min-1`,
    ).toThrow();
    expect(
      () => createSubagentsExtension({ profiles, ...companion, [key]: max + 1 }),
      `${key} max+1`,
    ).toThrow();
    expect(
      () => createSubagentsExtension({ profiles, ...companion, [key]: 1.5 }),
      `${key} float`,
    ).toThrow();
  }

  expect(() =>
    createSubagentsExtension({ profiles, maxSteps: 64, parallelSteps: 64 }),
  ).not.toThrow();
  expect(() => createSubagentsExtension({ profiles, maxSteps: 64, parallelSteps: 65 })).toThrow();
  expect(() => createSubagentsExtension({ profiles, directRecordTtlMs: 1 })).not.toThrow();
  expect(() => createSubagentsExtension({ profiles, directRecordTtlMs: 0 })).toThrow();
  expect(() => createSubagentsExtension({ profiles, directRecordTtlMs: 1.5 })).toThrow();
});

test("direct child slots default to 4, direct result caps at 64 KiB, and fixed bus/stream limits reject one over", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "direct-bounds-"));
  const cliPath = path.join(dir, "child.cjs");
  await writeFile(cliPath, scriptedChildScript());
  const h = createHost(dir, { profiles: { coding: { cwd: dir, cliPath } } });
  await h.start();
  try {
    // Default childSlots = 4: 4 concurrent background runs admit; 5th rejects capacity_exceeded.
    const admitted = [];
    for (let i = 0; i < 4; i++) {
      const res = await h.callTool("subagent", {
        profile: "coding",
        prompt: "hold",
        foreground: false,
      });
      expect(res.isError).toBeUndefined();
      admitted.push(res.details.id);
    }
    const fifth = await h.callTool("subagent", {
      profile: "coding",
      prompt: "hold",
      foreground: false,
    });
    expect(fifth.isError).toBe(true);
    expect(fifth.details.error.code).toBe("capacity_exceeded");

    for (const id of admitted) await h.callTool("abort_subagent", { id });
    await h.bus("wait-settled", "wait", { ids: admitted, timeoutMs: 5000 });

    // Direct assistant serialized JSON result limit: 65,536 bytes passes; 65,537 bytes fails.
    const atLimit = await h.callTool("subagent", { profile: "coding", prompt: "bytes:65534" });
    expect(atLimit.isError).toBeUndefined();
    expect(atLimit.details.status).toBe("completed");
    expect(atLimit.details.outcome).toEqual({ kind: "observed", result: "a".repeat(65534) });

    const oneOver = await h.callTool("subagent", { profile: "coding", prompt: "bytes:65535" });
    expect(oneOver.isError).toBe(true);
    expect(oneOver.details.status).toBe("failed");
    expect(oneOver.details.outcome).toEqual({
      kind: "observed",
      error: { code: "result_invalid", message: expect.any(String) },
    });

    // Transport stream bounds: 1 starting + 64 transport updates + 1 terminal (66 events), progress <= 2,048 chars.
    const eventBase = h.emitted.length;
    const streamed = await h.callTool("subagent", { profile: "coding", prompt: "stream:70:3000" });
    expect(streamed.details.status).toBe("completed");
    const runEvents = h.emitted
      .slice(eventBase)
      .filter(
        ({ name, value }) =>
          name.startsWith("multiagent:v1:run:") && value.id === streamed.details.id,
      );
    expect(runEvents).toHaveLength(66);
    expect(runEvents[0].value.phase).toBe("starting");
    expect(runEvents.at(-1).name).toBe("multiagent:v1:run:terminal");
    expect(runEvents.find((e) => e.value.phase === "assistant").value.progress).toHaveLength(2048);

    // Direct text (65,536), description (1,024), wait ids (64), wait timeoutMs (3,600,000) boundaries.
    const shortRun = await h.callTool("subagent", { profile: "coding", prompt: "short" });
    expect(shortRun.details.status).toBe("completed");
    expect(
      (
        await h.callTool("subagent", {
          profile: "coding",
          prompt: "x".repeat(MAX_TEXT_LENGTH + 1),
          foreground: false,
        })
      ).details.error.code,
    ).toBe("invalid_request");
    expect(
      (
        await h.callTool("subagent", {
          profile: "coding",
          prompt: "ok",
          description: "d".repeat(1024),
          foreground: false,
        })
      ).isError,
    ).toBeUndefined();
    expect(
      (
        await h.callTool("subagent", {
          profile: "coding",
          prompt: "ok",
          description: "d".repeat(1025),
          foreground: false,
        })
      ).details.error.code,
    ).toBe("invalid_request");

    await h.bus("wait-64", "wait", {
      ids: Array.from({ length: 64 }, () => shortRun.details.id),
      timeoutMs: 0,
    });
    expect(h.replies().at(-1).ok).toBe(true);
    await h.bus("wait-65", "wait", {
      ids: Array.from({ length: 65 }, () => shortRun.details.id),
      timeoutMs: 0,
    });
    expect(h.replies().at(-1).error.code).toBe("invalid_request");
    await h.bus("wait-max", "wait", { ids: [], timeoutMs: 3_600_000 });
    expect(h.replies().at(-1).ok).toBe(true);
    await h.bus("wait-over", "wait", { ids: [], timeoutMs: 3_600_001 });
    expect(h.replies().at(-1).error.code).toBe("invalid_request");

    // Direct bus JSON depth 8 passes (reaching version check -> unsupported_version);
    // depth 9 rejects at validateJSON (invalid_request) before version check.
    const nested = (levels) => {
      let value = {};
      for (let i = 1; i < levels; i++) value = { n: value };
      return value;
    };
    await h.rawBus({ version: 2, requestId: "raw-depth-8", method: "ping", params: nested(7) });
    expect(h.replies().at(-1).error.code).toBe("unsupported_version");
    await h.rawBus({ version: 2, requestId: "raw-depth-9", method: "ping", params: nested(8) });
    expect(h.replies().at(-1).error.code).toBe("invalid_request");

    // Direct bus JSON payload budget: 524,288 bytes (512 KiB) passes to version check, 524,289 rejects.
    const envelopeWithPadding = (targetBytes, requestId) => {
      const base = {
        version: 2,
        requestId,
        method: "ping",
        params: { blob: "" },
      };
      const overhead = Buffer.byteLength(JSON.stringify(base));
      base.params.blob = "b".repeat(targetBytes - overhead);
      expect(Buffer.byteLength(JSON.stringify(base))).toBe(targetBytes);
      return base;
    };
    await h.rawBus(envelopeWithPadding(JSON_BUDGET_BYTES, "budget-exact"));
    expect(h.replies().at(-1).error.code).toBe("unsupported_version");
    await h.rawBus(envelopeWithPadding(JSON_BUDGET_BYTES + 1, "budget-over"));
    expect(h.replies().at(-1).error.code).toBe("invalid_request");
  } finally {
    await h.shutdown();
    await removeDirectory(dir);
  }
});

test("shipped millisecond defaults (10m deadlines, 60s capacity wait, 30s planner/wait/abort grace) hold until boundary and fire one ms later", {
  timeout: 30_000,
}, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ms-defaults-"));
  const cliPath = path.join(dir, "child.cjs");
  const plannerMarker = path.join(dir, "planner-prompted");
  await writeFile(cliPath, scriptedChildScript());
  await writeSavedDefinition(dir, savedDefinition({ name: "step-default", prompt: "hold" }));

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  vi.setSystemTime(new Date("2026-12-14T12:00:00.000Z"));
  const h = createHost(dir, {
    profiles: {
      coding: { cwd: dir, cliPath },
      planner: { cwd: dir, cliPath, env: { ...process.env, PROMPT_MARKER: plannerMarker } },
      stuckAbort: { cwd: dir, cliPath, env: { ...process.env, IGNORE_ABORT: "1" } },
    },
    plannerProfile: "planner",
    abortGraceMs: undefined,
  });
  let seq = 0;
  const getRecord = async (id) => {
    await h.bus(`get-${++seq}`, "getRecord", { id });
    return h.replies().at(-1).result;
  };
  await h.start();
  try {
    // 1. Direct wait default (30,000 ms) and direct timeoutMs default (600,000 ms).
    const spawnRes = await h.callTool("subagent", {
      profile: "stuckAbort",
      prompt: "hold",
      foreground: false,
    });
    const directId = spawnRes.details.id;
    await until(async () =>
      h.emitted.some((e) => e.value?.id === directId && e.value?.phase === "running")
        ? true
        : undefined,
    );

    let waitResolved = false;
    let waitResult;
    const waitPromise = h.bus("default-wait", "wait", { ids: [directId] }).then(() => {
      waitResolved = true;
      waitResult = h.replies().at(-1).result;
    });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(waitResolved).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await waitPromise;
    expect(waitResult.timedOut).toBe(true);

    // Remaining time to direct 600,000 ms deadline: 570,000 ms.
    await vi.advanceTimersByTimeAsync(569_999);
    expect((await getRecord(directId)).status).toBe("running");
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(1_000);
    const settledDirect = await until(async () => {
      const r = await getRecord(directId);
      return r.status === "failed" ? r : undefined;
    });
    expect(settledDirect.outcome).toEqual({
      kind: "uncertain",
      error: { code: "deadline_exceeded", message: expect.any(String) },
    });

    // 2. Cooperative abortGraceMs default (30,000 ms) on a child that ignores RPC abort.
    const abortSpawn = await h.callTool("subagent", {
      profile: "stuckAbort",
      prompt: "hold",
      foreground: false,
    });
    const abortId = abortSpawn.details.id;
    await until(async () =>
      h.emitted.some((e) => e.value?.id === abortId && e.value?.phase === "running")
        ? true
        : undefined,
    );
    await h.callTool("abort_subagent", { id: abortId });
    await vi.advanceTimersByTimeAsync(29_999);
    expect((await getRecord(abortId)).status).toBe("stopping");
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(1_000);
    const aborted = await until(async () => {
      const r = await getRecord(abortId);
      return r.status === "stopped" ? r : undefined;
    });
    expect(aborted.status).toBe("stopped");

    // 3. Planner default deadline (30,000 ms).
    let planSettled = false;
    let planReply;
    const planPromise = h
      .workflow({
        version: 1,
        action: "launch",
        params: { scope: "project", source: { kind: "oneOff", instructions: "hold", inputs: {} } },
      })
      .then((res) => {
        planSettled = true;
        planReply = res.details;
      });
    await until(() => (existsSync(plannerMarker) ? true : undefined));
    await vi.advanceTimersByTimeAsync(29_999);
    expect(planSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(1_000);
    await planPromise;
    expect(planReply.ok).toBe(false);
    expect(planReply.error.code).toBe("planner_failed");

    // 4. Step deadline (600,000 ms) and capacityWaitMs (60,000 ms).
    const wfRun = await h.workflow(launchSaved("step-default"));
    const wfId = wfRun.details.result.id;
    const wfStartedAt = Date.now();
    await until(async () => {
      const s = await h.workflow({ version: 1, action: "status", params: { id: wfId } });
      return s.details.result.steps[0].state === "running" ? true : undefined;
    });

    // Saturate the remaining 3 slots so a 2nd workflow run parks on capacityWaitMs (60,000 ms).
    const blockers = [];
    for (let i = 0; i < 3; i++) {
      const b = await h.callTool("subagent", {
        profile: "coding",
        prompt: "hold",
        foreground: false,
      });
      blockers.push(b.details.id);
    }
    const waitingRun = await h.workflow(launchSaved("step-default"));
    const waitWfId = waitingRun.details.result.id;
    await until(async () => {
      const s = await h.workflow({ version: 1, action: "status", params: { id: waitWfId } });
      return s.details.result.steps[0].state === "waiting_for_capacity" ? true : undefined;
    });
    await vi.advanceTimersByTimeAsync(59_999);
    expect(
      (await h.workflow({ version: 1, action: "status", params: { id: waitWfId } })).details.result
        .steps[0].state,
    ).toBe("waiting_for_capacity");
    await vi.advanceTimersByTimeAsync(1);
    const expiredWf = await until(async () => {
      const s = await h.workflow({ version: 1, action: "status", params: { id: waitWfId } });
      return s.details.result.state === "failed" ? s.details.result : undefined;
    });
    expect(expiredWf.steps[0].provenance.error.code).toBe("capacity_wait_expired");

    for (const id of blockers) await h.callTool("abort_subagent", { id });
    await vi.advanceTimersByTimeAsync(1_000);
    await until(async () => {
      for (const id of blockers) {
        if ((await getRecord(id)).status !== "stopped") return undefined;
      }
      return true;
    });

    const elapsedOnWf = Date.now() - wfStartedAt;
    const remainingBeforeBoundary = 599_999 - elapsedOnWf;
    if (remainingBeforeBoundary > 0) await vi.advanceTimersByTimeAsync(remainingBeforeBoundary);
    expect(
      (await h.workflow({ version: 1, action: "status", params: { id: wfId } })).details.result
        .steps[0].state,
    ).toBe("running");
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(1_000);
    const stepExpired = await until(async () => {
      const s = await h.workflow({ version: 1, action: "status", params: { id: wfId } });
      return s.details.result.state === "interrupted" ? s.details.result : undefined;
    });
    expect(stepExpired.steps[0].provenance.error.code).toBe("deadline_exceeded");
  } finally {
    vi.useRealTimers();
    await h.shutdown();
    await removeDirectory(dir);
  }
});

test("direct record 7-day TTL retains records at the boundary and expires one millisecond past", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ttl-boundary-"));
  const baseTime = Date.parse("2026-12-14T12:00:00.000Z");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  vi.setSystemTime(baseTime);
  const makeRecord = (id, updatedAt) => ({
    type: "custom",
    customType: "pixt-subagents:child-record:v1",
    data: {
      id,
      profile: "coding",
      parentSessionId: "ttl-session",
      status: "completed",
      locator: { cwd: dir },
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt,
      restoration: { eligible: false, reason: "ephemeral" },
      outcome: { kind: "observed", result: "OK" },
    },
  });
  const entries = [
    makeRecord("exact-boundary", new Date(baseTime - DEFAULT_DIRECT_RECORD_TTL_MS).toISOString()),
    makeRecord(
      "one-ms-expired",
      new Date(baseTime - DEFAULT_DIRECT_RECORD_TTL_MS - 1).toISOString(),
    ),
  ];
  const h = createHost(dir, { entries, sessionId: "ttl-session" });
  try {
    await h.start();
    await h.bus("list", "listAgents", {});
    const records = h.replies().at(-1).result.records;
    expect(records.map((r) => r.id)).toEqual(["exact-boundary"]);
  } finally {
    await h.shutdown();
    await removeDirectory(dir);
  }
});

test("shipped 100 MiB journal quota admits at exact boundary and rejects one byte over", async () => {
  const f = await gatedFixture();
  try {
    await writeSavedDefinition(f.directory, savedDefinition({ prompt: "Reply QUOTA_OK" }));
    const workflowsDir = path.join(f.directory, ".pixt", "workflows");
    await mkdir(workflowsDir, { recursive: true });

    // Measure launch journal bytes using a 1-byte quota host first.
    const measureHost = createHost(f.directory, {
      profiles: { coding: f.profile },
      journalQuotaBytes: 1,
    });
    const measured = await measureHost.workflow(launchSaved("only"));
    expect(measured.details.error.code).toBe("capacity_exceeded");
    const launchPlusHeadroom = measured.details.error.details.usedBytes;

    // Seed a sparse unprunable file sized to leave exact room for 1 launch under the 100 MiB default.
    const seedFile = path.join(workflowsDir, "11111111-1111-4111-8111-111111111111.json");
    await writeFile(seedFile, "not-json");
    const exactSeedBytes = JOURNAL_QUOTA_DEFAULT_BYTES - launchPlusHeadroom;

    // 1 byte over 100 MiB rejects without launching.
    await truncate(seedFile, exactSeedBytes + 1);
    const defaultHost = createHost(f.directory, { profiles: { coding: f.profile } });
    const rejected = await defaultHost.workflow(launchSaved("only"));
    expect(rejected.details.error.code).toBe("capacity_exceeded");
    expect(rejected.details.error.details).toEqual({
      usedBytes: JOURNAL_QUOTA_DEFAULT_BYTES + 1,
      quotaBytes: JOURNAL_QUOTA_DEFAULT_BYTES,
    });
    expect(f.requests()).toBe(0);

    // At exactly 100 MiB total (seed + journal + 1 MiB result headroom) the default host admits.
    await truncate(seedFile, exactSeedBytes);
    const admitted = await defaultHost.workflow(launchSaved("only"));
    expect(admitted.details.ok).toBe(true);
    const settled = await waitForSettled(defaultHost, admitted.details.result.id);
    expect(settled.state).toBe("completed");
    await defaultHost.shutdown();
  } finally {
    await f.close();
  }
});

test("workflow input (64 KiB), definition file (512 KiB), and results limit (1,000) boundaries accept exact limit and reject one over", async () => {
  const f = await gatedFixture();
  try {
    const h = createHost(f.directory, { profiles: { coding: f.profile } });
    await h.start();
    const def = savedDefinition({
      name: "input-bound",
      inputSchema: {
        type: "object",
        properties: { blob: { type: "string" } },
        additionalProperties: false,
      },
    });
    await writeSavedDefinition(f.directory, def);

    const overhead = Buffer.byteLength(JSON.stringify({ blob: "" }));
    const exactInputs = { blob: "x".repeat(65_536 - overhead) };
    expect(Buffer.byteLength(JSON.stringify(exactInputs))).toBe(65_536);
    const accepted = await h.workflow(launchSaved("input-bound", exactInputs));
    expect(accepted.details.ok).toBe(true);

    const overInputs = { blob: "x".repeat(65_536 - overhead + 1) };
    expect(Buffer.byteLength(JSON.stringify(overInputs))).toBe(65_537);
    const rejected = await h.workflow(launchSaved("input-bound", overInputs));
    expect(rejected.details.error.code).toBe("invalid_request");

    // Definition file 512 KiB boundary (524,288 accepted, 524,289 rejected).
    const paddedDefinition = (name, targetBytes) => {
      const json = JSON.stringify(savedDefinition({ name }));
      const pad = targetBytes - Buffer.byteLength(json);
      return `${json.slice(0, -1)}${" ".repeat(pad)}}`;
    };
    const defDir = path.join(f.directory, ".pixt", "definitions");
    await mkdir(defDir, { recursive: true });
    const exactText = paddedDefinition("def-exact", 524_288);
    const overText = paddedDefinition("def-over", 524_289);
    expect(Buffer.byteLength(exactText)).toBe(524_288);
    expect(Buffer.byteLength(overText)).toBe(524_289);
    await writeFile(path.join(defDir, "def-exact.json"), exactText);
    await writeFile(path.join(defDir, "def-over.json"), overText);

    const exactDefLaunch = await h.workflow(launchSaved("def-exact"));
    expect(exactDefLaunch.details.ok).toBe(true);
    for (const id of [accepted.details.result.id, exactDefLaunch.details.result.id]) {
      await waitForSettled(h, id);
      // Status observes the persisted terminal state before execute() clears the active-run slot.
      // Stopping a settled run awaits active.done so the next launch cannot race activeRuns.
      await h.workflow({ version: 1, action: "stop", params: { id } });
    }

    // Results pagination limit boundary: 1,000 accepted, 1,001 rejected.
    const page1000 = await h.workflow({
      version: 1,
      action: "results",
      params: { id: exactDefLaunch.details.result.id, limit: 1000 },
    });
    expect(page1000.details.ok).toBe(true);
    const page1001 = await h.workflow({
      version: 1,
      action: "results",
      params: { id: exactDefLaunch.details.result.id, limit: 1001 },
    });
    expect(page1001.details.error.code).toBe("invalid_request");

    const overDefLaunch = await h.workflow(launchSaved("def-over"));
    expect(overDefLaunch.details.error.code).toBe("invalid_request");
    await h.shutdown();
  } finally {
    await f.close();
  }
});

test("aggregate simultaneous defaults saturate activeRuns, parallelSteps, maxSteps, and childSlots together", {
  timeout: 60_000,
}, async () => {
  const f = await gatedFixture();
  try {
    const stepsFor = (prefix) => [
      { id: `${prefix}1`, prompt: `[gate:${prefix}1] one`, profile: "coding", dependsOn: [] },
      { id: `${prefix}2`, prompt: `[gate:${prefix}2] two`, profile: "coding", dependsOn: [] },
      { id: `${prefix}3`, prompt: `[gate:${prefix}3] three`, profile: "coding", dependsOn: [] },
      { id: `${prefix}4`, prompt: `[gate:${prefix}4] four`, profile: "coding", dependsOn: [] },
      {
        id: `${prefix}5`,
        prompt: "five",
        profile: "coding",
        dependsOn: [`${prefix}1`, `${prefix}2`],
      },
      {
        id: `${prefix}6`,
        prompt: "six",
        profile: "coding",
        dependsOn: [`${prefix}3`, `${prefix}4`],
      },
      { id: `${prefix}7`, prompt: "seven", profile: "coding", dependsOn: [`${prefix}5`] },
      {
        id: `${prefix}8`,
        prompt: "eight",
        profile: "coding",
        dependsOn: [`${prefix}6`, `${prefix}7`],
      },
    ];
    await writeSavedDefinition(f.directory, dagDefinition("agg-a", stepsFor("a")));
    await writeSavedDefinition(f.directory, dagDefinition("agg-b", stepsFor("b")));
    await writeSavedDefinition(
      f.directory,
      savedDefinition({ name: "agg-c", prompt: "blocked third run" }),
    );
    await writeSavedDefinition(
      f.directory,
      dagDefinition(
        "nine-steps",
        Array.from({ length: 9 }, (_, i) => ({
          id: `n${i}`,
          prompt: "too many",
          profile: "coding",
          dependsOn: [],
        })),
      ),
    );

    // Shipped defaults: maxSteps=8, parallelSteps=2, activeRuns=2, childSlots=4.
    const h = createHost(f.directory, { profiles: { coding: f.profile } });
    await h.start();

    const nineOver = await h.workflow(launchSaved("nine-steps"));
    expect(nineOver.details.error.code).toBe("invalid_request");

    const runA = await h.workflow(launchSaved("agg-a"));
    const runB = await h.workflow(launchSaved("agg-b"));
    expect(runA.details.ok).toBe(true);
    expect(runB.details.ok).toBe(true);
    const idA = runA.details.result.id;
    const idB = runB.details.result.id;

    // Wait until all 4 child slots are saturated by the 2 active runs (2 parallel steps each).
    await until(async () => (f.inFlight() === 4 ? true : undefined), { attempts: 600 });
    expect(f.maxInFlight()).toBe(4);

    // Under aggregate saturation: 3rd workflow run rejects AND direct spawn rejects.
    const thirdRun = await h.workflow(launchSaved("agg-c"));
    expect(thirdRun.details.error.code).toBe("capacity_exceeded");
    const directSpawn = await h.callTool("subagent", {
      profile: "coding",
      prompt: "blocked",
      foreground: false,
    });
    expect(directSpawn.isError).toBe(true);
    expect(directSpawn.details.error.code).toBe("capacity_exceeded");

    // Release all waves and verify both 8-step runs complete cleanly without exceeding 4 slots.
    for (const tag of ["a1", "a2", "b1", "b2", "a3", "a4", "b3", "b4"]) f.release(tag);
    const statusA = await waitForSettled(h, idA, 1000);
    const statusB = await waitForSettled(h, idB, 1000);
    expect(statusA.state).toBe("completed");
    expect(statusB.state).toBe("completed");
    expect(f.maxInFlight()).toBeLessThanOrEqual(4);
    expect(f.requests()).toBe(16);

    // Once drained, direct spawn succeeds again.
    const afterDrain = await h.callTool("subagent", { profile: "coding", prompt: "after drain" });
    expect(afterDrain.isError).toBeUndefined();
    expect(afterDrain.details.status).toBe("completed");

    await h.shutdown();
  } finally {
    await f.close();
  }
});

test("tightened configuration between launch and takeover applies on continue", {
  timeout: 30_000,
}, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "config-shift-"));
  const cliPath = path.join(dir, "child.cjs");
  const markerFile = path.join(dir, "crashed-once");
  await writeFile(
    cliPath,
    `
    const fs = require('node:fs');
    const { createInterface } = require('node:readline');
    const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
    createInterface({ input: process.stdin }).on('line', (line) => {
      const req = JSON.parse(line);
      send({
        type: 'response',
        id: req.id,
        command: req.type,
        success: true,
        data: req.type === 'prompt' ? { disposition: 'started' } : {},
      });
      if (req.type !== 'prompt') return;
      if (req.message.includes('second') && !fs.existsSync(${JSON.stringify(markerFile)})) {
        fs.writeFileSync(${JSON.stringify(markerFile)}, '1');
        process.exit(1);
      }
      const bytes = Number(req.message.match(/bytes:(\\d+)/)?.[1] ?? 16);
      send({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'a'.repeat(bytes) }] } });
      send({ type: 'agent_settled' });
    });
  `,
  );
  try {
    await writeSavedDefinition(
      dir,
      dagDefinition("config-shift", [
        { id: "first", prompt: "bytes:64 first", profile: "coding", dependsOn: [] },
        { id: "second", prompt: "bytes:256 second", profile: "coding", dependsOn: ["first"] },
        { id: "third", prompt: "bytes:16 third", profile: "coding", dependsOn: ["second"] },
      ]),
    );
    const hostA = createHost(dir, {
      profiles: { coding: { cwd: dir, cliPath } },
      maxSteps: 8,
      resultLimitBytes: 1024,
    });
    await hostA.start();
    const launched = await hostA.workflow(launchSaved("config-shift"));
    expect(launched.details.ok).toBe(true);
    const id = launched.details.result.id;
    const interrupted = await until(async () => {
      const s = await hostA.workflow({ version: 1, action: "status", params: { id } });
      return s.details.result.state === "interrupted" ? s.details.result : undefined;
    });
    expect(interrupted.steps[0].state).toBe("succeeded_observed");
    expect(interrupted.steps[1].state).toBe("uncertain");
    expect(interrupted.steps[2].state).toBe("pending");
    await hostA.shutdown();

    // Host B restarts with tightened config (maxSteps: 2, parallelSteps: 1, resultLimitBytes: 100).
    // It loads the 3-step frozen journal cleanly, reuses step 1's verified result, and enforces
    // the tightened 100-byte result limit when step 2 retries and settles.
    const hostB = createHost(dir, {
      profiles: { coding: { cwd: dir, cliPath } },
      maxSteps: 2,
      parallelSteps: 1,
      resultLimitBytes: 100,
    });
    await hostB.start();
    const retried = await hostB.workflowCommand({
      version: 1,
      action: "recover",
      params: {
        id,
        stepId: "second",
        attemptId: interrupted.steps[1].attemptId,
        decision: "retry",
        acknowledgeDuplicateEffects: true,
      },
    });
    expect(retried.ok).toBe(true);
    const continued = await hostB.workflow({ version: 1, action: "continue", params: { id } });
    expect(continued.details.ok).toBe(true);
    const settled = await waitForSettled(hostB, id);
    expect(settled.state).toBe("failed");
    expect(settled.steps[0].state).toBe("succeeded_observed");
    expect(settled.steps[1].state).toBe("failed_observed");
    expect(settled.steps[2].state).toBe("pending");
    const results = await hostB.workflow({ version: 1, action: "results", params: { id } });
    expect(results.details.result.items[1]).toMatchObject({
      stepId: "second",
      unavailable: true,
      error: { code: "result_invalid" },
    });
    await hostB.shutdown();
  } finally {
    await removeDirectory(dir);
  }
});

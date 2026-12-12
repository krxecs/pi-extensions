import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as pkg from "@pixt/subagents";
import { Value } from "typebox/value";
import { afterEach, expect, test } from "vitest";
import {
  expectPiDifferential,
  differentialFixture as referenceFixture,
  toolSchemaShape,
} from "./differential.mjs";

const request = (requestId, method = "ping", params = {}) => ({
  version: 1,
  requestId,
  method,
  params,
});
const slot = Symbol.for("@gotgenes/pi-subagents:service");
const hosts = [];
function host(config = {}, bus) {
  let sessionId = "parent-1";
  const ctx = { sessionManager: { getSessionId: () => sessionId } };
  const hooks = new Map();
  const tools = new Map();
  bus ??= fixtureBus();
  const { events, emitted } = bus;
  pkg.createSubagentsExtension({ profiles: { coding: { cwd: process.cwd() } }, ...config })({
    on: (name, handler) => hooks.set(name, handler),
    registerTool: (tool) => tools.set(tool.name, tool),
    events: { ...events },
  });
  const h = {
    start: () => hooks.get("session_start")?.({}, ctx),
    shutdown: () => hooks.get("session_shutdown")?.({}, ctx),
    setSession: (id) => {
      sessionId = id;
    },
    // Sequence most fixture requests by waiting for the handlers to finish.
    request: (input) => bus.dispatch("multiagent:v1:request", input),
    send: (input) => events.emit("multiagent:v1:request", input),
    on: events.on,
    replies: () =>
      emitted.filter(({ name }) => name === "multiagent:v1:reply").map(({ value }) => value),
    emitted,
    tools,
    ctx,
  };
  hosts.push(h);
  return h;
}

function fixtureBus() {
  const listeners = new Map();
  const emitted = [];
  const dispatch = (name, value) => {
    emitted.push({ name, value });
    return Promise.all([...(listeners.get(name) ?? [])].map((handler) => handler(value)));
  };
  return {
    emitted,
    dispatch,
    events: {
      on(name, handler) {
        if (!listeners.has(name)) listeners.set(name, new Set());
        const callbacks = listeners.get(name);
        callbacks.add(handler);
        return () => callbacks.delete(handler);
      },
      emit(name, value) {
        void dispatch(name, value);
      },
    },
  };
}

afterEach(async () => {
  for (const h of hosts.splice(0)) await h.shutdown();
  delete globalThis[slot];
});

test("changed import discovers the owned service and unload revokes it", async () => {
  expect(pkg.getSubagentsService()).toBeUndefined();
  const h = host();
  const service = pkg.getSubagentsService();
  expect(service).toBeDefined();
  expect(globalThis[slot]).toBe(service);
  expect(() => service.listAgents()).toThrow(expect.objectContaining({ code: "invalid_state" }));
  await h.start();
  expect(service.listAgents()).toEqual([]);
  await h.shutdown();
  expect(globalThis[slot]).toBeUndefined();
  expect(pkg.getSubagentsService()).toBeUndefined();
  expect(() => service.listAgents()).toThrow(expect.objectContaining({ code: "invalid_state" }));
});

test("setup and unload leave another owner's slot alone", async () => {
  const foreign = { spawn() {} };
  globalThis[slot] = foreign;
  const h = host();
  await h.start();
  expect(globalThis[slot]).toBe(foreign);
  expect(pkg.getSubagentsService()?.listAgents()).toEqual([]);
  await h.shutdown();
  expect(globalThis[slot]).toBe(foreign);
  expect(pkg.getSubagentsService()).toBeUndefined();

  delete globalThis[slot];
  const owner = host();
  const service = globalThis[slot];
  expect(service).toBeDefined();
  const competitor = host();
  expect(globalThis[slot]).toBe(service);
  await competitor.shutdown();
  expect(globalThis[slot]).toBe(service);
  globalThis[slot] = foreign;
  await owner.shutdown();
  expect(globalThis[slot]).toBe(foreign);
});

test("competing instances on the same bus only reply once", async () => {
  const bus = fixtureBus();
  const owner = host({}, bus);
  const competitor = host({}, bus);
  await owner.start();
  await competitor.start();
  await owner.request(request("singleton"));
  expect(owner.replies()).toHaveLength(1);
});

test("event requests require live parent context and stop after unload", async () => {
  const h = host();
  await h.request(request("missing"));
  await h.start();
  await h.request(request("ready"));
  h.setSession("parent-2");
  await h.request(request("stale", "listAgents"));
  await h.shutdown();
  await h.request(request("unloaded"));
  expect(h.replies()).toEqual([
    {
      version: 1,
      requestId: "missing",
      method: "ping",
      ok: false,
      error: { code: "invalid_state", message: expect.any(String) },
    },
    {
      version: 1,
      requestId: "ready",
      method: "ping",
      ok: true,
      result: { contractVersion: 1, implementation: "@pixt/subagents" },
    },
    {
      version: 1,
      requestId: "stale",
      method: "listAgents",
      ok: false,
      error: { code: "invalid_state", message: expect.any(String) },
    },
  ]);
});

test("malformed envelopes and parameters produce correlated errors without work", async () => {
  const h = host();
  await h.start();
  const cyclic = {};
  cyclic.self = cyclic;
  const cases = [
    [{ ...request("wrong-version"), version: 2 }, "unsupported_version"],
    [request("bad-method", "constructor"), "unsupported_method"],
    [{ ...request("extra"), parentSessionId: "forged" }, "invalid_request"],
    [request("cycle", "ping", cyclic), "invalid_request"],
    [request("missing", "spawn", { profile: "coding" }), "invalid_request"],
    [request("budget", "ping", { text: "💡".repeat(140_000) }), "invalid_request"],
    [
      request("unsafe", "spawn", { profile: "coding", prompt: "never", maxTurns: 2 ** 53 }),
      "invalid_request",
    ],
    [
      request("invalid-enum", "spawn", {
        profile: "coding",
        prompt: "never",
        thinking: "unlimited",
      }),
      "invalid_request",
    ],
    [
      request("unsupported", "spawn", { profile: "coding", prompt: "never", thinking: "low" }),
      "unsupported_capability",
    ],
    [request("sparse", "wait", { ids: Array(2) }), "invalid_request"],
    [request("nan", "wait", { timeoutMs: Number.NaN }), "invalid_request"],
    [request("infinity", "wait", { timeoutMs: Number.POSITIVE_INFINITY }), "invalid_request"],
  ];
  for (const [input, code] of cases) {
    await h.request(input);
    expect(h.replies().at(-1)).toEqual({
      version: 1,
      requestId: input.requestId,
      method: input.method,
      ok: false,
      error: { code, message: expect.any(String) },
    });
  }
  await h.request(request(""));
  expect(h.replies()).toHaveLength(cases.length);
  expect(h.emitted.some(({ name }) => name.startsWith("multiagent:v1:run:"))).toBe(false);
});

test("late duplicate IDs are not admitted after newer requests", async () => {
  const h = host();
  await h.start();
  const first = request("first");
  await h.request(first);
  for (let i = 0; i < 4096; i++) await h.request(request(`later-${i}`));
  await h.request(first);
  expect(h.replies().filter(({ requestId }) => requestId === "first")).toHaveLength(1);
});

async function rpcFixture() {
  const cwd = await mkdtemp(join(tmpdir(), "pixt-contract-"));
  const cliPath = join(cwd, "child.cjs");
  await writeFile(
    cliPath,
    `
    const { createInterface } = require('node:readline');
    const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
    createInterface({ input: process.stdin }).on('line', line => {
      const request = JSON.parse(line);
      send({ type: 'response', id: request.id, command: request.type, success: request.type !== 'steer',
        data: request.type === 'prompt' ? { disposition: 'started' } : {} });
      if (request.type === 'prompt' && request.message !== 'hold') {
        send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'streamed' } });
        send({ type: 'tool_execution_update', toolName: 'read' });
        for (let i = 0; i < 100; i++) send({ type: 'message_end', message: {
          role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '💡'.repeat(3000) }]
        }});
        send({ type: 'agent_settled' });
        if (request.message === 'crash-after-settle') process.exitCode = 2;
      }
    });
  `,
  );
  const h = host({
    profiles: { coding: { cwd, cliPath }, review: { cwd, cliPath } },
    abortGraceMs: 100,
  });
  await h.start();
  return {
    h,
    close: async () => {
      await h.shutdown();
      await rm(cwd, { recursive: true, force: true });
    },
  };
}

test("direct tools expose only supported argument names and reject reference options", async () => {
  const h = host();
  const spawn = h.tools.get("subagent");
  const get = h.tools.get("get_subagent_result");
  const steer = h.tools.get("steer_subagent");
  const args = { profile: "coding", prompt: "work", description: "label", foreground: false };
  const nativeSpawn = spawn.parameters.anyOf[0];
  expect(Object.keys(nativeSpawn.properties).sort()).toEqual(
    [...referenceFixture.toolArgumentGaps.piSpawn].sort(),
  );
  expect(nativeSpawn.required.sort()).toEqual(["profile", "prompt"]);
  expect(toolSchemaShape(nativeSpawn)).toEqual(referenceFixture.toolArgumentGaps.piSpawnTypes);
  // Pi caps description at 1,024 characters in both spawn shapes; the pinned
  // reference schema accepts any length. This is a documented gap, not parity,
  // so the cap is pinned here instead of being compared through the schema
  // shape inventory, which records only primitive types and optionality.
  expect(nativeSpawn.properties.description.maxLength).toBe(1024);
  expect(spawn.parameters.anyOf[1].properties.description.maxLength).toBe(1024);
  expect(
    Value.Check(spawn.parameters, {
      subagent_type: "coding",
      prompt: "work",
      description: "label",
      run_in_background: true,
    }),
  ).toBe(true);
  expect(Value.Check(get.parameters, { agent_id: "id", wait: true, timeout: 0.5 })).toBe(true);
  expect(Value.Check(steer.parameters, { agent_id: "id", message: "change" })).toBe(true);
  expect(Value.Check(spawn.parameters, args)).toBe(true);
  expect(Value.Check(get.parameters, { id: "id", timeoutMs: 0 })).toBe(true);
  expect(Value.Check(steer.parameters, { id: "id", message: "change" })).toBe(true);
  for (const option of [
    { inherit_context: true },
    { subagent_type: "coding" },
    { max_turns: 1 },
    { resume: "id" },
    { cwd: "/tmp" },
  ]) {
    expect(Value.Check(spawn.parameters, { ...args, ...option })).toBe(false);
    expect(
      (await spawn.execute("call", { ...args, ...option }, undefined, undefined, h.ctx)).details
        .error.code,
    ).toBe("invalid_request");
  }
  expect(
    (await get.execute("call", { id: "id", verbose: true }, undefined, undefined, h.ctx)).details
      .error.code,
  ).toBe("invalid_request");
  expect(
    (
      await steer.execute(
        "call",
        { agent_id: "id", id: "id", message: "change" },
        undefined,
        undefined,
        h.ctx,
      )
    ).details.error.code,
  ).toBe("invalid_request");
});

test("reference-shaped result timeout rejects zero and follows the capped upper bound", async () => {
  const h = host();
  const get = h.tools.get("get_subagent_result");
  const referenceCeiling = 2_147_483_647 / 1000;
  for (const [timeout, valid] of [
    [0, false],
    [-0.1, false],
    [0.001, true],
    [3600, true],
    [3600.001, false],
    // The reference accepts this ceiling; Pi's narrower bound is a published gap.
    [referenceCeiling, false],
  ]) {
    const params = { agent_id: "missing", wait: true, timeout };
    expect(Value.Check(get.parameters, params), `timeout ${timeout}`).toBe(valid);
    if (!valid)
      expect(
        (await get.execute("call", params, undefined, undefined, h.ctx)).details.error.code,
      ).toBe("invalid_request");
  }
  expect(Value.Check(get.parameters, { id: "missing", timeoutMs: 0 })).toBe(true);
});

test("reference-shaped tool arguments can start and retrieve a direct run", async () => {
  const { h, close } = await rpcFixture();
  try {
    const spawned = await h.tools.get("subagent").execute(
      "reference-start",
      {
        subagent_type: "coding",
        description: "Run the fixture",
        prompt: "finish",
        run_in_background: true,
      },
      undefined,
      undefined,
      h.ctx,
    );
    const { id } = spawned.details;
    expect(id).toEqual(expect.any(String));
    const retrieval = await h.tools
      .get("get_subagent_result")
      .execute(
        "reference-wait",
        { agent_id: id, wait: true, timeout: 3 },
        undefined,
        undefined,
        h.ctx,
      );
    expect(retrieval.details).toMatchObject({
      timedOut: false,
      records: [{ id, status: "completed" }],
    });
    // The capped upper bound executes against a settled run: validation alone
    // would not prove the handler accepts what the schema allows.
    const boundary = await h.tools
      .get("get_subagent_result")
      .execute(
        "reference-boundary",
        { agent_id: id, wait: true, timeout: 3600 },
        undefined,
        undefined,
        h.ctx,
      );
    expect(boundary.details).toMatchObject({
      timedOut: false,
      records: [{ id, status: "completed" }],
    });
  } finally {
    await close();
  }
});

test("a successful run exposes exact public records and bounded ordered tagged updates", async () => {
  const { h, close } = await rpcFixture();
  try {
    await h.request(request("caps", "capabilities"));
    const profiles = h.replies().at(-1).result.profiles;
    expect(Object.keys(profiles)).toEqual(["coding", "review"]);
    expect(profiles.coding).toEqual({
      operations: ["spawn", "getRecord", "listAgents", "abort", "steer", "wait"],
      overrides: ["description", "foreground"],
      unsupported: Object.fromEntries(
        [
          "resume",
          "model",
          "thinking",
          "maxTurns",
          "timeoutMs",
          "cwd",
          "tools",
          "inheritContext",
          "bypassQueue",
          "workspaceProvider",
        ].map((key) => [key, expect.any(String)]),
      ),
      referenceEvents: [],
    });
    const detach = h.on("multiagent:v1:run:update", ({ phase }) => {
      if (phase === "starting") h.setSession("parent-2");
    });
    const start = request("spawn", "spawn", { profile: "coding", prompt: "finish" });
    await Promise.all([h.request(start), h.request(start)]);
    const starts = h.replies().filter(({ requestId }) => requestId === "spawn");
    expect(starts).toHaveLength(1);
    const { id } = starts[0].result;
    detach();
    h.setSession("parent-1");
    await h.request(request("wait", "wait", { ids: [id], timeoutMs: 3000 }));
    const record = h.replies().at(-1).result.records[0];
    expect(record).toEqual({
      id,
      profile: "coding",
      parentSessionId: "parent-1",
      status: "completed",
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
      restoration: { eligible: false, reason: expect.any(String) },
      outcome: { kind: "observed", result: "💡".repeat(3000) },
    });
    const run = h.emitted.filter(({ name }) => name.startsWith("multiagent:v1:run:"));
    expect(run).toHaveLength(66);
    const [first, ...updates] = run.slice(0, -1);
    const common = { version: 1, id, parentSessionId: "parent-1", transport: "pi-rpc" };
    expect(first).toEqual({
      name: "multiagent:v1:run:update",
      value: { ...common, sequence: 1, phase: "starting" },
    });
    expect(updates[0].value).toEqual({
      ...common,
      sequence: 2,
      phase: "running",
      raw: { transport: "pi-rpc", data: { type: "response", command: "prompt", success: true } },
    });
    expect(updates[1].value).toEqual({
      ...common,
      sequence: 3,
      phase: "assistant_delta",
      progress: "streamed",
      raw: { transport: "pi-rpc", data: { type: "message_update" } },
    });
    expect(updates[2].value).toEqual({
      ...common,
      sequence: 4,
      phase: "tool_update",
      progress: "read",
      raw: { transport: "pi-rpc", data: { type: "tool_execution_update" } },
    });
    expect(updates[3].value).toEqual({
      ...common,
      sequence: 5,
      phase: "assistant",
      progress: "💡".repeat(1024),
      raw: { transport: "pi-rpc", data: { type: "message_end" } },
    });
    expect(run.map(({ value }) => value.sequence)).toEqual(
      Array.from({ length: 66 }, (_, i) => i + 1),
    );
    expect(run.at(-1)).toEqual({
      name: "multiagent:v1:run:terminal",
      value: {
        ...common,
        sequence: 66,
        phase: "terminal",
        status: "completed",
        result: "💡".repeat(3000),
        capabilities: { referenceEvents: [] },
      },
    });
    expectPiDifferential("success", h.emitted, {
      status: record.status,
      outcomeKind: record.outcome.kind,
    });
  } finally {
    await close();
  }
});

test("reference compatibility fixture stays pinned and all unverified channels remain absent", async () => {
  expect(referenceFixture.reference).toBe("@gotgenes/pi-subagents");
  expect(referenceFixture.version).toBe("25.0.5");
  expect(referenceFixture.verifiedChannels).toEqual([]);
  expect(referenceFixture.requiredBeforeAnyFutureClaim).toEqual([
    "success",
    "failure",
    "abort",
    "steer",
    "restart",
  ]);
  const channels = referenceFixture.notEmitted.map(({ channel }) => channel);
  expect(new Set(channels).size).toBe(channels.length);
  expect(channels).toContain("subagents:child:disposed");
  expect(channels).toContain("subagents:settings_changed");
  expect(Object.keys(referenceFixture.channelTraces)).toEqual([
    "resume",
    "update",
    "compacted",
    "settings",
    "steerBuffered",
  ]);
  expect(referenceFixture.piEvidence.failure).toMatchObject({
    crashed: { outcomeKind: "uncertain" },
    observed: { outcomeKind: "observed" },
  });

  const h = host();
  await h.start();
  await h.request(request("reference-capabilities", "capabilities"));
  expect(h.replies().at(-1).result.profiles.coding.referenceEvents).toEqual([]);
  expect(h.emitted.some(({ name }) => channels.includes(name))).toBe(false);
  h.shutdown();
});

test("an abnormal child exit after settlement does not emit a successful terminal event", async () => {
  const { h, close } = await rpcFixture();
  try {
    const scenarioStart = h.emitted.length;
    await h.request(request("crash", "spawn", { profile: "coding", prompt: "crash-after-settle" }));
    const { id } = h.replies().at(-1).result;
    await h.request(request("wait-for-crash", "wait", { ids: [id], timeoutMs: 3000 }));
    const terminal = h.emitted.filter(({ name }) => name === "multiagent:v1:run:terminal");
    expect(terminal).toHaveLength(1);
    expect(terminal[0].value).toMatchObject({
      id,
      status: "failed",
      error: { code: "transport_lost" },
    });
    expect(terminal[0].value).not.toHaveProperty("result");
    expectPiDifferential(
      "failure",
      h.emitted.slice(scenarioStart),
      {
        status: terminal[0].value.status,
        outcomeKind: h.replies().at(-1).result.records[0].outcome.kind,
        errorCode: terminal[0].value.error.code,
      },
      { evidencePin: "crashed" },
    );
  } finally {
    await close();
  }
});

test("steer and abort run paths emit no unverified reference channels", async () => {
  const { h, close } = await rpcFixture();
  try {
    await h.request(request("hold", "spawn", { profile: "coding", prompt: "hold" }));
    const id = h.replies().at(-1).result.id;
    const service = pkg.getSubagentsService();
    await expect
      .poll(() =>
        h.emitted.some(
          ({ name, value }) =>
            name === "multiagent:v1:run:update" && value.id === id && value.phase === "running",
        ),
      )
      .toBe(true);

    const steerStart = h.emitted.length;
    expect(await service.steer(id, "change course")).toBe(false);
    expectPiDifferential(
      "steer",
      h.emitted.slice(steerStart),
      {
        piAccepted: false,
      },
      { steerOutcome: "rejected" },
    );

    const abortStart = h.emitted.length;
    expect(service.abort(id)).toBe(true);
    await h.request(request("wait-abort", "wait", { ids: [id], timeoutMs: 3000 }));
    expect(
      h.emitted.filter(({ name }) => name === "multiagent:v1:run:terminal").at(-1).value.status,
    ).toBe("stopped");
    expectPiDifferential("abort", h.emitted.slice(abortStart), {
      status: service.getRecord(id).status,
      outcomeKind: service.getRecord(id).outcome.kind,
    });
  } finally {
    await close();
  }
});

test("a consumer can time out before a reply, and unload settles live work without replay", async () => {
  const { h, close } = await rpcFixture();
  try {
    const service = pkg.getSubagentsService();
    const id = service.spawn("coding", "hold", { description: "live" });
    expect(() => service.spawn("coding", "never", { bypassQueue: true })).toThrow(
      expect.objectContaining({ code: "unsupported_capability" }),
    );
    expect(() => service.spawn("coding", "never", null)).toThrow(
      expect.objectContaining({ code: "invalid_request" }),
    );
    expect(() => service.registerWorkspaceProvider({})).toThrow(
      expect.objectContaining({ code: "unsupported_capability" }),
    );
    await expect(
      service.resume(id, "never", { signal: new AbortController().signal }),
    ).rejects.toMatchObject({ code: "unsupported_capability" });
    expect(service.hasRunning()).toBe(true);
    expect(service.getRecord("missing")).toBeUndefined();
    expect(service.abort("missing")).toBe(false);
    expect(await service.steer("missing", "change")).toBe(false);
    const requestWait = request("wait-live", "wait", { ids: [id], timeoutMs: 3000 });
    const cancel = new AbortController();
    const retrieval = h.tools
      .get("get_subagent_result")
      .execute("ref-wait", { agent_id: id, wait: true }, cancel.signal, undefined, h.ctx);
    cancel.abort();
    expect((await retrieval).details.error.code).toBe("invalid_state");
    expect(service.hasRunning()).toBe(true);
    const pending = new Promise((resolve) => {
      const unsubscribe = h.on("multiagent:v1:reply", (reply) => {
        if (reply.requestId !== requestWait.requestId) return;
        unsubscribe();
        resolve(reply);
      });
    });
    h.send(requestWait);
    expect(
      await Promise.race([
        pending.then(() => "reply"),
        new Promise((resolve) => setTimeout(() => resolve("deadline"), 5)),
      ]),
    ).toBe("deadline");
    await h.request(requestWait);
    expect(h.replies()).toEqual([]);
    await h.shutdown();
    await pending;
    expect(h.replies()).toEqual([
      {
        version: 1,
        requestId: "wait-live",
        method: "wait",
        ok: false,
        error: { code: "invalid_state", message: expect.any(String) },
      },
    ]);
    expect(
      h.emitted
        .filter(({ name }) => name === "multiagent:v1:run:terminal")
        .map(({ value }) => value.status),
    ).toEqual(["stopped"]);
  } finally {
    await close();
  }
});

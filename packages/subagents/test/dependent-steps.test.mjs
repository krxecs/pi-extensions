import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { createSubagentsExtension } from "../dist/index.mjs";
import { removeDirectory } from "./cleanup.mjs";
import { writeSavedDefinition } from "./saved-definitions.mjs";
import { writeSmokeProvider } from "./smoke-provider.mjs";
import { sse } from "./sse.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Extracts the user prompt text from a captured provider request body. */
const promptText = (body) => {
  const parsed = JSON.parse(body);
  const message = parsed.messages.at(-1);
  return message.content.map((part) => part.text ?? "").join("");
};
/**
 * Fixture server routing coding-step requests by a `[route:<name>]` marker in the
 * prompt body. Per-route config: {content?, delayMs?, status?, gated?}. Gated routes
 * hold their response until fixture.open(); the gate is opened on close so no
 * connection can hang the server teardown. Tracks request bodies (materialization
 * assertions), an arrival log, and in-flight overlap (concurrency assertions).
 */
async function fixture({ routes = {} } = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), "dependent-steps-"));
  const agentDir = path.join(directory, "agent");
  await mkdir(agentDir);
  const bodies = [];
  const log = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      bodies.push(body);
      const route =
        Object.keys(routes).find((name) => body.includes(`[route:${name}]`)) ?? "default";
      const config = routes[route] ?? {};
      const entry = { route, start: Date.now() };
      log.push(entry);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const respond = () => {
        inFlight--;
        entry.end = Date.now();
        if (res.destroyed || res.writableEnded) return;
        try {
          res.writeHead(config.status ?? 200, { "content-type": "text/event-stream" });
          res.end(sse(config.content ?? "BACKGROUND_OK"));
        } catch {
          // The child may already be aborted; the connection teardown owns the rest.
        }
      };
      const fire = () => setTimeout(respond, config.delayMs ?? 0);
      if (config.gated) gate.then(fire);
      else fire();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  await writeSmokeProvider(agentDir, server.address().port);
  return {
    directory,
    agentDir,
    bodies,
    log,
    open: () => release(),
    inFlight: () => inFlight,
    maxInFlight: () => maxInFlight,
    requests: () => bodies.length,
    requestsFor: (route) => log.filter((entry) => entry.route === route).length,
    close: async () => {
      release();
      await new Promise((resolve) => server.close(resolve));
      await removeDirectory(directory);
    },
  };
}

function host(fixtureDirectory, config = {}) {
  const tools = new Map();
  const handlers = new Map();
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
    registerCommand() {},
    on(event, handler) {
      handlers.set(event, handler);
    },
    events: { on() {}, emit() {} },
  });
  const context = () => ({
    cwd: profile.cwd,
    isProjectTrusted: () => true,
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
    profile,
    async call(input) {
      return tools.get("workflow").execute("call", input, undefined, undefined, context());
    },
    async spawn(input) {
      return tools.get("subagent").execute("call", input, undefined, undefined, context());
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

const dagDefinition = (name, steps) => ({
  version: 1,
  name,
  scope: "project",
  inputSchema: { type: "object", properties: {} },
  source: { kind: "dag", plan: { version: 1, steps } },
});

const launchSaved = (name) => ({
  version: 1,
  action: "launch",
  params: { scope: "project", source: { kind: "saved", name, inputs: {} } },
});

async function until(fn, { attempts = 400, interval = 25 } = {}) {
  let last;
  for (let attempt = 0; attempt < attempts; attempt++) {
    last = await fn();
    if (last) return last;
    await sleep(interval);
  }
  return last;
}

async function statusUntil(h, id, predicate, options) {
  return until(async () => {
    const status = await h.call({ version: 1, action: "status", params: { id } });
    return predicate(status.details.result) ? status.details.result : undefined;
  }, options);
}

const terminal = (state) => !["active", "stopping"].includes(state);
const TERMINAL_STEP_STATES = [
  "succeeded_observed",
  "failed_observed",
  "uncertain",
  "cancelled_observed",
  "pending",
];
const settledStatus = (h, id, options) => statusUntil(h, id, (s) => terminal(s.state), options);

test("a fan-out/join plan materializes declared results and honors the run cap", {
  timeout: 30000,
}, async () => {
  const f = await fixture({
    routes: { a: { gated: true, content: "RESULT_A" }, b: { gated: true, content: "RESULT_B" } },
  });
  try {
    await writeSavedDefinition(
      f.directory,
      dagDefinition("join", [
        step("a", "[route:a] produce RESULT_A"),
        step("b", "[route:b] produce RESULT_B"),
        step("c", "joiner XYZQ", {
          dependsOn: ["a", "b"],
          resultRefs: [{ stepId: "a" }, { stepId: "b" }],
        }),
      ]),
    );
    const h = host(f.directory);
    const launched = await h.call(launchSaved("join"));
    expect(launched.details.ok).toBe(true);
    const id = launched.details.result.id;
    // a and b dispatch together and park at the server gate; c must not start.
    expect(
      await until(async () => (f.inFlight() === 2 ? true : undefined), { attempts: 200 }),
    ).toBe(true);
    expect(f.log.map((entry) => entry.route).sort()).toEqual(["a", "b"]);
    f.open();
    const status = await settledStatus(h, id);
    expect(status.state).toBe("completed");
    expect(status.steps).toMatchObject([
      { id: "a", state: "succeeded_observed" },
      { id: "b", state: "succeeded_observed" },
      { id: "c", state: "succeeded_observed" },
    ]);
    // The two parallel steps never exceeded the per-run cap.
    expect(f.maxInFlight()).toBe(2);
    // c's prompt carries both declared dependency results as bounded JSON.
    const joinBody = f.bodies.find((body) => body.includes("joiner XYZQ"));
    const joinPrompt = promptText(joinBody);
    expect(joinPrompt).toContain('"value":"RESULT_A"');
    expect(joinPrompt).toContain('"value":"RESULT_B"');
    expect(joinPrompt).toContain("Verified prerequisite results");
    const results = await h.call({ version: 1, action: "results", params: { id } });
    expect(results.details.result.items).toMatchObject([
      { stepId: "a", provenance: "observed", result: "RESULT_A" },
      { stepId: "b", provenance: "observed", result: "RESULT_B" },
      { stepId: "c", provenance: "observed", result: "BACKGROUND_OK" },
    ]);
  } finally {
    await f.close();
  }
});

test("only declared result references are materialized into a dependent prompt", {
  timeout: 20000,
}, async () => {
  const f = await fixture({
    routes: { a: { content: "RESULT_A" }, b: { content: "RESULT_B" } },
  });
  try {
    await writeSavedDefinition(
      f.directory,
      dagDefinition("refs", [
        step("a", "[route:a] produce RESULT_A"),
        step("b", "[route:b] produce RESULT_B"),
        step("c", "joiner XYZQ", { dependsOn: ["a", "b"], resultRefs: [{ stepId: "a" }] }),
      ]),
    );
    const h = host(f.directory);
    const launched = await h.call(launchSaved("refs"));
    const status = await settledStatus(h, launched.details.result.id);
    expect(status.state).toBe("completed");
    const joinBody = f.bodies.find((body) => body.includes("joiner XYZQ"));
    const joinPrompt = promptText(joinBody);
    expect(joinPrompt).toContain('"value":"RESULT_A"');
    expect(joinPrompt).not.toContain("RESULT_B");
  } finally {
    await f.close();
  }
});

test("three independent steps never exceed the per-run parallel cap", {
  timeout: 30000,
}, async () => {
  const f = await fixture({ routes: { a: { gated: true }, b: { gated: true } } });
  try {
    await writeSavedDefinition(
      f.directory,
      dagDefinition("cap", [
        step("a", "[route:a] first"),
        step("b", "[route:b] second"),
        step("c", "third"),
      ]),
    );
    const h = host(f.directory);
    const launched = await h.call(launchSaved("cap"));
    const id = launched.details.result.id;
    expect(
      await until(async () => (f.inFlight() === 2 ? true : undefined), { attempts: 200 }),
    ).toBe(true);
    // The third step waits without consuming a child slot; its request never arrives.
    expect(f.requestsFor("default")).toBe(0);
    f.open();
    const status = await settledStatus(h, id);
    expect(status.state).toBe("completed");
    expect(f.maxInFlight()).toBe(2);
    // The third step only started after both parallel steps settled.
    const first = f.log.find((entry) => entry.route === "a");
    const second = f.log.find((entry) => entry.route === "b");
    const third = f.log.find((entry) => entry.route === "default");
    expect(third).toBeDefined();
    expect(third.start).toBeGreaterThanOrEqual(first.end);
    expect(third.start).toBeGreaterThanOrEqual(second.end);
  } finally {
    await f.close();
  }
});

test("an outputSchema violation fails the step with honest evidence and blocks dependents", {
  timeout: 20000,
}, async () => {
  const f = await fixture({ routes: { a: { content: "BACKGROUND_OK" } } });
  try {
    await writeSavedDefinition(
      f.directory,
      dagDefinition("schema", [
        step("a", "[route:a] plain text", {
          outputSchema: { type: "object", properties: {} },
        }),
        step("b", "depends", { dependsOn: ["a"], resultRefs: [{ stepId: "a" }] }),
      ]),
    );
    const h = host(f.directory);
    const launched = await h.call(launchSaved("schema"));
    const status = await settledStatus(h, launched.details.result.id);
    expect(status.state).toBe("failed");
    expect(status.steps).toMatchObject([
      { id: "a", state: "failed_observed" },
      { id: "b", state: "pending" },
    ]);
    expect(f.requests()).toBe(1);
    const results = await h.call({
      version: 1,
      action: "results",
      params: { id: launched.details.result.id },
    });
    // The raw result stays visible next to the schema error; the dependent never dispatched.
    expect(results.details.result.items[0]).toMatchObject({
      stepId: "a",
      provenance: "observed",
      result: "BACKGROUND_OK",
      error: { code: "result_invalid" },
    });
    expect(results.details.result.items[1]).toMatchObject({ stepId: "b", unavailable: true });
  } finally {
    await f.close();
  }
});

test("a child result one byte over the size limit fails the step as result_invalid", {
  timeout: 30000,
}, async () => {
  // JSON.stringify adds two quote characters around the text, so this content serializes
  // to 1,048,577 bytes: one byte past the 1 MiB result bound.
  const f = await fixture({ routes: { a: { content: "x".repeat(1_048_575) } } });
  try {
    await writeSavedDefinition(
      f.directory,
      dagDefinition("oversize", [step("a", "[route:a] huge")]),
    );
    const h = host(f.directory);
    const launched = await h.call(launchSaved("oversize"));
    const status = await settledStatus(h, launched.details.result.id);
    expect(status.state).toBe("failed");
    expect(status.steps).toMatchObject([{ id: "a", state: "failed_observed" }]);
    const results = await h.call({
      version: 1,
      action: "results",
      params: { id: launched.details.result.id },
    });
    expect(results.details.result.items[0]).toMatchObject({
      stepId: "a",
      unavailable: true,
      provenance: "observed",
      error: { code: "result_invalid" },
    });
  } finally {
    await f.close();
  }
});

test("a child result exactly at the size limit succeeds", { timeout: 30000 }, async () => {
  // This content serializes to exactly 1,048,576 bytes: the bound itself passes.
  const f = await fixture({ routes: { a: { content: "x".repeat(1_048_574) } } });
  try {
    await writeSavedDefinition(
      f.directory,
      dagDefinition("exact-size", [step("a", "[route:a] exact")]),
    );
    const h = host(f.directory);
    const launched = await h.call(launchSaved("exact-size"));
    const status = await settledStatus(h, launched.details.result.id);
    expect(status.state).toBe("completed");
    const results = await h.call({
      version: 1,
      action: "results",
      params: { id: launched.details.result.id },
    });
    expect(results.details.result.items[0]).toMatchObject({
      stepId: "a",
      provenance: "observed",
      result: "x".repeat(1_048_574),
    });
  } finally {
    await f.close();
  }
});

test("a materialized prompt over the text limit fails the dependent without dispatch", {
  timeout: 20000,
}, async () => {
  const f = await fixture({ routes: { a: { content: "x".repeat(70_000) } } });
  try {
    await writeSavedDefinition(
      f.directory,
      dagDefinition("prompt-limit", [
        step("a", "[route:a] large output"),
        step("b", "consume", { dependsOn: ["a"], resultRefs: [{ stepId: "a" }] }),
      ]),
    );
    const h = host(f.directory);
    const launched = await h.call(launchSaved("prompt-limit"));
    const status = await settledStatus(h, launched.details.result.id);
    expect(status.state).toBe("failed");
    expect(status.steps).toMatchObject([
      { id: "a", state: "succeeded_observed" },
      { id: "b", state: "failed_observed" },
    ]);
    // Only the dependency ever reached the provider; the bound failure is pre-dispatch.
    expect(f.requests()).toBe(1);
    const results = await h.call({
      version: 1,
      action: "results",
      params: { id: launched.details.result.id },
    });
    expect(results.details.result.items[1]).toMatchObject({
      stepId: "b",
      unavailable: true,
      error: { code: "result_invalid" },
    });
  } finally {
    await f.close();
  }
});

test("a shared-slot wait expires as capacity_wait_expired", { timeout: 30000 }, async () => {
  const f = await fixture({ routes: { x: { gated: true }, y: { gated: true } } });
  try {
    await writeSavedDefinition(
      f.directory,
      dagDefinition("occupy", [step("x", "[route:x] first"), step("y", "[route:y] second")]),
    );
    await writeSavedDefinition(f.directory, dagDefinition("waiting", [step("w", "wait")]));
    const h = host(f.directory, { childSlots: 2, capacityWaitMs: 1500 });
    const occupy = await h.call(launchSaved("occupy"));
    expect(occupy.details.ok).toBe(true);
    expect(
      await until(async () => (f.inFlight() === 2 ? true : undefined), { attempts: 200 }),
    ).toBe(true);
    const startedAt = Date.now();
    const waiting = await h.call(launchSaved("waiting"));
    expect(waiting.details.ok).toBe(true);
    // The step is observably parked on shared capacity before the bounded wait expires.
    const seenWaiting = await until(async () => {
      const status = await h.call({
        version: 1,
        action: "status",
        params: { id: waiting.details.result.id },
      });
      return status.details.result.steps?.[0]?.state === "waiting_for_capacity" || undefined;
    });
    expect(seenWaiting).toBe(true);
    const expired = await settledStatus(h, waiting.details.result.id);
    // The bounded wait actually elapsed before the step failed, not an early rejection.
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1500);
    expect(expired.state).toBe("failed");
    expect(expired.steps).toMatchObject([{ id: "w", state: "failed_observed" }]);
    const results = await h.call({
      version: 1,
      action: "results",
      params: { id: waiting.details.result.id },
    });
    expect(results.details.result.items[0]).toMatchObject({
      stepId: "w",
      unavailable: true,
      error: { code: "capacity_wait_expired" },
    });
    // The occupying run finishes once the gate opens.
    f.open();
    const occupyStatus = await settledStatus(h, occupy.details.result.id);
    expect(occupyStatus.state).toBe("completed");
  } finally {
    await f.close();
  }
});

test("a released slot lets a waiting step dispatch before its wait expires", {
  timeout: 40000,
}, async () => {
  const f = await fixture({ routes: { x: { gated: true }, y: { gated: true } } });
  try {
    await writeSavedDefinition(
      f.directory,
      dagDefinition("occupy", [step("x", "[route:x] first"), step("y", "[route:y] second")]),
    );
    await writeSavedDefinition(f.directory, dagDefinition("waiting", [step("w", "wait")]));
    const h = host(f.directory, { childSlots: 2, capacityWaitMs: 30_000 });
    const occupy = await h.call(launchSaved("occupy"));
    expect(
      await until(async () => (f.inFlight() === 2 ? true : undefined), { attempts: 200 }),
    ).toBe(true);
    const waiting = await h.call(launchSaved("waiting"));
    expect(
      await statusUntil(
        h,
        waiting.details.result.id,
        (s) => s.steps?.[0]?.state === "waiting_for_capacity",
      ),
    ).toBeDefined();
    // Releasing the shared slots wakes the parked step before its bounded wait expires.
    f.open();
    const waitingStatus = await settledStatus(h, waiting.details.result.id, {
      attempts: 800,
    });
    expect(waitingStatus.state).toBe("completed");
    const occupyStatus = await settledStatus(h, occupy.details.result.id);
    expect(occupyStatus.state).toBe("completed");
    expect(f.requests()).toBe(3);
  } finally {
    await f.close();
  }
});

test("a sibling settle hands the last shared slot to a parked step of the same run", {
  timeout: 30000,
}, async () => {
  const f = await fixture({ routes: { a: { gated: true } } });
  try {
    await writeSavedDefinition(
      f.directory,
      dagDefinition("chain", [step("a", "[route:a] first"), step("b", "second")]),
    );
    // A one-slot pool leaves no second release to mask a phantom acquisition: when the
    // sibling's settle releases the slot and wakes the parked step, the wake callback
    // must not take the slot out from under the waiter's own deadline-checked acquire.
    const h = host(f.directory, { childSlots: 1, capacityWaitMs: 2000 });
    const run = await h.call(launchSaved("chain"));
    expect(run.details.ok).toBe(true);
    expect(
      await until(async () => (f.inFlight() === 1 ? true : undefined), { attempts: 200 }),
    ).toBe(true);
    expect(
      await statusUntil(h, run.details.result.id, (s) =>
        s.steps?.some((item) => item.id === "b" && item.state === "waiting_for_capacity"),
      ),
    ).toBeDefined();
    f.open();
    const runStatus = await settledStatus(h, run.details.result.id);
    expect(runStatus.state).toBe("completed");
    expect(runStatus.steps).toMatchObject([
      { id: "a", state: "succeeded_observed" },
      { id: "b", state: "succeeded_observed" },
    ]);
  } finally {
    await f.close();
  }
});

test("a profile changed while a step waits is rejected at the dispatch fence", {
  timeout: 30000,
}, async () => {
  const f = await fixture({ routes: { a: { gated: true } } });
  try {
    await writeSavedDefinition(
      f.directory,
      dagDefinition("chain", [step("a", "[route:a] first"), step("b", "second")]),
    );
    const h = host(f.directory, { childSlots: 1, capacityWaitMs: 30_000 });
    const run = await h.call(launchSaved("chain"));
    expect(run.details.ok).toBe(true);
    expect(
      await until(async () => (f.inFlight() === 1 ? true : undefined), { attempts: 200 }),
    ).toBe(true);
    expect(
      await statusUntil(h, run.details.result.id, (s) =>
        s.steps?.some((item) => item.id === "b" && item.state === "waiting_for_capacity"),
      ),
    ).toBeDefined();
    // Replace the profile under the same name while step b is parked: the fence must
    // refuse to dispatch b under the frozen settings instead of using the new profile.
    h.profile.cliPath = path.join(f.directory, "swapped-pi");
    f.open();
    const settled = await settledStatus(h, run.details.result.id);
    expect(settled.state).toBe("failed");
    expect(settled.steps).toMatchObject([
      { id: "a", state: "succeeded_observed" },
      { id: "b", state: "failed_observed" },
    ]);
    expect(f.requests()).toBe(1);
  } finally {
    await f.close();
  }
});

test("direct spawns fail fast while all shared slots are held", { timeout: 30000 }, async () => {
  const f = await fixture({ routes: { x: { gated: true }, y: { gated: true } } });
  try {
    await writeSavedDefinition(
      f.directory,
      dagDefinition("occupy", [step("x", "[route:x] first"), step("y", "[route:y] second")]),
    );
    const h = host(f.directory, { childSlots: 2 });
    const occupy = await h.call(launchSaved("occupy"));
    expect(
      await until(async () => (f.inFlight() === 2 ? true : undefined), { attempts: 200 }),
    ).toBe(true);
    const direct = await h.spawn({ profile: "coding", prompt: "direct" });
    expect(direct.isError).toBe(true);
    expect(direct.details.error.code).toBe("capacity_exceeded");
    expect(f.requests()).toBe(2);
    f.open();
    const status = await settledStatus(h, occupy.details.result.id);
    expect(status.state).toBe("completed");
  } finally {
    await f.close();
  }
});

test("a third concurrent run is rejected by the active-run cap", { timeout: 30000 }, async () => {
  const f = await fixture({ routes: { a: { gated: true } } });
  try {
    await writeSavedDefinition(f.directory, dagDefinition("runs", [step("a", "[route:a] work")]));
    const h = host(f.directory);
    const first = await h.call(launchSaved("runs"));
    const second = await h.call(launchSaved("runs"));
    expect(first.details.ok).toBe(true);
    expect(second.details.ok).toBe(true);
    const third = await h.call(launchSaved("runs"));
    expect(third.details).toMatchObject({
      ok: false,
      error: { code: "capacity_exceeded" },
    });
    expect(
      await until(async () => (f.inFlight() === 2 ? true : undefined), { attempts: 200 }),
    ).toBe(true);
    // Two journals exist (lease bookkeeping aside); the rejected launch created
    // neither state nor a child.
    const journals = await readdir(path.join(await realpath(f.directory), ".pixt", "workflows"));
    expect(journals.filter((name) => name.endsWith(".json"))).toHaveLength(2);
    expect(f.requests()).toBe(2);
    f.open();
    expect((await settledStatus(h, first.details.result.id)).state).toBe("completed");
    expect((await settledStatus(h, second.details.result.id)).state).toBe("completed");
  } finally {
    await f.close();
  }
});

test("a failed step cancels running siblings and blocks never-dispatched steps", {
  timeout: 30000,
}, async () => {
  const f = await fixture({
    routes: {
      // The failing route answers only after the gate opens, so both siblings are
      // deterministically in flight (prompt dispatched) when the failure lands.
      a: { gated: true, status: 400, delayMs: 0 },
      b: { gated: true, delayMs: 800 },
    },
  });
  try {
    await writeSavedDefinition(
      f.directory,
      dagDefinition("halt", [
        step("a", "[route:a] fail"),
        step("b", "[route:b] slow"),
        step("c", "blocked", { dependsOn: ["a", "b"] }),
      ]),
    );
    const h = host(f.directory);
    const launched = await h.call(launchSaved("halt"));
    const id = launched.details.result.id;
    expect(
      await until(async () => (f.inFlight() === 2 ? true : undefined), { attempts: 200 }),
    ).toBe(true);
    f.open();
    const status = await settledStatus(h, id);
    expect(status.state).toBe("failed");
    // The run is terminal, but the aborted sibling still needs to wind down; wait
    // for every attempt to reach its honest final state before asserting.
    await until(
      async () => {
        const latest = await h.call({ version: 1, action: "status", params: { id } });
        const steps = latest.details.result.steps ?? [];
        return steps.every((s) => TERMINAL_STEP_STATES.includes(s.state))
          ? latest.details.result
          : undefined;
      },
      { attempts: 400 },
    );
    const settled = await h.call({ version: 1, action: "status", params: { id } });
    expect(settled.details.result.steps).toMatchObject([
      { id: "a", state: "failed_observed" },
      { id: "b", state: "uncertain" },
      { id: "c", state: "pending" },
    ]);
    // The blocked dependent never reached the provider; only a and b dispatched.
    expect(f.requests()).toBe(2);
  } finally {
    await f.close();
  }
});

test("stop mid-run cancels running steps without retrying them", { timeout: 30000 }, async () => {
  const f = await fixture({
    routes: { a: { gated: true, delayMs: 5000 }, b: { gated: true, delayMs: 5000 } },
  });
  try {
    await writeSavedDefinition(
      f.directory,
      dagDefinition("stopme", [step("a", "[route:a] first"), step("b", "[route:b] second")]),
    );
    const h = host(f.directory);
    const launched = await h.call(launchSaved("stopme"));
    const id = launched.details.result.id;
    expect(
      await until(async () => (f.inFlight() === 2 ? true : undefined), { attempts: 200 }),
    ).toBe(true);
    const stopped = await h.call({ version: 1, action: "stop", params: { id } });
    expect(stopped.details.result).toMatchObject({
      state: "stopped",
      steps: [
        { id: "a", state: "uncertain" },
        { id: "b", state: "uncertain" },
      ],
    });
    // Repeated stop is idempotent.
    const again = await h.call({ version: 1, action: "stop", params: { id } });
    expect(again.details.result.state).toBe("stopped");
    f.open();
  } finally {
    await f.close();
  }
});

test("a workspace deleted mid-run fails the dependent as unauthorized", {
  timeout: 30000,
}, async () => {
  const f = await fixture({ routes: { a: { delayMs: 1200 } } });
  try {
    const directory = await realpath(f.directory);
    const workA = path.join(directory, "work-a");
    const workB = path.join(directory, "work-b");
    await mkdir(workA);
    await mkdir(workB);
    await writeSavedDefinition(
      f.directory,
      dagDefinition("sequential", [
        step("a", "[route:a] slow", { settings: { cwd: "work-a" } }),
        step("b", "second", { dependsOn: ["a"], settings: { cwd: "work-b" } }),
      ]),
    );
    const h = host(f.directory);
    const launched = await h.call(launchSaved("sequential"));
    const id = launched.details.result.id;
    // Wait for step a to dispatch, then delete step b's workspace behind its back.
    expect(
      await until(async () => (f.requestsFor("a") === 1 ? true : undefined), {
        attempts: 200,
      }),
    ).toBe(true);
    await rm(workB, { recursive: true, force: true });
    const status = await settledStatus(h, id);
    expect(status.state).toBe("failed");
    expect(status.steps).toMatchObject([
      { id: "a", state: "succeeded_observed" },
      { id: "b", state: "failed_observed" },
    ]);
    expect(f.requests()).toBe(1);
    const results = await h.call({ version: 1, action: "results", params: { id } });
    expect(results.details.result.items[1]).toMatchObject({
      stepId: "b",
      unavailable: true,
      error: { code: "unauthorized" },
    });
  } finally {
    await f.close();
  }
});

test("a valid JSON result that fails the output schema type fails the step", {
  timeout: 20000,
}, async () => {
  const f = await fixture({ routes: { a: { content: "123" } } });
  try {
    await writeSavedDefinition(
      f.directory,
      dagDefinition("type-mismatch", [
        step("a", "[route:a] numeric", { outputSchema: { type: "object", properties: {} } }),
      ]),
    );
    const h = host(f.directory);
    const launched = await h.call(launchSaved("type-mismatch"));
    const status = await settledStatus(h, launched.details.result.id);
    expect(status.state).toBe("failed");
    expect(status.steps).toMatchObject([{ id: "a", state: "failed_observed" }]);
    expect(f.requests()).toBe(1);
    const results = await h.call({
      version: 1,
      action: "results",
      params: { id: launched.details.result.id },
    });
    // The raw result stays visible next to the schema error as honest evidence.
    expect(results.details.result.items[0]).toMatchObject({
      stepId: "a",
      provenance: "observed",
      result: "123",
      error: { code: "result_invalid" },
    });
  } finally {
    await f.close();
  }
});

test("a result containing a non-finite JSON number fails the step as result_invalid", {
  timeout: 20000,
}, async () => {
  // 1e400 parses to Infinity; strict JSON rules reject it instead of letting an
  // unserializable value reach dependents or the results envelope.
  const f = await fixture({ routes: { a: { content: "1e400" } } });
  try {
    await writeSavedDefinition(
      f.directory,
      dagDefinition("non-finite", [
        step("a", "[route:a] huge literal", { outputSchema: { type: "number" } }),
        step("b", "consume", { dependsOn: ["a"], resultRefs: [{ stepId: "a", key: "x" }] }),
      ]),
    );
    const h = host(f.directory);
    const launched = await h.call(launchSaved("non-finite"));
    const status = await settledStatus(h, launched.details.result.id);
    expect(status.state).toBe("failed");
    expect(status.steps).toMatchObject([
      { id: "a", state: "failed_observed" },
      { id: "b", state: "pending" },
    ]);
    expect(f.requests()).toBe(1);
  } finally {
    await f.close();
  }
});

test("two keyed references materialize distinct values from one dependency", {
  timeout: 20000,
}, async () => {
  const f = await fixture({ routes: { a: { content: '{"alpha":"ALPHA","beta":"BETA"}' } } });
  try {
    await writeSavedDefinition(
      f.directory,
      dagDefinition("keyed-refs", [
        step("a", "[route:a] keyed source"),
        step("b", "consume", {
          dependsOn: ["a"],
          resultRefs: [
            { stepId: "a", key: "alpha" },
            { stepId: "a", key: "beta" },
          ],
        }),
      ]),
    );
    const h = host(f.directory);
    const launched = await h.call(launchSaved("keyed-refs"));
    const status = await settledStatus(h, launched.details.result.id);
    expect(status.state).toBe("completed");
    const bBody = f.bodies.at(-1);
    const bPrompt = promptText(bBody);
    // Both references to the dependency materialize as separate ordered entries.
    expect(bPrompt).toContain('"value":"ALPHA"');
    expect(bPrompt).toContain('"value":"BETA"');
    expect(bPrompt.match(/"stepId":"a"/g)).toHaveLength(2);
  } finally {
    await f.close();
  }
});

test("an eight-step plan completes with the per-run cap honored", { timeout: 60000 }, async () => {
  const f = await fixture();
  try {
    const steps = Array.from({ length: 8 }, (_, index) =>
      step(`s${index}`, `independent step ${index}`),
    );
    await writeSavedDefinition(f.directory, dagDefinition("eight-steps", steps));
    const h = host(f.directory);
    const launched = await h.call(launchSaved("eight-steps"));
    const status = await settledStatus(h, launched.details.result.id, { attempts: 1200 });
    expect(status.state).toBe("completed");
    expect(status.steps).toHaveLength(8);
    expect(f.requests()).toBe(8);
    // The per-run cap holds across the whole plan, not just the first wave.
    expect(f.maxInFlight()).toBeLessThanOrEqual(2);
    const results = await h.call({
      version: 1,
      action: "results",
      params: { id: launched.details.result.id },
    });
    expect(results.details.result.items).toHaveLength(8);
    expect(results.details.result.items.every((item) => item.provenance === "observed")).toBe(true);
  } finally {
    await f.close();
  }
});

test("two runs share the four child slots across their steps", { timeout: 60000 }, async () => {
  const f = await fixture({
    routes: {
      a: { gated: true },
      b: { gated: true },
      x: { gated: true },
      y: { gated: true },
    },
  });
  try {
    await writeSavedDefinition(
      f.directory,
      dagDefinition("run-one", [step("a", "[route:a] one"), step("b", "[route:b] two")]),
    );
    await writeSavedDefinition(
      f.directory,
      dagDefinition("run-two", [step("x", "[route:x] three"), step("y", "[route:y] four")]),
    );
    const h = host(f.directory, { childSlots: 4 });
    const first = await h.call(launchSaved("run-one"));
    const second = await h.call(launchSaved("run-two"));
    // The shared pool spans runs: all four steps hold a child slot at the same time.
    expect(await until(() => (f.inFlight() >= 4 ? true : undefined), { attempts: 800 })).toBe(true);
    f.open();
    const firstStatus = await settledStatus(h, first.details.result.id, { attempts: 800 });
    const secondStatus = await settledStatus(h, second.details.result.id, { attempts: 800 });
    expect(firstStatus.state).toBe("completed");
    expect(secondStatus.state).toBe("completed");
    expect(f.maxInFlight()).toBe(4);
  } finally {
    await f.close();
  }
});

test("startup normalizes stranded dispatched attempts on a terminal run", {
  timeout: 20000,
}, async () => {
  const f = await fixture();
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = f.agentDir;
  try {
    const root = await realpath(f.directory);
    const workflowsDir = path.join(root, ".pixt", "workflows");
    await mkdir(workflowsDir, { recursive: true });
    const id = "3f2a1c9e-7b4d-4e8a-9c1d-2e5f6a7b8c9d";
    const journal = {
      version: 1,
      id,
      scope: "project",
      origin: { sessionId: "parent-1", cwd: root },
      state: "failed",
      plan: {
        version: 1,
        scope: "project",
        inputs: {},
        inputSchema: { type: "object", properties: {} },
        steps: [step("a", "first"), step("b", "second", { dependsOn: ["a"] })],
      },
      attempts: [
        {
          id: "attempt-a",
          stepId: "a",
          state: "failed_observed",
          intentAt: "2026-12-12T00:00:00.000Z",
          generation: 1,
          observation: { kind: "observed", error: { code: "result_invalid", message: "failed" } },
        },
        {
          id: "attempt-b",
          stepId: "b",
          state: "cancellation_requested",
          intentAt: "2026-12-12T00:00:00.000Z",
          generation: 1,
        },
      ],
      createdAt: "2026-12-12T00:00:00.000Z",
      updatedAt: "2026-12-12T00:00:00.000Z",
    };
    await writeFile(path.join(workflowsDir, `${id}.json`), JSON.stringify(journal));
    const h = host(f.directory);
    await h.sessionStart();
    const status = await h.call({ version: 1, action: "status", params: { id } });
    // The run stays terminally failed; only the stranded sibling becomes uncertain.
    expect(status.details.result.state).toBe("failed");
    expect(status.details.result.steps).toMatchObject([
      { id: "a", state: "failed_observed" },
      { id: "b", state: "uncertain" },
    ]);
    const results = await h.call({ version: 1, action: "results", params: { id } });
    expect(results.details.result.items[1]).toMatchObject({
      stepId: "b",
      unavailable: true,
      provenance: "uncertain",
      error: { code: "transport_lost" },
    });
    expect(f.requests()).toBe(0);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await f.close();
  }
});

test("the journal loader rejects malformed attempt records", { timeout: 20000 }, async () => {
  const f = await fixture();
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = f.agentDir;
  try {
    const root = await realpath(f.directory);
    const workflowsDir = path.join(root, ".pixt", "workflows");
    await mkdir(workflowsDir, { recursive: true });
    const journalFor = (id, attempts) => ({
      version: 1,
      id,
      scope: "project",
      origin: { sessionId: "parent-1", cwd: root },
      state: "failed",
      plan: {
        version: 1,
        scope: "project",
        inputs: {},
        inputSchema: { type: "object", properties: {} },
        steps: [step("a", "first")],
      },
      attempts,
      createdAt: "2026-12-12T00:00:00.000Z",
      updatedAt: "2026-12-12T00:00:00.000Z",
    });
    const nullId = "3f2a1c9e-7b4d-4e8a-9c1d-2e5f6a7b8c0d";
    const enumId = "4a3b2c1d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
    await writeFile(
      path.join(workflowsDir, `${nullId}.json`),
      JSON.stringify(journalFor(nullId, [null])),
    );
    await writeFile(
      path.join(workflowsDir, `${enumId}.json`),
      JSON.stringify(
        journalFor(enumId, [{ id: "attempt-a", stepId: "a", state: "banana", generation: 1 }]),
      ),
    );
    const h = host(f.directory);
    await h.sessionStart();
    for (const id of [nullId, enumId]) {
      const status = await h.call({ version: 1, action: "status", params: { id } });
      expect(status.details.ok).toBe(false);
      expect(status.details.error.code).toBe("result_unavailable");
    }
    expect(f.requests()).toBe(0);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await f.close();
  }
});

test("multi-step journals record effective settings for pending steps at launch", {
  timeout: 20000,
}, async () => {
  const f = await fixture({ routes: { x: { gated: true } } });
  try {
    await writeSavedDefinition(
      f.directory,
      dagDefinition("settings", [
        step("a", "[route:x] first"),
        step("b", "second", { dependsOn: ["a"] }),
      ]),
    );
    const h = host(f.directory);
    const launched = await h.call(launchSaved("settings"));
    expect(launched.details.ok).toBe(true);
    const id = launched.details.result.id;
    const seen = await until(async () => {
      const status = await h.call({ version: 1, action: "status", params: { id } });
      const steps = status.details.result.steps;
      return steps?.[0]?.state === "running" && steps?.[1]?.state === "pending" ? true : undefined;
    });
    expect(seen).toBe(true);
    // The pending dependent step already reports the settings frozen at launch resolution.
    const status = await h.call({ version: 1, action: "status", params: { id } });
    expect(status.details.result.steps[1].effectiveSettings).toMatchObject({
      profile: "coding",
      cwd: await realpath(f.directory),
    });
  } finally {
    f.open();
    await f.close();
  }
});

test("the parallelSteps config serializes independent steps within a run", {
  timeout: 30000,
}, async () => {
  const f = await fixture({ routes: { x: { gated: true }, y: { gated: true } } });
  try {
    await writeSavedDefinition(
      f.directory,
      dagDefinition("serial", [step("a", "[route:x] first"), step("b", "[route:y] second")]),
    );
    const h = host(f.directory, { parallelSteps: 1 });
    const launched = await h.call(launchSaved("serial"));
    expect(launched.details.ok).toBe(true);
    const id = launched.details.result.id;
    // The first step dispatches; the second must wait on per-run capacity, not the pool.
    await until(async () => (f.requestsFor("x") >= 1 ? true : undefined));
    await sleep(1000);
    expect(f.requestsFor("y")).toBe(0);
    f.open();
    const settled = await settledStatus(h, id);
    expect(settled.state).toBe("completed");
    // Only one step was ever in flight: the run serialized both steps.
    expect(f.maxInFlight()).toBe(1);
  } finally {
    f.open();
    await f.close();
  }
});

test("workflow capacity config is validated at construction", () => {
  const profiles = { coding: { cwd: tmpdir(), args: [] } };
  expect(() => createSubagentsExtension({ profiles, parallelSteps: 0 })).toThrow();
  expect(() => createSubagentsExtension({ profiles, parallelSteps: 9 })).toThrow();
  expect(() => createSubagentsExtension({ profiles, activeRuns: 0 })).toThrow();
  expect(() => createSubagentsExtension({ profiles, activeRuns: 65 })).toThrow();
  // Valid overrides construct cleanly.
  expect(() =>
    createSubagentsExtension({ profiles, parallelSteps: 8, activeRuns: 1 }),
  ).not.toThrow();
});

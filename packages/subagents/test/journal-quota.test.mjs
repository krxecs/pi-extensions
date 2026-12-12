import { mkdir, mkdtemp, realpath, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { createSubagentsExtension, JOURNAL_QUOTA_DEFAULT_BYTES } from "../dist/index.mjs";
import { removeDirectory } from "./cleanup.mjs";
import { savedDefinition, writeSavedDefinition } from "./saved-definitions.mjs";
import { writeSmokeProvider } from "./smoke-provider.mjs";

const sse = (content) =>
  `data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "smoke-model", choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;

async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(), "journal-quota-"));
  const agentDir = path.join(directory, "agent");
  await mkdir(agentDir);
  let requests = 0;
  const server = createServer((_req, res) => {
    requests++;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(sse("QUOTA_OK"));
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

const args = ["--provider", "smoke", "--model", "smoke-model"];

function host(fixtureDirectory, config = {}) {
  const tools = new Map();
  const handlers = new Map();
  const entries = [];
  const profile = {
    cwd: fixtureDirectory,
    env: { ...process.env, PI_CODING_AGENT_DIR: path.join(fixtureDirectory, "agent") },
    args,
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
  return {
    async call(input) {
      return tools.get("workflow").execute("call", input, undefined, undefined, {
        cwd: fixtureDirectory,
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
    },
    async start(sessionId) {
      await handlers.get("session_start")(
        {},
        {
          cwd: fixtureDirectory,
          isProjectTrusted: () => true,
          sessionManager: {
            getSessionId: () => sessionId,
            getEntries: () => entries,
            appendCustomEntry: () => "1",
          },
        },
      );
    },
  };
}

const STAMP = "2026-12-12T00:00:00.000Z";

/** Writes a journal file directly and returns its serialized byte size. */
async function seedJournal(
  directory,
  { id, state, updatedAt = STAMP, attempts, prompt = "Reply QUOTA_OK" },
) {
  const root = await realpath(directory);
  const workflowsDir = path.join(root, ".pixt", "workflows");
  await mkdir(workflowsDir, { recursive: true });
  const journal = {
    version: 1,
    id,
    scope: "project",
    origin: { sessionId: "old-session", cwd: root },
    state,
    plan: {
      version: 1,
      scope: "project",
      inputs: {},
      inputSchema: { type: "object", properties: {} },
      steps: [{ id: "only", prompt, profile: "coding", dependsOn: [] }],
    },
    attempts: attempts ?? [
      {
        id: `attempt-${id.slice(0, 8)}`,
        stepId: "only",
        state: "succeeded_observed",
        intentAt: STAMP,
        generation: 1,
        observation: { kind: "observed", result: "QUOTA_OK" },
      },
    ],
    createdAt: STAMP,
    updatedAt,
  };
  const file = path.join(workflowsDir, `${id}.json`);
  const bytes = JSON.stringify(journal);
  await writeFile(file, bytes);
  return { root, workflowsDir, file, size: Buffer.byteLength(bytes) };
}

const launch = {
  version: 1,
  action: "launch",
  params: {
    scope: "project",
    source: { kind: "saved", name: "only", inputs: {} },
  },
};

test("a launch under quota pressure evicts the oldest terminal run only", {
  timeout: 15000,
}, async () => {
  const f = await fixture();
  try {
    await writeSavedDefinition(f.directory, savedDefinition({ prompt: "Reply QUOTA_OK" }));
    const older = await seedJournal(f.directory, {
      id: "a1000000-0000-4000-8000-000000000001",
      state: "completed",
      prompt: "x".repeat(4096),
    });
    const newer = await seedJournal(f.directory, {
      id: "a2000000-0000-4000-8000-000000000002",
      state: "failed",
      updatedAt: "2026-12-12T01:00:00.000Z",
      prompt: "x".repeat(2048),
    });
    // The quota fits both seeds plus the new run's journal minus the oldest one: the
    // launch must evict exactly the oldest terminal run and keep the rest.
    const quota = older.size + newer.size;
    const h = host(f.directory, { journalQuotaBytes: quota });
    const launched = await h.call(launch);
    expect(launched.details.ok).toBe(true);
    const { id } = launched.details.result;
    // The oldest terminal journal is gone; the newer terminal journal and the new run survive.
    await expect(stat(older.file)).rejects.toThrow();
    await expect(stat(newer.file)).resolves.toBeTruthy();
    await expect(stat(path.join(older.workflowsDir, `${id}.json`))).resolves.toBeTruthy();
    const pruned = await h.call({
      version: 1,
      action: "results",
      params: { id: "a1000000-0000-4000-8000-000000000001" },
    });
    expect(pruned.details.error.code).toBe("unknown_run");
    const prunedStatus = await h.call({
      version: 1,
      action: "status",
      params: { id: "a1000000-0000-4000-8000-000000000001" },
    });
    expect(prunedStatus.details.error.code).toBe("unknown_run");
    const surviving = await h.call({
      version: 1,
      action: "results",
      params: { id: "a2000000-0000-4000-8000-000000000002" },
    });
    expect(surviving.details.ok).toBe(true);
    // Let the new run settle before counting provider requests.
    for (let i = 0; i < 200; i++) {
      const state = await h.call({ version: 1, action: "status", params: { id } });
      if (state.details.ok && state.details.result.state !== "active") break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(f.requests()).toBe(1);
  } finally {
    await f.close();
  }
});

test("a launch is rejected when terminal pruning cannot make room", {
  timeout: 15000,
}, async () => {
  const f = await fixture();
  try {
    await writeSavedDefinition(f.directory, savedDefinition({ prompt: "Reply QUOTA_OK" }));
    const active = await seedJournal(f.directory, {
      id: "b1000000-0000-4000-8000-000000000001",
      state: "active",
      prompt: "x".repeat(4096),
    });
    const tiny = await seedJournal(f.directory, {
      id: "b2000000-0000-4000-8000-000000000002",
      state: "completed",
      updatedAt: "2026-12-12T01:00:00.000Z",
    });
    // Even after evicting every terminal run, the active journal plus the new run exceed the
    // quota: the launch must reject without evicting anything.
    const h = host(f.directory, { journalQuotaBytes: active.size });
    const refused = await h.call(launch);
    expect(refused.details).toMatchObject({
      version: 1,
      action: "launch",
      ok: false,
      error: { code: "capacity_exceeded" },
    });
    await expect(stat(active.file)).resolves.toBeTruthy();
    await expect(stat(tiny.file)).resolves.toBeTruthy();
    expect(f.requests()).toBe(0);
  } finally {
    await f.close();
  }
});

test("uncertain evidence is never pruned even under quota pressure", {
  timeout: 15000,
}, async () => {
  const f = await fixture();
  try {
    await writeSavedDefinition(f.directory, savedDefinition({ prompt: "Reply QUOTA_OK" }));
    const uncertain = await seedJournal(f.directory, {
      id: "c1000000-0000-4000-8000-000000000001",
      state: "failed",
      attempts: [
        {
          id: "attempt-c",
          stepId: "only",
          state: "uncertain",
          intentAt: STAMP,
          generation: 1,
          observation: {
            kind: "uncertain",
            error: { code: "transport_lost", message: "Controller lost after dispatch intent" },
          },
        },
      ],
      prompt: "x".repeat(2048),
    });
    const h = host(f.directory, { journalQuotaBytes: uncertain.size - 1 });
    const refused = await h.call(launch);
    expect(refused.details.error.code).toBe("capacity_exceeded");
    await expect(stat(uncertain.file)).resolves.toBeTruthy();
    expect(f.requests()).toBe(0);
  } finally {
    await f.close();
  }
});

test("the journal quota ships the contract's 100 MiB default and validates overrides", {
  timeout: 15000,
}, async () => {
  const f = await fixture();
  try {
    expect(JOURNAL_QUOTA_DEFAULT_BYTES).toBe(100 * 1024 * 1024);
    expect(() => host(f.directory, { journalQuotaBytes: 0 })).toThrow("Invalid journal quota");
    expect(() => host(f.directory, { journalQuotaBytes: 1.5 })).toThrow("Invalid journal quota");
    expect(() => host(f.directory, { journalQuotaBytes: 10 * 1024 ** 3 + 1 })).toThrow(
      "Invalid journal quota",
    );
    // A default-configured host launches without any quota configuration.
    await writeSavedDefinition(f.directory, savedDefinition({ prompt: "Reply QUOTA_OK" }));
    const h = host(f.directory);
    const launched = await h.call(launch);
    expect(launched.details.ok).toBe(true);
  } finally {
    await f.close();
  }
});

test("an in-flight cancellation attempt keeps its journal even in a terminal run", {
  timeout: 15000,
}, async () => {
  const f = await fixture();
  try {
    await writeSavedDefinition(f.directory, savedDefinition({ prompt: "Reply QUOTA_OK" }));
    // A cancellation_requested attempt has no terminal observation: the journal still
    // carries dispatch-in-flight evidence, so quota pressure must not evict it even
    // though the run itself is terminal.
    const inFlight = await seedJournal(f.directory, {
      id: "e1000000-0000-4000-8000-000000000001",
      state: "failed",
      attempts: [
        {
          id: "attempt-e",
          stepId: "only",
          state: "cancellation_requested",
          intentAt: STAMP,
          cancellationRequestedAt: STAMP,
          generation: 1,
        },
      ],
      prompt: "x".repeat(2048),
    });
    const h = host(f.directory, { journalQuotaBytes: inFlight.size - 1 });
    const refused = await h.call(launch);
    expect(refused.details.error.code).toBe("capacity_exceeded");
    await expect(stat(inFlight.file)).resolves.toBeTruthy();
    expect(f.requests()).toBe(0);
  } finally {
    await f.close();
  }
});

test("the quota admits a launch at exactly the remaining bytes and rejects one byte over", {
  timeout: 30000,
}, async () => {
  const f = await fixture();
  try {
    await writeSavedDefinition(f.directory, savedDefinition({ prompt: "Reply QUOTA_OK" }));
    // A protected uncertain journal pins S bytes of the quota. The new run's launch-shape
    // journal size L is measured from the rejection's usedBytes detail rather than mirrored
    // here, so the boundary stays honest as the journal shape evolves.
    const seed = await seedJournal(f.directory, {
      id: "d1000000-0000-4000-8000-000000000001",
      state: "failed",
      attempts: [
        {
          id: "attempt-d",
          stepId: "only",
          state: "uncertain",
          intentAt: STAMP,
          generation: 1,
          observation: {
            kind: "uncertain",
            error: { code: "transport_lost", message: "Controller lost after dispatch intent" },
          },
        },
      ],
      prompt: "x".repeat(1024),
    });
    const measuring = host(f.directory, { journalQuotaBytes: 1 });
    const measured = await measuring.call(launch);
    expect(measured.details.error.code).toBe("capacity_exceeded");
    const launchBytes = measured.details.error.details.usedBytes - seed.size;
    expect(launchBytes).toBeGreaterThan(0);

    // One byte over the admission the launch rejects without evicting anything; the
    // rejection reports the exact admission total (seed + the new journal's bytes).
    const over = host(f.directory, { journalQuotaBytes: seed.size + launchBytes - 1 });
    const refused = await over.call(launch);
    expect(refused.details.error.code).toBe("capacity_exceeded");
    expect(refused.details.error.details.usedBytes).toBe(seed.size + launchBytes);
    await expect(stat(seed.file)).resolves.toBeTruthy();

    // At exactly seed + L the admission fits with no eviction: the protected seed survives.
    const exact = host(f.directory, { journalQuotaBytes: seed.size + launchBytes });
    const admitted = await exact.call(launch);
    expect(admitted.details.ok).toBe(true);
    await expect(stat(seed.file)).resolves.toBeTruthy();
    // Let the admitted run settle before the fixture closes.
    const { id } = admitted.details.result;
    for (let i = 0; i < 200; i++) {
      const state = await exact.call({ version: 1, action: "status", params: { id } });
      if (state.details.ok && state.details.result.state !== "active") break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  } finally {
    await f.close();
  }
});

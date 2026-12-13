import { createHash } from "node:crypto";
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
import { expect, test } from "vitest";
import { createSubagentsExtension } from "../dist/index.mjs";
import { removeDirectory } from "./cleanup.mjs";
import { savedDefinition, writeSavedDefinition } from "./saved-definitions.mjs";
import { writeSmokeProvider } from "./smoke-provider.mjs";
import { sse } from "./sse.mjs";

async function fixture(delayMs = 0) {
  const directory = await mkdtemp(path.join(tmpdir(), "saved-workflow-"));
  const agentDir = path.join(directory, "agent");
  await mkdir(agentDir);
  let requests = 0;
  const bodies = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      requests++;
      bodies.push(body);
      res.writeHead(200, { "content-type": "text/event-stream" });
      setTimeout(() => res.end(sse("BACKGROUND_OK")), delayMs);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  await writeSmokeProvider(agentDir, server.address().port);
  return {
    directory,
    agentDir,
    bodies,
    requests: () => requests,
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      await removeDirectory(directory);
    },
  };
}

function host(profile, trusted = true) {
  const tools = new Map();
  const commands = new Map();
  const handlers = new Map();
  createSubagentsExtension({ profiles: { coding: profile }, abortGraceMs: 300 })({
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

const savedLaunch = (name, inputs = {}) => ({
  version: 1,
  action: "launch",
  params: { scope: "project", source: { kind: "saved", name, inputs } },
});

function definition(overrides = {}) {
  return {
    version: 1,
    name: "review",
    scope: "project",
    inputSchema: {
      type: "object",
      properties: { target: { type: "string" } },
      required: ["target"],
      additionalProperties: false,
    },
    source: {
      kind: "dag",
      plan: {
        version: 1,
        steps: [{ id: "only", prompt: "Reply BACKGROUND_OK", profile: "coding", dependsOn: [] }],
      },
    },
    ...overrides,
  };
}

const journalPath = (directory, id) => path.join(directory, ".pixt", "workflows", `${id}.json`);

async function waitForStatus(h, id) {
  let status;
  for (let i = 0; i < 300; i++) {
    status = await h.call({ version: 1, action: "status", params: { id } });
    if (status.details.result?.state !== "active") break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return status;
}

test("a saved single-step DAG completes without model planning and stays frozen after a later edit", {
  timeout: 15000,
}, async () => {
  const f = await fixture();
  try {
    const file = await writeSavedDefinition(f.directory, definition());
    const bytes = await readFile(file);
    const h = host({
      cwd: f.directory,
      env: { ...process.env, PI_CODING_AGENT_DIR: f.agentDir },
      args: ["--provider", "smoke", "--model", "smoke-model"],
    });
    // Launch through the human command seam; inspect through the tool seam.
    const launched = await h.command(JSON.stringify(savedLaunch("review", { target: "src" })));
    expect(launched).toMatchObject({
      version: 1,
      action: "launch",
      ok: true,
      result: { scope: "project", planStatus: "ready", state: "active" },
    });
    const { id } = launched.result;
    const status = await waitForStatus(h, id);
    expect(status.details.result.state).toBe("completed");
    const results = await h.call({ version: 1, action: "results", params: { id } });
    expect(results.details.result.items[0]).toMatchObject({
      stepId: "only",
      provenance: "observed",
      result: "BACKGROUND_OK",
    });
    // RPC evidence: the child's single model call is the only provider request;
    // a saved DAG skips model planning.
    expect(f.requests()).toBe(1);

    const journal = JSON.parse(await readFile(journalPath(f.directory, id), "utf8"));
    expect(journal.definition).toMatchObject({
      name: "review",
      scope: "project",
      sha256: createHash("sha256").update(bytes).digest("hex"),
      snapshot: definition(),
    });
    expect(journal.plan).toMatchObject({
      version: 1,
      scope: "project",
      inputs: { target: "src" },
      inputSchema: definition().inputSchema,
      steps: [{ id: "only", prompt: "Reply BACKGROUND_OK", profile: "coding", dependsOn: [] }],
    });
    expect(status.details.result.definition).toMatchObject({ name: "review", scope: "project" });
    expect(status.details.result.effectiveSettings).toMatchObject({
      profile: "coding",
      cwd: await import("node:fs/promises").then(({ realpath }) => realpath(f.directory)),
    });

    // A later edit to the saved definition cannot change the frozen run.
    await writeSavedDefinition(
      f.directory,
      definition({
        source: {
          kind: "dag",
          plan: {
            version: 1,
            steps: [
              { id: "only", prompt: "Reply EDITED_INSTEAD", profile: "coding", dependsOn: [] },
            ],
          },
        },
      }),
    );
    const afterEdit = await h.call({ version: 1, action: "status", params: { id } });
    expect(afterEdit.details.result.plan.steps[0].prompt).toBe("Reply BACKGROUND_OK");
    const journalAfterEdit = JSON.parse(await readFile(journalPath(f.directory, id), "utf8"));
    expect(journalAfterEdit.definition.snapshot.source.plan.steps[0].prompt).toBe(
      "Reply BACKGROUND_OK",
    );
    expect(f.requests()).toBe(1);
  } finally {
    await f.close();
  }
});

const step = (id, extra = {}) => ({
  id,
  prompt: "Reply BACKGROUND_OK",
  profile: "coding",
  dependsOn: [],
  ...extra,
});

function dagDefinition(name, steps, overrides = {}) {
  return {
    version: 1,
    name,
    scope: "project",
    inputSchema: {
      type: "object",
      properties: { target: { type: "string" } },
      required: ["target"],
    },
    source: { kind: "dag", plan: { version: 1, steps } },
    ...overrides,
  };
}

const launchSaved = (name, inputs = { target: "t" }) => savedLaunch(name, inputs);

async function expectRejected(h, f, envelope, code) {
  const response = await h.call(envelope);
  expect(response.details).toMatchObject({ version: 1, ok: false, error: { code } });
  expect(f.requests()).toBe(0);
  const journals = await readdir(path.join(f.directory, ".pixt", "workflows")).catch(() => null);
  expect(journals).toBe(null);
}

test("a project definition wins a name collision with the user definition", {
  timeout: 15000,
}, async () => {
  const f = await fixture();
  // User-scope storage resolves through getAgentDir(), which reads the parent process env.
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = f.agentDir;
  try {
    await writeSavedDefinition(
      f.directory,
      definition({
        name: "dup",
        source: {
          kind: "dag",
          plan: { version: 1, steps: [step("only", { prompt: "PROJECT_WINS" })] },
        },
      }),
    );
    const userRoot = path.join(f.agentDir, "definitions");
    await mkdir(userRoot, { recursive: true });
    await writeFile(
      path.join(userRoot, "dup.json"),
      JSON.stringify({
        ...definition({ name: "dup" }),
        scope: "user",
        source: {
          kind: "dag",
          plan: { version: 1, steps: [step("only", { prompt: "USER_LOSES" })] },
        },
      }),
    );
    const h = host({
      cwd: f.directory,
      env: { ...process.env, PI_CODING_AGENT_DIR: f.agentDir },
      args: ["--provider", "smoke", "--model", "smoke-model"],
    });
    const launched = await h.call(launchSaved("dup"));
    expect(launched.details).toMatchObject({
      ok: true,
      result: { scope: "project", planStatus: "ready" },
    });
    const status = await waitForStatus(h, launched.details.result.id);
    expect(status.details.result.definition).toMatchObject({ name: "dup", scope: "project" });
    expect(status.details.result.plan.steps[0].prompt).toBe("PROJECT_WINS");

    // A user-scope launch reads user storage alone and resolves the same name there.
    const userLaunch = {
      version: 1,
      action: "launch",
      params: { scope: "user", source: { kind: "saved", name: "dup", inputs: { target: "t" } } },
    };
    const userLaunched = await h.call(userLaunch);
    expect(userLaunched.details).toMatchObject({
      ok: true,
      result: { scope: "user", planStatus: "ready" },
    });
    const userStatus = await waitForStatus(h, userLaunched.details.result.id);
    expect(userStatus.details.result.definition).toMatchObject({ name: "dup", scope: "user" });
    expect(userStatus.details.result.plan.steps[0].prompt).toBe("USER_LOSES");
    expect(f.requests()).toBe(2);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await f.close();
  }
});

test("invalid launches reject before dispatch with no journal and no child", async () => {
  const f = await fixture();
  try {
    const h = host({
      cwd: f.directory,
      env: { ...process.env, PI_CODING_AGENT_DIR: f.agentDir },
      args: ["--provider", "smoke", "--model", "smoke-model"],
    });
    const nineSteps = Array.from({ length: 9 }, (_unused, index) => step(`s${index}`));
    const cases = [
      [
        "unknown-inputs",
        dagDefinition("unknown-inputs", [step("only")]),
        launchSaved("unknown-inputs", { target: "t", extra: 1 }),
        "invalid_request",
      ],
      [
        "bad-input-value",
        dagDefinition("bad-input-value", [step("only")]),
        launchSaved("bad-input-value", { target: 5 }),
        "invalid_request",
      ],
      [
        "missing-input",
        dagDefinition("missing-input", [step("only")]),
        launchSaved("missing-input", {}),
        "invalid_request",
      ],
      [
        "bad-schema-keyword",
        dagDefinition("bad-schema-keyword", [step("only")], {
          inputSchema: {
            type: "object",
            properties: { target: { type: "string" } },
            patternProperties: {},
          },
        }),
        launchSaved("bad-schema-keyword"),
        "unsupported_capability",
      ],
      [
        "duplicate-step-ids",
        dagDefinition("duplicate-step-ids", [step("a"), step("a")]),
        launchSaved("duplicate-step-ids"),
        "invalid_request",
      ],
      [
        "cycle",
        dagDefinition("cycle", [step("a", { dependsOn: ["b"] }), step("b", { dependsOn: ["a"] })]),
        launchSaved("cycle"),
        "invalid_request",
      ],
      [
        "missing-dependency",
        dagDefinition("missing-dependency", [step("a", { dependsOn: ["ghost"] })]),
        launchSaved("missing-dependency"),
        "invalid_request",
      ],
      [
        "undeclared-result-ref",
        dagDefinition("undeclared-result-ref", [step("a", { resultRefs: [{ stepId: "b" }] })]),
        launchSaved("undeclared-result-ref"),
        "invalid_request",
      ],
      [
        "unavailable-profile",
        dagDefinition("unavailable-profile", [step("a", { profile: "ghost" })]),
        launchSaved("unavailable-profile"),
        "invalid_request",
      ],
      [
        "unsupported-override",
        dagDefinition("unsupported-override", [step("a", { settings: { model: "fast" } })]),
        launchSaved("unsupported-override"),
        "unsupported_capability",
      ],
      [
        "too-many-steps",
        dagDefinition("too-many-steps", nineSteps),
        launchSaved("too-many-steps"),
        "invalid_request",
      ],
      [
        "oversized-inputs",
        dagDefinition("oversized-inputs", [step("only")]),
        {
          version: 1,
          action: "launch",
          params: {
            scope: "project",
            source: {
              kind: "saved",
              name: "oversized-inputs",
              inputs: { target: "x".repeat(70_000) },
            },
          },
        },
        "invalid_request",
      ],
      [
        "unsafe-name",
        dagDefinition("unsafe-name", [step("only")]),
        {
          version: 1,
          action: "launch",
          params: {
            scope: "project",
            source: { kind: "saved", name: "../evil", inputs: { target: "t" } },
          },
        },
        "invalid_request",
      ],
      [
        "unknown-definition",
        dagDefinition("present", [step("only")]),
        launchSaved("ghost"),
        "invalid_request",
      ],
    ];
    for (const [_name, value, envelope, code] of cases) {
      await writeSavedDefinition(f.directory, value);
      await expectRejected(h, f, envelope, code);
    }
    expect(f.requests()).toBe(0);
  } finally {
    await f.close();
  }
});

test("valid step allowlists cannot hide unavailable run-level tool names", {
  timeout: 15000,
}, async () => {
  const f = await fixture();
  try {
    await writeSavedDefinition(
      f.directory,
      savedDefinition({
        name: "layered-invalid-tools",
        settings: { tools: { allow: ["write"] } },
      }),
    );
    const h = host({
      cwd: f.directory,
      env: { ...process.env, PI_CODING_AGENT_DIR: f.agentDir },
      args: ["--provider", "smoke", "--model", "smoke-model"],
    });
    const refused = await h.call({
      version: 1,
      action: "launch",
      params: {
        scope: "project",
        source: { kind: "saved", name: "layered-invalid-tools", inputs: { target: "t" } },
        settings: { tools: { allow: ["unavailable-tool"] } },
      },
    });

    expect(refused.details).toMatchObject({
      ok: false,
      error: { code: "invalid_request", message: "Unavailable workflow tool: unavailable-tool" },
    });
    expect(f.requests()).toBe(0);
  } finally {
    await f.close();
  }
});

test("deep schema enums fail with a typed validation error", async () => {
  const f = await fixture();
  try {
    let nested = "deep";
    for (let i = 0; i < 140; i++) nested = { value: nested };
    await writeSavedDefinition(
      f.directory,
      savedDefinition({
        name: "deep-enum",
        inputSchema: {
          type: "object",
          properties: { target: { type: "string" } },
          required: ["target"],
          additionalProperties: false,
        },
        source: {
          kind: "dag",
          plan: {
            version: 1,
            steps: [step("only", { outputSchema: { enum: [nested] } })],
          },
        },
      }),
    );
    const h = host({
      cwd: f.directory,
      env: { ...process.env, PI_CODING_AGENT_DIR: f.agentDir },
      args: ["--provider", "smoke", "--model", "smoke-model"],
    });
    const refused = await h.call(launchSaved("deep-enum"));
    expect(refused.details).toMatchObject({
      ok: false,
      error: {
        code: "invalid_request",
        message: "Workflow step 1 outputSchema exceeds the JSON nesting limit",
      },
    });
    expect(f.requests()).toBe(0);
  } finally {
    await f.close();
  }
});

test("profile tool filters are frozen in status and applied to child RPC", {
  timeout: 15000,
}, async () => {
  const f = await fixture();
  try {
    await writeFile(
      path.join(f.agentDir, "settings.json"),
      JSON.stringify({ defaultTools: ["read", "grep"] }),
    );
    await writeSavedDefinition(
      f.directory,
      savedDefinition({
        name: "profile-tools",
        inputSchema: {
          type: "object",
          properties: { target: { type: "string" } },
          required: ["target"],
          additionalProperties: false,
        },
      }),
    );
    const h = host({
      cwd: f.directory,
      env: { ...process.env, PI_CODING_AGENT_DIR: f.agentDir },
      args: ["--provider", "smoke", "--model", "smoke-model", "--exclude-tools", "read"],
    });
    const launched = await h.call(launchSaved("profile-tools"));
    expect(launched.details).toMatchObject({ ok: true });
    const status = await waitForStatus(h, launched.details.result.id);
    expect(status.details.result.effectiveSettings.tools).toEqual({
      allow: ["grep"],
      deny: ["read"],
    });
    const request = JSON.parse(f.bodies[0]);
    const toolNames = request.tools.map(({ function: tool }) => tool.name);
    expect(toolNames).not.toContain("read");
    expect(toolNames).not.toContain("write");
    expect(toolNames).toContain("grep");
  } finally {
    await f.close();
  }
});

test("status shows the effective cwd, profile, and deny-wins tools", {
  timeout: 15000,
}, async () => {
  const f = await fixture();
  try {
    await mkdir(path.join(f.directory, "workspace"));
    await writeSavedDefinition(
      f.directory,
      definition({
        name: "settings",
        source: {
          kind: "dag",
          plan: {
            version: 1,
            steps: [
              step("only", {
                settings: { cwd: "workspace", tools: { allow: ["read", "bash"], deny: ["bash"] } },
              }),
            ],
          },
        },
      }),
    );
    const h = host({
      cwd: f.directory,
      env: { ...process.env, PI_CODING_AGENT_DIR: f.agentDir },
      args: ["--provider", "smoke", "--model", "smoke-model"],
    });
    const launched = await h.call(launchSaved("settings"));
    expect(launched.details.ok).toBe(true);
    const status = await waitForStatus(h, launched.details.result.id);
    expect(status.details.result.state).toBe("completed");
    expect(status.details.result.effectiveSettings).toMatchObject({
      profile: "coding",
      cwd: path.join(await realpath(f.directory), "workspace"),
      tools: { allow: ["read"], deny: ["bash"] },
    });
    expect(f.requests()).toBe(1);

    // A step workspace that escapes the trusted base through a symlink never launches.
    const outside = await mkdtemp(path.join(tmpdir(), "escape-"));
    try {
      await symlink(outside, path.join(f.directory, "escape-link"), "dir");
      await writeSavedDefinition(
        f.directory,
        definition({
          name: "escape",
          source: {
            kind: "dag",
            plan: {
              version: 1,
              steps: [step("only", { settings: { cwd: "escape-link" } })],
            },
          },
        }),
      );
      const escaped = await h.call(launchSaved("escape"));
      expect(escaped.details).toMatchObject({ ok: false, error: { code: "unauthorized" } });
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
    expect(f.requests()).toBe(1);
  } finally {
    await f.close();
  }
});

test("run settings resolve below step settings with deny-wins", {
  timeout: 15000,
}, async () => {
  const f = await fixture();
  try {
    await mkdir(path.join(f.directory, "workspace"));
    const h = host({
      cwd: f.directory,
      env: { ...process.env, PI_CODING_AGENT_DIR: f.agentDir },
      args: ["--provider", "smoke", "--model", "smoke-model"],
    });
    // Run-only layer: run settings apply when the step declares none.
    await writeSavedDefinition(f.directory, definition({ name: "run-only" }));
    const launched = await h.call({
      version: 1,
      action: "launch",
      params: {
        scope: "project",
        source: { kind: "saved", name: "run-only", inputs: { target: "t" } },
        settings: { cwd: "workspace", tools: { allow: ["read", "bash"], deny: ["bash"] } },
      },
    });
    expect(launched.details.ok).toBe(true);
    const status = await waitForStatus(h, launched.details.result.id);
    expect(status.details.result.state).toBe("completed");
    expect(status.details.result.effectiveSettings).toMatchObject({
      cwd: path.join(await realpath(f.directory), "workspace"),
      tools: { allow: ["read"], deny: ["bash"] },
    });

    // Cross-layer: the step allowlist wins and denies union across layers.
    await writeSavedDefinition(
      f.directory,
      definition({
        name: "layered",
        source: {
          kind: "dag",
          plan: {
            version: 1,
            steps: [step("only", { settings: { tools: { allow: ["write"] } } })],
          },
        },
      }),
    );
    const layered = await h.call({
      version: 1,
      action: "launch",
      params: {
        scope: "project",
        source: { kind: "saved", name: "layered", inputs: { target: "t" } },
        settings: { tools: { allow: ["read", "bash"], deny: ["bash"] } },
      },
    });
    expect(layered.details.ok).toBe(true);
    const layeredStatus = await waitForStatus(h, layered.details.result.id);
    expect(layeredStatus.details.result.effectiveSettings.tools).toEqual({
      allow: ["write"],
      deny: ["bash"],
    });
    expect(f.requests()).toBe(2);
  } finally {
    await f.close();
  }
});

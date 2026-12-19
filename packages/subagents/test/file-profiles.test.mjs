import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, symlink, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, test } from "vitest";
import subagentsDefault, { createSubagentsExtension, getSubagentsService } from "../dist/index.mjs";
import { removeDirectory } from "./cleanup.mjs";
import { savedDefinition, writeSavedDefinition } from "./saved-definitions.mjs";
import { sse } from "./sse.mjs";

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const cleanups = [];
const hosts = [];

afterEach(async () => {
  for (const h of hosts.splice(0)) await h.shutdown?.();
  if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
  for (const fn of cleanups.splice(0)) await fn();
});

async function makeTempEnv(prefix = "file-profiles-") {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  const projectDir = path.join(root, "project");
  const agentDir = path.join(root, "agent");
  await mkdir(path.join(projectDir, ".pi", "prompts"), { recursive: true });
  await mkdir(path.join(agentDir, "prompts"), { recursive: true });
  process.env.PI_CODING_AGENT_DIR = agentDir;
  cleanups.push(() => removeDirectory(root));
  return {
    root,
    projectDir,
    agentDir,
    projectPrompts: path.join(projectDir, ".pi", "prompts"),
    globalPrompts: path.join(agentDir, "prompts"),
  };
}

async function makeProvider(env, handler) {
  const bodies = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", async () => {
      const parsed = JSON.parse(raw);
      bodies.push(parsed);
      const reply = handler ? await handler(parsed, raw, bodies.length) : "OK";
      if (reply === null) {
        res.destroy();
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(sse(reply));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await writeFile(
    path.join(env.agentDir, "models.json"),
    JSON.stringify({
      providers: {
        smoke: {
          baseUrl: `http://127.0.0.1:${port}/v1`,
          api: "openai-completions",
          apiKey: "test-only",
          models: [
            { id: "smoke-model", input: ["text"], contextWindow: 8192, maxTokens: 128 },
            {
              id: "alt-model",
              input: ["text"],
              reasoning: true,
              contextWindow: 8192,
              maxTokens: 128,
            },
          ],
        },
      },
    }),
  );
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  return { port, bodies };
}

function makeBus() {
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
        const set = listeners.get(name);
        set.add(handler);
        return () => set.delete(handler);
      },
      emit(name, value) {
        void dispatch(name, value);
      },
    },
  };
}

function makeHost({ cwd, trusted = true, config = {}, useDefault = false }) {
  const bus = makeBus();
  const hooks = new Map();
  const tools = new Map();
  const commands = new Map();
  const entries = [];
  let isTrusted = trusted;
  let sessionId = "parent-1";
  const api = {
    on: (name, handler) => hooks.set(name, handler),
    registerTool: (tool) => tools.set(tool.name, tool),
    registerCommand: (name, cmd) => commands.set(name, cmd),
    events: bus.events,
  };
  if (useDefault) subagentsDefault(api);
  else createSubagentsExtension(config)(api);
  const ctx = () => ({
    cwd,
    isProjectTrusted: () => isTrusted,
    sessionManager: {
      getSessionId: () => sessionId,
      getEntries: () => entries,
      appendCustomEntry: (customType, data) => {
        entries.push({ type: "custom", customType, data });
        return String(entries.length);
      },
    },
  });
  let seq = 0;
  const h = {
    start: () => hooks.get("session_start")?.({}, ctx()),
    shutdown: () => hooks.get("session_shutdown")?.({}, ctx()),
    setTrusted: (value) => {
      isTrusted = value;
    },
    setSession: (id) => {
      sessionId = id;
    },
    async bus(method, params = {}) {
      const requestId = `req-${++seq}`;
      await bus.dispatch("multiagent:v1:request", { version: 1, requestId, method, params });
      return bus.emitted
        .filter((e) => e.name === "multiagent:v1:reply")
        .map((e) => e.value)
        .find((r) => r.requestId === requestId);
    },
    async tool(name, input) {
      return tools.get(name).execute("call-1", input, undefined, undefined, ctx());
    },
    async command(name, text) {
      const notes = [];
      await commands.get(name).handler(text, {
        ...ctx(),
        ui: {
          notify: (msg) => notes.push(msg),
        },
      });
      return notes.length ? JSON.parse(notes.at(-1)) : undefined;
    },
    ctx,
  };
  hosts.push(h);
  return h;
}

const systemText = (body) =>
  (body.messages ?? [])
    .filter((m) => m.role === "system" || m.role === "developer")
    .map((m) =>
      typeof m.content === "string" ? m.content : m.content.map((c) => c.text ?? "").join(""),
    )
    .join("\n");

const userText = (body) =>
  (body.messages ?? [])
    .filter((m) => m.role === "user")
    .map((m) =>
      typeof m.content === "string" ? m.content : m.content.map((c) => c.text ?? "").join(""),
    )
    .join("\n");

const toolNames = (body) => (body.tools ?? []).map((t) => t.function?.name ?? t.name).sort();

const waitForWorkflow = async (h, id) => {
  let status;
  for (let i = 0; i < 400; i++) {
    status = await h.tool("workflow", { version: 1, action: "status", params: { id } });
    if (status.details.result?.state !== "active") break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return status.details.result;
};

const journalPath = (dir, id) => path.join(dir, ".pixt", "workflows", `${id}.json`);
const userJournalPath = (agentDir, id) => path.join(agentDir, "workflows", `${id}.json`);

test("custom host without opt-in ignores prompt profiles; installed default discovers them", async () => {
  const env = await makeTempEnv();
  await writeFile(
    path.join(env.projectPrompts, "review.md"),
    "---\ndescription: Reviewer\nsubagent: {}\n---\nCheck diffs.\n",
  );
  await writeFile(
    path.join(env.globalPrompts, "helper.md"),
    "---\ndescription: Helper\nsubagent:\n---\nHelp out.\n",
  );
  await writeFile(
    path.join(env.projectPrompts, "ordinary.md"),
    "---\ndescription: Ordinary\n---\nNot an agent.\n",
  );

  const optedOut = makeHost({
    cwd: env.projectDir,
    config: { profiles: { coding: { cwd: env.projectDir } } },
  });
  await optedOut.start();
  const optedOutCaps = await optedOut.bus("capabilities");
  expect(Object.keys(optedOutCaps.result.profiles)).toEqual(["coding"]);
  const optedOutSpawn = await optedOut.bus("spawn", { profile: "review", prompt: "hi" });
  expect(optedOutSpawn).toMatchObject({ ok: false, error: { code: "invalid_request" } });
  await optedOut.shutdown();

  const installed = makeHost({ cwd: env.projectDir, useDefault: true });
  await installed.start();
  const caps = await installed.bus("capabilities");
  expect(Object.keys(caps.result.profiles).sort()).toEqual(["coding", "helper", "review"]);
});

test("precedence, trust, ordinary templates, subdirectories, symlink escape, and dynamic reloads", async () => {
  const env = await makeTempEnv();
  const outside = path.join(env.root, "outside");
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(outside, "escaped.md"), "---\nsubagent: {}\n---\nShould never load.\n");

  // Global profiles
  await writeFile(
    path.join(env.globalPrompts, "shared.md"),
    "---\nsubagent: {}\n---\nGlobal shared.\n",
  );
  await writeFile(
    path.join(env.globalPrompts, "globalOnly.md"),
    "---\nsubagent: {}\n---\nGlobal only.\n",
  );
  await writeFile(
    path.join(env.globalPrompts, "ordinaryGlobal.md"),
    "---\ndescription: Plain\n---\nPlain.\n",
  );

  // Project profiles:
  // - shared.md is an ORDINARY template so it must NOT shadow global shared
  await writeFile(
    path.join(env.projectPrompts, "shared.md"),
    "---\ndescription: Regular template\n---\nPlain.\n",
  );
  // - coding.md tries to shadow host profile
  await writeFile(
    path.join(env.projectPrompts, "coding.md"),
    "---\nsubagent: { unknown: true }\n---\nShadow attempt.\n",
  );
  // - projOnly.md is project-only
  await writeFile(
    path.join(env.projectPrompts, "projOnly.md"),
    "---\nsubagent: {}\n---\nProject only.\n",
  );
  // - nested subdirectory must be ignored
  await mkdir(path.join(env.projectPrompts, "nested"), { recursive: true });
  await writeFile(
    path.join(env.projectPrompts, "nested", "deep.md"),
    "---\nsubagent: {}\n---\nDeep.\n",
  );
  // - symlink escaping project root must not inject a profile
  await symlink(path.join(outside, "escaped.md"), path.join(env.projectPrompts, "escaped.md"));

  const h = makeHost({
    cwd: env.projectDir,
    trusted: true,
    config: { profiles: { coding: { cwd: env.projectDir } }, discoverPromptProfiles: true },
  });
  await h.start();

  // Trusted project sees host + project + global (no ordinary, no deep, no escaped)
  let caps = await h.bus("capabilities");
  expect(Object.keys(caps.result.profiles).sort()).toEqual([
    "coding",
    "globalOnly",
    "projOnly",
    "shared",
  ]);

  // Untrusted project ignores project profiles completely (cannot inject or shadow)
  h.setTrusted(false);
  caps = await h.bus("capabilities");
  expect(Object.keys(caps.result.profiles).sort()).toEqual(["coding", "globalOnly", "shared"]);

  // Restore trust; adding a project profile appears without reload, removing it disappears
  h.setTrusted(true);
  await writeFile(
    path.join(env.projectPrompts, "dynamic.md"),
    "---\nsubagent: {}\n---\nDynamic.\n",
  );
  caps = await h.bus("capabilities");
  expect(Object.keys(caps.result.profiles)).toContain("dynamic");
  await unlink(path.join(env.projectPrompts, "dynamic.md"));
  caps = await h.bus("capabilities");
  expect(Object.keys(caps.result.profiles)).not.toContain("dynamic");

  // Symlinked .pi/prompts directory escaping project root must not inject profiles
  const altProject = path.join(env.root, "alt-project");
  await mkdir(path.join(altProject, ".pi"), { recursive: true });
  await symlink(outside, path.join(altProject, ".pi", "prompts"));
  const hAlt = makeHost({
    cwd: altProject,
    trusted: true,
    config: { profiles: { coding: { cwd: altProject } }, discoverPromptProfiles: true },
  });
  await h.shutdown();
  await hAlt.start();
  const altCaps = await hAlt.bus("capabilities");
  expect(Object.keys(altCaps.result.profiles)).not.toContain("escaped");
});

test("invalid winning opted-in profile blocks name with file+field diagnostic without breaking other profiles", async () => {
  const env = await makeTempEnv();
  const globalShared = path.join(env.globalPrompts, "shared.md");
  await writeFile(globalShared, "---\nsubagent: {}\n---\nValid global.\n");
  await writeFile(path.join(env.globalPrompts, "healthy.md"), "---\nsubagent: {}\n---\nHealthy.\n");

  const cases = [
    ["---\nsubagent: true\n---\nBody\n", "subagent"],
    ["---\nsubagent: []\n---\nBody\n", "subagent"],
    ["---\nsubagent:\n  args: ['--no-mcp']\n---\nBody\n", "subagent.args"],
    ["---\nsubagent:\n  env: { FOO: 'bar' }\n---\nBody\n", "subagent.env"],
    ["---\nsubagent:\n  cliPath: /bin/sh\n---\nBody\n", "subagent.cliPath"],
    ["---\nsubagent:\n  allowConfirm: true\n---\nBody\n", "subagent.allowConfirm"],
    ["---\nsubagent:\n  cwd: /tmp\n---\nBody\n", "subagent.cwd"],
    ["---\nsubagent:\n  model: ''\n---\nBody\n", "subagent.model"],
    ["---\nsubagent:\n  thinking: turbo\n---\nBody\n", "subagent.thinking"],
    ["---\nsubagent:\n  tools: read\n---\nBody\n", "subagent.tools"],
    ["---\nsubagent:\n  tools: [mcp__custom]\n---\nBody\n", "subagent.tools"],
    ["---\nsubagent:\n  tools: [read, read]\n---\nBody\n", "subagent.tools"],
    ["---\nsubagent: [unclosed\n---\nBody\n", "frontmatter"],
  ];

  // Ordinary template with broken YAML must not break global profiles
  await writeFile(
    path.join(env.projectPrompts, "ordinaryBroken.md"),
    "---\ndescription: a: b: c\n---\nBody\n",
  );

  const h = makeHost({
    cwd: env.projectDir,
    trusted: true,
    config: { profiles: { coding: { cwd: env.projectDir } }, discoverPromptProfiles: true },
  });
  await h.start();

  const projectShared = path.join(env.projectPrompts, "shared.md");
  for (const [contents, expectedField] of cases) {
    await writeFile(projectShared, contents);
    const caps = await h.bus("capabilities");
    // Winning invalid profile is blocked; healthy and coding stay available.
    expect(Object.keys(caps.result.profiles).sort()).toEqual(["coding", "healthy"]);
    const reply = await h.bus("spawn", { profile: "shared", prompt: "test" });
    expect(reply.ok).toBe(false);
    expect(reply.error.code).toBe("invalid_request");
    expect(reply.error.message).toContain(projectShared);
    expect(reply.error.message).toContain(expectedField);
    expect(reply.error.details).toMatchObject({
      file: projectShared,
      field: expectedField,
      profile: "shared",
      source: "project",
    });
  }
});

test("real Pi child receives literal profile body in system prompt, separate task, model, thinking, and tools; slash template unchanged", {
  timeout: 30000,
}, async () => {
  const env = await makeTempEnv();
  const provider = await makeProvider(env, (body) => {
    return JSON.stringify({
      model: body.model,
      reasoning_effort: body.reasoning_effort ?? null,
      tools: toolNames(body),
      hasBody: systemText(body).includes("LITERAL_SYS_BODY"),
      hasArgs: systemText(body).includes("$1") && systemText(body).includes("$ARGUMENTS"),
      task: userText(body),
    });
  });

  // File exists with same name as a path-like token inside the body to prove literal text.
  await writeFile(path.join(env.projectDir, "README.md"), "SECRET_FILE_CONTENTS_DO_NOT_LOAD");
  const reviewPath = path.join(env.projectPrompts, "review.md");
  await writeFile(
    reviewPath,
    [
      "---",
      "description: Careful reviewer",
      "subagent:",
      "  model: smoke/alt-model",
      "  thinking: low",
      "  tools: [read, grep]",
      "---",
      "LITERAL_SYS_BODY $1 $@ $ARGUMENTS README.md",
    ].join("\n"),
  );
  await writeFile(
    path.join(env.projectPrompts, "notools.md"),
    "---\ndescription: Text only\nsubagent:\n  model: smoke/smoke-model\n  tools: []\n---\nNO_TOOLS_BODY\n",
  );

  // Regular Pi prompt template loading still discovers the opted-in file with raw placeholders.
  const loader = new DefaultResourceLoader({
    cwd: env.projectDir,
    agentDir: env.agentDir,
    noExtensions: true,
    noSkills: true,
    noThemes: true,
    noContextFiles: true,
  });
  await loader.reload();
  const template = loader.getPrompts().prompts.find((p) => p.name === "review");
  expect(template).toBeDefined();
  expect(template.description).toBe("Careful reviewer");
  expect(template.content).toContain("$1");
  expect(template.content).toContain("$ARGUMENTS");

  const h = makeHost({
    cwd: env.projectDir,
    trusted: true,
    config: { profiles: { coding: { cwd: env.projectDir } }, discoverPromptProfiles: true },
  });
  await h.start();

  // Direct spawn via subagent tool using the reference-shaped subagent_type alias.
  const toolRes = await h.tool("subagent", {
    subagent_type: "review",
    prompt: "CHECK_THIS_TASK",
    description: "Run review",
  });
  expect(toolRes.isError).toBeUndefined();
  const record = toolRes.details;
  expect(record.status).toBe("completed");
  const observed = JSON.parse(record.outcome.result);
  expect(observed.model).toBe("alt-model");
  expect(observed.reasoning_effort).toBe("low");
  expect(observed.tools).toEqual(["grep", "read"]);
  expect(observed.hasBody).toBe(true);
  expect(observed.hasArgs).toBe(true);
  expect(observed.task).toContain("CHECK_THIS_TASK");
  expect(observed.task).not.toContain("LITERAL_SYS_BODY");
  expect(systemText(provider.bodies[0])).not.toContain("SECRET_FILE_CONTENTS_DO_NOT_LOAD");

  // Direct spawn with tools: [] receives no tools via facade.
  const svc = getSubagentsService();
  const noToolsId = svc.spawn("notools", "PURE_TEXT_TASK");
  const noToolsWait = await h.bus("wait", { ids: [noToolsId], timeoutMs: 15000 });
  const noToolsRecord = noToolsWait.result.records[0];
  expect(noToolsRecord.status).toBe("completed");
  const noToolsObserved = JSON.parse(noToolsRecord.outcome.result);
  expect(noToolsObserved.tools).toEqual([]);
  expect(noToolsObserved.task).toContain("PURE_TEXT_TASK");
  expect(systemText(provider.bodies[1])).toContain("NO_TOOLS_BODY");
});

test("already-started direct child is unaffected when profile file is edited mid-run", {
  timeout: 30000,
}, async () => {
  const env = await makeTempEnv();
  let release;
  let markStarted;
  const waitStarted = new Promise((resolve) => {
    markStarted = resolve;
  });
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const provider = await makeProvider(env, async (body) => {
    markStarted();
    await gate;
    return systemText(body).includes("ORIGINAL_BODY") ? "SAW_ORIGINAL" : "SAW_MUTATED";
  });

  const filePath = path.join(env.projectPrompts, "slow.md");
  await writeFile(filePath, "---\nsubagent:\n  model: smoke/smoke-model\n---\nORIGINAL_BODY\n");

  const h = makeHost({
    cwd: env.projectDir,
    trusted: true,
    config: { profiles: { coding: { cwd: env.projectDir } }, discoverPromptProfiles: true },
  });
  await h.start();

  const spawned = await h.bus("spawn", { profile: "slow", prompt: "go" });
  expect(spawned.ok).toBe(true);
  await waitStarted;
  // Mutate the file while the child is in flight.
  await writeFile(filePath, "---\nsubagent:\n  model: smoke/smoke-model\n---\nMUTATED_BODY\n");
  release();

  const waited = await h.bus("wait", { ids: [spawned.result.id], timeoutMs: 15000 });
  expect(waited.result.records[0]).toMatchObject({
    status: "completed",
    outcome: { kind: "observed", result: "SAW_ORIGINAL" },
  });
  expect(systemText(provider.bodies[0])).toContain("ORIGINAL_BODY");
  expect(systemText(provider.bodies[0])).not.toContain("MUTATED_BODY");
});

test("workflow scopes enforce eligible names for planner and saved DAGs, deny wins over profile defaults, and journal pins identity without body", {
  timeout: 30000,
}, async () => {
  const env = await makeTempEnv();
  const provider = await makeProvider(env, (body) => {
    const sys = systemText(body);
    const user = userText(body);
    if (user.includes("Convert the workflow instructions into a plan")) {
      if (user.includes("TRY_PROJECT_PROFILE")) {
        return JSON.stringify({
          steps: [{ id: "s1", prompt: "run", profile: "projOnly", dependsOn: [] }],
        });
      }
      return JSON.stringify({
        steps: [
          {
            id: "s1",
            prompt: "STEP_TASK",
            profile: "globalRev",
            dependsOn: [],
            settings: { tools: { allow: ["read", "bash"] } },
          },
        ],
      });
    }
    return JSON.stringify({
      tools: toolNames(body),
      hasGlobalBody: sys.includes("GLOBAL_SECRET_INSTRUCTION_BODY"),
    });
  });

  const globalFile = path.join(env.globalPrompts, "globalRev.md");
  const globalContents = [
    "---",
    "description: Global reviewer",
    "subagent:",
    "  model: smoke/smoke-model",
    "  tools: [read, grep]",
    "---",
    "GLOBAL_SECRET_INSTRUCTION_BODY",
  ].join("\n");
  await writeFile(globalFile, globalContents);
  await writeFile(
    path.join(env.projectPrompts, "projOnly.md"),
    "---\nsubagent:\n  model: smoke/smoke-model\n---\nPROJECT_ONLY_BODY\n",
  );
  // Project file with same name as global must NOT shadow or block global in user scope.
  await writeFile(
    path.join(env.projectPrompts, "globalRev.md"),
    "---\nsubagent:\n  thinking: bogus\n---\nINVALID_PROJECT_SHADOW\n",
  );

  const hostProfile = {
    cwd: env.projectDir,
    env: { ...process.env, PI_CODING_AGENT_DIR: env.agentDir },
    args: ["--provider", "smoke", "--model", "smoke-model"],
  };
  const h = makeHost({
    cwd: env.projectDir,
    trusted: true,
    config: {
      profiles: { coding: hostProfile },
      plannerProfile: "coding",
      discoverPromptProfiles: true,
      abortGraceMs: 300,
    },
  });
  await h.start();

  // 1. User-scope planner only sees host + global names, and rejects ineligible projOnly.
  const badUserLaunch = await h.tool("workflow", {
    version: 1,
    action: "launch",
    params: {
      scope: "user",
      source: { kind: "oneOff", instructions: "TRY_PROJECT_PROFILE", inputs: {} },
    },
  });
  expect(badUserLaunch.details).toMatchObject({
    ok: false,
    error: { code: "planner_failed", details: { reason: "invalid_plan" } },
  });
  expect(userText(provider.bodies[0])).toContain("globalRev");
  expect(userText(provider.bodies[0])).not.toContain("projOnly");

  // 2. User-scope workflow launches globalRev despite invalid project shadow, replaces default allow, denies bash.
  const userLaunch = await h.tool("workflow", {
    version: 1,
    action: "launch",
    params: {
      scope: "user",
      source: { kind: "oneOff", instructions: "Run global reviewer", inputs: {} },
      settings: { tools: { deny: ["bash"] } },
    },
  });
  expect(userLaunch.details.ok).toBe(true);
  const userId = userLaunch.details.result.id;
  const userStatus = await waitForWorkflow(h, userId);
  expect(userStatus.state).toBe("completed");
  expect(userStatus.effectiveSettings).toMatchObject({
    profile: "globalRev",
    tools: { allow: ["read"], deny: ["bash"] },
    profileIdentity: {
      kind: "file",
      name: "globalRev",
      source: "user",
      path: await realpath(globalFile),
      sha256: createHash("sha256").update(globalContents).digest("hex"),
    },
  });
  // Journal must carry identity, NOT Markdown body.
  const journalRaw = await readFile(userJournalPath(env.agentDir, userId), "utf8");
  expect(journalRaw).not.toContain("GLOBAL_SECRET_INSTRUCTION_BODY");
  const results = await h.tool("workflow", {
    version: 1,
    action: "results",
    params: { id: userId },
  });
  expect(JSON.parse(results.details.result.items[0].result)).toEqual({
    tools: ["read"],
    hasGlobalBody: true,
  });

  // 3. Project-scope saved DAG referencing host profile omits profileIdentity.
  await writeSavedDefinition(
    env.projectDir,
    savedDefinition({
      name: "hostOnly",
      steps: [{ id: "only", prompt: "RUN_HOST", profile: "coding", dependsOn: [] }],
    }),
  );
  const hostLaunch = await h.tool("workflow", {
    version: 1,
    action: "launch",
    params: { scope: "project", source: { kind: "saved", name: "hostOnly", inputs: {} } },
  });
  expect(hostLaunch.details.ok).toBe(true);
  const hostStatus = await waitForWorkflow(h, hostLaunch.details.result.id);
  expect(hostStatus.state).toBe("completed");
  expect(hostStatus.effectiveSettings.profileIdentity).toBeUndefined();
});

test("multi-step workflow blocks edited step 2 profile before dispatch and preserves verified step 1", {
  timeout: 30000,
}, async () => {
  const env = await makeTempEnv();
  let step2Dispatched = false;
  const step2File = path.join(env.projectPrompts, "step2.md");
  await makeProvider(env, async (body) => {
    const sys = systemText(body);
    if (sys.includes("STEP1_BODY")) {
      // Edit step2's profile while step1 is finishing, before step2 can dispatch.
      await writeFile(
        step2File,
        "---\nsubagent:\n  model: smoke/smoke-model\n---\nSTEP2_EDITED_BODY\n",
      );
      return "STEP1_DONE";
    }
    step2Dispatched = true;
    return "STEP2_SHOULD_NOT_RUN";
  });

  await writeFile(
    path.join(env.projectPrompts, "step1.md"),
    "---\nsubagent:\n  model: smoke/smoke-model\n---\nSTEP1_BODY\n",
  );
  await writeFile(
    step2File,
    "---\nsubagent:\n  model: smoke/smoke-model\n---\nSTEP2_ORIGINAL_BODY\n",
  );
  await writeSavedDefinition(
    env.projectDir,
    savedDefinition({
      name: "twoStep",
      steps: [
        { id: "first", prompt: "run first", profile: "step1", dependsOn: [] },
        { id: "second", prompt: "run second", profile: "step2", dependsOn: ["first"] },
      ],
    }),
  );

  const h = makeHost({
    cwd: env.projectDir,
    trusted: true,
    config: {
      profiles: { coding: { cwd: env.projectDir } },
      discoverPromptProfiles: true,
      abortGraceMs: 300,
    },
  });
  await h.start();

  const launched = await h.tool("workflow", {
    version: 1,
    action: "launch",
    params: { scope: "project", source: { kind: "saved", name: "twoStep", inputs: {} } },
  });
  expect(launched.details.ok).toBe(true);
  const id = launched.details.result.id;
  const status = await waitForWorkflow(h, id);
  expect(status.state).toBe("failed");
  expect(status.steps.find((s) => s.id === "first")?.state).toBe("succeeded_observed");
  expect(status.steps.find((s) => s.id === "second")).toMatchObject({
    state: "failed_observed",
    provenance: { kind: "observed", error: { code: "unauthorized" } },
  });
  expect(step2Dispatched).toBe(false);
  const rawJournal = await readFile(journalPath(env.projectDir, id), "utf8");
  expect(rawJournal).not.toContain("STEP1_BODY");
  expect(rawJournal).not.toContain("STEP2_ORIGINAL_BODY");
});

test("continuation accepts unchanged profile and refuses edited, deleted, shadowed, and host-shadowed profiles without dispatch", {
  timeout: 30000,
}, async () => {
  const env = await makeTempEnv();
  const provider = await makeProvider(env, () => "CONTINUED_OK");
  const cwd = await realpath(env.projectDir);

  const seedRun = async ({ profileName, filePath, source, contents }) => {
    const id = crypto.randomUUID();
    const attempt1Id = crypto.randomUUID();
    const attempt2Id = crypto.randomUUID();
    const now = new Date().toISOString();
    const cliPath = path.join(
      path.dirname(
        await import("node:url").then(({ fileURLToPath }) =>
          fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent/rpc-entry")),
        ),
      ),
      "cli.js",
    );
    const identity = {
      kind: "file",
      name: profileName,
      source,
      path: await realpath(filePath),
      sha256: createHash("sha256").update(contents).digest("hex"),
    };
    const settings = {
      profile: profileName,
      cwd,
      cliPath,
      customArguments: true,
      environment: "inherited",
      allowConfirm: false,
      timeoutMs: 600_000,
      abortGraceMs: 300,
      tools: { allow: ["read"] },
      profileIdentity: identity,
    };
    const dir =
      source === "project"
        ? path.join(env.projectDir, ".pixt", "workflows")
        : path.join(env.agentDir, "workflows");
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, `${id}.json`),
      JSON.stringify({
        version: 1,
        id,
        scope: source === "project" ? "project" : "user",
        origin: { sessionId: "parent-1", cwd },
        state: "interrupted",
        plan: {
          version: 1,
          scope: source === "project" ? "project" : "user",
          inputs: {},
          inputSchema: {},
          steps: [
            { id: "first", prompt: "done", profile: profileName, dependsOn: [] },
            { id: "second", prompt: "run second", profile: profileName, dependsOn: ["first"] },
          ],
        },
        attempts: [
          {
            id: attempt1Id,
            stepId: "first",
            state: "succeeded_observed",
            intentAt: now,
            generation: 1,
            observation: { kind: "observed", result: "STEP1_OK" },
            effectiveSettings: settings,
          },
          {
            id: attempt2Id,
            stepId: "second",
            state: "pending",
            generation: 1,
            effectiveSettings: settings,
          },
        ],
        createdAt: now,
        updatedAt: now,
      }),
    );
    return id;
  };

  const projProfilePath = path.join(env.projectPrompts, "cont.md");
  const globalProfilePath = path.join(env.globalPrompts, "cont.md");
  const originalProj =
    "---\nsubagent:\n  model: smoke/smoke-model\n  tools: [read]\n---\nPROJ_CONT_BODY\n";
  const originalGlobal =
    "---\nsubagent:\n  model: smoke/smoke-model\n  tools: [read]\n---\nGLOBAL_CONT_BODY\n";
  await writeFile(projProfilePath, originalProj);
  await writeFile(globalProfilePath, originalGlobal);

  const h = makeHost({
    cwd: env.projectDir,
    trusted: true,
    config: {
      profiles: { coding: { cwd: env.projectDir } },
      discoverPromptProfiles: true,
      abortGraceMs: 300,
    },
  });
  await h.start();

  // 1. Unchanged profile continues and dispatches only step 2.
  const okId = await seedRun({
    profileName: "cont",
    filePath: projProfilePath,
    source: "project",
    contents: originalProj,
  });
  const okCont = await h.tool("workflow", { version: 1, action: "continue", params: { id: okId } });
  expect(okCont.details.ok).toBe(true);
  const okStatus = await waitForWorkflow(h, okId);
  expect(okStatus.state).toBe("completed");
  expect(provider.bodies).toHaveLength(1);

  // 2. Edited profile refuses continuation without dispatch.
  const editedId = await seedRun({
    profileName: "cont",
    filePath: projProfilePath,
    source: "project",
    contents: originalProj,
  });
  await writeFile(
    projProfilePath,
    "---\nsubagent:\n  model: smoke/smoke-model\n  tools: [read]\n---\nEDITED\n",
  );
  const editedCont = await h.tool("workflow", {
    version: 1,
    action: "continue",
    params: { id: editedId },
  });
  expect(editedCont.details).toMatchObject({ ok: false, error: { code: "unauthorized" } });
  expect(provider.bodies).toHaveLength(1);

  // 3. Deleted project profile must NOT fall back to global profile of same name.
  await writeFile(projProfilePath, originalProj);
  const deletedId = await seedRun({
    profileName: "cont",
    filePath: projProfilePath,
    source: "project",
    contents: originalProj,
  });
  await unlink(projProfilePath);
  const deletedCont = await h.tool("workflow", {
    version: 1,
    action: "continue",
    params: { id: deletedId },
  });
  expect(deletedCont.details).toMatchObject({ ok: false, error: { code: "unauthorized" } });
  expect(provider.bodies).toHaveLength(1);

  // 4. Shadowed by host profile refuses continuation without dispatch.
  await writeFile(projProfilePath, originalProj);
  const hostShadowId = await seedRun({
    profileName: "cont",
    filePath: projProfilePath,
    source: "project",
    contents: originalProj,
  });
  const hShadow = makeHost({
    cwd: env.projectDir,
    trusted: true,
    config: {
      profiles: { coding: { cwd: env.projectDir }, cont: { cwd: env.projectDir } },
      discoverPromptProfiles: true,
      abortGraceMs: 300,
    },
  });
  await h.shutdown();
  await hShadow.start();
  const shadowCont = await hShadow.tool("workflow", {
    version: 1,
    action: "continue",
    params: { id: hostShadowId },
  });
  expect(shadowCont.details).toMatchObject({ ok: false, error: { code: "unauthorized" } });
  expect(provider.bodies).toHaveLength(1);

  // Also test global profile launched in project scope, then shadowed by a new project file.
  const seedRunInScope = async ({ profileName, filePath, source, runScope, contents }) => {
    const id = crypto.randomUUID();
    const attempt1Id = crypto.randomUUID();
    const attempt2Id = crypto.randomUUID();
    const now = new Date().toISOString();
    const cliPath = path.join(
      path.dirname(
        await import("node:url").then(({ fileURLToPath }) =>
          fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent/rpc-entry")),
        ),
      ),
      "cli.js",
    );
    const identity = {
      kind: "file",
      name: profileName,
      source,
      path: await realpath(filePath),
      sha256: createHash("sha256").update(contents).digest("hex"),
    };
    const settings = {
      profile: profileName,
      cwd,
      cliPath,
      customArguments: true,
      environment: "inherited",
      allowConfirm: false,
      timeoutMs: 600_000,
      abortGraceMs: 300,
      tools: { allow: ["read"] },
      profileIdentity: identity,
    };
    const dir =
      runScope === "project"
        ? path.join(env.projectDir, ".pixt", "workflows")
        : path.join(env.agentDir, "workflows");
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, `${id}.json`),
      JSON.stringify({
        version: 1,
        id,
        scope: runScope,
        origin: { sessionId: "parent-1", cwd },
        state: "interrupted",
        plan: {
          version: 1,
          scope: runScope,
          inputs: {},
          inputSchema: {},
          steps: [
            { id: "first", prompt: "done", profile: profileName, dependsOn: [] },
            { id: "second", prompt: "run second", profile: profileName, dependsOn: ["first"] },
          ],
        },
        attempts: [
          {
            id: attempt1Id,
            stepId: "first",
            state: "succeeded_observed",
            intentAt: now,
            generation: 1,
            observation: { kind: "observed", result: "STEP1_OK" },
            effectiveSettings: settings,
          },
          {
            id: attempt2Id,
            stepId: "second",
            state: "pending",
            generation: 1,
            effectiveSettings: settings,
          },
        ],
        createdAt: now,
        updatedAt: now,
      }),
    );
    return id;
  };
  await unlink(projProfilePath);
  const globalOnlyPath = path.join(env.globalPrompts, "globOnly.md");
  const globalOnlyBody = "---\nsubagent:\n  model: smoke/smoke-model\n  tools: [read]\n---\nGLOB\n";
  await writeFile(globalOnlyPath, globalOnlyBody);
  const hShadow2 = makeHost({
    cwd: env.projectDir,
    trusted: true,
    config: {
      profiles: { coding: { cwd: env.projectDir } },
      discoverPromptProfiles: true,
      abortGraceMs: 300,
    },
  });
  await hShadow.shutdown();
  await hShadow2.start();
  const globShadowedId = await seedRunInScope({
    profileName: "globOnly",
    filePath: globalOnlyPath,
    source: "user",
    runScope: "project",
    contents: globalOnlyBody,
  });
  await writeFile(
    path.join(env.projectPrompts, "globOnly.md"),
    "---\nsubagent:\n  model: smoke/smoke-model\n  tools: [read]\n---\nPROJ_SHADOW\n",
  );
  const globShadowedCont = await hShadow2.tool("workflow", {
    version: 1,
    action: "continue",
    params: { id: globShadowedId },
  });
  expect(globShadowedCont.details).toMatchObject({ ok: false, error: { code: "unauthorized" } });
  expect(provider.bodies).toHaveLength(1);

  // 5. Untrusted project cannot continue a project-scoped profile run.
  hShadow2.setTrusted(false);
  const untrustedCont = await hShadow2.tool("workflow", {
    version: 1,
    action: "continue",
    params: { id: editedId },
  });
  expect(untrustedCont.details).toMatchObject({ ok: false, error: { code: "unknown_run" } });
  expect(provider.bodies).toHaveLength(1);
});

import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assistantMessage,
  getToolExecution,
  PiIntegrationTest,
  text,
  toolCall,
} from "pi-coding-agent-test";
import { expect, test } from "vitest";
import { createProviderFixture } from "./provider-fixture.mjs";

const PLAN_MARK = "ULTRACODE_PI_TEST_PLAN";
const PLAN_STEPS = [
  {
    id: "only",
    prompt: "[route:only] Reply BACKGROUND_OK",
    profile: "coding",
    dependsOn: [],
    settings: { tools: { allow: ["read", "grep"], deny: ["read"] } },
  },
];
const PLAN_CONTENT = JSON.stringify({ steps: PLAN_STEPS });
const packageDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const extensionPath = fileURLToPath(
  new URL("./fixtures/ultracode-pi-extension.ts", import.meta.url),
);
const codemodeExtensionPath = path.join(
  packageDirectory,
  "node_modules/@earendil-works/pi-coding-agent/dist/extensions/codemode/index.js",
);

async function createPiFixture({ plannerContent = PLAN_CONTENT, destroyCoding = false } = {}) {
  const fixture = await createProviderFixture({
    prefix: "ultracode-pi-",
    isPlannerBody: (body) =>
      body.includes(PLAN_MARK) || body.includes("Convert the workflow instructions into a plan"),
    plannerContent: () => plannerContent,
    destroyCoding,
  });
  await writeFile(
    path.join(fixture.agentDir, "settings.json"),
    JSON.stringify({
      defaultProvider: "smoke",
      defaultModel: "smoke-model",
      defaultTools: ["read", "bash", "edit", "write", "grep", "find", "ls", "codemode"],
    }),
  );
  return fixture;
}

const runPi = (
  cwd,
  prompt,
  environment = {},
  isolateUserResources = true,
  conversation = [assistantMessage([text("Pi command-routing test settled.")])],
) =>
  new PiIntegrationTest({
    testName: "ultracode-command-routing",
    artifactsDir: path.join(cwd, "artifacts"),
    cwd,
    piCommand: path.join(packageDirectory, "node_modules/.bin/pi"),
    extensions: [extensionPath, codemodeExtensionPath],
    isolateUserResources,
    environment,
    conversation,
    timeoutMs: 20_000,
  }).run(prompt);

const expectNoNormalPiReplay = (run) => {
  expect(run.providerRequests.length).toBeGreaterThan(0);
  for (const request of run.providerRequests) {
    expect(
      request.messages.filter(({ role }) => role === "user").map(({ content }) => content),
    ).toEqual(settlePrompt);
  }
};

const settlePrompt = [[text("Finish the Pi command-routing integration test.")]];
const workflowDirectory = (directory) => path.join(directory, ".pixt", "workflows");
const workflowJournal = async (directory) => {
  const [file] = await readdir(workflowDirectory(directory));
  return JSON.parse(await readFile(path.join(workflowDirectory(directory), file), "utf8"));
};

test("Pi routes /ultracode on and off through its TUI parser without dispatching", {
  timeout: 30_000,
}, async () => {
  for (const mode of ["on", "off"]) {
    const fixture = await createPiFixture();
    try {
      const run = await runPi(
        fixture.directory,
        `/ultracode ${mode}`,
        {
          PI_CODING_AGENT_DIR: fixture.agentDir,
          PI_TEST_CONTINUE_AFTER_NOTIFY: "1",
        },
        false,
        [
          assistantMessage(
            [
              toolCall({
                id: "codemode-after-ultracode",
                name: "codemode",
                arguments: { code: 'return "CODEMODE_AVAILABLE_OK";' },
              }),
            ],
            { stopReason: "toolUse" },
          ),
          assistantMessage([text("Codemode remained available.")]),
        ],
      );

      expectNoNormalPiReplay(run);
      expect(run.terminalOutput).toContain(`Ultracode session mode is ${mode}`);
      expect(fixture.plannerBodies).toHaveLength(0);
      expect(fixture.codingBodies).toHaveLength(0);
      expect(getToolExecution(run, "codemode-after-ultracode")).toMatchObject({
        isError: false,
      });
      expect(run.terminalOutput).toContain("CODEMODE_AVAILABLE_OK");
    } finally {
      await fixture.close();
    }
  }
});

test("Pi TUI launches and settles one explicit request", { timeout: 30_000 }, async () => {
  const fixture = await createPiFixture();
  try {
    const run = await runPi(
      fixture.directory,
      `/ultracode ${PLAN_MARK} summarize the repository`,
      {
        PI_CODING_AGENT_DIR: fixture.agentDir,
        PI_TEST_CONTINUE_AFTER_NOTIFY: "1",
      },
      false,
    );

    expectNoNormalPiReplay(run);
    expect(fixture.plannerBodies).toHaveLength(1);
    expect(fixture.codingBodies).toHaveLength(1);
    expect(run.terminalOutput).toContain('"action":"launch","ok":true');
    expect(run.terminalOutput).toContain('"action":"status","ok":true');
    expect(run.terminalOutput).toContain('"state":"completed"');
    const request = JSON.parse(fixture.codingBodies[0]);
    expect(request.tools.map(({ function: tool }) => tool.name)).toEqual(["grep"]);
    const journal = await workflowJournal(fixture.directory);
    expect(journal.plan.steps).toEqual(PLAN_STEPS);
    expect(journal.state).toBe("completed");
  } finally {
    await fixture.close();
  }
});

test("Pi child RPC enforces deny-only workflow tool settings", { timeout: 30_000 }, async () => {
  const plannerContent = JSON.stringify({
    steps: [{ ...PLAN_STEPS[0], settings: { tools: { deny: ["read"] } } }],
  });
  const fixture = await createPiFixture({ plannerContent });
  try {
    const run = await runPi(
      fixture.directory,
      `/ultracode ${PLAN_MARK} run with read denied`,
      {
        PI_CODING_AGENT_DIR: fixture.agentDir,
        PI_TEST_CONTINUE_AFTER_NOTIFY: "1",
      },
      false,
    );

    expectNoNormalPiReplay(run);
    expect(fixture.codingBodies).toHaveLength(1);
    const request = JSON.parse(fixture.codingBodies[0]);
    const toolNames = request.tools.map(({ function: tool }) => tool.name);
    const journal = await workflowJournal(fixture.directory);
    expect(journal.effectiveSettings.tools).toEqual({
      allow: ["bash", "edit", "write", "grep", "find", "ls"],
      deny: ["read"],
    });
    expect(toolNames).toContain("bash");
    expect(toolNames).not.toContain("read");
    expect(run.terminalOutput).toContain('"state":"completed"');
  } finally {
    await fixture.close();
  }
});

test("Pi TUI rejects unavailable planner tools before coding dispatch", {
  timeout: 30_000,
}, async () => {
  const plannerContent = JSON.stringify({
    steps: [
      {
        ...PLAN_STEPS[0],
        settings: { tools: { allow: ["unavailable-tool"] } },
      },
    ],
  });
  const fixture = await createPiFixture({ plannerContent });
  try {
    const run = await runPi(
      fixture.directory,
      `/ultracode ${PLAN_MARK} create too many steps`,
      {
        PI_CODING_AGENT_DIR: fixture.agentDir,
        PI_TEST_CONTINUE_AFTER_NOTIFY: "1",
      },
      false,
    );

    expectNoNormalPiReplay(run);
    expect(fixture.plannerBodies).toHaveLength(1);
    expect(fixture.codingBodies).toHaveLength(0);
    expect(run.terminalOutput).toContain('"code":"planner_failed"');
    expect(run.terminalOutput).toContain("Unavailable workflow tool");
    expect(run.terminalOutput).toContain("No workflow steps started");
    await expect(readdir(workflowDirectory(fixture.directory))).rejects.toThrow();
  } finally {
    await fixture.close();
  }
});

test("Pi TUI reports an uncertain post-dispatch failure without replay", {
  timeout: 30_000,
}, async () => {
  const fixture = await createPiFixture({ destroyCoding: true });
  try {
    const run = await runPi(
      fixture.directory,
      `/ultracode ${PLAN_MARK} summarize the repository`,
      {
        PI_CODING_AGENT_DIR: fixture.agentDir,
        PI_TEST_CONTINUE_AFTER_NOTIFY: "1",
      },
      false,
    );

    expectNoNormalPiReplay(run);
    expect(fixture.plannerBodies).toHaveLength(1);
    expect(fixture.codingBodies).toHaveLength(1);
    expect(run.terminalOutput).toContain('"action":"launch","ok":true');
    expect(run.terminalOutput).toContain('"state":"interrupted"');
    expect(run.terminalOutput).toContain('"code":"transport_lost"');
    expect(run.terminalOutput).toContain("work may already have had effects");
    expect(run.terminalOutput).toContain("Nothing was retried or replayed automatically");
    const journal = await workflowJournal(fixture.directory);
    expect(journal.state).toBe("interrupted");
    expect(journal.attempts).toHaveLength(1);
    expect(journal.attempts[0]).toMatchObject({
      state: "uncertain",
      observation: { kind: "uncertain", error: { code: "transport_lost" } },
    });
  } finally {
    await fixture.close();
  }
});

// node-pty is a direct devDependency: the raw-TUI proofs below are required
// acceptance evidence for #29, never optional skips.
const waitForCodingRequests = async (fixture, sleep, targetCount = 2, start = Date.now()) => {
  while (fixture.codingBodies.length < targetCount && Date.now() - start < 30_000) {
    await sleep(250);
  }
};

const nodePty = createRequire(import.meta.url)("node-pty");

/** Spawn a real Pi TUI against the fixture provider; returns keystroke helpers. */
async function spawnPiTui(fixture) {
  const sessionsDir = path.join(fixture.directory, "sessions");
  await mkdir(sessionsDir, { recursive: true });
  await writeFile(
    path.join(fixture.agentDir, "settings.json"),
    JSON.stringify({
      defaultProvider: "smoke",
      defaultModel: "smoke-model",
      defaultTools: ["read", "bash", "edit", "write", "grep", "find", "ls"],
    }),
  );
  const { PI_TEST_CONTINUE_AFTER_NOTIFY: _ignored, ...spawnEnv } = process.env;
  const proc = nodePty.spawn(
    path.join(packageDirectory, "node_modules/.bin/pi"),
    [
      "--no-extensions",
      "--extension",
      extensionPath,
      "--no-context-files",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--session-dir",
      sessionsDir,
      "--approve",
    ],
    {
      name: "xterm-256color",
      cols: 120,
      rows: 40,
      cwd: fixture.directory,
      env: { ...spawnEnv, PI_CODING_AGENT_DIR: fixture.agentDir, TERM: "xterm-256color" },
    },
  );
  let output = "";
  proc.onData((data) => {
    output += data;
  });
  const esc = String.fromCharCode(27);
  const bel = String.fromCharCode(7);
  const csiPattern = new RegExp(`${esc}\\[[0-9;?]*[A-Za-z]`, "g");
  const oscPattern = new RegExp(`${esc}\\][^${bel}]*${bel}`, "g");
  const visible = () => output.replace(csiPattern, "").replace(oscPattern, "");
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const waitForCount = async (needle, count, ms = 30_000) => {
    const start = Date.now();
    while (Date.now() - start < ms) {
      if (visible().split(needle).length - 1 >= count) return;
      await sleep(250);
    }
    throw new Error(
      `timed out waiting for ${count}x ${JSON.stringify(needle)}\n--- VISIBLE ---\n${visible().slice(-1500)}`,
    );
  };
  return { proc, sleep, waitForCount, visible };
}

test("Pi TUI session routing: ambiguity asks first, consent precedes dispatch, decline cancels without fallback, and /new resets the mode", {
  timeout: 120_000,
}, async () => {
  const fixture = await createPiFixture();
  const { proc, sleep, waitForCount, visible } = await spawnPiTui(fixture);
  const substantive =
    "implement a plugin system for the editor, and then add a workflow integration";
  try {
    await sleep(4_000);
    proc.write("/ultracode on\r");
    await waitForCount("session mode is on", 1);
    // Ambiguity asks before either route starts: dismissing starts nothing.
    proc.write("look into the loading behavior and sort it out\r");
    await waitForCount("run this request as a workflow or in normal Pi?", 1);
    proc.write("\x1b");
    await sleep(1_500);
    expect(fixture.plannerBodies).toHaveLength(0);
    expect(fixture.codingBodies).toHaveLength(0);
    // A substantive request is planned, then held at the consent dialog with
    // zero coding requests while it is open.
    proc.write(`${substantive}\r`);
    await waitForCount("Run this workflow?", 1);
    await sleep(500);
    expect(fixture.plannerBodies).toHaveLength(1);
    expect(fixture.codingBodies).toHaveLength(0);
    // Esc declines: typed consent_declined, no normal-Pi fallback choice or replay.
    proc.write("\x1b");
    await waitForCount('"code":"consent_declined"', 1);
    await sleep(1_000);
    expect(visible()).not.toContain("through normal Pi instead?");
    expect(fixture.codingBodies).toHaveLength(0);
    // Approving dispatches exactly once and settles completed.
    proc.write(`${substantive}\r`);
    await waitForCount("Run this workflow?", 2);
    proc.write("\x1b[B\r");
    await waitForCount('"completed"', 1);
    expect(fixture.codingBodies).toHaveLength(1);
    // A new Pi session starts with routing off: the same prompt goes straight
    // to normal Pi without a planner call.
    proc.write("/new\r");
    await sleep(2_000);
    proc.write(`${substantive}\r`);
    await waitForCodingRequests(fixture, sleep, 2);
    expect(fixture.plannerBodies).toHaveLength(2);
    expect(fixture.codingBodies).toHaveLength(2);
    expect(fixture.codingBodies[1]).toContain(substantive);
  } finally {
    try {
      proc.kill();
    } catch {
      // The process may already have exited; fixture teardown owns the rest.
    }
    await fixture.close();
  }
});

test("Pi TUI session routing: a post-dispatch failure reports without a normal-Pi fallback choice or replay", {
  timeout: 120_000,
}, async () => {
  const fixture = await createPiFixture({ destroyCoding: true });
  const { proc, sleep, waitForCount, visible } = await spawnPiTui(fixture);
  const substantive =
    "implement a plugin system for the editor, and then add a workflow integration";
  try {
    await sleep(4_000);
    proc.write("/ultracode on\r");
    await waitForCount("session mode is on", 1);
    proc.write(`${substantive}\r`);
    await waitForCount("Run this workflow?", 1);
    proc.write("\x1b[B\r"); // down to Approve, enter
    await waitForCount('"code":"transport_lost"', 1);
    await sleep(1_000);
    expect(visible()).not.toContain("through normal Pi instead?");
    expect(fixture.codingBodies).toHaveLength(1);
  } finally {
    try {
      proc.kill();
    } catch {
      // The process may already have exited; fixture teardown owns the rest.
    }
    await fixture.close();
  }
});

test("Pi TUI session routing: questions stay in normal Pi and /ultracode off disables routing", {
  timeout: 120_000,
}, async () => {
  const fixture = await createPiFixture();
  const { proc, sleep, waitForCount } = await spawnPiTui(fixture);
  const substantive =
    "implement a plugin system for the editor, and then add a workflow integration";
  try {
    await sleep(4_000);
    proc.write("/ultracode on\r");
    await waitForCount("session mode is on", 1);

    // Ordinary questions stay in normal Pi without invoking the planner.
    proc.write("what does this file do?\r");
    await waitForCodingRequests(fixture, sleep, 1);
    expect(fixture.plannerBodies).toHaveLength(0);
    expect(fixture.codingBodies[0]).toContain("what does this file do?");

    // /ultracode off disables routing for subsequent substantive prompts.
    proc.write("/ultracode off\r");
    await waitForCount("session mode is off", 1);
    proc.write(`${substantive}\r`);
    await waitForCodingRequests(fixture, sleep, 2);
    expect(fixture.plannerBodies).toHaveLength(0);
    expect(fixture.codingBodies[1]).toContain(substantive);
  } finally {
    try {
      proc.kill();
    } catch {
      // The process may already have exited; fixture teardown owns the rest.
    }
    await fixture.close();
  }
});

test("Pi TUI session routing: pre-dispatch planner failure reports without fallback or workflow dispatch", {
  timeout: 120_000,
}, async () => {
  const fixture = await createPiFixture({ plannerContent: "not-valid-plan-json" });
  const { proc, sleep, waitForCount, visible } = await spawnPiTui(fixture);
  const substantive =
    "implement a plugin system for the editor, and then add a workflow integration";
  try {
    await sleep(4_000);
    proc.write("/ultracode on\r");
    await waitForCount("session mode is on", 1);
    proc.write(`${substantive}\r`);
    await waitForCount('"code":"planner_failed"', 1);
    await sleep(1_000);
    expect(visible()).not.toContain("through normal Pi instead?");
    expect(fixture.plannerBodies).toHaveLength(1);
    expect(fixture.codingBodies).toHaveLength(0);
    await expect(readdir(workflowDirectory(fixture.directory))).rejects.toThrow();
  } finally {
    try {
      proc.kill();
    } catch {
      // The process may already have exited; fixture teardown owns the rest.
    }
    await fixture.close();
  }
});

test("Pi TUI session routing: pasted clipboard images reach the planner and coding steps in order", {
  timeout: 120_000,
}, async () => {
  const pngA =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
  const pngB =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC";
  const clipA = path.join(tmpdir(), `pi-clipboard-${randomUUID()}.png`);
  const clipB = path.join(tmpdir(), `pi-clipboard-${randomUUID()}.png`);
  await writeFile(clipA, Buffer.from(pngA, "base64"));
  await writeFile(clipB, Buffer.from(pngB, "base64"));
  const fixture = await createPiFixture();
  const { proc, sleep, waitForCount } = await spawnPiTui(fixture);
  const imageUrls = (body) =>
    JSON.parse(body)
      .messages.filter((message) => message.role === "user" && Array.isArray(message.content))
      .flatMap((message) => message.content)
      .filter((part) => part.type === "image_url")
      .map((part) => part.image_url.url);
  try {
    await sleep(4_000);
    proc.write("/ultracode on\r");
    await waitForCount("session mode is on", 1);

    // Substantive prompt with two pasted clipboard paths preserves both images in order.
    proc.write(
      `implement a plugin system for the editor, and then add a workflow integration ${clipA} ${clipB}\r`,
    );
    await waitForCount("2 attached image(s)", 1);
    await waitForCount("Run this workflow?", 1);
    expect(fixture.codingBodies).toHaveLength(0);
    proc.write("\x1b[B\r"); // Approve workflow
    await waitForCount('"completed"', 1);

    const expected = [`data:image/png;base64,${pngA}`, `data:image/png;base64,${pngB}`];
    expect(fixture.plannerBodies.map(imageUrls)).toEqual([expected]);
    expect(fixture.codingBodies.map(imageUrls)).toEqual([expected]);

    // Image-only clipboard paste stays in normal Pi without hitting the planner.
    proc.write(`${clipA}\r`);
    await waitForCodingRequests(fixture, sleep, 2);
    expect(fixture.plannerBodies).toHaveLength(1);
    expect(imageUrls(fixture.codingBodies[1])).toEqual([]);
  } finally {
    await Promise.all([unlink(clipA).catch(() => {}), unlink(clipB).catch(() => {})]);
    try {
      proc.kill();
    } catch {
      // The process may already have exited; fixture teardown owns the rest.
    }
    await fixture.close();
  }
});

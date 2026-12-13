import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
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
import { removeDirectory } from "./cleanup.mjs";
import { writeSmokeProvider } from "./smoke-provider.mjs";
import { sse } from "./sse.mjs";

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
  const directory = await mkdtemp(path.join(tmpdir(), "ultracode-pi-"));
  const agentDir = path.join(directory, "agent");
  await mkdir(agentDir);
  const plannerBodies = [];
  const codingBodies = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      if (body.includes(PLAN_MARK)) {
        plannerBodies.push(body);
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(sse(plannerContent));
        return;
      }

      codingBodies.push(body);
      if (destroyCoding) {
        response.destroy();
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(sse("BACKGROUND_OK"));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  await writeSmokeProvider(agentDir, server.address().port);
  await writeFile(
    path.join(agentDir, "settings.json"),
    JSON.stringify({
      defaultProvider: "smoke",
      defaultModel: "smoke-model",
      defaultTools: ["read", "bash", "edit", "write", "grep", "find", "ls", "codemode"],
    }),
  );

  return {
    directory,
    agentDir,
    plannerBodies,
    codingBodies,
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      await removeDirectory(directory);
    },
  };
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

test("Pi routes reserved /ultracode on, off, and skip forms through its TUI parser", {
  timeout: 30_000,
}, async () => {
  for (const reserved of ["on", "off", "skip summarize the repository"]) {
    const fixture = await createPiFixture();
    try {
      const run = await runPi(
        fixture.directory,
        `/ultracode ${reserved}`,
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
      expect(run.terminalOutput).toContain("unsupported_capability");
      expect(run.terminalOutput).toContain("Session routing is not available");
      expect(run.terminalOutput).toContain("No workflow steps started");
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

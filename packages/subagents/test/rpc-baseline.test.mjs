import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RpcClient } from "@earendil-works/pi-coding-agent";
import { expect, test } from "vitest";
import { runProbe } from "./rpc-probe.mjs";
import { writeSmokeProvider } from "./smoke-provider.mjs";

const packageDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const { default: extension } = await import(path.join(packageDir, "dist/index.mjs"));
const cliPath = path.join(
  packageDir,
  "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
);
const manifest = JSON.parse(
  await (await import("node:fs/promises")).readFile(path.join(packageDir, "package.json"), "utf8"),
);

async function fixture(responseStatus = 200) {
  const requests = [];
  const server = createServer(async (request, response) => {
    requests.push({
      url: request.url,
      body: await new Promise((resolve) => {
        let body = "";
        request.on("data", (chunk) => {
          body += chunk;
        });
        request.on("end", () => resolve(body));
      }),
    });
    if (responseStatus !== 200) {
      response.writeHead(responseStatus);
      response.end("upstream failure");
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = {
      id: "chatcmpl-smoke",
      object: "chat.completion.chunk",
      created: 1,
      model: "smoke-model",
      choices: [
        { index: 0, delta: { role: "assistant", content: "BASELINE_OK" }, finish_reason: null },
      ],
    };
    response.write(`data: ${JSON.stringify(chunk)}\n\n`);
    response.write(
      `data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
    );
    response.end("data: [DONE]\n\n");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const directory = await mkdtemp(path.join(tmpdir(), "pi-rpc-baseline-"));
  const agentDir = path.join(directory, "agent");
  await (await import("node:fs/promises")).mkdir(agentDir);
  await writeFile(path.join(directory, "README.md"), "Temporary RPC project\n");
  await writeSmokeProvider(agentDir, server.address().port);
  return {
    directory,
    agentDir,
    requests,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      await rm(directory, { recursive: true, force: true });
    },
  };
}

async function within(promise, milliseconds, message) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), milliseconds);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function runProbeInProject(fixture, signal) {
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = fixture.agentDir;
  try {
    return await runProbe({
      cwd: fixture.directory,
      prompt: "Reply BASELINE_OK without calling tools.",
      signal,
    });
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  }
}

test("installed extension exposes the foreground subagent but not the feasibility probe", async () => {
  const tools = [];
  const hooks = new Map();
  extension({
    registerTool(tool) {
      tools.push(tool.name);
    },
    on: (name, handler) => hooks.set(name, handler),
    events: { on() {}, emit() {} },
  });
  await hooks.get("session_shutdown")();
  expect(tools).toStrictEqual([
    "subagent",
    "get_subagent_result",
    "steer_subagent",
    "abort_subagent",
    "workflow",
  ]);
});

test("pinned Pi 1.7.0 RPC child settles after a correlated prompt in a temporary project", {
  timeout: 60000,
}, async () => {
  expect(manifest.devDependencies["@earendil-works/pi-coding-agent"]).toBe("1.7.0");
  expect(manifest.devDependencies["@gotgenes/pi-subagents"]).toBe("25.0.5");
  const project = await fixture();
  try {
    const result = await runProbeInProject(project);
    expect(result.details.status).toBe("completed");
    expect(result.details.disposition).toBe("started");
    expect(result.details.settled).toBe(true);
    expect(result.details.text).toBe("BASELINE_OK");
    expect(result.isError).toBeUndefined();
    expect(project.requests).toHaveLength(1);
    expect(project.requests[0].url).toBe("/v1/chat/completions");
  } finally {
    await project.close();
  }
});

test("real Pi JSONL matches command IDs and settles after prompt acceptance", {
  timeout: 15000,
}, async () => {
  const project = await fixture();
  const child = spawn(
    process.execPath,
    [
      cliPath,
      "--mode",
      "rpc",
      "--no-session",
      "--no-extensions",
      "--extension",
      path.join(packageDir, "src/index.ts"),
      "--no-mcp",
      "--no-context-files",
      "--provider",
      "smoke",
      "--model",
      "smoke-model",
    ],
    {
      cwd: project.directory,
      env: { ...process.env, PI_CODING_AGENT_DIR: project.agentDir },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const closed = new Promise((resolve) => child.once("close", resolve));
  try {
    const records = await new Promise((resolve, reject) => {
      let pending = Buffer.alloc(0);
      const events = [];
      const timer = setTimeout(() => reject(new Error("No agent_settled event")), 10000);
      child.once("error", reject);
      child.once("exit", (code) => reject(new Error(`Child exited before settlement: ${code}`)));
      child.stdout.on("data", (chunk) => {
        pending = Buffer.concat([pending, chunk]);
        while (pending.includes(10)) {
          const newline = pending.indexOf(10);
          const record = JSON.parse(pending.subarray(0, newline).toString("utf8"));
          pending = pending.subarray(newline + 1);
          events.push(record);
          if (record.type === "agent_settled") {
            clearTimeout(timer);
            resolve(events);
          }
        }
      });
      child.stdin.write(`${JSON.stringify({ id: "state-1", type: "get_state" })}\n`);
      child.stdin.write(
        `${JSON.stringify({ id: "prompt-2", type: "prompt", message: "Reply BASELINE_OK." })}\n`,
      );
    });
    const responses = records.filter((r) => r.type === "response");
    expect(responses.map((r) => [r.id, r.command, r.success])).toStrictEqual([
      ["state-1", "get_state", true],
      ["prompt-2", "prompt", true],
    ]);
    expect(responses[1].data.disposition).toBe("started");
    expect(
      records.find((r) => r.type === "message_end" && r.message.role === "assistant")?.message
        .stopReason,
    ).toBe("stop");
    expect(records.findIndex((r) => r.type === "agent_settled")).toBeGreaterThan(
      records.findIndex((r) => r.id === "prompt-2"),
    );
  } finally {
    child.stdin.end();
    child.kill("SIGTERM");
    await closed;
    await project.close();
  }
});

test("an accepted RPC prompt that fails at the provider is not reported as success", {
  timeout: 60000,
}, async () => {
  const project = await fixture(400);
  try {
    const result = await runProbeInProject(project);
    expect(result.details.disposition).toBe("started");
    expect(result.details.settled).toBe(true);
    expect(result.details.status).toBe("failed");
    expect(result.isError).toBe(true);
    expect(result.details.stopReason).not.toBe("stop");
    expect(project.requests).toHaveLength(1);
  } finally {
    await project.close();
  }
});

for (const { name, messages, error } of [
  {
    name: "final assistant error",
    messages: [
      {
        role: "assistant",
        content: [{ type: "text", text: "Done" }],
        stopReason: "stop",
        errorMessage: "Assistant failed",
      },
    ],
    error: "Assistant failed",
  },
  {
    name: "final tool error followed by assistant stop",
    messages: [
      { role: "toolResult", isError: true, content: [{ type: "text", text: "Tool failed" }] },
      { role: "assistant", content: [{ type: "text", text: "Done" }], stopReason: "stop" },
    ],
    error: "Tool failed",
  },
  {
    name: "final tool error without text followed by assistant stop",
    messages: [
      { role: "toolResult", isError: true, content: [] },
      { role: "assistant", content: [{ type: "text", text: "Done" }], stopReason: "stop" },
    ],
    error: "Final tool failed",
  },
]) {
  test(`settled RPC probe fails on ${name}`, async () => {
    const originals = Object.fromEntries(
      ["onEvent", "start", "getState", "prompt", "stop"].map((method) => [
        method,
        RpcClient.prototype[method],
      ]),
    );
    RpcClient.prototype.onEvent = function (listener) {
      this.fixtureListener = listener;
      return () => {};
    };
    RpcClient.prototype.start = async () => {};
    RpcClient.prototype.getState = async () => ({});
    RpcClient.prototype.prompt = async function () {
      for (const message of messages) this.fixtureListener({ type: "message_end", message });
      this.fixtureListener({ type: "agent_settled" });
      return "started";
    };
    RpcClient.prototype.stop = async () => {};
    try {
      const result = await runProbe({ cwd: process.cwd(), prompt: "fixture" });
      expect(result.details.disposition).toBe("started");
      expect(result.details.settled).toBe(true);
      expect(result.details.stopReason).toBe("stop");
      expect(result.details.text).toBe("Done");
      expect(result.details.status).toBe("failed");
      expect(result.details.error).toBe(error);
      expect(result.isError).toBe(true);
    } finally {
      for (const [method, original] of Object.entries(originals)) {
        RpcClient.prototype[method] = original;
      }
    }
  });
}

test("a stalled RPC command cannot prevent cancellation", { timeout: 10000 }, async () => {
  const project = await fixture();
  const original = RpcClient.prototype.getState;
  const controller = new AbortController();
  let reached;
  const entered = new Promise((resolve) => {
    reached = resolve;
  });
  let client;
  RpcClient.prototype.getState = function () {
    client = this;
    reached();
    return new Promise(() => {});
  };
  try {
    const resultPromise = runProbeInProject(project, controller.signal);
    await within(entered, 5000, "getState was not reached");
    controller.abort();
    const result = await within(resultPromise, 2000, "Tool did not stop a stalled command");
    expect(result.details.status).toBe("failed");
    expect(result.details.settled).toBe(false);
    expect(result.isError).toBe(true);
    expect(result.details.error).toMatch(/cancelled or deadline exceeded/);
  } finally {
    RpcClient.prototype.getState = original;
    controller.abort();
    await client?.stop();
    await project.close();
  }
});

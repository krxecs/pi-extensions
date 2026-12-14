import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { removeDirectory } from "./cleanup.mjs";
import { writeSmokeProvider } from "./smoke-provider.mjs";
import { sse } from "./sse.mjs";

const exec = promisify(execFile);
const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(packageDir, "..", "..");

function startPiRpc(cwd, agentDir, extraArgs = []) {
  const cliPath = path.join(
    path.dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent/rpc-entry"))),
    "cli.js",
  );
  const child = spawn(process.execPath, [cliPath, "--mode", "rpc", "--no-session", ...extraArgs], {
    cwd,
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const events = [];
  let buffer = "";
  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      events.push(JSON.parse(line));
    }
  });
  return {
    child,
    events,
    send(payload) {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    },
    async waitFor(predicate, timeoutMs = 15_000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const hit = events.find(predicate);
        if (hit) return hit;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error(`Timed out waiting for Pi RPC event. Seen: ${JSON.stringify(events)}`);
    },
    async close() {
      child.stdin.end();
      child.kill("SIGTERM");
      await new Promise((resolve) => child.once("exit", resolve));
    },
  };
}

test("packed @pixt/subagents tarball installs, typechecks, externalizes peers, and loads in real Pi 1.7.0", {
  timeout: 45_000,
}, async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), "pixt-pack-smoke-"));
  const packDir = path.join(workDir, "pack");
  const consumerDir = path.join(workDir, "consumer");
  const projectDir = path.join(workDir, "project");
  const agentDir = path.join(workDir, "agent");
  await mkdir(packDir, { recursive: true });
  await mkdir(path.join(consumerDir, "node_modules", "@pixt"), { recursive: true });
  await mkdir(path.join(consumerDir, "node_modules", "@earendil-works"), { recursive: true });
  await mkdir(projectDir, { recursive: true });
  await mkdir(agentDir, { recursive: true });

  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(sse("PACK_SMOKE_OK"));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  try {
    await exec("pnpm", ["pack", "--pack-destination", packDir], { cwd: packageDir });
    const tarballs = (await readdir(packDir)).filter((name) => name.endsWith(".tgz"));
    expect(tarballs).toHaveLength(1);
    const tarball = path.join(packDir, tarballs[0]);

    const installedPkgDir = path.join(consumerDir, "node_modules", "@pixt", "subagents");
    await mkdir(installedPkgDir, { recursive: true });
    await exec("tar", ["-xzf", tarball, "-C", installedPkgDir, "--strip-components=1"]);

    // Verify tarball manifest & included/excluded files.
    const packedManifest = JSON.parse(
      await readFile(path.join(installedPkgDir, "package.json"), "utf8"),
    );
    expect(packedManifest.name).toBe("@pixt/subagents");
    expect(packedManifest.pi).toEqual({ extensions: ["./src/index.ts"] });
    expect(packedManifest.main).toBe("./dist/index.mjs");
    expect(packedManifest.types).toBe("./dist/index.d.mts");
    const packedEntries = await readdir(installedPkgDir);
    expect(packedEntries).toContain("dist");
    expect(packedEntries).toContain("src");
    expect(packedEntries).not.toContain("test");

    // Built dist bundle must keep Pi SDK packages and typebox external as peers.
    const builtSource = await readFile(path.join(installedPkgDir, "dist", "index.mjs"), "utf8");
    expect(builtSource).toContain("@earendil-works/pi-coding-agent");
    expect(builtSource).toContain("typebox");

    // Link only peer dependencies into the isolated consumer node_modules.
    for (const peer of [
      "@earendil-works/pi-ai",
      "@earendil-works/pi-coding-agent",
      "@earendil-works/pi-tui",
      "typebox",
    ]) {
      const targetDir = await realpath(path.join(packageDir, "node_modules", peer));
      const linkPath = path.join(consumerDir, "node_modules", peer);
      await symlink(targetDir, linkPath, "dir");
    }

    // Verify ESM import & runtime execution from the unpacked tarball.
    await writeFile(
      path.join(consumerDir, "package.json"),
      JSON.stringify({ name: "pack-consumer", private: true, type: "module" }),
    );
    await writeFile(
      path.join(consumerDir, "smoke.mjs"),
      `
      import assert from "node:assert/strict";
      import extension, {
        createSubagentsExtension,
        getSubagentsService,
        JOURNAL_QUOTA_DEFAULT_BYTES,
        RunFailure,
        VERIFIED_REFERENCE_CHANNELS,
      } from "@pixt/subagents";

      assert.equal(typeof extension, "function");
      assert.equal(typeof createSubagentsExtension, "function");
      assert.equal(typeof getSubagentsService, "function");
      assert.equal(JOURNAL_QUOTA_DEFAULT_BYTES, 100 * 1024 * 1024);
      assert.deepEqual(VERIFIED_REFERENCE_CHANNELS, []);
      assert.equal(new RunFailure("invalid_request", "msg").code, "invalid_request");
    `,
    );
    await exec(process.execPath, [path.join(consumerDir, "smoke.mjs")], { cwd: consumerDir });

    // Verify TypeScript consumer compilation against unpacked dist/index.d.mts.
    await writeFile(
      path.join(consumerDir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2023",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noEmit: true,
          skipLibCheck: true,
        },
        include: ["smoke.ts"],
      }),
    );
    await writeFile(
      path.join(consumerDir, "smoke.ts"),
      `
      import {
        createSubagentsExtension,
        getSubagentsService,
        type Reply,
        type Request,
        type SubagentRecord,
        type WorkflowReply,
      } from "@pixt/subagents";

      export const factory = createSubagentsExtension({ profiles: { coding: { cwd: "." } } });
      export const ping: Request = { version: 1, requestId: "1", method: "ping", params: {} };
      export function check(reply: Reply, record?: SubagentRecord, wf?: WorkflowReply) {
        return { reply, record, wf, svc: getSubagentsService() };
      }
    `,
    );
    const tscBin = path.join(repoRoot, "node_modules", ".bin", "tsc");
    await exec(tscBin, ["-p", path.join(consumerDir, "tsconfig.json")], { cwd: consumerDir });

    // Load the unpacked package as a Pi extension in a real Pi 1.7.0 RPC process.
    await writeSmokeProvider(agentDir, server.address().port);
    const pi = startPiRpc(projectDir, agentDir, [
      "--no-extensions",
      "--extension",
      installedPkgDir,
      "--provider",
      "smoke",
      "--model",
      "smoke-model",
    ]);
    try {
      pi.send({ id: "state-1", type: "get_state" });
      const stateReply = await pi.waitFor(
        (event) => event.type === "response" && event.id === "state-1",
      );
      expect(stateReply.success).toBe(true);

      pi.send({ id: "cmds-1", type: "get_commands" });
      const cmdsReply = await pi.waitFor(
        (event) => event.type === "response" && event.id === "cmds-1",
      );
      expect(cmdsReply.success).toBe(true);
      const commandNames = cmdsReply.data.commands.map((command) => command.name);
      expect(commandNames).toContain("workflow");
      expect(commandNames).toContain("ultracode");

      // Execute the /workflow command from the packed extension inside real Pi 1.7.0.
      pi.send({
        id: "prompt-1",
        type: "prompt",
        message:
          '/workflow {"version":1,"action":"status","params":{"id":"00000000-0000-4000-8000-000000000001"}}',
      });
      const promptReply = await pi.waitFor(
        (event) => event.type === "response" && event.id === "prompt-1",
      );
      expect(promptReply.success).toBe(true);
      const notify = await pi.waitFor(
        (event) =>
          event.type === "extension_ui_request" &&
          event.method === "notify" &&
          typeof event.message === "string" &&
          event.message.includes("unknown_run"),
      );
      expect(JSON.parse(notify.message)).toMatchObject({
        version: 1,
        action: "status",
        ok: false,
        error: { code: "unknown_run" },
      });
    } finally {
      await pi.close();
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await removeDirectory(workDir);
  }
});

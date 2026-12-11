import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createSubagentsExtension } from "../dist/index.mjs";
import { writeSmokeProvider } from "./smoke-provider.mjs";

async function fixture(delayMs = 0) {
  const directory = await mkdtemp(path.join(tmpdir(), "background-"));
  const agentDir = path.join(directory, "agent");
  await mkdir(agentDir);
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    setTimeout(
      () =>
        res.end(
          `data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "smoke-model", choices: [{ index: 0, delta: { role: "assistant", content: "BACKGROUND_OK" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        ),
      delayMs,
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  await writeSmokeProvider(agentDir, server.address().port);
  return {
    directory,
    agentDir,
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      await rm(directory, { recursive: true, force: true });
    },
  };
}
function host(profile, config = {}, persistedEntries = []) {
  const entries = () =>
    Array.isArray(persistedEntries) ? persistedEntries : persistedEntries.getEntries();
  const append = (customType, data) => {
    if (Array.isArray(persistedEntries)) {
      persistedEntries.push({ type: "custom", customType, data });
      return String(persistedEntries.length);
    }
    return persistedEntries.appendCustomEntry(customType, data);
  };
  const tools = new Map();
  const events = [];
  const handlers = new Map();
  createSubagentsExtension({ profiles: { coding: profile }, abortGraceMs: 300, ...config })({
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
    on(name, handler) {
      handlers.set(name, handler);
    },
    events: {
      on(name, handler) {
        handlers.set(name, handler);
      },
      emit(name, value) {
        events.push({ name, value });
      },
    },
  });
  const ctx = { sessionManager: { getSessionId: () => "parent-1" } };
  return {
    events,
    persistedEntries,
    async call(name, params, sessionId = "parent-1") {
      return tools.get(name).execute("call", params, new AbortController().signal, undefined, {
        sessionManager: {
          getSessionId: () => sessionId,
          getEntries: entries,
          appendCustomEntry: append,
        },
      });
    },
    async bus(method, params = {}, parent = ctx.sessionManager.getSessionId()) {
      const manager = {
        getSessionId: () => parent,
        getEntries: entries,
        appendCustomEntry: append,
      };
      await handlers.get("session_start")({}, { sessionManager: manager });
      const requestId = crypto.randomUUID();
      await handlers.get("multiagent:v1:request")({ version: 1, requestId, method, params });
      return events.findLast(
        (event) => event.name === "multiagent:v1:reply" && event.value.requestId === requestId,
      ).value;
    },
    async request(input, parent = "parent-1") {
      await handlers.get("session_start")(
        {},
        {
          sessionManager: {
            getSessionId: () => parent,
            getEntries: entries,
            appendCustomEntry: append,
          },
        },
      );
      await handlers.get("multiagent:v1:request")(input);
      return events.filter(
        (e) => e.name === "multiagent:v1:reply" && e.value.requestId === input.requestId,
      );
    },
  };
}
const args = ["--provider", "smoke", "--model", "smoke-model"];
const processHostScript = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "session-host.mjs",
);
function startProcessHost(mode, cwd, sessionDir, agentDir, sessionFile = "-", runId = "-") {
  const child = spawn(
    process.execPath,
    [processHostScript, mode, cwd, sessionDir, agentDir, sessionFile, runId],
    {
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
  const firstLine = new Promise((resolve, reject) => {
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      output += chunk;
      const newline = output.indexOf("\n");
      if (newline >= 0) resolve(JSON.parse(output.slice(0, newline)));
    });
    child.once("error", reject);
    child.once("exit", (code, signal) =>
      reject(
        new Error(`Process host exited before reporting readiness (${code ?? signal}): ${stderr}`),
      ),
    );
  });
  return { child, firstLine, getStderr: () => stderr };
}
async function runProcessHost(...args) {
  const processHost = startProcessHost(...args);
  const result = await processHost.firstLine;
  const [code, signal] = await once(processHost.child, "exit");
  assert.equal(code, 0, `${signal ?? "process exited"}: ${processHost.getStderr()}`);
  return result;
}

test("foreground waits for settlement at the maximum configured deadline", {
  timeout: 8000,
}, async () => {
  const f = await fixture();
  try {
    const h = host(
      { cwd: f.directory, env: { ...process.env, PI_CODING_AGENT_DIR: f.agentDir }, args },
      { timeoutMs: 3_600_000, abortGraceMs: 60_000 },
    );
    const result = await h.call("subagent", { profile: "coding", prompt: "Reply BACKGROUND_OK" });
    assert.equal(result.details.status, "completed");
  } finally {
    await f.close();
  }
});

test("real Pi background child retains its outcome; wait timeout never cancels it", {
  timeout: 15000,
}, async () => {
  const f = await fixture();
  try {
    const h = host({
      cwd: f.directory,
      env: { ...process.env, PI_CODING_AGENT_DIR: f.agentDir },
      args,
    });
    const launched = await h.call("subagent", {
      profile: "coding",
      prompt: "Reply BACKGROUND_OK",
      foreground: false,
    });
    const { id } = launched.details;
    assert.match(id, /^[0-9a-f-]{36}$/);
    const short = await h.call("get_subagent_result", { id, timeoutMs: 0 });
    assert.equal(short.details.timedOut, true);
    const result = await h.call("get_subagent_result", { id, timeoutMs: 10000 });
    assert.equal(result.details.timedOut, false);
    assert.equal(result.details.records[0].outcome.result, "BACKGROUND_OK");
    assert.equal((await h.bus("getRecord", { id })).result.outcome.kind, "observed");
    assert.equal(h.events.filter((event) => event.name === "multiagent:v1:run:terminal").length, 1);
    assert.deepEqual(
      h.events
        .filter((event) => event.name.startsWith("multiagent:v1:run:"))
        .map((event) => event.value.sequence),
      h.events.filter((event) => event.name.startsWith("multiagent:v1:run:")).map((_, i) => i + 1),
    );
    assert.equal(
      (await h.call("get_subagent_result", { id }, "other-parent")).details.error.code,
      "unknown_run",
    );
  } finally {
    await f.close();
  }
});

test("a separate Pi host process restores records and isolates a switched session", {
  timeout: 15000,
}, async () => {
  const f = await fixture(5000);
  const workspace = path.join(f.directory, "process-workspace");
  const sessionDir = path.join(f.directory, "process-sessions");
  await mkdir(workspace);
  const parentProcess = startProcessHost("spawn", workspace, sessionDir, f.agentDir);
  try {
    const started = await parentProcess.firstLine;
    const restored = await runProcessHost(
      "restore",
      workspace,
      sessionDir,
      f.agentDir,
      started.sessionFile,
      started.id,
    );
    assert.equal(restored.sessionId, started.sessionId);
    assert.equal(restored.details.records[0].status, "interrupted");
    assert.equal(restored.details.records[0].outcome.kind, "uncertain");
    assert.equal(restored.resume.kind, "refused");
    assert.match(restored.resume.reason, /Ephemeral RPC session cannot be restored/);

    const isolated = await runProcessHost(
      "isolate",
      workspace,
      sessionDir,
      f.agentDir,
      "-",
      started.id,
    );
    assert.notEqual(isolated.sessionId, started.sessionId);
    assert.equal(isolated.details.error.code, "unknown_run");
  } finally {
    if (parentProcess.child.exitCode === null && parentProcess.child.signalCode === null) {
      const exited = once(parentProcess.child, "exit");
      parentProcess.child.kill("SIGKILL");
      await exited;
    }
    await f.close();
  }
});

test("session file reopen restores an active child as interrupted and refuses unsafe resume", {
  timeout: 15000,
}, async () => {
  const f = await fixture(5000);
  try {
    const workspace = path.join(f.directory, "workspace");
    await mkdir(workspace);
    const sessionDir = path.join(f.directory, "sessions");
    const parent = SessionManager.create(workspace, sessionDir);
    parent.appendMessage({ role: "user", content: "parent fixture", timestamp: Date.now() });
    const sessionFile = parent.getSessionFile();
    assert.ok(sessionFile);
    const profile = {
      cwd: workspace,
      env: { ...process.env, PI_CODING_AGENT_DIR: f.agentDir },
      args,
    };
    const parentSessionId = parent.getSessionId();
    const beforeRestart = host(profile, {}, parent);
    const spawned = await beforeRestart.call(
      "subagent",
      { profile: "coding", prompt: "Reply BACKGROUND_OK", foreground: false },
      parentSessionId,
    );
    const { id } = spawned.details;
    for (
      let i = 0;
      i < 200 &&
      !parent
        .getEntries()
        .some(
          (entry) =>
            entry.type === "custom" &&
            entry.customType === "pixt-subagents:child-record:v1" &&
            entry.data?.status === "running",
        );
      i++
    )
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(
      parent
        .getEntries()
        .some(
          (entry) =>
            entry.type === "custom" &&
            entry.customType === "pixt-subagents:child-record:v1" &&
            entry.data?.status === "running",
        ),
      true,
    );

    const reopened = SessionManager.open(sessionFile);
    const afterRestart = host(profile, {}, reopened);
    const restored = await afterRestart.bus("getRecord", { id }, parentSessionId);
    assert.equal(reopened.getSessionId(), parentSessionId);
    assert.equal(restored.result?.status, "interrupted", JSON.stringify(restored));
    assert.equal(restored.result.outcome.kind, "uncertain");
    assert.match(restored.result.outcome.error.message, /outcome is uncertain/);
    const refused = await afterRestart.bus(
      "resume",
      { id, prompt: "do not replay" },
      parentSessionId,
    );
    assert.equal(refused.result.kind, "refused");
    assert.match(refused.result.reason, /Ephemeral RPC session cannot be restored/);
    const missingProfile = host(profile, { profiles: {} }, reopened);
    const profileRefusal = await missingProfile.bus(
      "resume",
      { id, prompt: "resume" },
      parentSessionId,
    );
    assert.match(profileRefusal.result.reason, /Profile 'coding' is not configured/);
    assert.equal(
      (await afterRestart.bus("getRecord", { id }, "other-parent")).error.code,
      "unknown_run",
    );
    assert.equal(
      reopened
        .getEntries()
        .filter(
          (entry) =>
            entry.type === "custom" &&
            entry.customType === "pixt-subagents:child-record:v1" &&
            entry.data?.id === id,
        ).length >= 3,
      true,
    );
    await beforeRestart.call("abort_subagent", { id }, parentSessionId);
    await beforeRestart.call("get_subagent_result", { id, timeoutMs: 7000 }, parentSessionId);
    await rm(workspace, { recursive: true, force: true });
    const missingWorkspace = host(profile, {}, SessionManager.open(sessionFile));
    const workspaceRefusal = await missingWorkspace.bus(
      "resume",
      { id, prompt: "resume" },
      parentSessionId,
    );
    assert.match(workspaceRefusal.result.reason, /Original workspace is missing/);

    const latestRecord = parent
      .getEntries()
      .filter(
        (entry) => entry.type === "custom" && entry.customType === "pixt-subagents:child-record:v1",
      )
      .findLast((entry) => entry.data?.id === id).data;
    parent.appendCustomEntry("pixt-subagents:child-record:v1", {
      ...latestRecord,
      updatedAt: "2000-01-01T00:00:00.000Z",
    });
    parent.appendCustomEntry("pixt-subagents:child-record:v1", {
      ...latestRecord,
      id: "invalid-timestamp",
      updatedAt: "not a date",
    });
    const expiredHost = host(profile, {}, SessionManager.open(sessionFile));
    assert.equal(
      (await expiredHost.bus("listAgents", {}, parentSessionId)).result.records.length,
      0,
    );

    parent.appendCustomEntry("pixt-subagents:child-record:v1", {
      ...latestRecord,
      id: "loaded-expiry",
      updatedAt: new Date().toISOString(),
    });
    const loadedExpiryHost = host(
      profile,
      { directRecordTtlMs: 150 },
      SessionManager.open(sessionFile),
    );
    assert.equal(
      (await loadedExpiryHost.bus("listAgents", {}, parentSessionId)).result.records.length,
      1,
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(
      (await loadedExpiryHost.bus("listAgents", {}, parentSessionId)).result.records.length,
      0,
    );
    assert.equal(
      (await loadedExpiryHost.bus("getRecord", { id: "loaded-expiry" }, parentSessionId)).error
        .code,
      "unknown_run",
    );
  } finally {
    await f.close();
  }
});

test("invalid bus input cannot dispatch, and request IDs are scoped to parent session", async () => {
  const h = host({ cwd: process.cwd() });
  const input = {
    version: 1,
    requestId: "same-id",
    method: "spawn",
    params: { profile: "coding", prompt: "never run", description: 42 },
  };
  const first = await h.request(input);
  assert.equal(first[0].value.error.code, "invalid_request");
  assert.equal(h.events.filter((e) => e.name === "multiagent:v1:run:terminal").length, 0);
  assert.equal((await h.request(input)).length, 1);
  const other = await h.request(input, "other-parent");
  assert.equal(other.length, 2);
  assert.equal(other[1].value.error.code, "invalid_request");
  assert.equal(
    (await h.bus("capabilities")).result.profiles.coding.unsupported.resume.length > 0,
    true,
  );
});

test("real Pi acknowledges a running steer without equating it with delivery", {
  timeout: 15000,
}, async () => {
  const f = await fixture(1500);
  try {
    const h = host({
      cwd: f.directory,
      env: { ...process.env, PI_CODING_AGENT_DIR: f.agentDir },
      args,
    });
    const { id } = (
      await h.call("subagent", { profile: "coding", prompt: "first", foreground: false })
    ).details;
    let response;
    for (let i = 0; i < 80; i++) {
      response = await h.call("steer_subagent", { id, message: "second" });
      if (response.details.accepted) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(
      response.details.accepted,
      true,
      JSON.stringify({
        response: response.details,
        events: h.events.map((e) => e.value).filter((e) => e.phase),
      }),
    );
    assert.equal(
      h.events.some((e) => e.value.phase === "steer_accepted"),
      true,
    );
    const result = await h.call("get_subagent_result", { id, timeoutMs: 10000 });
    assert.equal(result.details.timedOut, false);
    assert.equal(h.events.filter((e) => e.name === "multiagent:v1:run:terminal").length, 1);
  } finally {
    await f.close();
  }
});

test("real Pi abort after prompt acceptance leaves an uncertain stopped record", {
  timeout: 15000,
}, async () => {
  const f = await fixture(3000);
  try {
    const h = host({
      cwd: f.directory,
      env: { ...process.env, PI_CODING_AGENT_DIR: f.agentDir },
      args,
    });
    const { id } = (
      await h.call("subagent", { profile: "coding", prompt: "work", foreground: false })
    ).details;
    for (let i = 0; i < 200 && !h.events.some((e) => e.value.phase === "running"); i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(
      h.events.some((e) => e.value.phase === "running"),
      true,
    );
    assert.equal((await h.call("abort_subagent", { id })).details.accepted, true);
    const result = await h.call("get_subagent_result", { id, timeoutMs: 8000 });
    assert.equal(result.details.timedOut, false);
    assert.equal(result.details.records[0].status, "stopped");
    assert.equal(result.details.records[0].outcome.kind, "uncertain");
  } finally {
    await f.close();
  }
});

for (const mode of ["accepted", "rejected", "forced", "cooperative", "late", "mismatch"]) {
  test(`owned RPC process: ${mode} control is distinct from outcome`, {
    timeout: 8000,
  }, async () => {
    const f = await fixture();
    try {
      const script = path.join(f.directory, "rpc.cjs");
      await writeFile(
        script,
        `const fs=require('node:fs');
        let pending=''; process.stdin.on('data', chunk=>{pending+=chunk; let i;
          while((i=pending.indexOf('\\n'))>=0){const r=JSON.parse(pending.slice(0,i));pending=pending.slice(i+1);
            const reply=(data={},success=true)=>process.stdout.write(JSON.stringify({type:'response',id:r.id,command:r.type,success,data})+'\\n');
            if(r.type==='get_state') reply();
            if(r.type==='prompt'){reply({disposition:'started'});fs.writeFileSync('ready','1');}
            if(r.type==='steer') {reply({disposition:'queued'},${mode !== "rejected"});
              if(${mode === "accepted"}) setTimeout(()=>{process.stdout.write(JSON.stringify({type:'turn_start'})+'\\n');},40);}
            if(r.type==='clear_queue') reply();
            if(r.type==='abort') {if(${mode === "mismatch"})process.stdout.write(JSON.stringify({type:'response',id:'wrong-id',command:'abort',success:true})+'\\n');else reply(); if(${mode === "cooperative"}) process.exit(0);
              if(${mode === "late"}) setTimeout(()=>{fs.writeFileSync('late-seen','1');process.stdout.write(JSON.stringify({type:'agent_settled'})+'\\n')},150);}
          }
        });
        if(${mode !== "cooperative"}) setInterval(()=>{},10000);`,
      );
      const h = host({ cwd: f.directory, cliPath: script }, { timeoutMs: 1500 });
      const { id } = (
        await h.call("subagent", { profile: "coding", prompt: "work", foreground: false })
      ).details;
      for (let i = 0; i < 100; i++) {
        try {
          await readFile(path.join(f.directory, "ready"));
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 10));
        }
      }
      if (mode === "accepted" || mode === "rejected") {
        const steering = await h.call("steer_subagent", { id, message: "change" });
        assert.equal(steering.details.accepted, mode === "accepted" ? true : undefined);
        if (mode === "rejected")
          assert.equal(steering.details.error.code, "unsupported_capability");
        if (mode === "accepted") {
          await new Promise((r) => setTimeout(r, 100));
          assert.equal(
            h.events.some((e) => e.value.phase === "steer_delivered"),
            false,
          );
        }
      }
      const aborted = await h.call("abort_subagent", { id });
      assert.equal(aborted.details.accepted, true);
      const result = await h.call("get_subagent_result", { id, timeoutMs: 3000 });
      assert.equal(result.details.timedOut, false);
      assert.equal(result.details.records[0].status, "stopped");
      assert.equal(result.details.records[0].outcome.kind, "uncertain");
      if (mode === "mismatch")
        assert.equal(result.details.records[0].outcome.error.code, "transport_lost");
      if (mode === "late")
        assert.equal(await readFile(path.join(f.directory, "late-seen"), "utf8"), "1");
      assert.equal(h.events.filter((e) => e.name === "multiagent:v1:run:terminal").length, 1);
      assert.equal(
        (await h.call("steer_subagent", { id, message: "too late" })).details.error.code,
        "invalid_state",
      );
    } finally {
      await f.close();
    }
  });
}

test("wait deadlines and unsupported turn limits remain distinct", { timeout: 8000 }, async () => {
  const f = await fixture();
  try {
    const script = path.join(f.directory, "idle.cjs");
    await writeFile(
      script,
      `process.stdin.on('data',d=>{const r=JSON.parse(d.toString());process.stdout.write(JSON.stringify({type:'response',id:r.id,command:r.type,success:true,data:r.type==='prompt'?{disposition:'started'}:{}})+'\\n')});setInterval(()=>{},10000);`,
    );
    const h = host({ cwd: f.directory, cliPath: script }, { timeoutMs: 250 });
    assert.equal(
      (await h.call("subagent", { profile: "coding", prompt: "x", maxTurns: 1, foreground: false }))
        .details.error.code,
      "unsupported_capability",
    );
    const { id } = (await h.call("subagent", { profile: "coding", prompt: "x", foreground: false }))
      .details;
    assert.equal(
      (await h.call("get_subagent_result", { id, timeoutMs: 0 })).details.timedOut,
      true,
    );
    const result = await h.call("get_subagent_result", { id, timeoutMs: 3000 });
    assert.equal(result.details.records[0].outcome.error.code, "deadline_exceeded");
    assert.equal(result.details.records[0].outcome.kind, "uncertain");
  } finally {
    await f.close();
  }
});

test("a real Pi child behind a blocked RPC abort is force-reaped", { timeout: 15000 }, async () => {
  const f = await fixture(3000);
  const cli = path.join(
    path.dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent/rpc-entry"))),
    "cli.js",
  );
  try {
    const wrapper = path.join(f.directory, "blocked.cjs");
    await writeFile(
      wrapper,
      `const {spawn}=require('node:child_process');const fs=require('node:fs');
      fs.writeFileSync('owned.pid',String(process.pid));
      const child=spawn(process.execPath,[${JSON.stringify(cli)},...process.argv.slice(2)],{cwd:process.cwd(),env:process.env,stdio:['pipe','pipe','pipe']});
      child.stdout.pipe(process.stdout);child.stderr.pipe(process.stderr);
      let buffer='';process.stdin.on('data',chunk=>{buffer+=chunk;let i;while((i=buffer.indexOf('\\n'))>=0){const line=buffer.slice(0,i+1);buffer=buffer.slice(i+1);const command=JSON.parse(line);if(command.type!=='clear_queue'&&command.type!=='abort') child.stdin.write(line);}});
      process.on('SIGTERM',()=>{});setInterval(()=>{},10000);`,
    );
    const h = host(
      {
        cwd: f.directory,
        cliPath: wrapper,
        env: { ...process.env, PI_CODING_AGENT_DIR: f.agentDir },
        args,
      },
      { abortGraceMs: 250 },
    );
    const { id } = (
      await h.call("subagent", { profile: "coding", prompt: "work", foreground: false })
    ).details;
    for (let i = 0; i < 200 && !h.events.some((e) => e.value.phase === "running"); i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(
      h.events.some((e) => e.value.phase === "running"),
      true,
    );
    assert.equal((await h.call("abort_subagent", { id })).details.accepted, true);
    const result = await h.call("get_subagent_result", { id, timeoutMs: 6000 });
    assert.equal(result.details.records[0].outcome.kind, "uncertain");
    assert.equal(result.details.records[0].status, "stopped");
    const pid = Number(await readFile(path.join(f.directory, "owned.pid"), "utf8"));
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  } finally {
    await f.close();
  }
});

test("hung UI transport is bounded and never reports success", { timeout: 8000 }, async () => {
  const f = await fixture();
  try {
    const script = path.join(f.directory, "hung-ui.cjs");
    await writeFile(
      script,
      `let pending='';process.stdin.on('data',chunk=>{pending+=chunk;let i;while((i=pending.indexOf('\\n'))>=0){const r=JSON.parse(pending.slice(0,i));pending=pending.slice(i+1);if(r.type==='get_state')process.stdout.write(JSON.stringify({type:'response',id:r.id,command:r.type,success:true,data:{}})+'\\n');if(r.type==='prompt'){process.stdout.write(JSON.stringify({type:'response',id:r.id,command:'prompt',success:true,data:{disposition:'started'}})+'\\n');process.stdout.write(JSON.stringify({type:'extension_ui_request',id:'ui-hung',method:'editor'})+'\\n')}}});setInterval(()=>{},10000);`,
    );
    const h = host({ cwd: f.directory, cliPath: script }, { abortGraceMs: 200 });
    const { id } = (
      await h.call("subagent", { profile: "coding", prompt: "ask", foreground: false })
    ).details;
    const result = await h.call("get_subagent_result", { id, timeoutMs: 3000 });
    assert.equal(result.details.timedOut, false);
    assert.equal(result.details.records[0].outcome.error.code, "ui_blocked");
    assert.equal(result.details.records[0].outcome.kind, "uncertain");
  } finally {
    await f.close();
  }
});

test("opted-in confirmation still refuses nonboolean UI", { timeout: 15000 }, async () => {
  const f = await fixture();
  try {
    const extension = path.join(f.directory, "ui.mjs");
    await writeFile(
      extension,
      `export default function(pi){pi.registerCommand('ask',{description:'select', handler: async (_args,ctx)=>{await ctx.ui.select('Choose',['yes','no'])}})}`,
    );
    const h = host({
      cwd: f.directory,
      env: { ...process.env, PI_CODING_AGENT_DIR: f.agentDir },
      args: ["--extension", extension, ...args],
      allowConfirm: true,
    });
    const { id } = (
      await h.call("subagent", { profile: "coding", prompt: "/ask", foreground: false })
    ).details;
    const result = await h.call("get_subagent_result", { id, timeoutMs: 10000 });
    assert.equal(result.details.records[0].outcome.error.code, "ui_blocked");
  } finally {
    await f.close();
  }
});

test("real Pi confirms only for an opted-in profile, without running any untrusted tool", {
  timeout: 20000,
}, async () => {
  const f = await fixture();
  try {
    const extension = path.join(f.directory, "ui.mjs");
    await writeFile(
      extension,
      `export default function(pi){pi.registerCommand('ask',{description:'confirm', handler: async (_args,ctx)=>{
      if(await ctx.ui.confirm('Approve?','Proceed?')) ctx.ui.notify('confirmed');
    }});}`,
    );
    const h = host({
      cwd: f.directory,
      env: { ...process.env, PI_CODING_AGENT_DIR: f.agentDir },
      args: ["--extension", extension, ...args],
      allowConfirm: true,
    });
    const result = await h.call("subagent", {
      profile: "coding",
      prompt: "/ask",
      foreground: false,
    });
    const final = await h.call("get_subagent_result", { id: result.details.id, timeoutMs: 10000 });
    assert.notEqual(final.details.records[0].outcome.error?.code, "ui_blocked");
    assert.equal(
      h.events.some((e) => e.value.phase === "ui_confirmed"),
      true,
    );
  } finally {
    await f.close();
  }
});

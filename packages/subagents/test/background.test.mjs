import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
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
function host(profile, config = {}) {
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
    async call(name, params, sessionId = "parent-1") {
      return tools.get(name).execute("call", params, new AbortController().signal, undefined, {
        sessionManager: { getSessionId: () => sessionId },
      });
    },
    async bus(method, params = {}) {
      await handlers.get("session_start")({}, ctx);
      const requestId = crypto.randomUUID();
      await handlers.get("multiagent:v1:request")({ version: 1, requestId, method, params });
      return events.findLast(
        (event) => event.name === "multiagent:v1:reply" && event.value.requestId === requestId,
      ).value;
    },
  };
}
const args = ["--provider", "smoke", "--model", "smoke-model"];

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

for (const mode of ["accepted", "rejected", "forced", "cooperative", "late"]) {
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
            if(r.type==='abort') {reply(); if(${mode === "cooperative"}) process.exit(0);
              if(${mode === "late"}) setTimeout(()=>process.stdout.write(JSON.stringify({type:'agent_settled'})+'\\n'),600);}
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
          assert.equal(
            h.events.some((e) => e.value.phase === "steer_delivered"),
            false,
          );
          await new Promise((r) => setTimeout(r, 100));
          assert.equal(
            h.events.some((e) => e.value.phase === "steer_delivered"),
            true,
          );
        }
      }
      const aborted = await h.call("abort_subagent", { id });
      assert.equal(aborted.details.accepted, true);
      const result = await h.call("get_subagent_result", { id, timeoutMs: 3000 });
      assert.equal(result.details.timedOut, false);
      assert.equal(result.details.records[0].status, "stopped");
      assert.equal(result.details.records[0].outcome.kind, "uncertain");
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

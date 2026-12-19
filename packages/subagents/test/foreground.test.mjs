import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Value } from "typebox/value";
import { expect, test } from "vitest";
import { createSubagentsExtension } from "../dist/index.mjs";
import { expectPiDifferential } from "./differential.mjs";
import { writeSmokeProvider } from "./smoke-provider.mjs";
import { sseDone, sseFrame } from "./sse.mjs";

async function project(status = 200) {
  const directory = await mkdtemp(path.join(tmpdir(), "subagents-"));
  const agentDir = path.join(directory, "agent");
  await mkdir(agentDir);
  let requests = 0;
  const server = createServer((_request, response) => {
    requests++;
    if (status !== 200 && status !== "tool_error" && status !== "invalid_override") {
      response.writeHead(status);
      response.end("provider failure");
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = {
      id: "fixture",
      object: "chat.completion.chunk",
      created: 1,
      model: "smoke-model",
      choices: [
        { index: 0, delta: { role: "assistant", content: "FOREGROUND_OK" }, finish_reason: null },
      ],
    };
    if (status === "invalid_override" && requests === 1) {
      const overrides = [
        { executable: "/other/pi" },
        { cwd: "/other/project" },
        { tools: ["bash"] },
        { tools: { allow: ["bash"] } },
      ];
      response.write(
        sseFrame({
          ...chunk,
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                tool_calls: overrides.map((override, index) => ({
                  index,
                  id: `invalid-${index}`,
                  type: "function",
                  function: {
                    name: "subagent",
                    arguments: JSON.stringify({
                      profile: "invalid",
                      prompt: "Never run",
                      ...override,
                    }),
                  },
                })),
              },
              finish_reason: null,
            },
          ],
        }),
      );
      response.write(
        sseFrame({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }),
      );
    } else if (status === "tool_error" && requests === 1) {
      response.write(
        sseFrame({
          ...chunk,
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: "call-harmless",
                    type: "function",
                    function: { name: "bash", arguments: '{"command":"exit 7"}' },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        }),
      );
      response.write(
        sseFrame({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }),
      );
    } else {
      response.write(sseFrame(chunk));
      response.write(
        sseFrame({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
      );
    }
    response.end(sseDone());
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  await writeSmokeProvider(agentDir, server.address().port);
  return {
    directory,
    agentDir,
    get requests() {
      return requests;
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
      await rm(directory, { recursive: true, force: true });
    },
  };
}
function harness(profile, config = {}) {
  const events = [];
  let tool;
  createSubagentsExtension({ profiles: { coding: profile }, ...config })({
    registerTool(value) {
      if (value.name === "subagent") tool = value;
    },
    on() {},
    events: {
      on() {},
      emit(channel, value) {
        events.push({ name: channel, value });
      },
    },
  });
  return {
    events,
    get parameters() {
      return tool.parameters;
    },
    run(
      params = { profile: "coding", prompt: "Reply FOREGROUND_OK without tools." },
      signal = new AbortController().signal,
    ) {
      return tool.execute("call-1", params, signal, undefined, {
        sessionManager: { getSessionId: () => "parent-1" },
      });
    },
  };
}
const args = ["--provider", "smoke", "--model", "smoke-model"];
const realCli = path.join(
  path.dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent/rpc-entry"))),
  "cli.js",
);
async function scriptedHost(script, config) {
  const directory = await mkdtemp(path.join(tmpdir(), "rpc-fault-"));
  const cliPath = path.join(directory, "cli.cjs");
  await writeFile(cliPath, script);
  return {
    directory,
    host: harness({ cwd: directory, cliPath }, config),
    close: () => rm(directory, { recursive: true, force: true }),
  };
}

for (const [status, expected] of [
  [200, "completed"],
  [400, "failed"],
  ["tool_error", "failed"],
]) {
  test(`real Pi foreground ${status} needs settlement and final assistant`, {
    timeout: 30000,
  }, async () => {
    const fixture = await project(status);
    try {
      const host = harness({
        cwd: fixture.directory,
        env: { ...process.env, PI_CODING_AGENT_DIR: fixture.agentDir },
        args,
      });
      const result = await host.run();
      expect(result.details.status).toBe(expected);
      expect(result.details.parentSessionId).toBe("parent-1");
      expect(result.details.outcome.kind).toBe("observed");
      expect(result.details.outcome.error?.code).toBe(
        expected === "failed" ? "result_invalid" : undefined,
      );
      if (expected === "completed") expect(result.details.outcome.result).toBe("FOREGROUND_OK");
      if (status === "tool_error") expect(fixture.requests).toBe(2);
      const runEvents = host.events.filter(({ name }) => name.startsWith("multiagent:v1:run:"));
      expect(runEvents.filter(({ name }) => name.endsWith(":terminal"))).toHaveLength(1);
      expect(runEvents.map(({ value }) => value.sequence)).toStrictEqual(
        runEvents.map((_, index) => index + 1),
      );
      if (status === 200)
        expect(runEvents.some(({ value }) => value.phase === "assistant_delta")).toBe(true);
      if (status === "tool_error") {
        expect(
          runEvents
            .filter(({ value }) => value.phase.startsWith("tool_"))
            .map(({ value }) => value.phase),
        ).toEqual(["tool_start", "tool_update", "tool_end"]);
      }
      if (expected === "failed")
        expectPiDifferential(
          "failure",
          host.events,
          {
            status: result.details.status,
            outcomeKind: result.details.outcome.kind,
            errorCode: result.details.outcome.error?.code,
          },
          { evidencePin: "observed" },
        );
    } finally {
      await fixture.close();
    }
  });
}

test("real Pi rejects executable, cwd and tool overrides before calling subagent", {
  timeout: 30000,
}, async () => {
  const fixture = await project("invalid_override");
  const child = spawn(
    process.execPath,
    [
      realCli,
      "--mode",
      "rpc",
      "--no-session",
      "--no-extensions",
      "--extension",
      fileURLToPath(new URL("../src/index.ts", import.meta.url)),
      "--no-mcp",
      ...args,
    ],
    {
      cwd: fixture.directory,
      env: { ...process.env, PI_CODING_AGENT_DIR: fixture.agentDir },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const closed = new Promise((resolve) => child.once("close", resolve));
  try {
    const records = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Pi did not settle")), 20000);
      let pending = "";
      const events = [];
      child.once("error", reject);
      child.once("close", (code) => reject(new Error(`Pi exited before settlement: ${code}`)));
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        pending += chunk;
        while (pending.includes("\n")) {
          const newline = pending.indexOf("\n");
          const line = pending.slice(0, newline);
          pending = pending.slice(newline + 1);
          events.push(JSON.parse(line));
          if (events.at(-1).type === "agent_settled") {
            clearTimeout(timer);
            resolve(events);
          }
        }
      });
      child.stdin.write(
        `${JSON.stringify({ id: "prompt-1", type: "prompt", message: "Use the provided tools." })}\n`,
      );
    });
    const errors = records.filter(
      (event) => event.type === "message_end" && event.message?.role === "toolResult",
    );
    expect(errors).toHaveLength(4);
    for (const event of errors) {
      expect(event.message.isError).toBe(true);
      expect(event.message.toolCallId).toMatch(/^invalid-[0-3]$/);
      const field = ["executable", "cwd", "tools", "tools"][
        Number(event.message.toolCallId.at(-1))
      ];
      const message = JSON.stringify(event.message.content);
      expect(message).toMatch(/invalid|additional|unexpected|schema/i);
      expect(message).toMatch(new RegExp(field, "i"));
      expect(message).not.toMatch(/Unknown profile/);
    }
    expect(fixture.requests).toBe(2);
  } finally {
    child.stdin.end();
    child.kill("SIGTERM");
    await closed;
    await fixture.close();
  }
});

test("unsupported overrides and capacity reject before a second process starts", {
  timeout: 30000,
}, async () => {
  const fixture = await project();
  try {
    const host = harness(
      {
        cwd: fixture.directory,
        env: { ...process.env, PI_CODING_AGENT_DIR: fixture.agentDir },
        args,
      },
      { childSlots: 1 },
    );
    const base = { profile: "coding", prompt: "x" };
    for (const override of [
      { model: "other" },
      { thinking: "high" },
      { maxTurns: 2 },
      { timeoutMs: 100 },
    ]) {
      const params = { ...base, ...override };
      expect(Value.Check(host.parameters, params), JSON.stringify(override)).toBe(false);
      const result = await host.run(params);
      expect(result.details.error.code).toBe("unsupported_capability");
      expect(result.isError).toBe(true);
    }
    for (const unsupported of [
      { executable: "/other/pi" },
      { cliPath: "/other/pi" },
      { cwd: fixture.directory },
      { tools: ["bash"] },
      { tools: { allow: ["bash"], deny: [] } },
      { arbitrary: true },
    ]) {
      expect(Value.Check(host.parameters, { ...base, ...unsupported })).toBe(false);
    }
    const first = host.run();
    expect((await host.run()).details.error.code).toBe("capacity_exceeded");
    await first;
  } finally {
    await fixture.close();
  }
});

for (const [name, script, expectedKind, expectedCode] of [
  [
    "handled prompt may have executed",
    `process.stdin.on('data', d => { const r=JSON.parse(d.toString()); process.stdout.write(JSON.stringify({type:'response',id:r.id,command:r.type,success:true,data:r.type==='prompt'?{disposition:'handled'}:{}})+'\\n'); });`,
    "uncertain",
    "result_unavailable",
  ],
  [
    "handled prompt after final settlement preserves success",
    `process.stdin.on('data', d => { const r=JSON.parse(d.toString()); if(r.type==='get_state') process.stdout.write(JSON.stringify({type:'response',id:r.id,command:r.type,success:true,data:{}})+'\\n'); else {for(const record of [{type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'OK'}]}},{type:'agent_settled'},{type:'response',id:r.id,command:'prompt',success:true,data:{disposition:'handled'}}]) process.stdout.write(JSON.stringify(record)+'\\n');} });`,
    "observed",
    null,
  ],
  [
    "handled prompt before final settlement preserves failure",
    `process.stdin.on('data', d => { const r=JSON.parse(d.toString()); if(r.type==='get_state') process.stdout.write(JSON.stringify({type:'response',id:r.id,command:r.type,success:true,data:{}})+'\\n'); else {for(const record of [{type:'response',id:r.id,command:'prompt',success:true,data:{disposition:'handled'}},{type:'message_end',message:{role:'assistant',stopReason:'error',errorMessage:'failure',content:[]}},{type:'agent_settled'}]) process.stdout.write(JSON.stringify(record)+'\\n');} });`,
    "observed",
    "result_invalid",
  ],
  [
    "unknown prompt disposition loses transport certainty",
    `process.stdin.on('data', d => { const r=JSON.parse(d.toString()); process.stdout.write(JSON.stringify({type:'response',id:r.id,command:r.type,success:true,data:r.type==='prompt'?{disposition:'future'}:{}})+'\\n'); });`,
    "uncertain",
    "transport_lost",
  ],
  [
    "malformed stream after dispatch",
    `process.stdin.on('data', d => { const r=JSON.parse(d.toString()); if(r.type==='get_state') process.stdout.write(JSON.stringify({type:'response',id:r.id,command:'get_state',success:true,data:{}})+'\\n'); else process.stdout.write('{bad\\n'); });`,
    "uncertain",
    "transport_lost",
  ],
  [
    "truncated stream after dispatch",
    `process.stdin.on('data', d => { const r=JSON.parse(d.toString()); if(r.type==='get_state') process.stdout.write(JSON.stringify({type:'response',id:r.id,command:'get_state',success:true,data:{}})+'\\n'); else {process.stdout.write('{');process.exit(1)} });`,
    "uncertain",
    "transport_lost",
  ],
  [
    "stdin failure after state response",
    `process.stdin.on('data', d => { const r=JSON.parse(d.toString()); if(r.type==='get_state') { process.stdout.write(JSON.stringify({type:'response',id:r.id,command:'get_state',success:true,data:{}})+'\\n'); process.stdin.destroy(); } });`,
    "uncertain",
    "transport_lost",
  ],
  [
    "exit during state command",
    `process.stdin.once('data', () => process.exit(1));`,
    "observed",
    "transport_lost",
  ],
  [
    "exit while waiting for settlement",
    `process.stdin.on('data', d => { const r=JSON.parse(d.toString()); if(r.type==='get_state') process.stdout.write(JSON.stringify({type:'response',id:r.id,command:'get_state',success:true,data:{}})+'\\n'); else {process.stdout.write(JSON.stringify({type:'response',id:r.id,command:'prompt',success:true,data:{disposition:'started'}})+'\\n');setTimeout(()=>process.exit(1),50)} });`,
    "uncertain",
    "transport_lost",
  ],
  [
    "wrong command in correlated response",
    `process.stdin.on('data', d => { const r=JSON.parse(d.toString()); process.stdout.write(JSON.stringify({type:'response',id:r.id,command:'prompt',success:true,data:{}})+'\\n'); });`,
    "observed",
    "transport_lost",
  ],
  [
    "rejected prompt is not dispatched",
    `process.stdin.on('data', d => { const r=JSON.parse(d.toString());process.stdout.write(JSON.stringify({type:'response',id:r.id,command:r.type,success:r.type==='get_state',data:{},error:'rejected'})+'\\n'); });`,
    "observed",
    "invalid_request",
  ],
  [
    "final tool error delivered after settlement",
    `process.stdin.on('data', d => { const r=JSON.parse(d.toString()); if(r.type==='get_state') process.stdout.write(JSON.stringify({type:'response',id:r.id,command:'get_state',success:true,data:{}})+'\\n'); else { for(const event of [{type:'response',id:r.id,command:'prompt',success:true,data:{disposition:'started'}},{type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'OK'}]}},{type:'agent_settled'},{type:'message_end',message:{role:'toolResult',isError:true,content:[]}}]) process.stdout.write(JSON.stringify(event)+'\\n'); } });`,
    "observed",
    "result_invalid",
  ],
  [
    "unrecognized RPC event",
    `process.stdin.on('data', d => { const r=JSON.parse(d.toString()); if(r.type==='get_state') process.stdout.write(JSON.stringify({type:'response',id:r.id,command:'get_state',success:true,data:{}})+'\\n'); else process.stdout.write(JSON.stringify({type:'future_event'})+'\\n'); });`,
    "uncertain",
    "transport_lost",
  ],
  [
    "unrecognized UI request",
    `process.stdin.on('data', d => { const r=JSON.parse(d.toString()); if(r.type==='get_state') process.stdout.write(JSON.stringify({type:'response',id:r.id,command:'get_state',success:true,data:{}})+'\\n'); else process.stdout.write(JSON.stringify({type:'extension_ui_request',id:'ui-1',method:'future_dialog'})+'\\n'); });`,
    "uncertain",
    "ui_blocked",
  ],
  [
    "settlement before prompt response",
    `process.stdin.on('data', d => { const r=JSON.parse(d.toString()); if(r.type==='get_state') process.stdout.write(JSON.stringify({type:'response',id:r.id,command:'get_state',success:true,data:{}})+'\\n'); else { process.stdout.write(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'OK'}]}})+'\\n');process.stdout.write(JSON.stringify({type:'agent_settled'})+'\\n');process.stdout.write(JSON.stringify({type:'response',id:r.id,command:'prompt',success:true,data:{disposition:'started'}})+'\\n'); } });`,
    "observed",
    null,
  ],
]) {
  test(`supervised child: ${name}`, { timeout: 10000 }, async () => {
    const fixture = await scriptedHost(script);
    try {
      const result = await fixture.host.run();
      expect(result.details.outcome.kind).toBe(expectedKind);
      expect(result.details.outcome.error?.code ?? null).toBe(expectedCode);
      if (expectedKind === "observed" && expectedCode === null)
        expect(result.details.outcome.result).toBe("OK");
      expect(fixture.host.events.filter(({ name }) => name.endsWith(":terminal"))).toHaveLength(1);
    } finally {
      await fixture.close();
    }
  });
}

test("a later successful tool result cannot erase an earlier tool failure", async () => {
  const fixture = await scriptedHost(
    `process.stdin.on('data', d => { const r=JSON.parse(d.toString()); const records=r.type==='get_state'?[{type:'response',id:r.id,command:r.type,success:true,data:{}}]:[{type:'response',id:r.id,command:'prompt',success:true,data:{disposition:'started'}},{type:'message_end',message:{role:'toolResult',isError:true}},{type:'message_end',message:{role:'toolResult',isError:false}},{type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'OK'}]}},{type:'agent_settled'}]; process.stdout.write(records.map(JSON.stringify).join('\\n')+'\\n'); });`,
  );
  try {
    const result = await fixture.host.run();
    expect(result.details.outcome.error?.code).toBe("result_invalid");
  } finally {
    await fixture.close();
  }
});

test("serialized UTF-8 result is bounded without silently truncating non-ASCII text", async () => {
  for (const [length, valid] of [
    [16383, true],
    [16384, false],
  ]) {
    const fixture = await scriptedHost(
      `process.stdin.on('data', d => { const r=JSON.parse(d.toString()); const records=r.type==='get_state'?[{type:'response',id:r.id,command:r.type,success:true,data:{}}]:[{type:'response',id:r.id,command:'prompt',success:true,data:{disposition:'started'}},{type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'🦊'.repeat(${length})}]}},{type:'agent_settled'}]; process.stdout.write(records.map(JSON.stringify).join('\\n')+'\\n'); });`,
    );
    try {
      const result = await fixture.host.run();
      expect(result.details.outcome.kind).toBe("observed");
      expect(result.details.outcome.error?.code).toBe(valid ? undefined : "result_invalid");
      expect(result.details.outcome.result).toBe(valid ? "🦊".repeat(length) : undefined);
    } finally {
      await fixture.close();
    }
  }
});

for (const { name, settled, inheritedPipes, deadline, kind, code } of [
  { name: "settled with closed pipes", settled: true, inheritedPipes: false, kind: "observed" },
  { name: "settled with inherited pipes", settled: true, inheritedPipes: true, kind: "observed" },
  {
    name: "unsettled with closed pipes",
    settled: false,
    inheritedPipes: false,
    kind: "uncertain",
    code: "transport_lost",
  },
  {
    name: "unsettled with inherited pipes",
    settled: false,
    inheritedPipes: true,
    kind: "uncertain",
    code: "transport_lost",
  },
  {
    name: "deadline with inherited pipes",
    settled: false,
    inheritedPipes: true,
    deadline: true,
    kind: "uncertain",
    code: "deadline_exceeded",
  },
]) {
  test(`settlement and cleanup: ${name}`, { timeout: 8000 }, async () => {
    const fixture = await scriptedHost(
      `const {spawn}=require('node:child_process');
      process.stdin.on('data', d => {
        const r=JSON.parse(d.toString());
        if(r.type==='get_state') {
          process.stdout.write(JSON.stringify({type:'response',id:r.id,command:r.type,success:true,data:{}})+'\\n');
          return;
        }
        if(${inheritedPipes}) spawn(process.execPath,['-e','setTimeout(()=>{},4000)'],{stdio:['ignore','inherit','inherit']}).unref();
        const records=[{type:'response',id:r.id,command:'prompt',success:true,data:{disposition:'started'}}];
        if(${settled}) records.push({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'OK'}]}},{type:'agent_settled'});
        process.stdout.write(records.map(JSON.stringify).join('\\n')+'\\n',()=>{
          if(!${settled} && !${Boolean(deadline)}) process.exit(0);
        });
        if(${Boolean(deadline)}) setInterval(()=>{},10000);
      });`,
      { childSlots: 1, ...(deadline ? { timeoutMs: 200 } : {}) },
    );
    try {
      const started = Date.now();
      const first = await fixture.host.run();
      expect(Date.now() - started, "cleanup must not wait for inherited pipes").toBeLessThan(3000);
      expect(first.details.outcome.kind).toBe(kind);
      expect(first.details.outcome.error?.code).toBe(code);
      expect(first.details.outcome.result).toBe(settled ? "OK" : undefined);
      if (settled && inheritedPipes) {
        const second = await fixture.host.run();
        expect(second.details.error?.code).not.toBe("capacity_exceeded");
      }
    } finally {
      await fixture.close();
    }
  });
}

test("deadline survives forced shutdown and the owned child is reaped", {
  timeout: 8000,
}, async () => {
  const fixture = await scriptedHost(
    `require('node:fs').writeFileSync('child.pid',String(process.pid)); process.stdin.on('data', d => { const r=JSON.parse(d.toString()); process.stdout.write(JSON.stringify({type:'response',id:r.id,command:r.type,success:true,data:r.type==='prompt'?{disposition:'started'}:{}})+'\\n'); if(r.type==='prompt') setInterval(()=>{},10000); });`,
    { timeoutMs: 200 },
  );
  try {
    const result = await fixture.host.run();
    expect(result.details.outcome.kind).toBe("uncertain");
    expect(result.details.outcome.error?.code).toBe("deadline_exceeded");
    const pid = Number(await readFile(path.join(fixture.directory, "child.pid"), "utf8"));
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
  } finally {
    await fixture.close();
  }
});

test("many short JSONL records are parsed without an aggregate record limit", {
  timeout: 10000,
}, async () => {
  const fixture = await scriptedHost(
    `process.stdin.on('data', d => { const r=JSON.parse(d.toString()); if (r.type==='get_state') process.stdout.write(JSON.stringify({type:'response',id:r.id,command:r.type,success:true,data:{}})+'\\n'); else { const records=[{type:'response',id:r.id,command:'prompt',success:true,data:{disposition:'started'}},...Array.from({length:50000},()=>({type:'agent_end'})),{type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'OK'}]}},{type:'agent_settled'}]; process.stdout.write(records.map(x=>JSON.stringify(x)).join('\\n')+'\\n'); } });`,
  );
  try {
    const result = await fixture.host.run();
    expect(result.details.outcome.kind).toBe("observed");
    expect(result.details.outcome.result).toBe("OK");
    expect(fixture.host.events.filter(({ name }) => name.endsWith(":update")).length <= 65).toBe(
      true,
    );
  } finally {
    await fixture.close();
  }
});

test("real Pi CLI startup failure reports one observed terminal", { timeout: 10000 }, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "rpc-startup-"));
  try {
    const host = harness({ cwd: path.join(directory, "missing"), cliPath: realCli });
    const result = await host.run();
    expect(result.details.status).toBe("failed");
    expect(result.details.outcome.kind).toBe("observed");
    expect(result.details.outcome.error.code).toBe("startup_failed");
    expect(host.events.filter(({ name }) => name.endsWith(":terminal"))).toHaveLength(1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

for (const method of ["confirm", "select", "input", "editor"]) {
  test(`real Pi unattended ${method} is cancelled without hanging`, {
    timeout: 15000,
  }, async () => {
    const fixture = await project();
    try {
      const extension = path.join(fixture.directory, "ui.mjs");
      await writeFile(
        extension,
        `export default function(pi) { pi.registerCommand('ask', { description: 'Ask', handler: async (_args, ctx) => { await ctx.ui.${method}('Approve?', ${method === "select" ? "['yes','no']" : "'Never approve unattended'"}); } }); }`,
      );
      const host = harness({
        cwd: fixture.directory,
        env: { ...process.env, PI_CODING_AGENT_DIR: fixture.agentDir },
        args: ["--extension", extension, ...args],
      });
      const result = await host.run({ profile: "coding", prompt: "/ask" });
      expect(result.details.status).toBe("failed");
      expect(result.details.outcome.error.code).toBe("ui_blocked");
      expect(host.events.filter(({ name }) => name.endsWith(":terminal"))).toHaveLength(1);
    } finally {
      await fixture.close();
    }
  });
}

test("deadline after prompt dispatch is uncertain and child is reaped", {
  timeout: 10000,
}, async () => {
  const fixture = await scriptedHost(
    `process.stdin.on('data', d => { const r=JSON.parse(d.toString());process.stdout.write(JSON.stringify({type:'response',id:r.id,command:r.type,success:true,data:r.type==='prompt'?{disposition:'started'}:{}})+'\\n'); });`,
    { timeoutMs: 200 },
  );
  try {
    const result = await fixture.host.run();
    expect(result.details.outcome.kind).toBe("uncertain");
    expect(result.details.outcome.error.code).toBe("deadline_exceeded");
  } finally {
    await fixture.close();
  }
});

for (const fault of ["crash", "malformed", "truncated", "stdout_loss", "pending", "stdin_loss"]) {
  test(`real Pi RPC process: ${fault} cannot succeed`, {
    timeout: 15000,
  }, async () => {
    const fixture = await project();
    try {
      const wrapper = path.join(fixture.directory, "fault.cjs");
      await writeFile(
        wrapper,
        `
        const {spawn} = require('node:child_process');
        const child = spawn(process.execPath, [${JSON.stringify(realCli)}, ...process.argv.slice(2)], {env: process.env, cwd: process.cwd(), stdio:['pipe','pipe','pipe']});
        process.stdin.pipe(child.stdin);
        if (${JSON.stringify(fault)} === 'pending') process.stdin.on('data', data => {
          if (JSON.parse(data.toString()).type === 'get_state') child.kill('SIGKILL');
        });
        child.stderr.pipe(process.stderr);
        child.on('close', code => process.exit(code ?? 1));
        process.on('SIGTERM', () => child.kill('SIGTERM'));
        let buffer = '';
        child.stdout.on('data', chunk => {
          buffer += chunk.toString('utf8');
          let index;
          while ((index = buffer.indexOf('\\n')) >= 0) {
            const line = buffer.slice(0, index + 1);
            buffer = buffer.slice(index + 1);
            process.stdout.write(line);
            const record = JSON.parse(line);
            if (${JSON.stringify(fault)} === 'stdin_loss' && record.type === 'response' && record.command === 'get_state') {
              process.stdin.destroy();
              child.kill('SIGKILL');
            }
            if (record.type === 'response' && record.command === 'prompt' && record.success) {
              if (${JSON.stringify(fault)} === 'malformed') process.stdout.write('{bad\\n');
              if (${JSON.stringify(fault)} === 'truncated') process.stdout.write('{');
              if (${JSON.stringify(fault)} === 'stdout_loss') process.stdout.end();
              child.kill('SIGKILL');
            }
          }
        });
      `,
      );
      const host = harness({
        cwd: fixture.directory,
        cliPath: wrapper,
        env: { ...process.env, PI_CODING_AGENT_DIR: fixture.agentDir },
        args,
      });
      const result = await host.run();
      expect(result.details.outcome.kind).toBe(fault === "pending" ? "observed" : "uncertain");
      expect(result.details.outcome.error.code).toBe("transport_lost");
      expect(host.events.filter(({ name }) => name.endsWith(":terminal"))).toHaveLength(1);
    } finally {
      await fixture.close();
    }
  });
}

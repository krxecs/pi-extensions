import { readFileSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Value } from "typebox/value";
import { expect, test } from "vitest";
import {
  createSubagentsExtension,
  JOURNAL_QUOTA_DEFAULT_BYTES,
  VERIFIED_REFERENCE_CHANNELS,
} from "../dist/index.mjs";
import {
  CORE_EVIDENCE_SUITES,
  evaluateVitestResults,
  writeReleaseOutputs,
} from "../scripts/release-gate.mjs";
import {
  MAX_RESULT_TIMEOUT_SECONDS,
  methodParams,
  parseToolResult,
  parseToolSpawn,
  parseToolSteer,
  validateJSON,
  workflowCommandParams,
  workflowParams,
} from "../src/contract.ts";
import {
  BUILTIN_TOOL_NAMES,
  DEFINITION_MAX_BYTES,
  MAX_INPUT_BYTES,
  MAX_PLAN_STEPS,
  validateDefinition,
  validateSchemaSubset,
} from "../src/definitions.ts";
import {
  DEFAULT_DIRECT_RECORD_TTL_MS,
  JSON_BUDGET_BYTES,
  MAX_TEXT_LENGTH,
  MAX_TIMEOUT_MS,
} from "../src/service.ts";
import { RUN_ERROR_CODES } from "../src/transport.ts";
import { RESULT_LIMIT_DEFAULT_BYTES, STEP_DEADLINE_DEFAULT_MS } from "../src/workflow.ts";
import { removeDirectory } from "./cleanup.mjs";
import { differentialFixture as reference } from "./differential.mjs";
import { savedDefinition, writeSavedDefinition } from "./saved-definitions.mjs";

const fixtureDir = path.dirname(fileURLToPath(import.meta.url));
const v1 = JSON.parse(readFileSync(path.join(fixtureDir, "fixtures", "v1-contract.json"), "utf8"));

function createBusHost(config = {}) {
  const hooks = new Map();
  const tools = new Map();
  const commands = new Map();
  const listeners = new Map();
  const emitted = [];
  const events = {
    on(name, handler) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      const callbacks = listeners.get(name);
      callbacks.add(handler);
      return () => callbacks.delete(handler);
    },
    emit(name, value) {
      emitted.push({ name, value });
      return Promise.all([...(listeners.get(name) ?? [])].map((handler) => handler(value)));
    },
  };
  const ctx = {
    cwd: process.cwd(),
    isProjectTrusted: () => true,
    sessionManager: {
      getSessionId: () => "fixture-session-1",
      getEntries: () => [],
      appendCustomEntry: () => "1",
    },
  };
  createSubagentsExtension({
    profiles: { coding: { cwd: process.cwd() } },
    ...config,
  })({
    on: (name, handler) => hooks.set(name, handler),
    registerTool: (tool) => tools.set(tool.name, tool),
    registerCommand: (name, command) => commands.set(name, command),
    events,
  });
  return {
    ctx,
    tools,
    commands,
    emitted,
    start: () => hooks.get("session_start")?.({}, ctx),
    shutdown: () => hooks.get("session_shutdown")?.({}, ctx),
    request: (payload) => events.emit("multiagent:v1:request", payload),
    replies: () =>
      emitted.filter(({ name }) => name === "multiagent:v1:reply").map(({ value }) => value),
  };
}

test("machine-readable v1 snapshot matches runtime constants, error codes, and reference parity", () => {
  expect(v1.errorCodes).toEqual([...RUN_ERROR_CODES]);
  expect(v1.builtinTools.available).toEqual([...BUILTIN_TOOL_NAMES]);
  expect(v1.numericDefaults.maxSteps.default).toBe(MAX_PLAN_STEPS);
  expect(v1.numericDefaults.stepDeadlineMs.default).toBe(STEP_DEADLINE_DEFAULT_MS);
  expect(v1.numericDefaults.timeoutMs.max).toBe(MAX_TIMEOUT_MS);
  expect(v1.numericDefaults.resultLimitBytes.default).toBe(RESULT_LIMIT_DEFAULT_BYTES);
  expect(v1.numericDefaults.journalQuotaBytes.default).toBe(JOURNAL_QUOTA_DEFAULT_BYTES);
  expect(v1.numericDefaults.directRecordTtlMs.default).toBe(DEFAULT_DIRECT_RECORD_TTL_MS);

  // Verify all 12 numericDefaults entries against host config validation bounds.
  const profiles = { coding: { cwd: process.cwd() } };
  for (const [key, spec] of Object.entries(v1.numericDefaults)) {
    const companion = key === "maxSteps" ? { parallelSteps: 1 } : {};
    const max = spec.max === "maxSteps" ? v1.numericDefaults.maxSteps.default : spec.max;
    expect(() =>
      createSubagentsExtension({ profiles, ...companion, [key]: spec.default }),
    ).not.toThrow();
    expect(() =>
      createSubagentsExtension({ profiles, ...companion, [key]: spec.min }),
    ).not.toThrow();
    expect(() =>
      createSubagentsExtension({ profiles, ...companion, [key]: spec.min - 1 }),
    ).toThrow();
    if (max !== null) {
      expect(() => createSubagentsExtension({ profiles, ...companion, [key]: max })).not.toThrow();
      expect(() => createSubagentsExtension({ profiles, ...companion, [key]: max + 1 })).toThrow();
    }
  }

  expect(v1.fixedLimits.maxTextLength).toBe(MAX_TEXT_LENGTH);
  expect(v1.fixedLimits.jsonBudgetBytes).toBe(JSON_BUDGET_BYTES);
  expect(v1.fixedLimits.definitionMaxBytes).toBe(DEFINITION_MAX_BYTES);
  expect(v1.fixedLimits.maxInputBytes).toBe(MAX_INPUT_BYTES);
  expect(v1.fixedLimits.referenceWaitMaxSeconds).toBe(MAX_RESULT_TIMEOUT_SECONDS);
  expect(v1.fixedLimits.waitMaxIds).toBe(methodParams.wait.properties.ids.maxItems);
  expect(v1.fixedLimits.waitMaxMs).toBe(methodParams.wait.properties.timeoutMs.maximum);
  expect(v1.fixedLimits.resultsMaxLimit).toBe(
    workflowParams.anyOf[2].properties.params.properties.limit.maximum,
  );
  expect(v1.fixedLimits.descriptionMaxLength).toBe(
    methodParams.spawn.properties.description.maxLength,
  );
  expect(v1.fixedLimits.idMaxLength).toBe(methodParams.getRecord.properties.id.maxLength);

  // Verify the remaining fixedLimits entries against live depth, schema, and numeric bounds.
  const nestedContainers = (levels) => {
    let value = {};
    for (let i = 1; i < levels; i++) value = { n: value };
    return value;
  };
  expect(() => validateJSON(nestedContainers(v1.fixedLimits.directJsonDepth))).not.toThrow();
  expect(() => validateJSON(nestedContainers(v1.fixedLimits.directJsonDepth + 1))).toThrow();
  expect(() =>
    validateJSON(
      nestedContainers(v1.fixedLimits.workflowJsonDepth),
      v1.fixedLimits.workflowJsonDepth,
    ),
  ).not.toThrow();
  expect(() =>
    validateJSON(
      nestedContainers(v1.fixedLimits.workflowJsonDepth + 1),
      v1.fixedLimits.workflowJsonDepth,
    ),
  ).toThrow();
  const nestedSchema = (depth) => {
    let schema = { type: "string" };
    for (let i = 0; i < depth; i++) schema = { type: "array", items: schema };
    return schema;
  };
  expect(() =>
    validateSchemaSubset(nestedSchema(v1.fixedLimits.schemaMaxDepth), "schema"),
  ).not.toThrow();
  expect(() =>
    validateSchemaSubset(nestedSchema(v1.fixedLimits.schemaMaxDepth + 1), "schema"),
  ).toThrow();
  expect(v1.fixedLimits.directResultBytes).toBe(65536);
  expect(v1.fixedLimits.maxTransportUpdates).toBe(64);
  expect(v1.fixedLimits.progressMaxLength).toBe(2048);
  expect(v1.fixedLimits.plannerSlots).toBe(2);
  expect(Object.keys(v1.fixedLimits).sort()).toEqual(
    [
      "definitionMaxBytes",
      "descriptionMaxLength",
      "directJsonDepth",
      "directResultBytes",
      "idMaxLength",
      "jsonBudgetBytes",
      "maxInputBytes",
      "maxTextLength",
      "maxTransportUpdates",
      "plannerSlots",
      "progressMaxLength",
      "referenceWaitMaxSeconds",
      "resultsMaxLimit",
      "schemaMaxDepth",
      "waitMaxIds",
      "waitMaxMs",
      "workflowJsonDepth",
    ].sort(),
  );

  expect(v1.referenceParity.verifiedChannels).toEqual([...VERIFIED_REFERENCE_CHANNELS]);
  expect(v1.referenceParity.absentChannels).toEqual(
    reference.notEmitted.map((entry) => entry.channel),
  );
  expect(Object.keys(methodParams)).toEqual(v1.parentEventBus.methods);
});

test("supported JSON-schema subset fixture accepts every documented construct and rejects unsupported ones", () => {
  for (const type of v1.jsonSchemaSubset.types) {
    expect(() => validateSchemaSubset({ type }, `type ${type}`)).not.toThrow();
  }
  for (const keyword of v1.jsonSchemaSubset.keywords) {
    const sample = {
      type: { type: "string" },
      properties: { type: "object", properties: { a: { type: "string" } } },
      required: { type: "object", required: ["a"] },
      additionalProperties: { type: "object", additionalProperties: false },
      items: { type: "array", items: { type: "string" } },
      enum: { type: "string", enum: ["a", "b"] },
      minimum: { type: "number", minimum: 0 },
      maximum: { type: "number", maximum: 10 },
      minLength: { type: "string", minLength: 1 },
      maxLength: { type: "string", maxLength: 10 },
      minItems: { type: "array", minItems: 0 },
      maxItems: { type: "array", maxItems: 5 },
    }[keyword];
    expect(() => validateSchemaSubset(sample, `keyword ${keyword}`)).not.toThrow();
  }
  for (const entry of v1.jsonSchemaSubset.positive) {
    expect(() => validateSchemaSubset(entry.schema, entry.name)).not.toThrow();
  }
  for (const entry of v1.jsonSchemaSubset.negative) {
    let thrown;
    try {
      validateSchemaSubset(entry.schema, entry.name);
    } catch (error) {
      thrown = error;
    }
    expect(thrown, entry.name).toBeDefined();
    expect(thrown.code, entry.name).toBe(entry.code);
  }
});

test("direct tool positive and negative v1 fixtures match live tool validation", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "v1-direct-"));
  const cliPath = path.join(dir, "child.cjs");
  await writeFile(
    cliPath,
    `
    const { createInterface } = require('node:readline');
    const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
    createInterface({ input: process.stdin }).on('line', (line) => {
      const req = JSON.parse(line);
      send({
        type: 'response',
        id: req.id,
        command: req.type,
        success: true,
        data: req.type === 'prompt' ? { disposition: 'started' } : {},
      });
      if (req.type !== 'prompt') return;
      send({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'OK' }] } });
      send({ type: 'agent_settled' });
    });
  `,
  );
  const h = createBusHost({ profiles: { coding: { cwd: dir, cliPath } } });
  await h.start();
  try {
    for (const [toolName, cases] of Object.entries(v1.directTools)) {
      const tool = h.tools.get(toolName);
      expect(tool, toolName).toBeDefined();
      for (const valid of cases.positive) {
        expect(Value.Check(tool.parameters, valid), `${toolName} positive`).toBe(true);
        if (toolName === "subagent") {
          expect(parseToolSpawn(valid).profile).toBe("coding");
          const res = await tool.execute("call", valid, undefined, undefined, h.ctx);
          expect(res.isError, `${toolName} positive runtime`).toBeUndefined();
          const status = res.details.status ?? res.details.record?.status;
          expect(["starting", "completed"]).toContain(status);
          const id = res.details.id ?? res.details.record?.id;
          if (id && res.details.record) {
            await h.tools
              .get("get_subagent_result")
              .execute("wait", { id, timeoutMs: 5000 }, undefined, undefined, h.ctx);
          }
        } else if (toolName === "get_subagent_result") {
          expect(parseToolResult(valid).id).toBe("run-1");
          const res = await tool.execute("call", valid, undefined, undefined, h.ctx);
          expect(res.details.error.code).toBe("unknown_run");
        } else if (toolName === "steer_subagent") {
          expect(parseToolSteer(valid).id).toBe("run-1");
          const res = await tool.execute("call", valid, undefined, undefined, h.ctx);
          expect(res.details.error.code).toBe("unknown_run");
        } else {
          const res = await tool.execute("call", valid, undefined, undefined, h.ctx);
          expect(res.details.error.code).toBe("unknown_run");
        }
      }
      for (const invalidCase of cases.negative) {
        const res = await tool.execute("call", invalidCase.input, undefined, undefined, h.ctx);
        expect(res.isError, `${toolName} negative ${JSON.stringify(invalidCase.input)}`).toBe(true);
        expect(res.details.error.code).toBe(invalidCase.code);
      }
    }
  } finally {
    await h.shutdown();
    await removeDirectory(dir);
  }
});

test("parent event bus positive and negative v1 fixtures produce exact replies", async () => {
  const h = createBusHost();
  await h.start();
  try {
    for (const positive of v1.parentEventBus.positive) {
      await h.request(positive.request);
      expect(h.replies().at(-1)).toEqual({
        version: 1,
        requestId: positive.request.requestId,
        method: positive.request.method,
        ok: true,
        result: positive.replyResult,
      });
    }
    for (const negative of v1.parentEventBus.negative) {
      await h.request(negative.request);
      expect(h.replies().at(-1)).toEqual({
        version: 1,
        requestId: negative.request.requestId,
        method: negative.echoMethod,
        ok: false,
        error: { code: negative.code, message: expect.any(String) },
      });
    }
  } finally {
    await h.shutdown();
  }
});

test("workflow tool/command positive and negative v1 fixtures enforce schema and recovery separation", async () => {
  const h = createBusHost();
  await h.start();
  try {
    const workflowTool = h.tools.get("workflow");
    expect(workflowTool).toBeDefined();
    expect(h.commands.get("workflow")).toBeDefined();
    expect(h.commands.get("ultracode")).toBeDefined();

    for (const envelope of v1.workflowSurface.positiveToolEnvelopes) {
      expect(Value.Check(workflowParams, envelope), envelope.action).toBe(true);
      expect(Value.Check(workflowCommandParams, envelope), envelope.action).toBe(true);
      const res = await workflowTool.execute("call", envelope, undefined, undefined, h.ctx);
      if (envelope.action === "launch") {
        if (envelope.params.source.kind === "oneOff") {
          expect(res.details.error.code).toBe("unsupported_capability");
        } else {
          expect(res.details.error.message).toBe("Unknown workflow definition");
        }
      } else {
        expect(res.details.error.code).toBe("unknown_run");
      }
    }
    for (const envelope of v1.workflowSurface.positiveCommandOnlyEnvelopes) {
      expect(Value.Check(workflowParams, envelope), "tool blocks recover").toBe(false);
      expect(Value.Check(workflowCommandParams, envelope), "command allows recover").toBe(true);
      let notified;
      await h.commands.get("workflow").handler(JSON.stringify(envelope), {
        ...h.ctx,
        ui: {
          notify: (message) => {
            notified = JSON.parse(message);
          },
        },
      });
      expect(notified.action).toBe("recover");
      expect(notified.error.code).toBe("unknown_run");
    }
    for (const negative of v1.workflowSurface.negativeToolEnvelopes) {
      expect(Value.Check(workflowParams, negative.envelope), negative.name).toBe(false);
      const res = await workflowTool.execute(
        "call",
        negative.envelope,
        undefined,
        undefined,
        h.ctx,
      );
      expect(res.isError, negative.name).toBe(true);
      expect(res.details.error.code, negative.name).toBe(negative.code);
    }
    for (const badDef of v1.workflowSurface.negativeDefinitions) {
      let thrown;
      try {
        validateDefinition(
          badDef.definition,
          badDef.definition.name,
          badDef.definition.scope,
          { coding: { cwd: process.cwd() } },
          MAX_PLAN_STEPS,
        );
      } catch (error) {
        thrown = error;
      }
      expect(thrown, badDef.name).toBeDefined();
      expect(thrown.code, badDef.name).toBe(badDef.code);
    }
  } finally {
    await h.shutdown();
  }
});

test("output contract schemas in v1-contract.json validate live records, run events, and workflow replies", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "v1-output-contracts-"));
  const cliPath = path.join(dir, "child.cjs");
  await writeFile(
    cliPath,
    `
    const { createInterface } = require('node:readline');
    const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
    createInterface({ input: process.stdin }).on('line', (line) => {
      const req = JSON.parse(line);
      send({
        type: 'response',
        id: req.id,
        command: req.type,
        success: true,
        data: req.type === 'prompt' ? { disposition: 'started' } : {},
      });
      if (req.type !== 'prompt') return;
      send({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '"DONE"' }] } });
      send({ type: 'agent_settled' });
    });
  `,
  );
  const h = createBusHost({ profiles: { coding: { cwd: dir, cliPath } } });
  h.ctx.cwd = dir;
  await h.start();
  const out = v1.outputContracts;
  try {
    await h.request({
      version: 1,
      requestId: "req-cap",
      method: "capabilities",
      params: {},
    });
    const capReply = h.replies().at(-1);
    expect(Value.Check(out.parentEventBusResults.replySuccess, capReply)).toBe(true);
    expect(Value.Check(out.parentEventBusResults.capabilities, capReply.result)).toBe(true);

    await h.request({
      version: 1,
      requestId: "req-spawn",
      method: "spawn",
      params: { profile: "coding", prompt: "do work" },
    });
    const spawnReply = h.replies().at(-1);
    expect(Value.Check(out.parentEventBusResults.replySuccess, spawnReply)).toBe(true);
    expect(Value.Check(out.parentEventBusResults.spawn, spawnReply.result)).toBe(true);
    expect(Value.Check(out.childRecord, spawnReply.result.record)).toBe(true);

    await h.request({
      version: 1,
      requestId: "req-wait",
      method: "wait",
      params: { ids: [spawnReply.result.id], timeoutMs: 5000 },
    });
    const waitReply = h.replies().at(-1);
    expect(Value.Check(out.parentEventBusResults.wait, waitReply.result)).toBe(true);
    expect(Value.Check(out.childRecord, waitReply.result.records[0])).toBe(true);
    expect(waitReply.result.records[0].outcome.kind).toBe("observed");

    const updates = h.emitted
      .filter(({ name }) => name === "multiagent:v1:run:update")
      .map(({ value }) => value);
    const terminals = h.emitted
      .filter(({ name }) => name === "multiagent:v1:run:terminal")
      .map(({ value }) => value);
    expect(updates.length).toBeGreaterThan(0);
    expect(terminals).toHaveLength(1);
    for (const event of updates) {
      expect(Value.Check(out.nativeRunEvents.runUpdate, event)).toBe(true);
    }
    expect(Value.Check(out.nativeRunEvents.runTerminal, terminals[0])).toBe(true);

    await h.request({
      version: 1,
      requestId: "req-resume",
      method: "resume",
      params: { id: spawnReply.result.id, prompt: "more" },
    });
    expect(Value.Check(out.parentEventBusResults.resume, h.replies().at(-1).result)).toBe(true);

    await h.request({
      version: 1,
      requestId: "req-list",
      method: "listAgents",
      params: {},
    });
    expect(Value.Check(out.parentEventBusResults.listAgents, h.replies().at(-1).result)).toBe(true);

    await writeSavedDefinition(
      dir,
      savedDefinition({
        name: "check",
        prompt: "say DONE",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
      }),
    );
    const workflowTool = h.tools.get("workflow");
    const launchRes = await workflowTool.execute(
      "wf-launch",
      {
        version: 1,
        action: "launch",
        params: { scope: "project", source: { kind: "saved", name: "check", inputs: {} } },
      },
      undefined,
      undefined,
      h.ctx,
    );
    expect(Value.Check(out.workflowResults.envelopeSuccess, launchRes.details)).toBe(true);
    expect(Value.Check(out.workflowResults.launch, launchRes.details.result)).toBe(true);

    const runId = launchRes.details.result.id;
    let statusRes;
    for (let attempt = 0; attempt < 200; attempt++) {
      statusRes = await workflowTool.execute(
        "wf-status",
        { version: 1, action: "status", params: { id: runId } },
        undefined,
        undefined,
        h.ctx,
      );
      if (statusRes.details.result.state === "completed") break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(Value.Check(out.workflowResults.envelopeSuccess, statusRes.details)).toBe(true);
    expect(Value.Check(out.workflowResults.status, statusRes.details.result)).toBe(true);
    expect(statusRes.details.result.steps[0].provenance.kind).toBe("observed");

    const resultsRes = await workflowTool.execute(
      "wf-results",
      { version: 1, action: "results", params: { id: runId } },
      undefined,
      undefined,
      h.ctx,
    );
    expect(Value.Check(out.workflowResults.envelopeSuccess, resultsRes.details)).toBe(true);
    expect(Value.Check(out.workflowResults.results, resultsRes.details.result)).toBe(true);
    expect(resultsRes.details.result.items[0].provenance).toBe("observed");

    const errRes = await workflowTool.execute(
      "wf-err",
      { version: 1, action: "status", params: { id: "00000000-0000-4000-8000-000000000099" } },
      undefined,
      undefined,
      h.ctx,
    );
    expect(Value.Check(out.workflowResults.envelopeError, errRes.details)).toBe(true);
    expect(Value.Check(out.error, errRes.details.error)).toBe(true);

    // Negative output contract checks: extra keys, null optional fabrication, and leaked status results fail.
    expect(Value.Check(out.childRecord, { ...waitReply.result.records[0], extra: true })).toBe(
      false,
    );
    expect(Value.Check(out.nativeRunEvents.runTerminal, { ...terminals[0], progress: null })).toBe(
      false,
    );
    expect(
      Value.Check(out.workflowResults.status, {
        ...statusRes.details.result,
        steps: [{ ...statusRes.details.result.steps[0], result: "leaked" }],
      }),
    ).toBe(false);
    expect(Value.Check(out.error, { code: "unknown_code", message: "bad" })).toBe(false);
  } finally {
    await h.shutdown();
    await removeDirectory(dir);
  }
});

test("release gate blocks on any skipped, failed, or missing core proof", () => {
  const packageRoot = path.resolve(fixtureDir, "..");
  const allPassing = {
    success: true,
    numPendingTests: 0,
    numTodoTests: 0,
    testResults: CORE_EVIDENCE_SUITES.map(([file, _description, requiredProofs]) => ({
      name: path.join(packageRoot, file),
      status: "passed",
      assertionResults: requiredProofs.map((title) => ({
        title,
        fullName: title,
        status: "passed",
      })),
    })),
  };
  expect(evaluateVitestResults(allPassing, 0, packageRoot).releaseAllowed).toBe(true);

  const withMissingProof = structuredClone(allPassing);
  withMissingProof.testResults[0].assertionResults.pop();
  const missingProofEval = evaluateVitestResults(withMissingProof, 0, packageRoot);
  expect(missingProofEval.releaseAllowed).toBe(false);
  expect(missingProofEval.skippedOrFailed.some((entry) => entry.status === "missing_proof")).toBe(
    true,
  );

  const withSkipped = structuredClone(allPassing);
  withSkipped.testResults[0].assertionResults.push({ fullName: "skipped core", status: "skipped" });
  const skippedEval = evaluateVitestResults(withSkipped, 0, packageRoot);
  expect(skippedEval.releaseAllowed).toBe(false);
  expect(skippedEval.totals.skippedTests).toBe(1);

  const withMissing = structuredClone(allPassing);
  withMissing.testResults.pop();
  const missingEval = evaluateVitestResults(withMissing, 0, packageRoot);
  expect(missingEval.releaseAllowed).toBe(false);
  expect(missingEval.skippedOrFailed.some((entry) => entry.status === "missing")).toBe(true);

  const withEmpty = structuredClone(allPassing);
  withEmpty.testResults[0].assertionResults = [];
  const emptyEval = evaluateVitestResults(withEmpty, 0, packageRoot);
  expect(emptyEval.releaseAllowed).toBe(false);
  expect(emptyEval.totals.failedTests).toBe(1);
  expect(emptyEval.skippedOrFailed.some((entry) => entry.status === "empty")).toBe(true);

  const abortedEval = evaluateVitestResults(
    {
      success: false,
      numPendingTests: 0,
      numTodoTests: 0,
      testResults: [],
      reportError: "Vitest exited 1 without a readable JSON report",
    },
    1,
    packageRoot,
  );
  expect(abortedEval.releaseAllowed).toBe(false);
  expect(
    abortedEval.skippedOrFailed.some(
      (entry) => entry.file === "vitest" && entry.status === "failed",
    ),
  ).toBe(true);
});

test("release gate writes blocked reports before checking checked-in release doc", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "gate-blocked-"));
  const outMd = path.join(dir, "release-report.md");
  const outJson = path.join(dir, "release-report.json");
  const staleDoc = path.join(dir, "docs", "release-report.md");
  try {
    const allowed = await writeReleaseOutputs(
      {
        packageName: "@pixt/subagents",
        packageVersion: "0.0.1",
        generatedAt: "2026-12-15T00:00:00.000Z",
        releaseAllowed: false,
        versions: {
          node: process.version,
          nodeEngine: ">=26.5.0 <27",
          packageManager: "pnpm@11.16.0",
          piCodingAgent: "1.7.0",
          typebox: "1.3.27",
          reference: "25.0.5",
          nodePty: "1.1.0",
          piCodingAgentTest: "0.1.8",
        },
        totals: { totalSuites: 1, passedTests: 0, failedTests: 0, skippedTests: 1 },
        suites: [
          {
            file: "test/object.test.mjs",
            description: "unit proofs",
            passed: 0,
            failed: 0,
            skipped: 1,
          },
        ],
        skippedOrFailed: [
          { file: "test/object.test.mjs", name: "skipped proof", status: "skipped" },
        ],
        omittedOptionalParity: {
          verifiedReferenceChannels: [],
          comparisonCaveats: [],
        },
      },
      { checkDoc: true, outMd, outJson },
      staleDoc,
    );
    expect(allowed).toBe(false);
    expect(await readFile(outMd, "utf8")).toContain("BLOCKED");
    expect(JSON.parse(await readFile(outJson, "utf8")).releaseAllowed).toBe(false);
  } finally {
    await removeDirectory(dir);
  }
});

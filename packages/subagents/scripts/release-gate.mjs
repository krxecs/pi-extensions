import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const packageDir = path.resolve(scriptDir, "..");
const repoRoot = path.resolve(packageDir, "..", "..");
const defaultReportDoc = path.join(packageDir, "docs", "release-report.md");

const CORE_EVIDENCE_SUITES = [
  [
    "test/object.test.mjs",
    "JSON and schema nesting boundary unit proofs",
    [
      "JSON object nesting accepts the limit and rejects the next level",
      "schema nesting accepts the limit and rejects the next level",
    ],
  ],
  [
    "test/v1-contract-fixtures.test.mjs",
    "Machine-readable v1 snapshot and positive/negative fixtures",
    [
      "machine-readable v1 snapshot matches runtime constants, error codes, and reference parity",
      "supported JSON-schema subset fixture accepts every documented construct and rejects unsupported ones",
      "direct tool positive and negative v1 fixtures match live tool validation",
      "parent event bus positive and negative v1 fixtures produce exact replies",
      "workflow tool/command positive and negative v1 fixtures enforce schema and recovery separation",
      "output contract schemas in v1-contract.json validate live records, run events, and workflow replies",
      "release gate blocks on any skipped, failed, or missing core proof",
    ],
  ],
  [
    "test/direct-contract.test.mjs",
    "Direct v1 event bus, typed facade, tool shapes, and channel absence",
    [
      "event requests require live parent context and stop after unload",
      "malformed envelopes and parameters produce correlated errors without work",
      "a successful run exposes exact public records and bounded ordered tagged updates",
      "reference compatibility fixture stays pinned and all unverified channels remain absent",
    ],
  ],
  [
    "test/reference-differential.test.mjs",
    "Pinned @gotgenes/pi-subagents 25.0.5 differential traces and schemas",
    [
      "pinned reference spawn tool schema matches the checked-in argument inventory",
      "pinned reference observer produces the checked-in differential traces",
    ],
  ],
  [
    "test/rpc-baseline.test.mjs",
    "Real Pi 1.7.0 RPC startup, correlation, and settlement baseline",
    [
      "pinned Pi 1.7.0 RPC child settles after a correlated prompt in a temporary project",
      "an accepted RPC prompt that fails at the provider is not reported as success",
      "a stalled RPC command cannot prevent cancellation",
    ],
  ],
  [
    "test/foreground.test.mjs",
    "Real Pi 1.7.0 foreground supervision, UI refusal/confirm opt-in, and fault injection",
    [
      "real Pi rejects executable, cwd and tool overrides before calling subagent",
      "deadline survives forced shutdown and the owned child is reaped",
      "deadline after prompt dispatch is uncertain and child is reaped",
    ],
  ],
  [
    "test/background.test.mjs",
    "Real Pi 1.7.0 background lifecycle, steer/abort, session restore, and crash recovery",
    [
      "a Pi host crash after workflow dispatch restores uncertainty without retry",
      "a crash during continue dispatch leaves uncertain work that only a human decision can resume",
      "a crash after the observation is produced but before its durable write strands the attempt",
      "a separate Pi host process restores records and isolates a switched session",
      "session file reopen restores an active child as interrupted and refuses unsafe resume",
      "real Pi acknowledges a running steer without equating it with delivery",
      "real Pi abort after prompt acceptance leaves an uncertain stopped record",
    ],
  ],
  [
    "test/saved-workflow.test.mjs",
    "Saved definitions, frozen snapshots, deny-wins tool policy, and pre-dispatch rejection",
    [
      "a saved single-step DAG completes without model planning and stays frozen after a later edit",
      "a project definition wins a name collision with the user definition",
      "invalid launches reject before dispatch with no journal and no child",
      "status shows the effective cwd, profile, and deny-wins tools",
      "run settings resolve below step settings with deny-wins",
    ],
  ],
  [
    "test/planner-workflow.test.mjs",
    "Bounded instruction planner, one-off and saved instructions, and pre-dispatch failures",
    [
      "a one-off launch plans through the configured planner and freezes the plan before dispatch",
      "a planner deadline expiry fails the launch before any dispatch",
      "an untrusted project cannot plan one-off instructions",
      "planner launches beyond the in-flight cap are rejected with a capacity failure",
    ],
  ],
  [
    "test/dependent-steps.test.mjs",
    "Workflow DAG fan-out/join, provenance, shared slots, and capacity expiry",
    [
      "a fan-out/join plan materializes declared results and honors the run cap",
      "only declared result references are materialized into a dependent prompt",
      "an outputSchema violation fails the step with honest evidence and blocks dependents",
      "a shared-slot wait expires as capacity_wait_expired",
      "a failed step cancels running siblings and blocks never-dispatched steps",
      "a workspace deleted mid-run fails the dependent as unauthorized",
    ],
  ],
  [
    "test/continuation.test.mjs",
    "Cross-controller lease fencing, scope isolation, human recovery, and takeover",
    [
      "a stale controller cannot write or dispatch after its lease is fenced",
      "a session without scope authorization cannot read or continue another session's run",
      "human recover attests an uncertain attempt, preserves the original evidence, and continue resumes from the attested output",
      "human recover retry requires an explicit duplicate-effect acknowledgment and queues a new attempt",
      "human recover abandon closes an uncertain attempt and fails the run without redispatch",
      "real controller crashes at intent-before-dispatch, dispatch-before-observation, and observation-before-durable-write recover safely across stale leases and competing controllers",
      "repeated stops of a completed workflow do not accumulate lease files",
      "shutdown requests cancellation even when its stopping journal write fails",
      "continue preserves images across a real crash after an image-bearing session launch",
    ],
  ],
  [
    "test/journal-quota.test.mjs",
    "Durable workflow journal quota, result headroom, and terminal-only pruning",
    [
      "a launch under quota pressure evicts the oldest terminal run only",
      "a launch is rejected when terminal pruning cannot make room",
      "uncertain evidence is never pruned even under quota pressure",
    ],
  ],
  [
    "test/bounds-and-load.test.mjs",
    "Numeric defaults, override bounds, aggregate simultaneous load, and config-shift takeover",
    [
      "every shipped numeric default and override bound accepts min/max and rejects one past",
      "aggregate simultaneous defaults saturate activeRuns, parallelSteps, maxSteps, and childSlots together",
      "tightened configuration between launch and takeover applies on continue",
    ],
  ],
  [
    "test/ultracode.test.mjs",
    "/ultracode command parsing, launches, and planner/runner bounds",
    [
      "/ultracode launches one background workflow from the request text",
      "/ultracode reports planner failures before any dispatch",
      "/ultracode reports post-dispatch runner failure without replay",
      "/ultracode refuses untrusted projects without dispatching",
    ],
  ],
  [
    "test/session-routing.test.mjs",
    "Session-local /ultracode routing, consent checkpoint, image preservation, and no fallback",
    [
      "/ultracode on and off toggle session mode visibly for this session only",
      "a new session starts with routing off even after mode was on in the previous session",
      "an ambiguous prompt asks before either route starts; normal Pi continues the original",
      "a substantive prompt shows the frozen plan and limits and dispatches nothing before approval",
      "declining the plan cancels without a fallback choice or replay",
      "a planner failure reports the error without a fallback choice or coding step",
      "real Pi delivers images in order to the planner and each approved step",
      "session routing accepts exactly 8 images and exactly 4 MiB serialized attachments",
      "pasted clipboard image paths attach to workflows and keep image-only prompts in normal Pi",
    ],
  ],
  [
    "test/ultracode.pi.integration.test.mjs",
    "Real Pi 1.7.0 interactive TUI/PTY routing and command integration",
    [
      "Pi routes /ultracode on and off through its TUI parser without dispatching",
      "Pi TUI launches and settles one explicit request",
      "Pi TUI session routing: ambiguity asks first, consent precedes dispatch, decline cancels without fallback, and /new resets the mode",
      "Pi TUI session routing: a post-dispatch failure reports without a normal-Pi fallback choice or replay",
      "Pi TUI session routing: pre-dispatch planner failure reports without fallback or workflow dispatch",
      "Pi TUI session routing: pasted clipboard images reach the planner and coding steps in order",
    ],
  ],
  [
    "test/file-profiles.test.mjs",
    "File-backed subagent profiles, precedence, trust, diagnostics, RPC prompt append, and workflow identity pinning",
    [
      "custom host without opt-in ignores prompt profiles; installed default discovers them",
      "precedence, trust, ordinary templates, subdirectories, symlink escape, and dynamic reloads",
      "invalid winning opted-in profile blocks name with file+field diagnostic without breaking other profiles",
      "real Pi child receives literal profile body in system prompt, separate task, model, thinking, and tools; slash template unchanged",
      "workflow scopes enforce eligible names for planner and saved DAGs, deny wins over profile defaults, and journal pins identity without body",
      "multi-step workflow blocks edited step 2 profile before dispatch and preserves verified step 1",
      "continuation accepts unchanged profile and refuses edited, deleted, shadowed, and host-shadowed profiles without dispatch",
    ],
  ],
  [
    "test/pack-smoke.test.mjs",
    "Packed @pixt/subagents tarball install, TS/ESM consumer, and real Pi 1.7.0 load",
    [
      "packed @pixt/subagents tarball installs, typechecks, externalizes peers, and loads in real Pi 1.7.0",
    ],
  ],
];

function parseArgs(argv) {
  const options = {
    prepare: false,
    writeDoc: false,
    checkDoc: false,
    outMd: undefined,
    outJson: undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--prepare") options.prepare = true;
    else if (arg === "--write-doc") options.writeDoc = true;
    else if (arg === "--check-doc") options.checkDoc = true;
    else if (arg === "--out-md") options.outMd = argv[++i];
    else if (arg === "--out-json") options.outJson = argv[++i];
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

function runCommand(command, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: "inherit" });
    child.on("error", reject);
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

function parseLockfileVersions(lockfileText, packageNames) {
  const found = new Map();
  for (const name of packageNames) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const matches = [
      ...lockfileText.matchAll(new RegExp(`^  '?${escaped}@([^:'\\n(]+)`, "gm")),
    ].map((match) => match[1]);
    found.set(name, [...new Set(matches)]);
  }
  return found;
}

function assertLockfilePin(lockVersions, packageName, expectedVersion) {
  if (!lockVersions.get(packageName)?.includes(expectedVersion)) {
    throw new Error(`pnpm-lock.yaml does not resolve ${packageName}@${expectedVersion}`);
  }
}

export function evaluateVitestResults(vitestJson, vitestExit = 0, packageRoot = packageDir) {
  const byFile = new Map();
  const skippedOrFailed = [];
  for (const suite of vitestJson.testResults ?? []) {
    const rel = path.relative(packageRoot, suite.name).replaceAll("\\", "/");
    let passed = 0;
    let failed = 0;
    let skipped = 0;
    const passedTitles = new Set();
    for (const assertion of suite.assertionResults ?? []) {
      if (assertion.status === "passed") {
        passed++;
        passedTitles.add(assertion.title ?? assertion.fullName);
      } else if (assertion.status === "failed") {
        failed++;
        skippedOrFailed.push({ file: rel, name: assertion.fullName, status: assertion.status });
      } else {
        skipped++;
        skippedOrFailed.push({ file: rel, name: assertion.fullName, status: assertion.status });
      }
    }
    if (suite.status === "failed" && failed === 0) {
      failed = 1;
      skippedOrFailed.push({ file: rel, name: suite.message || "Suite failed", status: "failed" });
    }
    byFile.set(rel, { passed, failed, skipped, passedTitles });
  }

  const uncategorized = [...byFile.keys()].filter(
    (file) => !CORE_EVIDENCE_SUITES.some(([coreFile]) => coreFile === file),
  );
  for (const file of uncategorized) {
    skippedOrFailed.push({
      file,
      name: "Uncategorized test suite missing from CORE_EVIDENCE_SUITES",
      status: "uncategorized",
    });
  }

  const suites = CORE_EVIDENCE_SUITES.map(([file, description, requiredProofs = []]) => {
    const counts = byFile.get(file) ?? {
      passed: 0,
      failed: 0,
      skipped: 0,
      passedTitles: new Set(),
    };
    const missing = !byFile.has(file);
    const empty = !missing && counts.passed === 0 && counts.failed === 0 && counts.skipped === 0;
    let missingProofs = 0;
    if (missing) {
      skippedOrFailed.push({ file, name: "Missing core proof suite", status: "missing" });
    } else if (empty) {
      skippedOrFailed.push({ file, name: "Core proof suite executed 0 tests", status: "empty" });
    } else {
      for (const proof of requiredProofs) {
        if (!counts.passedTitles.has(proof)) {
          missingProofs++;
          skippedOrFailed.push({
            file,
            name: `Missing required core proof: ${proof}`,
            status: "missing_proof",
          });
        }
      }
    }
    return {
      file,
      description,
      passed: counts.passed,
      failed: (missing || empty ? 1 : counts.failed) + missingProofs,
      skipped: counts.skipped,
    };
  });
  if (vitestJson.reportError) {
    skippedOrFailed.push({ file: "vitest", name: vitestJson.reportError, status: "failed" });
  }

  const passedTests = suites.reduce((sum, s) => sum + s.passed, 0);
  const failedTests = suites.reduce((sum, s) => sum + s.failed, 0);
  const skippedTests = suites.reduce((sum, s) => sum + s.skipped, 0);
  const releaseAllowed =
    vitestExit === 0 &&
    vitestJson.success === true &&
    failedTests === 0 &&
    skippedTests === 0 &&
    suites.every((suite) => suite.passed > 0) &&
    (vitestJson.numPendingTests ?? 0) === 0 &&
    (vitestJson.numTodoTests ?? 0) === 0 &&
    skippedOrFailed.length === 0;

  return {
    releaseAllowed,
    suites,
    skippedOrFailed,
    totals: {
      totalSuites: suites.length,
      passedTests,
      failedTests,
      skippedTests,
    },
  };
}

function formatMarkdownReport(summary, { includeVolatile = false } = {}) {
  const lines = [
    "# Release verification report (`@pixt/subagents`)",
    "",
    `Release status: **${summary.releaseAllowed ? "PASS (release unblocked)" : "BLOCKED"}**`,
    "",
    "## Tested versions and pinned artifacts",
    "",
    `- Package: \`${summary.packageName}@${summary.packageVersion}\``,
    ...(includeVolatile
      ? [
          `- Node.js runtime: \`${summary.versions.node}\` (workspace \`devEngines\`: \`${summary.versions.nodeEngine}\`)`,
        ]
      : [`- Node.js runtime (\`devEngines\`): \`${summary.versions.nodeEngine}\``]),
    `- Package manager: \`${summary.versions.packageManager}\``,
    `- Pi coding agent / SDK / TUI / AI: \`${summary.versions.piCodingAgent}\` (companion Pi packages in lockfile: \`@earendil-works/pi-agent-core\`, \`pi-codemode\`, \`pi-mcp\`, \`pi-schema\`, \`pi-telemetry\` at \`${summary.versions.piCodingAgent}\`)`,
    `- \`typebox\`: \`${summary.versions.typebox}\``,
    `- Reference parity target: \`@gotgenes/pi-subagents@${summary.versions.reference}\``,
    `- Interactive harness deps: \`node-pty@${summary.versions.nodePty}\`, \`pi-coding-agent-test@${summary.versions.piCodingAgentTest}\``,
    ...(includeVolatile ? [`- Generated at (UTC): \`${summary.generatedAt}\``] : []),
    "",
    "## Core proof evidence",
    "",
    `Totals: **${summary.totals.passedTests} passed**, **${summary.totals.failedTests} failed**, **${summary.totals.skippedTests} skipped** across **${summary.totals.totalSuites} core suites**.`,
    "",
    "| Suite | Passed | Failed | Skipped | Coverage |",
    "| --- | ---: | ---: | ---: | --- |",
    ...summary.suites.map(
      (suite) =>
        `| \`${suite.file}\` | ${suite.passed} | ${suite.failed} | ${suite.skipped} | ${suite.description} |`,
    ),
    "",
    "## Skipped and failed tests",
    "",
    ...(summary.skippedOrFailed.length === 0
      ? ["None. Zero skipped or failed core tests."]
      : summary.skippedOrFailed.map(
          (entry) => `- \`${entry.file}\` — \`${entry.name}\`: **${entry.status}**`,
        )),
    "",
    "## Omitted optional parity and documented gaps",
    "",
    `- \`VERIFIED_REFERENCE_CHANNELS\`: \`${JSON.stringify(summary.omittedOptionalParity.verifiedReferenceChannels)}\` (no \`subagents:*\` or \`subagents:child:*\` channels are emitted or claimed; all 16 reference channels remain absent and documented in [README.md](../README.md)).`,
    "- Unsupported direct/step overrides (`model`, `thinking`, `maxTurns`, `timeoutMs` on direct spawn; `inheritContext`, `bypassQueue`, `registerWorkspaceProvider`, `resume`) remain omitted from advertised capabilities and fail with typed `unsupported_capability` or refusal records.",
    "- Differential caveats pinned in `test/fixtures/reference-25.0.5-events.json`:",
    ...summary.omittedOptionalParity.comparisonCaveats.map((caveat) => `  - ${caveat}`),
    "",
  ];
  return lines.join("\n");
}

export async function writeReleaseOutputs(summary, options, reportDocPath = defaultReportDoc) {
  const deterministicDoc = formatMarkdownReport(summary, { includeVolatile: false });
  if (options.outMd) {
    await mkdir(path.dirname(options.outMd), { recursive: true });
    await writeFile(options.outMd, formatMarkdownReport(summary, { includeVolatile: true }));
  }
  if (options.outJson) {
    await mkdir(path.dirname(options.outJson), { recursive: true });
    await writeFile(options.outJson, `${JSON.stringify(summary, null, 2)}\n`);
  }
  if (!summary.releaseAllowed) {
    return false;
  }
  if (options.writeDoc) {
    await mkdir(path.dirname(reportDocPath), { recursive: true });
    await writeFile(reportDocPath, deterministicDoc);
  }
  if (options.checkDoc) {
    const existing = await readFile(reportDocPath, "utf8");
    if (existing !== deterministicDoc) {
      throw new Error(
        `Checked-in ${path.relative(repoRoot, reportDocPath)} is out of sync with live release gate evidence. Re-run with --write-doc.`,
      );
    }
  }
  return true;
}

async function readVitestReport(jsonOut, vitestExit) {
  try {
    return JSON.parse(await readFile(jsonOut, "utf8"));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      success: false,
      numPendingTests: 0,
      numTodoTests: 0,
      testResults: [],
      reportError: `Vitest exited ${vitestExit} without a readable JSON report (${detail})`,
    };
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const workDir = await mkdtemp(path.join(tmpdir(), "pixt-release-gate-"));
  const jsonOut = path.join(workDir, "vitest-report.json");
  try {
    const rootPkg = JSON.parse(await readFile(path.join(repoRoot, "package.json"), "utf8"));
    const subagentsPkg = JSON.parse(await readFile(path.join(packageDir, "package.json"), "utf8"));
    const lockfile = await readFile(path.join(repoRoot, "pnpm-lock.yaml"), "utf8");
    const refFixture = JSON.parse(
      await readFile(
        path.join(packageDir, "test", "fixtures", "reference-25.0.5-events.json"),
        "utf8",
      ),
    );
    const lockVersions = parseLockfileVersions(lockfile, [
      "@earendil-works/pi-coding-agent",
      "@gotgenes/pi-subagents",
      "typebox",
      "node-pty",
      "pi-coding-agent-test",
    ]);
    assertLockfilePin(
      lockVersions,
      "@earendil-works/pi-coding-agent",
      subagentsPkg.devDependencies["@earendil-works/pi-coding-agent"],
    );
    assertLockfilePin(
      lockVersions,
      "@gotgenes/pi-subagents",
      subagentsPkg.devDependencies["@gotgenes/pi-subagents"],
    );

    let preflightFailure;
    if (options.prepare) {
      const prepareExit = await runCommand("pnpm", ["run", "gate:prepare"], repoRoot);
      if (prepareExit !== 0) {
        preflightFailure = `Pre-gate checks (pnpm run gate:prepare) exited ${prepareExit}`;
      }
    }

    let verifiedReferenceChannels = [];
    let vitestExit = 1;
    let vitestJson;
    if (!preflightFailure) {
      try {
        const built = await import(path.join(packageDir, "dist", "index.mjs"));
        verifiedReferenceChannels = [...built.VERIFIED_REFERENCE_CHANNELS];
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        preflightFailure = `Built extension import failed (${detail})`;
      }
    }
    if (preflightFailure) {
      vitestJson = {
        success: false,
        numPendingTests: 0,
        numTodoTests: 0,
        testResults: [],
        reportError: preflightFailure,
      };
    } else {
      vitestExit = await runCommand(
        "pnpm",
        ["exec", "vitest", "run", "--reporter=default", "--reporter=json", "--outputFile", jsonOut],
        packageDir,
      );
      vitestJson = await readVitestReport(jsonOut, vitestExit);
    }

    const evaluation = evaluateVitestResults(vitestJson, vitestExit, packageDir);
    const { releaseAllowed, suites, skippedOrFailed, totals } = evaluation;
    const { passedTests, failedTests, skippedTests } = totals;

    const summary = {
      packageName: subagentsPkg.name,
      packageVersion: subagentsPkg.version,
      generatedAt: new Date().toISOString(),
      releaseAllowed,
      versions: {
        node: process.version,
        nodeEngine: rootPkg.devEngines?.runtime?.version ?? rootPkg.engines?.node ?? "unknown",
        packageManager: rootPkg.packageManager ?? "unknown",
        piCodingAgent: subagentsPkg.devDependencies["@earendil-works/pi-coding-agent"],
        typebox: subagentsPkg.devDependencies.typebox,
        reference: subagentsPkg.devDependencies["@gotgenes/pi-subagents"],
        nodePty: (lockVersions.get("node-pty") ?? []).join(", "),
        piCodingAgentTest: (lockVersions.get("pi-coding-agent-test") ?? []).join(", "),
        lockPiCodingAgent: (lockVersions.get("@earendil-works/pi-coding-agent") ?? []).join(", "),
      },
      totals,
      suites,
      skippedOrFailed,
      omittedOptionalParity: {
        verifiedReferenceChannels,
        comparisonCaveats: refFixture.comparisonCaveats ?? [],
      },
    };

    if (!(await writeReleaseOutputs(summary, options, defaultReportDoc))) {
      console.error(
        `Release gate BLOCKED: ${failedTests} failed, ${skippedTests} skipped core tests. Details: ${JSON.stringify(skippedOrFailed)}`,
      );
      process.exitCode = 1;
      return;
    }
    console.log(
      `Release gate PASSED: ${passedTests} core tests passed across ${suites.length} suites (0 failed, 0 skipped).`,
    );
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

export { CORE_EVIDENCE_SUITES };

if (path.resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  await main();
}

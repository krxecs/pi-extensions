import { existsSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "vitest";
import { createSubagentsExtension } from "../dist/index.mjs";
import { createProviderFixture } from "./provider-fixture.mjs";

const PLAN_STEPS = [
  { id: "only", prompt: "Reply BACKGROUND_OK", profile: "coding", dependsOn: [] },
];
const PLAN_CONTENT = JSON.stringify({ steps: PLAN_STEPS });
const TWO_STEP_PLAN = [
  {
    id: "first",
    prompt: "Reply BACKGROUND_OK TWO_STEP_PLAN",
    profile: "coding",
    dependsOn: [],
    outputSchema: { type: "object" },
  },
  {
    id: "second",
    prompt: "Reply BACKGROUND_OK again",
    profile: "coding",
    dependsOn: ["first"],
    resultRefs: [{ stepId: "first", key: "ok" }],
  },
];
const TWO_STEP_CONTENT = JSON.stringify({ steps: TWO_STEP_PLAN });
const PLANNER_MARK = "Convert the workflow instructions into a plan";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Poll `fn` until it returns a value other than undefined; throw on timeout. */
async function until(fn, { attempts = 400, interval = 25 } = {}) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const value = await fn();
    if (value !== undefined) return value;
    await sleep(interval);
  }
  throw new Error("condition never met");
}

/**
 * Fixture provider: planning children are told apart by the planner prompt; coding
 * children return one configured response.
 */
async function fixture({
  plannerContent = PLAN_CONTENT,
  destroyCoding = false,
  codingDelayMs = 0,
} = {}) {
  return createProviderFixture({
    prefix: "session-routing-",
    isPlannerBody: (body) => body.includes(PLANNER_MARK),
    plannerContent: (body) => (body.includes("TWO_STEP_PLAN") ? TWO_STEP_CONTENT : plannerContent),
    codingContent: (body) => (body.includes("TWO_STEP_PLAN") ? '{"ok":true}' : "BACKGROUND_OK"),
    destroyCoding,
    codingDelayMs,
  });
}

const profileFor = (fixtureDirectory) => ({
  cwd: fixtureDirectory,
  env: { ...process.env, PI_CODING_AGENT_DIR: path.join(fixtureDirectory, "agent") },
  args: ["--provider", "smoke", "--model", "smoke-model"],
});

/**
 * Fake Pi host exposing the registered command, input handler, UI dialogs, and
 * extension-sent user messages as the public seams under test.
 */
function host(
  fixtureDirectory,
  { selectAnswers = [], selectThrows = false, compactingChecks = 0, onSendUserMessage } = {},
) {
  const profiles = {
    coding: profileFor(fixtureDirectory),
    planner: profileFor(fixtureDirectory),
  };
  const tools = new Map();
  const commands = new Map();
  const handlers = new Map();
  const notifications = [];
  const selects = [];
  const statuses = [];
  const userMessages = [];
  const sendOptions = [];
  const answers = [...selectAnswers];
  let deferredSelect = null;
  let idleCalls = 0;
  let sessionId = "parent-1";
  const compacting = () => idleCalls <= compactingChecks;
  createSubagentsExtension({ profiles, plannerProfile: "planner", abortGraceMs: 300 })({
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
    registerCommand(name, command) {
      commands.set(name, command);
    },
    on(name, handler) {
      handlers.set(name, handler);
    },
    events: {
      on() {},
      emit() {},
    },
    sendUserMessage(content, options) {
      // Like real Pi 1.7.0 during compaction: the void API drops the submission
      // silently (reported separately), so nothing is recorded until idle.
      if (compacting()) return;
      userMessages.push(content);
      sendOptions.push(options);
      onSendUserMessage?.(content, options);
    },
  });
  const ui = {
    notify: (message, severity) => notifications.push({ message, severity }),
    select: (title, options) => {
      selects.push({ title, options });
      if (selectThrows) return Promise.reject(new Error("ui exploded"));
      if (deferredSelect) return deferredSelect.promise;
      return Promise.resolve(answers.length > 0 ? answers.shift() : undefined);
    },
    setStatus: (key, value) => statuses.push({ key, value }),
  };
  const context = () => ({
    cwd: profiles.coding.cwd,
    mode: "tui",
    hasUI: true,
    isIdle: () => {
      idleCalls += 1;
      return !compacting();
    },
    hasPendingMessages: () => false,
    isProjectTrusted: () => true,
    sessionManager: { getSessionId: () => sessionId },
    ui,
  });
  return {
    notifications,
    selects,
    statuses,
    userMessages,
    sendOptions,
    /** Hold the next select open until resolveSelect(answer) is called. */
    holdSelect() {
      let resolve;
      const promise = new Promise((r) => {
        resolve = r;
      });
      deferredSelect = { promise, resolve };
    },
    resolveSelect(answer) {
      deferredSelect?.resolve(answer);
      deferredSelect = null;
    },
    async sessionStart(nextSessionId = sessionId) {
      sessionId = nextSessionId;
      await handlers.get("session_start")({}, context());
    },
    async command(name, text) {
      await commands.get(name).handler(text, context());
    },
    async call(name, input) {
      return tools.get(name).execute("call", input, undefined, undefined, context());
    },
    /** Deliver one input event through the registered handler; returns its result. */
    async input(text, event = {}) {
      return handlers.get("input")(
        { type: "input", text, source: "interactive", ...event },
        context(),
      );
    },
    /** Fire agent_start through the registered handler (a run has started). */
    async agentStart() {
      await handlers.get("agent_start")({}, context());
    },
    /** Fire agent_settled through the registered handler (the run ended). */
    async agentSettled() {
      await handlers.get("agent_settled")({}, context());
    },
  };
}

const journalDir = (directory) => path.join(directory, ".pixt", "workflows");

const lastStatus = (h) => h.statuses.at(-1);

test("/ultracode on and off toggle session mode visibly for this session only", {
  timeout: 20_000,
}, async () => {
  const f = await fixture();
  try {
    const h = host(f.directory);
    await h.sessionStart();
    await h.command("ultracode", "on");
    expect(h.notifications.at(-1).message).toContain("session mode is on");
    expect(lastStatus(h)).toEqual({ key: "ultracode", value: "session mode on" });
    await h.command("ultracode", "off");
    expect(h.notifications.at(-1).message).toContain("session mode is off");
    expect(lastStatus(h)).toEqual({ key: "ultracode", value: undefined });
    expect(f.plannerRequests()).toBe(0);
    expect(f.codingRequests()).toBe(0);
    expect(existsSync(journalDir(f.directory))).toBe(false);
  } finally {
    await f.close();
  }
});

test("/ultracode skip sends exactly one request through normal Pi without changing mode", {
  timeout: 20_000,
}, async () => {
  const f = await fixture();
  try {
    const h = host(f.directory);
    await h.sessionStart();
    await h.command("ultracode", "on");
    await h.command("ultracode", "skip fix the small typo in the readme");
    expect(h.userMessages).toEqual(["fix the small typo in the readme"]);
    // Mode unchanged: still on after the skipped request.
    expect(lastStatus(h)).toEqual({ key: "ultracode", value: "session mode on" });
    expect(f.plannerRequests()).toBe(0);
    expect(f.codingRequests()).toBe(0);
    await h.command("ultracode", "skip another small request");
    expect(h.userMessages).toEqual(["fix the small typo in the readme", "another small request"]);
  } finally {
    await f.close();
  }
});

const SUBSTANTIVE = "implement a plugin system for the editor, and then add a workflow integration";

test("a new session starts with routing off even after mode was on in the previous session", {
  timeout: 20_000,
}, async () => {
  const f = await fixture();
  try {
    const h = host(f.directory);
    await h.sessionStart();
    await h.command("ultracode", "on");
    await h.sessionStart();
    expect(lastStatus(h)).toEqual({ key: "ultracode", value: undefined });
    expect(await h.input(SUBSTANTIVE)).toEqual({ action: "continue" });
    expect(f.plannerRequests()).toBe(0);
    expect(f.codingRequests()).toBe(0);
    expect(h.selects).toHaveLength(0);
  } finally {
    await f.close();
  }
});

test("ordinary questions and small edits remain in normal Pi while mode is on", {
  timeout: 20_000,
}, async () => {
  const f = await fixture();
  try {
    const h = host(f.directory);
    await h.sessionStart();
    await h.command("ultracode", "on");
    for (const text of [
      "what does the capacity module do?",
      "how does the journal lease work",
      "explain this function",
      "fix the typo in the readme",
      "fix the typo in the test name",
      "Fix the update button label",
      "Change the build service label",
      "Fix the typo in the README heading 'And Then'",
      "rename the config variable",
      "Please, fix the typo in the header",
      "How do I build the CLI?",
    ]) {
      expect(await h.input(text)).toEqual({ action: "continue" });
    }
    expect(f.plannerRequests()).toBe(0);
    expect(f.codingRequests()).toBe(0);
    expect(h.selects).toHaveLength(0);
  } finally {
    await f.close();
  }
});

const AMBIGUOUS = "look into the loading behavior and sort it out";

test("an ambiguous prompt asks before either route starts; normal Pi continues the original", {
  timeout: 20_000,
}, async () => {
  const f = await fixture();
  try {
    const h = host(f.directory, { selectAnswers: ["Use normal Pi"] });
    await h.sessionStart();
    await h.command("ultracode", "on");
    expect(await h.input(AMBIGUOUS)).toEqual({ action: "continue" });
    expect(h.selects).toEqual([
      expect.objectContaining({ options: ["Use normal Pi", "Run as workflow", "Cancel"] }),
    ]);
    expect(f.plannerRequests()).toBe(0);
    expect(f.codingRequests()).toBe(0);
    expect(h.userMessages).toEqual([]);
  } finally {
    await f.close();
  }
});

test("cancelling an ambiguous prompt starts neither route", { timeout: 20_000 }, async () => {
  const f = await fixture();
  try {
    const h = host(f.directory, { selectAnswers: ["Cancel"] });
    await h.sessionStart();
    await h.command("ultracode", "on");
    expect(await h.input(AMBIGUOUS)).toEqual({ action: "handled" });
    expect(f.plannerRequests()).toBe(0);
    expect(f.codingRequests()).toBe(0);
    expect(h.userMessages).toEqual([]);
  } finally {
    await f.close();
  }
});

test("dismissing the ambiguity choice with Esc starts neither route", {
  timeout: 20_000,
}, async () => {
  const f = await fixture();
  try {
    const h = host(f.directory);
    await h.sessionStart();
    await h.command("ultracode", "on");
    expect(await h.input(AMBIGUOUS)).toEqual({ action: "handled" });
    expect(h.selects).toHaveLength(1);
    expect(f.plannerRequests()).toBe(0);
    expect(f.codingRequests()).toBe(0);
  } finally {
    await f.close();
  }
});

test("a substantive prompt shows the frozen plan and limits and dispatches nothing before approval", {
  timeout: 20_000,
}, async () => {
  const f = await fixture();
  try {
    const h = host(f.directory);
    await h.sessionStart();
    await h.command("ultracode", "on");
    h.holdSelect();
    const pending = h.input(SUBSTANTIVE);
    await until(async () => (h.selects.length === 1 ? true : undefined));
    // Consent is pending: the planner has run, but no coding child and no journal exist yet.
    expect(f.plannerRequests()).toBe(1);
    expect(f.codingRequests()).toBe(0);
    expect(existsSync(journalDir(f.directory))).toBe(false);
    const planNotification = h.notifications.at(-1);
    expect(planNotification.message).toContain("Reply BACKGROUND_OK");
    expect(planNotification.message).toContain("only");
    expect(planNotification.message).toContain("coding");
    expect(planNotification.message).toContain("8");
    expect(h.selects[0].options).toEqual(["Decline workflow", "Approve workflow"]);
    h.resolveSelect("Approve workflow");
    expect(await pending).toEqual({ action: "handled" });
    await until(async () => (f.codingRequests() === 1 ? true : undefined));
    const launch = h.notifications
      .map((n) => n.message)
      .find((m) => m.includes('"action":"launch"'));
    expect(JSON.parse(launch)).toMatchObject({ action: "launch", ok: true });
    const settle = await until(async () => {
      const message = h.notifications
        .map((n) => n.message)
        .find((m) => m.includes('"action":"status"'));
      return message;
    });
    expect(JSON.parse(settle)).toMatchObject({
      action: "status",
      ok: true,
      result: { state: "completed" },
    });
    const journal = JSON.parse(
      await readFile(
        path.join(await realpath(journalDir(f.directory)), `${JSON.parse(launch).result.id}.json`),
        "utf8",
      ),
    );
    expect(journal.plan.steps).toEqual(PLAN_STEPS);
    expect(f.codingRequests()).toBe(1);
    expect(h.userMessages).toEqual([]);
  } finally {
    await f.close();
  }
});

test("declining the plan offers normal Pi or cancellation; normal Pi resubmits the original exactly once", {
  timeout: 20_000,
}, async () => {
  const f = await fixture();
  try {
    const h = host(f.directory, { selectAnswers: ["Decline workflow", "Use normal Pi"] });
    await h.sessionStart();
    await h.command("ultracode", "on");
    expect(await h.input(SUBSTANTIVE)).toEqual({ action: "handled" });
    expect(h.selects).toHaveLength(2);
    expect(h.selects[1].options).toEqual(["Use normal Pi", "Cancel"]);
    expect(h.userMessages).toEqual([SUBSTANTIVE]);
    expect(f.codingRequests()).toBe(0);
    expect(existsSync(journalDir(f.directory))).toBe(false);
  } finally {
    await f.close();
  }
});

test("declining the plan and cancelling sends nothing anywhere", { timeout: 20_000 }, async () => {
  const f = await fixture();
  try {
    const h = host(f.directory, { selectAnswers: ["Decline workflow", "Cancel"] });
    await h.sessionStart();
    await h.command("ultracode", "on");
    expect(await h.input(SUBSTANTIVE)).toEqual({ action: "handled" });
    expect(h.userMessages).toEqual([]);
    expect(f.codingRequests()).toBe(0);
    expect(existsSync(journalDir(f.directory))).toBe(false);
  } finally {
    await f.close();
  }
});

test("choosing workflow for an ambiguous prompt still requires plan approval before dispatch", {
  timeout: 20_000,
}, async () => {
  const f = await fixture();
  try {
    const h = host(f.directory, { selectAnswers: ["Run as workflow", "Approve workflow"] });
    await h.sessionStart();
    await h.command("ultracode", "on");
    expect(await h.input(AMBIGUOUS)).toEqual({ action: "handled" });
    expect(h.selects).toHaveLength(2);
    expect(h.selects[1].options).toEqual(["Decline workflow", "Approve workflow"]);
    await until(async () => (f.codingRequests() === 1 ? true : undefined));
    expect(f.plannerRequests()).toBe(1);
  } finally {
    await f.close();
  }
});

test("a planner failure offers normal Pi as a separate choice and dispatches no coding step", {
  timeout: 20_000,
}, async () => {
  const f = await fixture({ plannerContent: "sure, here is a plan: I will do it" });
  try {
    const h = host(f.directory, { selectAnswers: ["Use normal Pi"] });
    await h.sessionStart();
    await h.command("ultracode", "on");
    expect(await h.input(SUBSTANTIVE)).toEqual({ action: "handled" });
    const failure = h.notifications.find((n) => n.message.includes("planner_failed"));
    expect(failure).toBeDefined();
    expect(failure.message).toContain("No workflow steps started");
    expect(h.selects).toHaveLength(1);
    expect(h.selects[0].options).toEqual(["Use normal Pi", "Cancel"]);
    expect(h.userMessages).toEqual([SUBSTANTIVE]);
    expect(f.plannerRequests()).toBe(1);
    expect(f.codingRequests()).toBe(0);
    expect(existsSync(journalDir(f.directory))).toBe(false);
  } finally {
    await f.close();
  }
});

test("a planner failure cancelled at the offer sends nothing anywhere", {
  timeout: 20_000,
}, async () => {
  const f = await fixture({ plannerContent: "sure, here is a plan: I will do it" });
  try {
    const h = host(f.directory, { selectAnswers: ["Cancel"] });
    await h.sessionStart();
    await h.command("ultracode", "on");
    expect(await h.input(SUBSTANTIVE)).toEqual({ action: "handled" });
    expect(h.userMessages).toEqual([]);
    expect(f.codingRequests()).toBe(0);
  } finally {
    await f.close();
  }
});

test("a post-dispatch session-run failure warns about effects and never replays through normal Pi", {
  timeout: 20_000,
}, async () => {
  const f = await fixture({ destroyCoding: true });
  try {
    const h = host(f.directory, { selectAnswers: ["Approve workflow"] });
    await h.sessionStart();
    await h.command("ultracode", "on");
    expect(await h.input(SUBSTANTIVE)).toEqual({ action: "handled" });
    const settle = await until(async () =>
      h.notifications.find((n) => n.message.includes('"action":"status"')),
    );
    expect(settle.message).toContain("work may already have had effects");
    expect(settle.message).toContain("Nothing was retried or replayed automatically");
    expect(settle.message).toContain("resubmitting in normal Pi is a separate choice");
    await until(async () => (h.selects.length === 2 ? true : undefined));
    expect(h.selects[1].options).toEqual(["Use normal Pi", "Cancel"]);
    await sleep(300);
    expect(f.codingRequests()).toBe(1);
    expect(h.userMessages).toEqual([]);
  } finally {
    await f.close();
  }
});

test("only top-level interactive idle prompts are routed; rpc, extension, streaming and image prompts continue", {
  timeout: 20_000,
}, async () => {
  const f = await fixture();
  try {
    const h = host(f.directory);
    await h.sessionStart();
    await h.command("ultracode", "on");
    for (const event of [
      { source: "rpc" },
      { source: "extension" },
      { streamingBehavior: "steer" },
      { streamingBehavior: "followUp" },
      { images: [{ type: "image", data: "AA==", mimeType: "image/png" }] },
    ]) {
      expect(await h.input(SUBSTANTIVE, event)).toEqual({ action: "continue" });
    }
    expect(f.plannerRequests()).toBe(0);
    expect(f.codingRequests()).toBe(0);
    expect(h.selects).toHaveLength(0);
  } finally {
    await f.close();
  }
});

test("a long prompt with no workflow signals still asks instead of routing by length alone", {
  timeout: 20_000,
}, async () => {
  const f = await fixture();
  try {
    const h = host(f.directory, { selectAnswers: ["Cancel"] });
    await h.sessionStart();
    await h.command("ultracode", "on");
    const long = "look into the loading behavior and sort it out ".repeat(7).trim();
    expect(long.split(/\s+/).length).toBeGreaterThan(60);
    expect(await h.input(long)).toEqual({ action: "handled" });
    expect(h.selects).toHaveLength(1);
    expect(f.plannerRequests()).toBe(0);
    expect(f.codingRequests()).toBe(0);
  } finally {
    await f.close();
  }
});

test("a routing failure consumes the prompt without silently sending it to normal Pi", {
  timeout: 20_000,
}, async () => {
  const f = await fixture();
  try {
    const h = host(f.directory, { selectThrows: true });
    await h.sessionStart();
    await h.command("ultracode", "on");
    expect(await h.input(AMBIGUOUS)).toEqual({ action: "handled" });
    const failure = h.notifications.find((n) => n.message.includes("not sent to normal Pi"));
    expect(failure).toBeDefined();
    expect(f.plannerRequests()).toBe(0);
    expect(f.codingRequests()).toBe(0);
    expect(h.userMessages).toEqual([]);
  } finally {
    await f.close();
  }
});

test("a skip sends with followUp delivery so a concurrently starting stream cannot drop it", {
  timeout: 20_000,
}, async () => {
  const f = await fixture();
  try {
    const h = host(f.directory);
    await h.sessionStart();
    await h.command("ultracode", "on");
    await h.command("ultracode", "skip fix the readme");
    expect(h.userMessages).toEqual(["fix the readme"]);
    expect(h.sendOptions).toEqual([{ deliverAs: "followUp" }]);
  } finally {
    await f.close();
  }
});

test("a skip waits out a concurrently submitted prompt before sending exactly once", {
  timeout: 20_000,
}, async () => {
  const f = await fixture();
  try {
    const h = host(f.directory);
    await h.sessionStart();
    await h.command("ultracode", "on");
    expect(await h.input("what does the capacity module do?")).toEqual({ action: "continue" });
    await h.agentStart();
    const firstAt = Date.now();
    const skipping = h.command("ultracode", "skip fix the readme");
    // Land the second input late in the first quiet window: only a refreshed
    // deadline (not the first input's) can hold the send past it.
    await sleep(200);
    const foreignAt = Date.now();
    expect(await h.input("how does the journal lease work")).toEqual({ action: "continue" });
    await h.agentStart();
    await skipping;
    expect(Date.now() - foreignAt).toBeGreaterThanOrEqual(200);
    expect(Date.now() - firstAt).toBeGreaterThanOrEqual(400);
    expect(h.userMessages).toEqual(["fix the readme"]);
    expect(h.sendOptions).toEqual([{ deliverAs: "followUp" }]);
  } finally {
    await f.close();
  }
});

test("a coordinated second imperative asks before either route starts", {
  timeout: 20_000,
}, async () => {
  const f = await fixture();
  try {
    const h = host(f.directory, {
      selectAnswers: Array.from({ length: 10 }, () => "Use normal Pi"),
    });
    await h.sessionStart();
    await h.command("ultracode", "on");
    const prompts = [
      "Fix the test and migrate the database",
      "Fix the test, then migrate the database",
      "Rename the column, then migrate the database",
      "Fix the test, and carefully migrate the database",
      "Fix the typo. Migrate the production database.",
      "Please fix the test and migrate the database",
      "Fix the test, migrate the database",
      "Rename the column, migrate the database",
      "Rename the column — migrate the database",
      "Please kindly fix the test and migrate the database",
    ];
    for (const [index, prompt] of prompts.entries()) {
      expect(await h.input(prompt)).toEqual({ action: "continue" });
      expect(h.selects).toHaveLength(index + 1);
    }
    expect(h.selects[0].options).toEqual(["Use normal Pi", "Run as workflow", "Cancel"]);
    expect(f.plannerRequests()).toBe(0);
    expect(f.codingRequests()).toBe(0);
    expect(h.userMessages).toEqual([]);
  } finally {
    await f.close();
  }
});

test("a skip waits for a held foreign preflight to start its run before sending", {
  timeout: 20_000,
}, async () => {
  const f = await fixture();
  try {
    const h = host(f.directory);
    await h.sessionStart();
    await h.command("ultracode", "on");
    h.holdSelect();
    const foreign = h.input(AMBIGUOUS);
    const skipping = h.command("ultracode", "skip fix the readme");
    await sleep(400);
    expect(h.userMessages).toEqual([]);
    h.resolveSelect("Use normal Pi");
    expect(await foreign).toEqual({ action: "continue" });
    await h.agentStart();
    await skipping;
    expect(h.userMessages).toEqual(["fix the readme"]);
    expect(h.sendOptions).toEqual([{ deliverAs: "followUp" }]);
  } finally {
    await f.close();
  }
});

test("a queued streaming prompt does not block a later skip", {
  timeout: 20_000,
}, async () => {
  const f = await fixture();
  try {
    const h = host(f.directory);
    await h.sessionStart();
    await h.command("ultracode", "on");
    expect(
      await h.input("how does the journal lease work", { streamingBehavior: "followUp" }),
    ).toEqual({ action: "continue" });
    const startedAt = Date.now();
    await h.command("ultracode", "skip fix the readme");
    // The never-counted streaming prompt must not hold the skip for the 2s
    // leaked-count escape either.
    expect(Date.now() - startedAt).toBeLessThan(2000);
    expect(h.userMessages).toEqual(["fix the readme"]);
    expect(h.sendOptions).toEqual([{ deliverAs: "followUp" }]);
  } finally {
    await f.close();
  }
});

test("a settled run drains leaked foreign preflight counts", {
  timeout: 20_000,
}, async () => {
  const f = await fixture();
  try {
    const h = host(f.directory);
    await h.sessionStart();
    await h.command("ultracode", "on");
    expect(await h.input("how does the journal lease work")).toEqual({ action: "continue" });
    await h.agentSettled();
    const startedAt = Date.now();
    await h.command("ultracode", "skip fix the readme");
    expect(Date.now() - startedAt).toBeLessThan(2000);
    expect(h.userMessages).toEqual(["fix the readme"]);
  } finally {
    await f.close();
  }
});

test("a skip is not blocked forever by a foreign count resolved without a run", {
  timeout: 20_000,
}, async () => {
  const f = await fixture();
  try {
    const h = host(f.directory);
    await h.sessionStart();
    await h.command("ultracode", "on");
    // Counted, then resolved without agent_start or agent_settled (as when a
    // later hook handles the submission while idle): the bounded escape in
    // sendNormalPi must eventually release the skip, exactly once.
    expect(await h.input("how does the journal lease work")).toEqual({ action: "continue" });
    const startedAt = Date.now();
    await h.command("ultracode", "skip fix the readme");
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(2000);
    expect(Date.now() - startedAt).toBeLessThan(6000);
    expect(h.userMessages).toEqual(["fix the readme"]);
    expect(h.sendOptions).toEqual([{ deliverAs: "followUp" }]);
  } finally {
    await f.close();
  }
});

test("a skip during compaction waits for idle and is sent exactly once", {
  timeout: 20_000,
}, async () => {
  const f = await fixture();
  try {
    const h = host(f.directory, { compactingChecks: 2 });
    await h.sessionStart();
    await h.command("ultracode", "skip fix the readme");
    expect(h.userMessages).toEqual(["fix the readme"]);
  } finally {
    await f.close();
  }
});

test("skip preserves the request text verbatim, including internal whitespace", {
  timeout: 20_000,
}, async () => {
  const f = await fixture();
  try {
    const h = host(f.directory);
    await h.sessionStart();
    await h.command("ultracode", "skip fix  the   spacing\nplease");
    expect(h.userMessages).toEqual(["fix  the   spacing\nplease"]);
  } finally {
    await f.close();
  }
});

test("the consent display shows resultRefs, outputSchema and the child-slot cap", {
  timeout: 20_000,
}, async () => {
  const f = await fixture();
  try {
    const h = host(f.directory, { selectAnswers: ["Approve workflow"] });
    await h.sessionStart();
    await h.command("ultracode", "on");
    const prompt =
      "implement a plugin system for the editor, and then add a workflow integration TWO_STEP_PLAN";
    expect(await h.input(prompt)).toEqual({ action: "handled" });
    const plan = h.notifications.find((n) => n.message.includes("Workflow plan"));
    expect(plan).toBeDefined();
    expect(plan.message).toContain('resultRefs: "first" key "ok"');
    expect(plan.message).toContain('outputSchema: {"type":"object"}');
    expect(plan.message).toContain("child slots");
    await until(async () =>
      h.notifications.some((n) => n.message.includes('"state":"completed"')) ? true : undefined,
    );
    expect(f.codingRequests()).toBe(2);
  } finally {
    await f.close();
  }
});

test("the consent display encodes resultRefs keys unambiguously", {
  timeout: 20_000,
}, async () => {
  const weirdKey = "x), b (key y";
  const invisibleKey = "x\u200By";
  const f = await fixture({
    plannerContent: JSON.stringify({
      steps: [
        { id: "a", prompt: "Reply BACKGROUND_OK", profile: "coding", dependsOn: [] },
        { id: "b", prompt: "Reply BACKGROUND_OK", profile: "coding", dependsOn: [] },
        {
          id: "c",
          prompt: "Reply BACKGROUND_OK",
          profile: "coding",
          dependsOn: ["a", "b"],
          resultRefs: [
            { stepId: "a", key: weirdKey },
            { stepId: "b", key: invisibleKey },
          ],
        },
      ],
    }),
  });
  try {
    const h = host(f.directory, { selectAnswers: ["Decline workflow", "Cancel"] });
    await h.sessionStart();
    await h.command("ultracode", "on");
    expect(await h.input(SUBSTANTIVE)).toEqual({ action: "handled" });
    const plan = h.notifications.find((n) => n.message.includes("Workflow plan"));
    expect(plan).toBeDefined();
    expect(plan.message).toContain(`resultRefs: "a" key ${JSON.stringify(weirdKey)}`);
    expect(plan.message).toContain('"b" key "x\\u200by"');
    expect(f.codingRequests()).toBe(0);
    expect(h.userMessages).toEqual([]);
  } finally {
    await f.close();
  }
});

test("choosing normal Pi after a post-dispatch failure resubmits the original exactly once", {
  timeout: 20_000,
}, async () => {
  const f = await fixture({ destroyCoding: true });
  try {
    const h = host(f.directory, { selectAnswers: ["Approve workflow", "Use normal Pi"] });
    await h.sessionStart();
    await h.command("ultracode", "on");
    expect(await h.input(SUBSTANTIVE)).toEqual({ action: "handled" });
    await until(async () => (h.userMessages.length === 1 ? true : undefined));
    expect(h.userMessages).toEqual([SUBSTANTIVE]);
    expect(f.codingRequests()).toBe(1);
  } finally {
    await f.close();
  }
});

test("watchRun does not offer normal Pi or inject old prompts after switching sessions", {
  timeout: 20_000,
}, async () => {
  const f = await fixture({ destroyCoding: true, codingDelayMs: 250 });
  try {
    const h = host(f.directory, { selectAnswers: ["Approve workflow", "Use normal Pi"] });
    await h.sessionStart("parent-1");
    await h.command("ultracode", "on");
    expect(await h.input(SUBSTANTIVE)).toEqual({ action: "handled" });
    await until(async () =>
      h.notifications.some((n) => n.message.includes('"action":"launch"')) ? true : undefined,
    );
    // Switch to a brand-new session before the coding child settles as interrupted.
    await h.sessionStart("parent-2");
    await sleep(600);
    expect(h.selects).toHaveLength(1);
    expect(h.userMessages).toEqual([]);
  } finally {
    await f.close();
  }
});

test("sendNormalPi recognizes own resubmission across async earlier input hooks without leaking preflight count", {
  timeout: 20_000,
}, async () => {
  const f = await fixture();
  try {
    let h;
    h = host(f.directory, {
      onSendUserMessage(content) {
        // Simulate an async earlier extension input hook delaying delivery after sendUserMessage returns.
        setTimeout(() => {
          void h.input(content, { source: "extension" });
        }, 40);
      },
    });
    await h.sessionStart();
    await h.command("ultracode", "on");
    await h.command("ultracode", "skip first skipped request");
    await sleep(300);
    const secondStart = Date.now();
    await h.command("ultracode", "skip second skipped request");
    // If the first async extension input leaked a foreignPreflights count, the second skip
    // would have stalled for the >2,000ms leak-reset window before sending.
    expect(Date.now() - secondStart).toBeLessThan(800);
    expect(h.userMessages).toEqual(["first skipped request", "second skipped request"]);
  } finally {
    await f.close();
  }
});

test("explicitly stopping a session-triggered workflow does not report an error or offer normal Pi", {
  timeout: 20_000,
}, async () => {
  const f = await fixture({ codingDelayMs: 800 });
  try {
    const h = host(f.directory, { selectAnswers: ["Approve workflow", "Use normal Pi"] });
    await h.sessionStart();
    await h.command("ultracode", "on");
    expect(await h.input(SUBSTANTIVE)).toEqual({ action: "handled" });
    const launchNote = await until(async () =>
      h.notifications.find((n) => n.message.includes('"action":"launch"')),
    );
    const runId = JSON.parse(launchNote.message).result.id;
    await h.call("workflow", { version: 1, action: "stop", params: { id: runId } });
    const stoppedNote = await until(async () =>
      h.notifications.find((n) => n.message.includes('"state":"stopped"')),
    );
    expect(stoppedNote.severity).toBe("info");
    expect(stoppedNote.message).toContain("The workflow was stopped");
    await sleep(200);
    expect(h.selects).toHaveLength(1);
    expect(h.userMessages).toEqual([]);
  } finally {
    await f.close();
  }
});

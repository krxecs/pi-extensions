import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  link,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import {
  CONFIG_DIR_NAME,
  type ExtensionContext,
  getAgentDir,
  parseArgs,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import { Value } from "typebox/value";
import type { ChildCapacity } from "./capacity.js";
import type { WorkflowCommand, WorkflowRequest } from "./contract.js";
import {
  BUILTIN_TOOL_NAMES,
  DEFINITION_NAME,
  definitionSha256,
  isWithinTrustedBase,
  MAX_INPUT_BYTES,
  MAX_PLAN_STEPS,
  type PlanSteps,
  readDefinitionFile,
  resolveStepCwd,
  resolveToolPolicy,
  type SavedDefinition,
  type ToolPolicy,
  validateDefinition,
  validateInputs,
  validateToolPolicy,
  type WorkflowScope,
  type WorkflowStep,
} from "./definitions.js";
import { isObjectLike, validateJsonNumbersAndDepth } from "./object.js";
import { hasExplicitExtensionArgument, hasPiArgumentErrors } from "./pi-args.js";
import { type PlannerConfig, planWithPlanner } from "./planner.js";
import {
  assertFileProfileIdentity,
  isProfileIdentity,
  type ProfileIdentity,
  profileDiagnosticFailure,
  type ResolvedProfiles,
  resolveProfiles,
} from "./profiles.js";
import { isUnknownRun, MAX_TEXT_LENGTH, RunFailure } from "./service.js";
import {
  defaultCliPath,
  type Outcome,
  type Profile,
  type RunError,
  runChild,
} from "./transport.js";

export type WorkflowAttemptState =
  | "pending"
  | "waiting_for_capacity"
  | "running"
  | "succeeded_observed"
  | "succeeded_attested"
  | "failed_observed"
  | "uncertain"
  | "cancellation_requested"
  | "cancelled_observed"
  | "abandoned";
type WorkflowRunState = "active" | "interrupted" | "completed" | "failed" | "stopping" | "stopped";
type Launch = Extract<WorkflowRequest, { action: "launch" }>["params"];
type Scope = Launch["scope"];
export type PlanningAccess = "enabled" | "disabled";
/** The enforceable launch limits a consent prompt presents and the engine enforces. */
export type LaunchLimits = {
  maxSteps: number;
  parallelSteps: number;
  activeRuns: number;
  childSlots: number;
  capacityWaitMs: number;
  stepDeadlineMs: number;
  resultLimitBytes: number;
  abortGraceMs: number;
  journalQuotaBytes: number;
};
/**
 * The resolved launch presented for consent before any journal or dispatch exists:
 * the steps with their effective settings, plus every enforceable limit the launch
 * was admitted under.
 */
export type PreparedLaunch = {
  scope: Scope;
  steps: {
    id: string;
    prompt: string;
    profile: string;
    dependsOn: string[];
    settings: WorkflowSettings;
    resultRefs?: { stepId: string; key?: string }[];
    outputSchema?: unknown;
  }[];
  limits: LaunchLimits;
};
/** Session-routing consent checkpoint: resolve true to freeze and dispatch the prepared launch. */
export type ConsentPrompt = (prepared: PreparedLaunch) => Promise<boolean>;
export type WorkflowReply =
  | Awaited<ReturnType<WorkflowService["action"]>>
  | { version: 1; action: string; ok: false; error: RunError };
type Location = { root: string; originCwd: string; scope: Scope };
type FrozenPlan = {
  version: 1;
  scope: Scope;
  inputs: Record<string, unknown>;
  inputSchema: Record<string, unknown>;
  steps: WorkflowStep[];
};
type DefinitionIdentity = {
  name: string;
  scope: WorkflowScope;
  sha256: string;
  snapshot: SavedDefinition;
};
type WorkflowSettings = {
  profile: string;
  cwd: string;
  cliPath: string;
  customArguments: boolean;
  environment: "configured" | "inherited";
  allowConfirm: boolean;
  timeoutMs: number;
  abortGraceMs: number;
  tools?: ToolPolicy;
  /** Pinned identity for file-backed profiles; never contains instruction bodies. */
  profileIdentity?: ProfileIdentity;
};
type StepAttempt = {
  id: string;
  stepId: string;
  state: WorkflowAttemptState;
  /** Set when the child dispatch intent was persisted; absent while the step waits. */
  intentAt?: string;
  generation: number;
  cancellationRequestedAt?: string;
  observation?: Outcome;
  /** Present on attempts created by a human attestation decision. */
  attestation?: { actor: string; attestedAt: string; evidence: string };
  /** Frozen at launch resolution; present on multi-step journals only. */
  effectiveSettings?: WorkflowSettings;
};
export const MAX_WORKFLOW_IMAGES = 8;
export const MAX_WORKFLOW_IMAGE_BYTES = 4 * 1024 * 1024;
function snapshotImages(value: unknown): ImageContent[] | undefined {
  if (value === undefined || (Array.isArray(value) && value.length === 0)) return undefined;
  const invalid = () =>
    new RunFailure("invalid_request", "Workflow image attachments are invalid or exceed the limit");
  if (!Array.isArray(value) || value.length > MAX_WORKFLOW_IMAGES) throw invalid();
  const images: ImageContent[] = [];
  let bytes = value.length + 1; // Array brackets and commas.
  for (const item of value) {
    if (!isObjectLike(item) || Object.keys(item).length !== 3) throw invalid();
    const { type, data, mimeType } = item;
    if (
      type !== "image" ||
      typeof mimeType !== "string" ||
      !/^image\/(?:png|jpe?g|gif|webp)$/.test(mimeType) ||
      typeof data !== "string" ||
      data.length === 0 ||
      data.length > MAX_WORKFLOW_IMAGE_BYTES - bytes ||
      data.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(data)
    )
      throw invalid();
    const image: ImageContent = { type, data, mimeType };
    bytes += data.length + Buffer.byteLength(JSON.stringify({ ...image, data: "" }));
    if (bytes > MAX_WORKFLOW_IMAGE_BYTES) throw invalid();
    images.push(image);
  }
  return images;
}
type WorkflowJournal = {
  version: 1;
  id: string;
  scope: Scope;
  origin: { sessionId: string; cwd: string };
  /** Run-level cwd request, when one was given; steps without a request inherit it, as at launch. */
  cwdRequest?: string;
  state: WorkflowRunState;
  plan: FrozenPlan;
  /** Additive from the saved-definition release; journals written before it stay readable. */
  definition?: DefinitionIdentity;
  /** Run-level settings for single-step runs; multi-step journals carry per-attempt settings. */
  effectiveSettings?: WorkflowSettings;
  attempts: StepAttempt[];
  /** Private session-routing attachment snapshot; never exposed in status or consent. */
  images?: ImageContent[];
  /** Legacy single-attempt shape; readable by load() for migration, never written again. */
  attempt?: StepAttempt;
  createdAt: string;
  updatedAt: string;
};
type Lease = { root: string; id: string; generation: number; pid: number };
type ResolvedStep = {
  profile: Profile;
  environment: "configured" | "inherited";
  settings: WorkflowSettings;
  cwdRequest: string | undefined;
  base: string;
  profileBase: string;
};
type Active = {
  lease: Lease;
  /** One controller per step, created at launch; aborted by stop, halt, and shutdown. */
  controllers: Map<string, AbortController>;
  drivers: Map<string, Promise<void>>;
  /** Committed-to-dispatch drivers: running steps plus shared-slot waiters. */
  committed: number;
  waiters: Set<() => void>;
  resolved: Map<string, ResolvedStep>;
  journal: WorkflowJournal;
  isProjectTrusted: () => boolean;
  tail: Promise<unknown>;
  done: Promise<void>;
  finished?: boolean;
  /** Set when a continue() takeover owns this run; the execute tail finalizes its state. */
  resumed?: boolean;
};
/** Shipped serialized result limit; the acceptance contract pins the 1 MiB boundary. */
export const RESULT_LIMIT_DEFAULT_BYTES = 1024 * 1024;
const childTools = new Set<string>(BUILTIN_TOOL_NAMES);
// Pi 1.7.0's built-in startup selection when no settings layer overrides defaultTools.
const defaultChildTools = ["read", "bash", "edit", "write"];
/** Shipped durable journal quota; the acceptance contract pins the 100 MiB boundary. */
export const JOURNAL_QUOTA_DEFAULT_BYTES = 100 * 1024 * 1024;
/** Every legitimate run state; a journal carrying any other value is invalid evidence. */
const WORKFLOW_RUN_STATES = new Set<WorkflowRunState>([
  "active",
  "interrupted",
  "completed",
  "failed",
  "stopping",
  "stopped",
]);
/** Run states whose journals quota pressure may evict; never active, stopping, or interrupted. */
const TERMINAL_RUN_STATES = new Set(["completed", "failed", "stopped"]);
/** Attempt states that close without outstanding evidence; intent-bearing non-terminal states
 * (running, cancellation_requested, uncertain) keep their journal evaporation-proof. */
const SETTLED_ATTEMPT_STATES = new Set<WorkflowAttemptState>([
  "succeeded_observed",
  "succeeded_attested",
  "failed_observed",
  "cancelled_observed",
  "abandoned",
]);
/** Shipped per-step deadline; the acceptance contract pins the 10 minute boundary. */
export const STEP_DEADLINE_DEFAULT_MS = 600_000;
// Bounded planning children; launches beyond the cap are rejected before any child spawns.
const plannerSlots = 2;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
function validateAvailableTools(
  policy: ToolPolicy | undefined,
  source: "request" | "planner" = "request",
): void {
  for (const name of [...(policy?.allow ?? []), ...(policy?.deny ?? [])]) {
    if (childTools.has(name)) continue;
    const message = `Unavailable workflow tool: ${name}`;
    if (source === "planner")
      throw new RunFailure("planner_failed", message, {
        reason: "invalid_plan",
        attemptState: "observed",
      });
    throw new RunFailure("invalid_request", message);
  }
}
function sameStringList(actual: string[] | undefined, expected: string[] | undefined): boolean {
  return actual === undefined
    ? expected === undefined
    : expected !== undefined &&
        actual.length === expected.length &&
        actual.every((name, index) => name === expected[index]);
}
function defaultToolsForProfile(profile: Profile, projectTrusted: boolean): string[] {
  const env = profile.env ?? process.env;
  const agentDir =
    env.PI_CODING_AGENT_DIR ||
    (profile.env === undefined ? getAgentDir() : path.join(homedir(), CONFIG_DIR_NAME, "agent"));
  const configuredTools =
    SettingsManager.create(profile.cwd, agentDir, { projectTrusted }).getDefaultTools() ??
    defaultChildTools;
  return configuredTools.filter((tool) => childTools.has(tool));
}

function effectiveToolPolicy(policy: ToolPolicy | undefined, defaultTools: string[]): ToolPolicy {
  const deny = policy?.deny ?? [];
  const allow = (policy?.allow ?? defaultTools).filter((tool) => !deny.includes(tool));
  return { allow, ...(deny.length > 0 ? { deny } : {}) };
}

function parseProfileToolPolicy(profile: Profile): ToolPolicy | undefined {
  const args = profile.args ?? [];
  const parsed = parseArgs([...args]);
  if (hasExplicitExtensionArgument(args))
    throw new RunFailure("invalid_request", "Workflow profiles cannot load extensions");
  if (
    hasPiArgumentErrors(parsed.diagnostics) ||
    ["tools", "exclude-tools", "no-tools", "no-builtin-tools"].some((flag) =>
      parsed.unknownFlags.has(flag),
    )
  )
    throw new RunFailure("invalid_request", "Workflow profile has invalid tool arguments");
  const allow = parsed.tools ?? (parsed.noTools ? [] : undefined);
  const deny = [...(parsed.excludeTools ?? []), ...(parsed.noBuiltinTools ? [...childTools] : [])];
  const uniqueDeny = [...new Set(deny)];
  if (allow === undefined && uniqueDeny.length === 0) return undefined;
  return {
    ...(allow !== undefined ? { allow } : {}),
    ...(uniqueDeny.length > 0 ? { deny: uniqueDeny } : {}),
  };
}
function policyProfileArgs(profile: Profile, policy: ToolPolicy | undefined): string[] {
  const args = [...(profile.args ?? [])];
  validateAvailableTools(parseProfileToolPolicy(profile));
  const configured = parseArgs(args);
  const denyAll =
    policy?.deny?.length === childTools.size &&
    [...childTools].every((tool) => policy.deny?.includes(tool));
  if (
    (policy === undefined &&
      (configured.tools !== undefined ||
        (configured.excludeTools?.length ?? 0) > 0 ||
        configured.noTools === true ||
        configured.noBuiltinTools === true)) ||
    (policy?.allow === undefined &&
      (configured.tools !== undefined || configured.noTools === true)) ||
    (configured.noBuiltinTools === true && policy?.allow?.length !== 0 && !denyAll)
  )
    throw new RunFailure("invalid_request", "Workflow profile tool policy changed since launch");
  if (policy === undefined) return args;
  validateAvailableTools(policy);
  if (args.includes("--"))
    throw new RunFailure(
      "invalid_request",
      "Workflow profile arguments prevent tool policy flags from being parsed",
    );
  // Replace the profile's own tool-selection flags with the resolved policy instead of
  // appending alongside them: Pi 1.7.0 keeps an earlier --tools even when --no-tools
  // follows, so appending alone would retain tools the resolved policy denies.
  const stripAllowFlags = policy.allow !== undefined;
  const kept: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === undefined) continue;
    if (stripAllowFlags && (arg === "--tools" || arg === "-t")) {
      index++;
      continue;
    }
    if (arg === "--exclude-tools" || arg === "-xt") {
      index++;
      continue;
    }
    if (
      stripAllowFlags &&
      (arg === "--no-tools" || arg === "-nt" || arg === "--no-builtin-tools" || arg === "-nbt")
    )
      continue;
    kept.push(arg);
  }
  const appended: string[] = [];
  if (policy.allow !== undefined) {
    if (policy.allow.length === 0) appended.push("--no-tools");
    else appended.push("--tools", policy.allow.join(","));
  }
  appended.push("--exclude-tools", (policy.deny ?? []).join(","));
  kept.push(...appended);

  const parsed = parseArgs(kept);
  if (
    hasPiArgumentErrors(parsed.diagnostics) ||
    (policy.allow?.length === 0 ? parsed.noTools !== true : parsed.noTools === true) ||
    !sameStringList(parsed.tools, policy.allow?.length === 0 ? undefined : policy.allow) ||
    !sameStringList(parsed.excludeTools, policy.deny ?? []) ||
    !sameStringList(parsed.resumeFlags.slice(-appended.length), appended)
  )
    throw new RunFailure(
      "invalid_request",
      "Workflow profile arguments prevent tool policy flags from being parsed",
    );
  return kept;
}
const now = () => new Date().toISOString();
const success = <A extends string, R>(action: A, result: R) =>
  ({ version: 1, action, ok: true, result }) as const;
const runFile = (root: string, id: string) => path.join(root, `${id}.json`);
const leaseFile = (root: string, id: string, generation: number) =>
  path.join(root, `${id}.lease.${generation}`);
const releaseFile = (lease: Lease) =>
  `${leaseFile(lease.root, lease.id, lease.generation)}.released`;
const unfinished = (journal: WorkflowJournal) =>
  journal.state === "active" || journal.state === "stopping";
// Strict journal baseline: every attempt record must carry a known state enum value.
const ATTEMPT_STATES = new Set<WorkflowAttemptState>([
  "pending",
  "waiting_for_capacity",
  "running",
  "succeeded_observed",
  "succeeded_attested",
  "failed_observed",
  "uncertain",
  "cancellation_requested",
  "cancelled_observed",
  "abandoned",
]);
const TERMINAL_STATES = new Set<WorkflowAttemptState>([
  "succeeded_observed",
  "succeeded_attested",
  "failed_observed",
  "uncertain",
  "cancelled_observed",
  "abandoned",
]);
/** Attempt states whose result counts as verified completed work that continuation reuses. */
const VERIFIED_STATES = new Set<WorkflowAttemptState>(["succeeded_observed", "succeeded_attested"]);
/** True when an attempt state counts as verified work that dependents may reuse. */
const isVerified = (state: WorkflowAttemptState | undefined): boolean =>
  state !== undefined && VERIFIED_STATES.has(state);
/** True when every plan step's current attempt verified. */
const allStepsVerified = (journal: WorkflowJournal): boolean =>
  journal.plan.steps.every((candidate) => isVerified(currentAttempt(journal, candidate.id)?.state));
// Corrupted or foreign attempt records must fail as invalid journals instead of crashing
// readers or surfacing unknown states in status.
function isAttemptRecord(attempt: unknown): attempt is StepAttempt {
  if (typeof attempt !== "object" || attempt === null) return false;
  const record = attempt as Partial<StepAttempt>;
  return (
    typeof record.id === "string" &&
    typeof record.stepId === "string" &&
    ATTEMPT_STATES.has(record.state as WorkflowAttemptState) &&
    (record.observation === undefined ||
      (isObjectLike(record.observation) &&
        (record.observation.kind === "observed" || record.observation.kind === "uncertain")))
  );
}
/** The newest attempt for a step; recovery decisions can append attempts after the first. */
const currentAttempt = (journal: WorkflowJournal, stepId: string) => {
  for (let index = journal.attempts.length - 1; index >= 0; index--) {
    const attempt = journal.attempts[index];
    if (attempt?.stepId === stepId) return attempt;
  }
  return undefined;
};
/** The newest attempt per step in first-seen order; stale attempts stay in the journal as
 * evidence only and never surface as step state. */
const currentAttempts = (journal: WorkflowJournal) => {
  const seen = new Map<string, StepAttempt>();
  for (const attempt of journal.attempts) seen.set(attempt.stepId, attempt);
  return [...seen.values()];
};

/** True when the attempt is still the current, uncertain attempt of its step. */
const isCurrentUncertain = (
  journal: WorkflowJournal,
  stepId: string,
  attemptId: string,
): boolean => {
  const attempt = journal.attempts.find((candidate) => candidate.id === attemptId);
  return attempt?.state === "uncertain" && currentAttempt(journal, stepId)?.id === attemptId;
};

/** Attested attempts carry human provenance; otherwise preserve the observed RPC outcome kind. */
const isAttested = (attempt: Pick<StepAttempt, "attestation">) => attempt.attestation !== undefined;
const provenanceOf = (attempt: StepAttempt): "observed" | "attested" | "uncertain" => {
  if (isAttested(attempt)) return "attested";
  switch (attempt.observation?.kind ?? "observed") {
    case "observed":
      return "observed";
    case "uncertain":
      return "uncertain";
    default:
      throw new RunFailure("invalid_state", "Workflow attempt has an invalid outcome kind");
  }
};

/** Strict-JSON parse shared by prerequisite and schema validation: malformed JSON and
 * precision-losing numbers are rejected before the value is used. */
const strictParseJson = (
  raw: string,
): { ok: true; value: unknown } | { ok: false; reason: "json" | "number" | "depth" } => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "json" };
  }
  const numberCheck = validateJsonNumbersAndDepth(parsed);
  if (!numberCheck.ok) return { ok: false, reason: numberCheck.reason };
  return { ok: true, value: parsed };
};
const strictJsonErrorText = {
  json: "is not valid JSON",
  depth: "exceeds the JSON nesting limit",
  number: "contains an invalid JSON number",
} as const;
const strictJsonErrorMessage = (subject: string, reason: keyof typeof strictJsonErrorText) =>
  `${subject} ${strictJsonErrorText[reason]}`;

async function exists(file: string) {
  try {
    await access(file);
    return true;
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

function processIsAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function latestLease(root: string, id: string): Promise<Lease | undefined> {
  const prefix = `${id}.lease.`;
  let generation = 0;
  for (const name of await readdir(root)) {
    if (!name.startsWith(prefix)) continue;
    const suffix = name.slice(prefix.length);
    if (!/^[1-9][0-9]*$/.test(suffix)) continue;
    const candidate = Number(suffix);
    if (Number.isSafeInteger(candidate)) generation = Math.max(generation, candidate);
  }
  if (!generation) return;
  const pid = Number(await readFile(leaseFile(root, id, generation), "utf8"));
  if (!Number.isSafeInteger(pid) || pid < 1)
    throw new RunFailure("lease_conflict", "Workflow lease owner is invalid");
  return { root, id, generation, pid };
}

const live = async (lease: Lease) =>
  processIsAlive(lease.pid) && !(await exists(releaseFile(lease)));

async function syncDirectory(directory: string) {
  const handle = await open(directory, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function writeSynced(file: string, contents: string) {
  const handle = await open(file, "wx", 0o600);
  try {
    await handle.writeFile(contents);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function acquire(root: string, id: string): Promise<Lease> {
  const previous = await latestLease(root, id);
  if (previous && (await live(previous)))
    throw new RunFailure("lease_conflict", "Workflow is controlled by another session");
  const generation = (previous?.generation ?? 0) + 1;
  const file = leaseFile(root, id, generation);
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeSynced(temp, String(process.pid));
    // Generations are never unlinked. A controller with an old snapshot cannot replace a newer claim.
    await link(temp, file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw new RunFailure("lease_conflict", "Another controller acquired the workflow lease");
    throw error;
  } finally {
    await rm(temp, { force: true });
  }
  return { root, id, generation, pid: process.pid };
}

async function assertLease(lease: Lease) {
  if (
    (await exists(releaseFile(lease))) ||
    (await exists(leaseFile(lease.root, lease.id, lease.generation + 1)))
  )
    throw new RunFailure("lease_conflict", "Workflow lease was fenced by another controller");
}

async function release(lease: Lease) {
  await (await open(releaseFile(lease), "wx", 0o600)).close();
}

async function persist(lease: Lease, journal: WorkflowJournal) {
  await assertLease(lease);
  for (const attempt of journal.attempts) attempt.generation = lease.generation;
  journal.updatedAt = now();
  const file = runFile(lease.root, lease.id);
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeSynced(temp, JSON.stringify(journal));
    await rename(temp, file);
    await syncDirectory(lease.root);
  } finally {
    await rm(temp, { force: true });
  }
}

async function canonicalProjectRoot(cwd: string) {
  const original = await realpath(cwd);
  for (let current = original; ; current = path.dirname(current)) {
    if (await exists(path.join(current, ".git"))) return current;
    if (path.dirname(current) === current) return original;
  }
}

/** True when the candidate path stays inside the trusted base directory. */
const withinBase = async (base: string, candidate: string) =>
  isWithinTrustedBase(await realpath(base), candidate);

/** Project scope is available only when the host trusts this project. */
function assertProjectTrusted(ctx: ExtensionContext, scope: Scope): void {
  if (scope === "project" && !ctx.isProjectTrusted?.())
    throw new RunFailure("unauthorized", "Project workflow storage requires a trusted project");
}

async function storage(
  ctx: ExtensionContext,
  scope: Scope,
  create = false,
  subdirs: readonly string[] = ["workflows"],
): Promise<Location> {
  assertProjectTrusted(ctx, scope);
  const originCwd = scope === "project" ? await canonicalProjectRoot(ctx.cwd) : ctx.cwd;
  let root = scope === "project" ? originCwd : path.resolve(getAgentDir());
  if (scope === "user") {
    if (create) await mkdir(root, { recursive: true, mode: 0o700 });
    root = await realpath(root).catch((error) => {
      if (missing(error)) return root;
      throw error;
    });
  }
  for (const component of scope === "project" ? [".pixt", ...subdirs] : subdirs) {
    const parent = root;
    root = path.join(root, component);
    if (create) {
      try {
        await mkdir(root, { mode: 0o700 });
        await syncDirectory(parent);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    try {
      if ((await realpath(root)) !== root)
        throw new RunFailure(
          "unauthorized",
          "Workflow storage must not redirect outside its scope",
        );
    } catch (error) {
      if (!missing(error) || create) throw error;
    }
  }
  return { root, originCwd, scope };
}

async function load(
  location: Location,
  id: string,
  maxBytes: number = (MAX_PLAN_STEPS + 2) * RESULT_LIMIT_DEFAULT_BYTES,
): Promise<WorkflowJournal> {
  try {
    const file = await open(
      runFile(location.root, id),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    let journal: WorkflowJournal;
    try {
      const info = await file.stat();
      if (!info.isFile())
        throw new RunFailure("result_unavailable", "Workflow journal is not a file");
      if (info.size > maxBytes)
        throw new RunFailure("result_invalid", "Workflow journal exceeds the byte limit");
      journal = JSON.parse(await file.readFile("utf8"));
    } finally {
      await file.close();
    }
    // Legacy single-attempt journals are migrated in memory; new journals only write attempts.
    if (journal.attempt !== undefined && journal.attempts === undefined)
      journal.attempts = [journal.attempt];
    delete journal.attempt;
    if (
      journal.version !== 1 ||
      journal.id !== id ||
      !WORKFLOW_RUN_STATES.has(journal.state) ||
      !Array.isArray(journal.attempts) ||
      journal.attempts.length === 0 ||
      !journal.origin
    )
      throw new RunFailure("result_unavailable", "Workflow journal is invalid");
    if (!journal.attempts.every((attempt) => isAttemptRecord(attempt)))
      throw new RunFailure("result_unavailable", "Workflow journal is invalid");
    const validProfileIdentity = (settings: WorkflowSettings | undefined) =>
      settings === undefined ||
      settings.profileIdentity === undefined ||
      isProfileIdentity(settings.profileIdentity);
    if (
      !validProfileIdentity(journal.effectiveSettings) ||
      !journal.attempts.every((attempt) => validProfileIdentity(attempt.effectiveSettings))
    )
      throw new RunFailure("result_unavailable", "Workflow journal has invalid profile identity");
    if (journal.images !== undefined) {
      try {
        journal.images = snapshotImages(journal.images);
      } catch {
        throw new RunFailure(
          "result_unavailable",
          "Workflow journal has invalid image attachments",
        );
      }
    }
    if (
      journal.scope !== location.scope ||
      (location.scope === "project" && journal.origin.cwd !== location.originCwd)
    )
      throw new RunFailure("unauthorized", "Workflow is not available in this context");
    return journal;
  } catch (error) {
    if (missing(error)) throw new RunFailure("unknown_run", "Unknown workflow run");
    if (error instanceof RunFailure) throw error;
    throw new RunFailure("result_unavailable", "Workflow journal could not be read");
  }
}

// A dispatched attempt that lacks a terminal observation is uncertain evidence: the child
// may have had effects. Never-dispatched steps (no intent) keep their honest pending state.
const stranded = (attempt: StepAttempt) =>
  attempt.intentAt !== undefined && !TERMINAL_STATES.has(attempt.state);

/**
 * Durable journal quota, measured after the new journal is persisted. Quota pressure evicts
 * the oldest terminal runs only, and only when evicting them would actually make room: when
 * that is insufficient the launch rejects without destroying active, interrupted, or
 * uncertain evidence. Unreadable journals occupy quota but are never evicted.
 */
async function enforceQuota(
  root: string,
  protectedId: string,
  quotaBytes: number,
  reserveBytes = 0,
  resultLimitBytes = 0,
) {
  const entries: {
    id: string;
    size: number;
    updatedAt: string;
    terminal: boolean;
    /** Full result headroom for an incomplete run other than the protected launch. */
    outstanding: number;
  }[] = [];
  for (const name of await readdir(root)) {
    if (!name.endsWith(".json")) continue;
    const id = name.slice(0, -5);
    if (!uuid.test(id)) continue;
    const file = path.join(root, name);
    const { size } = await stat(file);
    let terminal = false;
    let outstanding = 0;
    let updatedAt = "";
    try {
      const parsed = JSON.parse(await readFile(file, "utf8"));
      updatedAt = typeof parsed?.updatedAt === "string" ? parsed.updatedAt : "";
      // A journal is evictable only when every attempt is settled: a dispatched or
      // uncertain attempt still carries evidence that outlives the run state. A pending
      // attempt without an intent is never-dispatched work inside an otherwise terminal run.
      // Journals whose attempts cannot be read are treated as carrying unsettled evidence.
      const settled =
        Array.isArray(parsed?.attempts) &&
        parsed.attempts.every(
          (attempt: { state?: unknown; intentAt?: unknown }) =>
            SETTLED_ATTEMPT_STATES.has(attempt?.state as WorkflowAttemptState) ||
            (attempt?.state === "pending" && attempt?.intentAt === undefined),
        );
      terminal =
        settled && typeof parsed?.state === "string" && TERMINAL_RUN_STATES.has(parsed.state);
      // An incomplete run still owes its steps' result headroom at settle time; count it in
      // full (conservative) so two admitted runs cannot jointly exceed the quota when both
      // settle. The protected launch's own headroom arrives separately as reserveBytes.
      if (!terminal && id !== protectedId && Array.isArray(parsed?.plan?.steps))
        outstanding = parsed.plan.steps.length * resultLimitBytes;
    } catch {
      // Unreadable evidence still occupies quota but is never evicted.
    }
    entries.push({ id, size, updatedAt, terminal, outstanding });
  }
  let total = 0;
  let outstanding = 0;
  for (const entry of entries) {
    total += entry.size;
    outstanding += entry.outstanding;
  }
  // Admission counts reserved headroom for results not yet recorded — this launch's and
  // every incomplete run's — so a journal that fits today still fits once results land.
  if (total + outstanding + reserveBytes <= quotaBytes) return;
  const evictable = entries.filter((entry) => entry.terminal && entry.id !== protectedId);
  const evictableBytes = evictable.reduce((sum, entry) => sum + entry.size, 0);
  if (total - evictableBytes + outstanding + reserveBytes > quotaBytes)
    throw new RunFailure("capacity_exceeded", "Durable journal quota is exhausted", {
      usedBytes: total + outstanding + reserveBytes,
      quotaBytes,
    });
  evictable.sort((a, b) =>
    a.updatedAt < b.updatedAt ? -1 : a.updatedAt > b.updatedAt ? 1 : a.id < b.id ? -1 : 1,
  );
  for (const entry of evictable) {
    if (total + outstanding + reserveBytes <= quotaBytes) break;
    await rm(path.join(root, `${entry.id}.json`), { force: true });
    total -= entry.size;
  }
}

function strandDispatched(journal: WorkflowJournal) {
  for (const attempt of journal.attempts) {
    if (!stranded(attempt)) continue;
    attempt.state = "uncertain";
    attempt.observation = {
      kind: "uncertain",
      error: { code: "transport_lost", message: "Controller lost after dispatch intent; no retry" },
    };
  }
}

function interrupt(journal: WorkflowJournal) {
  journal.state = "interrupted";
  strandDispatched(journal);
}

// Shared cancellation transitions for stop and halt: running children get cancellation
// requests; never-dispatched capacity waits revert to pending so completion cannot
// deadlock on a cancellation that has no child to settle it.
function cancelCommitted(journal: WorkflowJournal) {
  for (const attempt of journal.attempts) {
    if (attempt.state === "running") {
      attempt.state = "cancellation_requested";
      attempt.cancellationRequestedAt ??= now();
    } else if (attempt.state === "waiting_for_capacity") {
      attempt.state = "pending";
    }
  }
}

function statusOf(journal: WorkflowJournal) {
  return {
    id: journal.id,
    scope: journal.scope,
    origin: journal.origin,
    state: journal.state,
    plan: journal.plan,
    ...(journal.definition
      ? {
          definition: {
            name: journal.definition.name,
            scope: journal.definition.scope,
            sha256: journal.definition.sha256,
          },
        }
      : {}),
    ...(journal.effectiveSettings !== undefined
      ? { effectiveSettings: journal.effectiveSettings }
      : {}),
    steps: currentAttempts(journal).map((attempt) => {
      const { result: _result, ...provenance } = attempt.observation ?? {};
      return {
        id: attempt.stepId,
        attemptId: attempt.id,
        state: attempt.state,
        ...(attempt.observation
          ? {
              provenance: { ...provenance, kind: provenanceOf(attempt) },
            }
          : {}),
        ...(attempt.attestation ? { attestation: attempt.attestation } : {}),
        // Full attempt history, oldest first: superseded attempts keep their state and error
        // evidence so the original uncertainty stays inspectable after a human decision.
        attempts: journal.attempts
          .filter((candidate) => candidate.stepId === attempt.stepId)
          .map((candidate) => ({
            id: candidate.id,
            state: candidate.state,
            ...(candidate.attestation ? { attestation: candidate.attestation } : {}),
            ...(candidate.observation?.error ? { error: candidate.observation.error } : {}),
          })),
        ...(attempt.effectiveSettings !== undefined
          ? { effectiveSettings: attempt.effectiveSettings }
          : {}),
      };
    }),
  };
}

function serialize<T>(active: Active, mutate: () => Promise<T>) {
  const operation = active.tail.then(mutate);
  active.tail = operation.catch(() => {});
  return operation;
}

export class WorkflowService {
  private active = new Map<string, Active>();
  private closing = false;
  private planning = 0;
  private planningControllers = new Set<AbortController>();
  /** Reservations held during launch or continuation before the run is registered as active. */
  private launching = 0;
  constructor(
    private profiles: Record<string, Profile>,
    private abortGraceMs: number,
    private planner: PlannerConfig | undefined,
    private capacity: ChildCapacity,
    private capacityWaitMs: number,
    /** Parallel plan steps per run; validated by the host before construction. */
    private parallelSteps: number,
    /** Concurrent workflow runs per service; validated by the host before construction. */
    private activeRuns: number,
    /** Durable journal quota in bytes; validated by the host before construction. */
    private journalQuotaBytes: number,
    /** Maximum steps per plan; validated by the host before construction. */
    private maxSteps: number = MAX_PLAN_STEPS,
    /** Per-step child deadline in ms; validated by the host before construction. */
    private stepDeadlineMs: number = STEP_DEADLINE_DEFAULT_MS,
    /** Serialized result byte limit; validated by the host before construction. */
    private resultLimitBytes: number = RESULT_LIMIT_DEFAULT_BYTES,
    /** Opt in to discovering file-backed subagent profiles from Pi prompt directories. */
    private discoverPromptProfiles = false,
  ) {}

  private resolveEligibleProfiles(ctx: ExtensionContext, scope: Scope): ResolvedProfiles {
    return resolveProfiles({
      hostProfiles: this.profiles,
      discoverPromptProfiles: this.discoverPromptProfiles,
      cwd: ctx.cwd,
      projectTrusted: ctx.isProjectTrusted?.() === true,
      includeProject: scope === "project",
    });
  }

  /** Largest journal this service's limits can legitimately write. */
  private journalByteLimit(): number {
    // The journal also carries plans and metadata beyond results, so a tiny configured
    // result limit must not make legitimately written journals unreadable: floor the cap
    // at the shipped-default bound.
    return Math.max(
      (this.maxSteps + 2) * this.resultLimitBytes + MAX_WORKFLOW_IMAGE_BYTES,
      (MAX_PLAN_STEPS + 2) * RESULT_LIMIT_DEFAULT_BYTES + MAX_WORKFLOW_IMAGE_BYTES,
    );
  }

  private assertNotClosing() {
    if (this.closing) throw new RunFailure("invalid_state", "Workflow service is shutting down");
  }

  private scopes(ctx: ExtensionContext): Scope[] {
    return ctx.isProjectTrusted?.() ? ["project", "user"] : ["user"];
  }

  async recover(ctx: ExtensionContext) {
    for (const scope of this.scopes(ctx)) {
      let location: Location;
      let files: string[];
      try {
        location = await storage(ctx, scope);
        files = await readdir(location.root);
      } catch {
        continue;
      }
      for (const file of files) {
        const id = file.slice(0, -5);
        if (!file.endsWith(".json") || !uuid.test(id)) continue;
        try {
          if (unfinished(await load(location, id, this.journalByteLimit()))) {
            await this.interruptOrStop(location, id);
            continue;
          }
          // A terminal journal can still carry stranded evidence: a controller that died
          // between writing the run state and the sibling settle leaves dispatched
          // attempts without observations. Normalize them to uncertain on startup.
          await this.strandOrphans(location, id);
        } catch {
          // Recovery of one journal must not block startup or the remaining runs.
        }
      }
    }
  }

  private async interruptOrStop(location: Location, id: string) {
    const lease = await acquire(location.root, id);
    try {
      const journal = await load(location, id, this.journalByteLimit());
      if (unfinished(journal)) {
        interrupt(journal);
        await persist(lease, journal);
      }
      return journal;
    } finally {
      await release(lease);
    }
  }

  private async strandOrphans(location: Location, id: string) {
    const journal = await load(location, id, this.journalByteLimit());
    if (!journal.attempts.some(stranded)) return;
    const lease = await acquire(location.root, id);
    try {
      const current = await load(location, id, this.journalByteLimit());
      if (current.attempts.some(stranded)) {
        strandDispatched(current);
        await persist(lease, current);
      }
      return current;
    } finally {
      await release(lease);
    }
  }

  /**
   * Takes over an interrupted run: reclaims the fenced lease, revalidates every step's
   * workspace and profile against the current host, and redispatches only work that was
   * never verified. Verified outputs are reused from the frozen snapshot; uncertain
   * attempts wait for a human recovery decision and never redispatch on their own.
   */
  private async continueRun(ctx: ExtensionContext, location: Location, id: string) {
    const held = this.active.get(id);
    if (held?.lease.root === location.root && (await live(held.lease)))
      throw new RunFailure(
        "invalid_state",
        "Workflow run is still active; stop it before continuing",
      );
    const lease = await acquire(location.root, id);
    let executing = false;
    try {
      const journal = await load(location, id, this.journalByteLimit());
      if (unfinished(journal)) {
        interrupt(journal);
        await persist(lease, journal);
      }
      // Only never-dispatched work can continue. Uncertain evidence requires an explicit
      // human recovery decision and never redispatches on its own.
      const undecided = journal.plan.steps.flatMap((step) => {
        const attempt = currentAttempt(journal, step.id);
        return attempt?.state === "uncertain" ? [{ step, attempt }] : [];
      });
      if (undecided.length > 0)
        throw new RunFailure(
          "human_decision_required",
          "Uncertain attempts require a human recovery decision",
          {
            pendingControls: undecided.map(({ step, attempt }) => ({
              stepId: step.id,
              attemptId: attempt.id,
              options: ["abandon", "attest", "retry"],
            })),
          },
        );
      // A failed run is a terminal verdict: continue never dispatches its remaining work.
      // Recovery decisions still apply (they record human evidence), but new dispatch
      // belongs to a new run.
      if (journal.state === "failed") return statusOf(journal);
      const states = journal.plan.steps.map((step) => currentAttempt(journal, step.id)?.state);
      if (!states.some((state) => state === "pending" || state === "waiting_for_capacity")) {
        // A run whose every current attempt is verified is complete; nothing remains to
        // dispatch. Unverified leftovers keep their honest state.
        if (states.every(isVerified)) {
          journal.state = "completed";
          await persist(lease, journal);
        }
        return statusOf(journal);
      }
      // Revalidate the trusted workspace and profile for every step at takeover, before
      // any dispatch: a profile that vanished or a workspace that moved rejects the run.
      const base =
        location.scope === "project"
          ? await canonicalProjectRoot(ctx.cwd)
          : await realpath(ctx.cwd);
      const projectTrusted = ctx.isProjectTrusted?.() === true;
      const eligibleProfiles = this.resolveEligibleProfiles(ctx, location.scope);
      const resolved = new Map<string, ResolvedStep>();
      for (const step of journal.plan.steps) {
        const frozen =
          journal.effectiveSettings ?? currentAttempt(journal, step.id)?.effectiveSettings;
        if (frozen === undefined)
          throw new RunFailure("result_unavailable", "Workflow run is missing its frozen settings");
        let configured: Profile | undefined;
        if (frozen.profileIdentity !== undefined) {
          configured = assertFileProfileIdentity(
            frozen.profileIdentity,
            step.profile,
            eligibleProfiles,
            this.profiles,
            projectTrusted,
            location.scope,
          ).profile;
        } else {
          configured = Object.hasOwn(this.profiles, step.profile)
            ? this.profiles[step.profile]
            : undefined;
          if (!configured) throw new RunFailure("invalid_request", "Unavailable workflow profile");
        }
        let frozenRealpath: string;
        try {
          frozenRealpath = await realpath(frozen.cwd);
        } catch {
          // The workspace is gone: a vanished directory is no longer a trusted base.
          throw new RunFailure("unauthorized", "Workflow workspace is no longer trusted");
        }
        if (frozenRealpath !== frozen.cwd || !(await withinBase(base, frozen.cwd)))
          throw new RunFailure("unauthorized", "Workflow workspace is no longer trusted");
        // Re-resolve the step's workspace request exactly as launch did — the step's own
        // request, else the recorded run-level request — and require it to still point at the
        // frozen workspace. Frozen tool policies are validated against the Pi child inventory
        // before they are applied at dispatch.
        const cwdRequest = step.settings?.cwd ?? journal.cwdRequest;
        const profileBase = await realpath(configured.cwd);
        const revalidated = await resolveStepCwd(cwdRequest, base, profileBase);
        if (revalidated !== frozen.cwd)
          throw new RunFailure("unauthorized", "Workflow workspace policy changed since launch");
        const profile = {
          ...configured,
          args: [...(configured.args ?? [])],
          env: { ...(configured.env ?? process.env) },
        };
        profile.args = policyProfileArgs(profile, frozen.tools);
        // The frozen settings are the run's record: dispatch uses the recorded CLI path so
        // status and journal stay honest about what the run authorized. Args and env are not
        // recorded in the journal, so they come from the current profile configuration.
        profile.cliPath = frozen.cliPath;
        profile.cwd = frozen.cwd;
        resolved.set(step.id, {
          profile,
          environment: configured.env ? "configured" : "inherited",
          settings: frozen,
          cwdRequest,
          base,
          profileBase,
        });
      }
      journal.state = "active";
      const active: Active = {
        lease,
        journal,
        isProjectTrusted: () => ctx.isProjectTrusted?.() === true,
        controllers: new Map(journal.plan.steps.map((step) => [step.id, new AbortController()])),
        drivers: new Map(),
        committed: 0,
        waiters: new Set(),
        resolved,
        tail: Promise.resolve(),
        done: Promise.resolve(),
        resumed: true,
      };
      if (this.active.size + this.launching >= this.activeRuns)
        throw new RunFailure("capacity_exceeded", "Workflow runs are at capacity");
      this.launching++;
      try {
        // Do not let stop or shutdown start a journal write until activation has
        // finished and execute() owns the lease. Reserve capacity without publishing.
        await persist(lease, journal);
        this.assertNotClosing();
        this.active.set(id, active);
        active.done = this.execute(active);
        executing = true;
        void active.done.catch(() => {});
        return statusOf(journal);
      } finally {
        this.launching--;
      }
    } finally {
      if (!executing) await release(lease).catch(() => {});
    }
  }

  /**
   * Human-only recovery decision on an uncertain attempt: attest records a typed human
   * attestation as a new attempt and preserves the original evidence; retry queues a new
   * attempt after an explicit duplicate-effect acknowledgment; abandon closes the attempt
   * and fails the run. The model-facing tool never reaches this path.
   */
  private async recoverRun(
    location: Location,
    journal: WorkflowJournal,
    params: Extract<WorkflowCommand, { action: "recover" }>["params"],
  ) {
    if (!journal.plan.steps.some((candidate) => candidate.id === params.stepId))
      throw new RunFailure("invalid_request", "Unknown workflow step");
    if (
      journal.attempts.find((attempt) => attempt.id === params.attemptId)?.stepId !==
        params.stepId ||
      !isCurrentUncertain(journal, params.stepId, params.attemptId)
    )
      throw new RunFailure(
        "invalid_state",
        "Attempt is not a current uncertain attempt for this step",
      );
    if (params.decision === "retry" && params.acknowledgeDuplicateEffects !== true)
      throw new RunFailure(
        "invalid_request",
        "Retry dispatches the step again and can duplicate side effects; acknowledge with acknowledgeDuplicateEffects",
      );
    const lease = await acquire(location.root, journal.id);
    try {
      const current = await load(location, journal.id, this.journalByteLimit());
      const decided = current.attempts.find((attempt) => attempt.id === params.attemptId);
      if (!decided || !isCurrentUncertain(current, params.stepId, params.attemptId))
        throw new RunFailure(
          "invalid_state",
          "Attempt is no longer a current uncertain attempt for this step",
        );
      if (params.decision === "attest") {
        const actor = params.actor;
        const evidence = params.evidence;
        const result = params.result;
        if (!actor || !evidence || result === undefined)
          throw new RunFailure(
            "invalid_request",
            "Attestation requires actor, evidence, and result",
          );
        if (Buffer.byteLength(result) > this.resultLimitBytes)
          throw new RunFailure("result_invalid", "Attested result exceeds the byte limit");
        const step = current.plan.steps.find((candidate) => candidate.id === params.stepId);
        const violation = step === undefined ? undefined : this.schemaViolation(step, result);
        if (violation !== undefined)
          throw new RunFailure("result_invalid", `Attested result is invalid: ${violation}`);
        const now = new Date().toISOString();
        current.attempts.push({
          id: randomUUID(),
          stepId: params.stepId,
          state: "succeeded_attested",
          intentAt: now,
          generation: lease.generation,
          attestation: { actor, attestedAt: now, evidence },
          observation: { kind: "observed", result },
          ...(decided.effectiveSettings !== undefined
            ? { effectiveSettings: decided.effectiveSettings }
            : {}),
        });
      } else if (params.decision === "retry") {
        current.attempts.push({
          id: randomUUID(),
          stepId: params.stepId,
          state: "pending",
          generation: lease.generation,
          ...(decided.effectiveSettings !== undefined
            ? { effectiveSettings: decided.effectiveSettings }
            : {}),
        });
      } else {
        decided.state = "abandoned";
        current.state = "failed";
      }
      await persist(lease, current);
      if (params.decision === "retry")
        // The duplicate-effect warning is part of the decision record: a retry response always
        // restates that dispatching the queued attempt can duplicate side effects.
        return {
          ...statusOf(current),
          notice:
            "Queued a new attempt for this step; dispatching it can duplicate side effects. The run was not resumed — call continue to dispatch it explicitly.",
        };
      return statusOf(current);
    } finally {
      await release(lease);
    }
  }

  private async locate(ctx: ExtensionContext, id: string) {
    for (const scope of this.scopes(ctx)) {
      const location = await storage(ctx, scope);
      try {
        return { location, journal: await load(location, id, this.journalByteLimit()) };
      } catch (error) {
        if (!isUnknownRun(error)) throw error;
      }
    }
    throw new RunFailure("unknown_run", "Unknown workflow run");
  }

  private async launch(
    request: Launch,
    ctx: ExtensionContext,
    sessionId: string,
    signal: AbortSignal | undefined,
    planningAccess: PlanningAccess,
    consent?: ConsentPrompt,
    attachments?: ImageContent[],
  ) {
    const { scope, source, settings: runSettings } = structuredClone(request);
    const images = snapshotImages(attachments);
    // Authorize the scope and validate caller-controlled inputs and settings before any model
    // call; instruction sources plan only after this passes.
    assertProjectTrusted(ctx, scope);
    const runTools = validateToolPolicy(runSettings?.tools, "Workflow run settings.tools");
    validateAvailableTools(runTools);
    const inputs = source.inputs;
    if (Buffer.byteLength(JSON.stringify(inputs)) > MAX_INPUT_BYTES)
      throw new RunFailure("invalid_request", "Workflow inputs exceed the size limit");
    const eligibleProfiles = this.resolveEligibleProfiles(ctx, scope);
    const planInstructions = (instructions: string) => {
      if (planningAccess === "disabled")
        throw new RunFailure(
          "unsupported_capability",
          "Workflow planning is available only through /ultracode",
        );
      return this.plan(instructions, inputs, ctx, scope, eligibleProfiles, signal, images);
    };
    // Fail fast on the active-run cap before definition lookup or planning work. The check
    // and the reservation are synchronous, so concurrent launches cannot double-book.
    if (this.active.size + this.launching >= this.activeRuns)
      throw new RunFailure("capacity_exceeded", "Workflow runs are at capacity");
    this.launching++;
    try {
      let definition: SavedDefinition | undefined;
      let definitionBytes: Buffer | undefined;
      let inputSchema: Record<string, unknown>;
      let steps: PlanSteps;
      let plannerGenerated = false;
      if (source.kind === "saved") {
        if (!DEFINITION_NAME.test(source.name))
          throw new RunFailure("invalid_request", "Invalid workflow definition name");
        // Name lookup prefers the project's own definition and falls back to user storage for
        // project scope only; user-scope launches read user storage alone. A definition that
        // exists but is malformed rejects the launch instead of falling back.
        const candidates: { scope: WorkflowScope; location: Location }[] = [];
        if (scope === "project")
          candidates.push({
            scope: "project",
            location: await storage(ctx, "project", false, ["definitions"]),
          });
        candidates.push({
          scope: "user",
          location: await storage(ctx, "user", false, ["definitions"]),
        });
        let found: { definition: SavedDefinition; bytes: Buffer } | undefined;
        for (const candidate of candidates) {
          const file = path.join(candidate.location.root, `${source.name}.json`);
          if (!(await exists(file))) continue;
          const { bytes, value } = await readDefinitionFile(file);
          found = {
            bytes,
            definition: validateDefinition(
              value,
              source.name,
              candidate.scope,
              eligibleProfiles.profiles,
              this.maxSteps,
              (name) => {
                const diagnostic = eligibleProfiles.diagnostics.get(name);
                return diagnostic
                  ? profileDiagnosticFailure(diagnostic)
                  : new RunFailure("invalid_request", `Unavailable workflow profile: ${name}`);
              },
            ),
          };
          break;
        }
        if (!found) throw new RunFailure("invalid_request", "Unknown workflow definition");
        definition = found.definition;
        definitionBytes = found.bytes;
        inputSchema = definition.inputSchema;
        validateInputs(inputs, inputSchema);
        if (definition.source.kind === "instructions") {
          // Saved instructions skip the predeclared plan and go through the bounded planner.
          plannerGenerated = true;
          steps = await planInstructions(definition.source.instructions);
        } else {
          steps = definition.source.plan.steps;
        }
      } else {
        inputSchema = {};
        plannerGenerated = true;
        steps = await planInstructions(source.instructions);
      }
      // Resolve every step's profile, workspace, and tool policy before any workflow state
      // exists: a per-step policy failure rejects the launch before journal creation.
      const base =
        scope === "project" ? await canonicalProjectRoot(ctx.cwd) : await realpath(ctx.cwd);
      const resolved = new Map<string, ResolvedStep>();
      for (const step of steps) {
        const configured = Object.hasOwn(eligibleProfiles.profiles, step.profile)
          ? eligibleProfiles.profiles[step.profile]
          : undefined;
        if (!configured) {
          const diagnostic = eligibleProfiles.diagnostics.get(step.profile);
          if (diagnostic)
            throw profileDiagnosticFailure(
              diagnostic,
              plannerGenerated ? "planner_failed" : "invalid_request",
            );
          throw new RunFailure("invalid_request", "Unavailable workflow profile");
        }
        const fileProfile = eligibleProfiles.fileProfiles.get(step.profile);
        const profile = {
          ...configured,
          args: [...(configured.args ?? [])],
          env: { ...(configured.env ?? process.env) },
        };
        const environment = configured.env ? "configured" : "inherited";
        // Deny wins: denies union across the run and step layers, the most specific explicit
        // allowlist wins, and the effective allowlist subtracts the deny union. This is
        // declarative policy, not an OS sandbox.
        validateAvailableTools(step.settings?.tools, plannerGenerated ? "planner" : "request");
        const profileTools = parseProfileToolPolicy(configured);
        const declaredTools = resolveToolPolicy(
          resolveToolPolicy(profileTools, runTools),
          step.settings?.tools,
        );
        const cwdRequest = step.settings?.cwd ?? runSettings?.cwd;
        const profileBase = await realpath(configured.cwd);
        profile.cliPath = path.resolve(profileBase, profile.cliPath ?? defaultCliPath);
        profile.cwd = await resolveStepCwd(cwdRequest, base, profileBase);
        const defaultTools = defaultToolsForProfile(profile, ctx.isProjectTrusted?.() === true);
        validateAvailableTools({ allow: defaultTools });
        const effectiveTools = effectiveToolPolicy(declaredTools, defaultTools);
        profile.args = policyProfileArgs(profile, effectiveTools);
        resolved.set(step.id, {
          profile,
          environment,
          settings: {
            profile: step.profile,
            cwd: profile.cwd,
            cliPath: profile.cliPath,
            customArguments: profile.args.length > 0,
            environment,
            allowConfirm: profile.allowConfirm === true,
            timeoutMs: this.stepDeadlineMs,
            abortGraceMs: this.abortGraceMs,
            ...(effectiveTools !== undefined ? { tools: effectiveTools } : {}),
            ...(fileProfile !== undefined ? { profileIdentity: fileProfile.identity } : {}),
          },
          cwdRequest,
          base,
          profileBase,
        });
      }
      // Session-routing consent stands between resolution and every durable or
      // dispatched effect: the prepared plan and its enforceable limits are shown
      // and approved before a journal, lease, or child exists. Decline is a typed
      // pre-dispatch failure, never a partial run.
      if (consent !== undefined) {
        const preparedSteps = steps.flatMap((step) => {
          const resolvedStep = resolved.get(step.id);
          return resolvedStep === undefined
            ? []
            : [
                {
                  id: step.id,
                  prompt: step.prompt,
                  profile: step.profile,
                  dependsOn: [...step.dependsOn],
                  settings: resolvedStep.settings,
                  ...(step.resultRefs !== undefined ? { resultRefs: step.resultRefs } : {}),
                  ...(step.outputSchema !== undefined ? { outputSchema: step.outputSchema } : {}),
                },
              ];
        });
        if (preparedSteps.length !== steps.length)
          throw new RunFailure("internal_error", "Resolved launch steps are incomplete");
        const limits: LaunchLimits = {
          maxSteps: this.maxSteps,
          parallelSteps: this.parallelSteps,
          activeRuns: this.activeRuns,
          childSlots: this.capacity.limit,
          capacityWaitMs: this.capacityWaitMs,
          stepDeadlineMs: this.stepDeadlineMs,
          resultLimitBytes: this.resultLimitBytes,
          abortGraceMs: this.abortGraceMs,
          journalQuotaBytes: this.journalQuotaBytes,
        };
        const approved = await consent({ scope, steps: preparedSteps, limits });
        if (!approved)
          throw new RunFailure("consent_declined", "Workflow launch declined before dispatch");
        this.assertNotClosing();
      }
      const location = await storage(ctx, scope, true);
      const id = randomUUID();
      const lease = await acquire(location.root, id);
      const stamp = now();
      const singleStepSettings =
        steps.length === 1 ? resolved.get(steps[0].id)?.settings : undefined;
      const journal: WorkflowJournal = {
        version: 1,
        id,
        scope,
        origin: { sessionId, cwd: location.originCwd },
        // The run-level cwd request, when one was given; continue re-resolves it against the
        // current trusted base exactly as launch did.
        ...(runSettings?.cwd !== undefined ? { cwdRequest: runSettings.cwd } : {}),
        state: "active",
        plan: {
          version: 1,
          scope,
          inputs: structuredClone(inputs),
          inputSchema,
          steps,
        },
        ...(definition !== undefined && definitionBytes !== undefined
          ? {
              definition: {
                name: definition.name,
                scope: definition.scope,
                sha256: definitionSha256(definitionBytes),
                snapshot: definition,
              },
            }
          : {}),
        // Single-step journals keep the run-level settings shape; multi-step journals carry
        // per-attempt settings frozen at this resolution instead.
        ...(singleStepSettings !== undefined ? { effectiveSettings: singleStepSettings } : {}),
        ...(images ? { images } : {}),
        attempts: steps.map((step) => ({
          id: randomUUID(),
          stepId: step.id,
          state: "pending" as const,
          // Multi-step attempts carry their settings frozen at launch resolution, so
          // pending steps also report effective settings before dispatch.
          ...(singleStepSettings === undefined
            ? { effectiveSettings: resolved.get(step.id)?.settings }
            : {}),
          generation: lease.generation,
        })),
        createdAt: stamp,
        updatedAt: stamp,
      };
      try {
        await persist(lease, journal);
        await assertLease(lease);
        this.assertNotClosing();
        // Reserve each step's result headroom so the quota still holds after results land.
        await enforceQuota(
          location.root,
          id,
          this.journalQuotaBytes,
          steps.length * this.resultLimitBytes,
          this.resultLimitBytes,
        );
        this.assertNotClosing();
      } catch (error) {
        // A rejected launch leaves no journal behind: drop the freshly persisted file
        // (absent when persistence itself failed) and release the lease generation.
        await rm(path.join(location.root, `${id}.json`), { force: true });
        await release(lease);
        throw error;
      }
      const active: Active = {
        lease,
        isProjectTrusted: () => ctx.isProjectTrusted?.() === true,
        controllers: new Map(steps.map((step) => [step.id, new AbortController()])),
        drivers: new Map(),
        committed: 0,
        waiters: new Set(),
        resolved,
        journal,
        tail: Promise.resolve(),
        done: Promise.resolve(),
      };
      this.active.set(id, active);
      active.done = this.execute(active);
      void active.done.catch(() => {});
      return { id, scope, planStatus: "ready" as const, state: journal.state };
    } finally {
      // The reservation is held only until active.set; there is no await between the
      // registration and this decrement, so the run is counted exactly once either way.
      this.launching--;
    }
  }

  private async plan(
    instructions: string,
    inputs: Record<string, unknown>,
    ctx: ExtensionContext,
    scope: Scope,
    eligibleProfiles: ResolvedProfiles,
    signal?: AbortSignal,
    images?: ImageContent[],
  ): Promise<PlanSteps> {
    if (!this.planner)
      throw new RunFailure(
        "unsupported_capability",
        "Workflow planning requires a configured planner profile",
      );
    this.assertNotClosing();
    if (this.planning >= plannerSlots)
      throw new RunFailure("capacity_exceeded", "Workflow planner is at capacity");
    this.planning++;
    const controller = new AbortController();
    this.planningControllers.add(controller);
    const relay = () => controller.abort();
    try {
      signal?.addEventListener("abort", relay, { once: true });
      if (signal?.aborted) controller.abort();
      const base =
        scope === "project" ? await canonicalProjectRoot(ctx.cwd) : await realpath(ctx.cwd);
      const steps = await planWithPlanner(
        this.planner,
        instructions,
        inputs,
        eligibleProfiles.profiles,
        base,
        this.abortGraceMs,
        this.resultLimitBytes,
        this.maxSteps,
        controller.signal,
        images,
        eligibleProfiles.diagnostics,
      );
      // A planner reply that lands after shutdown cannot start a run.
      this.assertNotClosing();
      return steps;
    } finally {
      signal?.removeEventListener("abort", relay);
      this.planningControllers.delete(controller);
      this.planning--;
    }
  }

  private async execute(active: Active) {
    try {
      // Register every driver before any driver body starts: plan steps are author order,
      // not topological, and a dependent must find its dependency's driver promise.
      for (const step of active.journal.plan.steps) {
        active.drivers.set(
          step.id,
          Promise.resolve().then(() => this.driveStep(active, step)),
        );
      }
      await Promise.all([...active.drivers.values()]);
      // stopping maps to stopped even with never-dispatched pending leftovers; those steps
      // stay honestly pending instead of receiving fabricated observations. An attempt that
      // ended uncertain keeps that evidence even though the run reports the stop.
      await serialize(active, async () => {
        if (active.journal.state === "stopping") active.journal.state = "stopped";
        else if (active.resumed && active.journal.state === "active")
          // A resumed run ends where its evidence ends: every current attempt verified
          // completes the run; any unverified step leaves it honestly failed.
          active.journal.state = allStepsVerified(active.journal) ? "completed" : "failed";
        await persist(active.lease, active.journal);
      });
    } catch {
      // A fenced journal must not leak the active-run reservation or reject stop().
    } finally {
      active.finished = true;
      this.active.delete(active.journal.id);
      try {
        await release(active.lease);
      } catch {
        // The lease is already fenced or released; there is nothing left to clean up.
      }
    }
  }

  private async driveStep(active: Active, step: WorkflowStep) {
    const controller = active.controllers.get(step.id);
    if (!controller) return;
    try {
      // A verified attempt is reused from the frozen snapshot; a resumed run never
      // redispatches work that already has an observed or attested outcome.
      const verified = currentAttempt(active.journal, step.id)?.state;
      if (isVerified(verified)) return;
      // Dependencies must have succeeded while the run is still active; otherwise the
      // dependent never dispatches and its attempt stays honestly pending.
      for (const dep of step.dependsOn) {
        const dependency = active.drivers.get(dep);
        if (dependency) await dependency;
        const depState = currentAttempt(active.journal, dep)?.state;
        if (!isVerified(depState)) return;
        if (active.journal.state !== "active") return;
      }
      const acquired = await this.acquireCapacity(active, step, controller);
      if (acquired !== "acquired") return;
      try {
        let prompt: string;
        try {
          prompt = this.materializePrompt(active, step);
        } catch (error) {
          await this.failStep(active, step, error);
          return;
        }
        const resolved = active.resolved.get(step.id);
        if (!resolved) return;
        // The dispatch intent is persisted before the child spawns so a crash after this
        // point leaves uncertain evidence instead of a silently missing step. A stop or halt
        // landing during materialization prevents the dispatch entirely.
        const dispatched = await serialize(active, async () => {
          if (active.journal.state !== "active") return false;
          const current = currentAttempt(active.journal, step.id);
          if (!current || (current.state !== "pending" && current.state !== "waiting_for_capacity"))
            return false;
          current.state = "running";
          current.intentAt = now();
          await persist(active.lease, active.journal);
          return true;
        });
        if (!dispatched) return;
        // Final policy fence: revalidate the workspace, profile, and frozen tool policy
        // immediately before dispatch so a workspace, profile, or CLI swapped in after
        // validation cannot receive the child under the frozen settings. Revalidation
        // only checks the current profile against the frozen policy; the child still
        // dispatches with the resolved snapshot, so nothing can widen past it.
        let dispatchWorkspace: string;
        try {
          dispatchWorkspace = await resolveStepCwd(
            resolved.cwdRequest,
            resolved.base,
            resolved.profileBase,
          );
          let currentProfile: Profile | undefined;
          if (resolved.settings.profileIdentity !== undefined) {
            const projectTrusted = active.isProjectTrusted();
            const currentProfiles = resolveProfiles({
              hostProfiles: this.profiles,
              discoverPromptProfiles: this.discoverPromptProfiles,
              cwd: resolved.profileBase,
              projectTrusted,
              includeProject: active.journal.scope === "project",
            });
            currentProfile = assertFileProfileIdentity(
              resolved.settings.profileIdentity,
              step.profile,
              currentProfiles,
              this.profiles,
              projectTrusted,
              active.journal.scope,
            ).profile;
          } else {
            currentProfile = Object.hasOwn(this.profiles, step.profile)
              ? this.profiles[step.profile]
              : undefined;
          }
          if (currentProfile === undefined || dispatchWorkspace !== resolved.settings.cwd)
            throw new RunFailure(
              "unauthorized",
              "Workflow workspace policy changed before dispatch",
            );
          const currentBase = await realpath(currentProfile.cwd);
          const currentCliPath = path.resolve(
            currentBase,
            currentProfile.cliPath ?? defaultCliPath,
          );
          if (currentBase !== resolved.profileBase || currentCliPath !== resolved.settings.cliPath)
            throw new RunFailure("unauthorized", "Workflow profile policy changed before dispatch");
          validateAvailableTools(resolved.settings.tools);
          policyProfileArgs(
            { ...currentProfile, args: [...(currentProfile.args ?? [])] },
            resolved.settings.tools,
          );
        } catch (error) {
          await this.failStep(
            active,
            step,
            error instanceof RunFailure && error.code === "unauthorized"
              ? error
              : new RunFailure(
                  "unauthorized",
                  "Workflow profile policy changed before dispatch",
                  error instanceof RunFailure ? { reason: error.code } : undefined,
                ),
          );
          return;
        }
        // A stop or halt landing during the fence recheck must not spawn a child for a
        // run already being torn down. The intent is recorded but no child exists, so
        // the step settles as cancelled without fabricating an outcome.
        if (controller.signal.aborted || active.journal.state !== "active") {
          await serialize(active, async () => {
            const current = currentAttempt(active.journal, step.id);
            if (
              current &&
              (current.state === "running" || current.state === "cancellation_requested")
            ) {
              current.state = "cancelled_observed";
              current.observation = { kind: "observed" };
              await persist(active.lease, active.journal);
            }
          }).catch(() => {});
          return;
        }
        // The lease fence covers dispatch as well as writes: a takeover landing after the
        // intent write must still stop this controller from spawning a child. The journal
        // is owned elsewhere and cannot be written, so nothing is recorded locally; the
        // takeover controller normalizes the stranded intent to uncertain.
        try {
          await assertLease(active.lease);
        } catch {
          this.halt(active);
          return;
        }
        const outcome = await runChild(
          resolved.profile,
          prompt,
          this.stepDeadlineMs,
          controller.signal,
          () => {},
          undefined,
          this.abortGraceMs,
          this.resultLimitBytes,
          active.journal.images,
        ).catch(
          (): Outcome => ({
            kind: "uncertain",
            error: { code: "transport_lost", message: "Could not observe the child outcome" },
            result: undefined,
          }),
        );
        await this.settle(active, step, outcome);
      } finally {
        // Release capacity only after the outcome is settled so wake-ups see honest state.
        this.capacity.release();
        active.committed--;
        this.notifyWake(active);
      }
    } catch (error) {
      // A driver must never reject; unexpected failures settle as internal errors.
      await this.failStep(active, step, error);
    }
  }

  /**
   * Reserves capacity for one step, first against the per-run parallel cap and then
   * against the shared child pool. Phase A is an ordering wait (it ends when a sibling
   * settles), so like a dependency wait it is unbounded and the attempt stays pending.
   * Phase B is resource contention: bounded by capacityWaitMs, expiry fails the step
   * with capacity_wait_expired. Returns "acquired" only after both phases pass.
   */
  private async acquireCapacity(
    active: Active,
    step: WorkflowStep,
    controller: AbortController,
  ): Promise<"acquired" | "expired" | "halted"> {
    for (;;) {
      if (active.journal.state !== "active") return "halted";
      if (controller.signal.aborted) return "halted";
      if (active.committed < this.parallelSteps) break;
      await this.parkForWake(active, controller);
    }
    // Committed once between phases; no await between the check and the increment, so a
    // concurrent settle cannot over-commit the run cap.
    active.committed++;
    // Phase B: the shared child pool, bounded by capacityWaitMs with one absolute
    // deadline. The deadline is monotonic so wall-clock adjustments cannot extend or
    // shorten the bound.
    const deadline = performance.now() + this.capacityWaitMs;
    for (;;) {
      // Check the run state before anything else: a halt-woken waiter must not steal a
      // slot for an already-failed run. Past the deadline the bounded wait is over and
      // no further acquisition is attempted — a late release cannot extend it.
      if (active.journal.state !== "active") return "halted";
      if (performance.now() >= deadline) {
        active.committed--;
        this.notifyWake(active);
        await this.expireCapacityWait(active, step);
        return "expired";
      }
      if (this.capacity.tryAcquire()) return "acquired";
      const raced = await this.parkCapacity(active, step, deadline);
      if (raced === "acquired") return "acquired";
      if (raced === "halted") return "halted";
    }
  }

  /**
   * One bounded wait cycle for a shared child slot. Persists waiting_for_capacity once
   * per park cycle (re-parks skip the write so journal churn stays bounded), then races
   * pool releases, scheduler wakes, the deadline, and step aborts. A wake only reports
   * that a release may have happened; the caller loop's deadline-checked acquire is the
   * sole acquisition point, so a slot is never taken by a callback nobody tracks. Capacity
   * is rechecked right before parking, so a release landing during the journal-write await
   * is picked up instead of sleeping until the deadline.
   */
  private async parkCapacity(
    active: Active,
    step: WorkflowStep,
    deadline: number,
  ): Promise<"acquired" | "waited" | "halted"> {
    if (
      active.journal.state === "active" &&
      currentAttempt(active.journal, step.id)?.state === "pending"
    ) {
      await serialize(active, async () => {
        if (active.journal.state !== "active") return;
        const current = currentAttempt(active.journal, step.id);
        if (current?.state !== "pending") return;
        current.state = "waiting_for_capacity";
        await persist(active.lease, active.journal);
      }).catch(() => {
        // A fenced journal is being taken over; the rechecks below exit the park.
      });
    }
    if (active.journal.state !== "active") return "halted";
    if (currentAttempt(active.journal, step.id)?.state !== "waiting_for_capacity") return "halted";
    const controller = active.controllers.get(step.id);
    if (!controller || controller.signal.aborted) return "halted";
    // Recheck capacity right before parking: a release that landed during the journal
    // write above must not be missed until the next release. The deadline still binds:
    // a late release cannot extend an expired bounded wait.
    if (performance.now() < deadline && this.capacity.tryAcquire()) return "acquired";
    const cleanup: (() => void)[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const raced = await Promise.race([
        new Promise<"waited">((resolve) => {
          const registration = this.capacity.onChange();
          cleanup.push(registration.stop);
          // The wake only reports a release; the caller loop takes the slot under its
          // deadline check, so a lost race can never strand a phantom acquisition.
          void registration.promise.then(() => resolve("waited"));
        }),
        new Promise<"waited">((resolve) => {
          const wake = () => resolve("waited");
          active.waiters.add(wake);
          cleanup.push(() => {
            active.waiters.delete(wake);
          });
        }),
        new Promise<"halted">((resolve) => {
          const onAbort = () => resolve("halted");
          controller.signal.addEventListener("abort", onAbort, { once: true });
          cleanup.push(() => controller.signal.removeEventListener("abort", onAbort));
        }),
        new Promise<"waited">((resolve) => {
          // The timer only reports the deadline; the caller rechecks state, deadline, and
          // capacity, so no acquisition can land after the bound.
          timer = setTimeout(() => resolve("waited"), Math.max(0, deadline - performance.now()));
        }),
      ]);
      if (active.journal.state !== "active") {
        // A wake that lands as the run stops must not be mistaken for capacity opening.
        return "halted";
      }
      return raced;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      for (const undo of cleanup) undo();
    }
  }

  /** Waits for the next scheduler wake or step abort; the caller rechecks everything. */
  private parkForWake(active: Active, controller: AbortController): Promise<void> {
    return new Promise((resolve) => {
      const finish = () => {
        active.waiters.delete(wake);
        controller.signal.removeEventListener("abort", onAbort);
        resolve();
      };
      const wake = () => finish();
      const onAbort = () => finish();
      active.waiters.add(wake);
      controller.signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private async expireCapacityWait(active: Active, step: WorkflowStep) {
    await serialize(active, async () => {
      if (active.journal.state !== "active") return;
      const attempt = currentAttempt(active.journal, step.id);
      if (attempt?.state !== "waiting_for_capacity") return;
      attempt.state = "failed_observed";
      attempt.observation = {
        kind: "observed",
        error: {
          code: "capacity_wait_expired",
          message: "Workflow step waited too long for child capacity",
        },
      };
      active.journal.state = "failed";
      this.halt(active);
      await persist(active.lease, active.journal);
    }).catch(() => {});
  }

  private materializePrompt(active: Active, step: WorkflowStep) {
    if (step.resultRefs === undefined || step.resultRefs.length === 0) return step.prompt;
    // References keep declaration order and every reference materializes an entry, so
    // several references may target one dependency (for example distinct keys). Entries
    // are a bounded array, never a lookup table, so no reference can overwrite another.
    const entries: { stepId: string; provenance: "observed" | "attested"; value: unknown }[] = [];
    for (const ref of step.resultRefs) {
      const dependency = currentAttempt(active.journal, ref.stepId);
      const raw = isVerified(dependency?.state) ? dependency?.observation?.result : undefined;
      if (raw === undefined || dependency === undefined)
        throw new RunFailure("result_invalid", "Verified prerequisite result is unavailable");
      const depStep = active.journal.plan.steps.find((candidate) => candidate.id === ref.stepId);
      let value: unknown;
      if (ref.key !== undefined) {
        // A keyed reference JSON-parses the dependency result even without an outputSchema.
        const parsed = this.parsePrerequisite(raw);
        if (typeof parsed !== "object" || parsed === null || !Object.hasOwn(parsed, ref.key))
          throw new RunFailure(
            "result_invalid",
            "Verified prerequisite result is missing the referenced key",
          );
        value = (parsed as Record<string, unknown>)[ref.key];
      } else if (depStep?.outputSchema !== undefined) {
        // A schema-declaring dependency was JSON-validated at completion, so its raw result
        // is the serialized JSON value.
        value = this.parsePrerequisite(raw);
      } else {
        value = raw;
      }
      entries.push({
        stepId: ref.stepId,
        provenance: isAttested(dependency) ? "attested" : "observed",
        value,
      });
    }
    const prompt = `${step.prompt}\n\nVerified prerequisite results (JSON):\n${JSON.stringify(entries)}`;
    if (prompt.length > MAX_TEXT_LENGTH)
      throw new RunFailure("result_invalid", "Materialized workflow prompt exceeds the text limit");
    return prompt;
  }

  /** Parses a verified prerequisite result under strict-JSON rules. */
  private parsePrerequisite(raw: string) {
    const parsed = strictParseJson(raw);
    if (!parsed.ok)
      throw new RunFailure(
        "result_invalid",
        strictJsonErrorMessage("Verified prerequisite result", parsed.reason),
      );
    return parsed.value;
  }

  private schemaViolation(step: WorkflowStep, raw: string) {
    if (step.outputSchema === undefined) return undefined;
    const parsed = strictParseJson(raw);
    if (!parsed.ok) return strictJsonErrorMessage("Workflow step result", parsed.reason);
    if (!Value.Check(step.outputSchema as TSchema, parsed.value))
      return "Workflow step result does not match the declared output schema";
    return undefined;
  }

  private async settle(active: Active, step: WorkflowStep, outcome: Outcome) {
    await serialize(active, async () => {
      const attempt = currentAttempt(active.journal, step.id);
      if (!attempt) return;
      if (
        attempt.cancellationRequestedAt !== undefined &&
        outcome.error?.code === "invalid_state"
      ) {
        // Cancellation was requested (stop or a sibling halt) and the transport confirms the
        // child stopped; an uncertain outcome keeps that evidence.
        attempt.state = outcome.kind === "uncertain" ? "uncertain" : "cancelled_observed";
        attempt.observation = outcome;
      } else if (outcome.kind === "uncertain") {
        attempt.state = "uncertain";
        attempt.observation = outcome;
        if (active.journal.state === "active") {
          active.journal.state = "interrupted";
          this.halt(active);
        }
      } else if (outcome.result !== undefined && !outcome.error) {
        const violation = this.schemaViolation(step, outcome.result);
        if (violation !== undefined) {
          // Keep the raw result as honest evidence next to the schema error.
          attempt.state = "failed_observed";
          attempt.observation = {
            kind: "observed",
            result: outcome.result,
            error: { code: "result_invalid", message: violation },
          };
          if (active.journal.state === "active") {
            active.journal.state = "failed";
            this.halt(active);
          }
        } else {
          attempt.state = "succeeded_observed";
          attempt.observation = outcome;
          if (active.journal.state === "active" && allStepsVerified(active.journal))
            active.journal.state = "completed";
        }
      } else {
        attempt.state = "failed_observed";
        attempt.observation = outcome;
        if (active.journal.state === "active") {
          active.journal.state = "failed";
          this.halt(active);
        }
      }
      await persist(active.lease, active.journal);
    }).catch(() => {});
  }

  private async failStep(active: Active, step: WorkflowStep, error: unknown) {
    const failure =
      error instanceof RunFailure
        ? {
            code: error.code,
            message: error.message,
            ...(error.details !== undefined ? { details: error.details } : {}),
          }
        : { code: "internal_error" as const, message: "Workflow step could not be dispatched" };
    await serialize(active, async () => {
      // Only the first failure while the run is active settles; concurrent failures leave
      // the other attempt honestly pending.
      if (active.journal.state !== "active") return;
      const attempt = currentAttempt(active.journal, step.id);
      if (
        !attempt ||
        TERMINAL_STATES.has(attempt.state) ||
        attempt.state === "cancellation_requested"
      )
        return;
      attempt.state = "failed_observed";
      attempt.observation = { kind: "observed", error: failure };
      active.journal.state = "failed";
      this.halt(active);
      await persist(active.lease, active.journal);
    }).catch(() => {});
  }

  private halt(active: Active) {
    // Runs inside the failing settle's serialized mutation: one persist writes the settling
    // attempt plus every sibling mutation together.
    cancelCommitted(active.journal);
    for (const controller of active.controllers.values()) controller.abort();
    this.notifyWake(active);
  }

  private notifyWake(active: Active) {
    for (const wake of [...active.waiters]) wake();
  }

  private async stop(active: Active) {
    try {
      await serialize(active, async () => {
        if (active.finished || active.journal.state !== "active") return;
        active.journal.state = "stopping";
        cancelCommitted(active.journal);
        try {
          await persist(active.lease, active.journal);
        } finally {
          // Request cancellation even if the stopping state could not be persisted.
          for (const controller of active.controllers.values()) controller.abort();
          this.notifyWake(active);
        }
      });
    } finally {
      // The driver retains its lease until all child work has settled, including on error.
      await active.done;
    }
    return statusOf(active.journal);
  }

  /**
   * Command observer for a launched run: resolves with durable status after this service's
   * in-process driver settles. Unknown runs return undefined; a live durable status is an error.
   */
  async settledStatus(
    id: string,
    ctx: ExtensionContext,
  ): Promise<ReturnType<typeof statusOf> | undefined> {
    const active = this.active.get(id);
    if (active) await active.done;
    try {
      const { location, journal } = await this.locate(ctx, id);
      if (unfinished(journal)) {
        const snapshot = active?.journal ?? journal;
        if (unfinished(snapshot)) {
          const lease = active ? undefined : await latestLease(location.root, id);
          if (active || !lease || !(await live(lease))) interrupt(snapshot);
        }
        const status = statusOf(snapshot);
        throw new RunFailure("result_unavailable", "Durable workflow status is unavailable", {
          id,
          durable: false,
          state: status.state,
          steps: status.steps,
        });
      }
      // A terminal run state alone does not settle its attempts: a sibling's final
      // write can fail after the run state was persisted, leaving a dispatched
      // attempt (running, waiting, or cancellation_requested) stale in the journal.
      // Report durable status unavailable instead of presenting that stale attempt
      // as the run's final outcome. Never-dispatched attempts (pending or waiting
      // without intent) carry no child evidence and count as settled.
      const unsettled = currentAttempts(journal).some(
        (attempt) =>
          !TERMINAL_STATES.has(attempt.state) &&
          !(
            (attempt.state === "pending" || attempt.state === "waiting_for_capacity") &&
            attempt.intentAt === undefined
          ),
      );
      if (unsettled) {
        const status = statusOf(active?.journal ?? journal);
        throw new RunFailure("result_unavailable", "Durable workflow status is unavailable", {
          id,
          durable: false,
          state: status.state,
          steps: status.steps,
        });
      }
      return statusOf(journal);
    } catch (error) {
      if (isUnknownRun(error)) return undefined;
      throw error;
    }
  }

  async shutdown() {
    this.closing = true;
    for (const controller of this.planningControllers) controller.abort();
    const results = await Promise.allSettled(
      [...this.active.values()].map((active) => this.stop(active)),
    );
    const errors = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (errors.length) throw new AggregateError(errors, "Workflow shutdown failed");
  }

  async action(
    request: WorkflowCommand,
    ctx: ExtensionContext,
    sessionId: string,
    signal: AbortSignal | undefined,
    planningAccess: PlanningAccess,
    consent?: ConsentPrompt,
    images?: ImageContent[],
  ) {
    if (request.action === "launch")
      return success(
        "launch",
        await this.launch(request.params, ctx, sessionId, signal, planningAccess, consent, images),
      );
    const { id } = request.params;
    if (!uuid.test(id)) throw new RunFailure("invalid_request", "Invalid workflow ID");
    const { location, journal } = await this.locate(ctx, id);
    switch (request.action) {
      case "status": {
        if (unfinished(journal)) {
          const lease = await latestLease(location.root, id);
          if (!lease || !(await live(lease))) {
            const current = await load(location, id, this.journalByteLimit());
            if (unfinished(current)) interrupt(current);
            return success("status", statusOf(current));
          }
        }
        return success("status", statusOf(journal));
      }
      case "results": {
        // Items keep plan-step order; a schema-violating observation carries its raw result
        // alongside the error as honest evidence. stepId/attemptId filter the set, and
        // cursor/limit paginate it as an offset into the filtered items.
        const { stepId, attemptId, cursor, limit } = request.params;
        const offset = cursor === undefined ? 0 : Number(cursor);
        if (!Number.isSafeInteger(offset) || offset < 0)
          throw new RunFailure("invalid_request", "Workflow results cursor is invalid");
        // An explicit attemptId retrieves that retained attempt even after a newer one
        // superseded it; without one, results report the current attempt per step.
        const candidates = attemptId === undefined ? currentAttempts(journal) : journal.attempts;
        const filtered = candidates.filter(
          (attempt) =>
            (stepId === undefined || attempt.stepId === stepId) &&
            (attemptId === undefined || attempt.id === attemptId),
        );
        const page = filtered.slice(offset, limit === undefined ? undefined : offset + limit);
        const items = page.map((attempt) => {
          const { result, kind, error } = attempt.observation ?? {};
          if (
            result !== undefined &&
            Buffer.byteLength(JSON.stringify(result)) > this.resultLimitBytes
          )
            throw new RunFailure("result_invalid", "Workflow result exceeds the byte limit");
          const item = { stepId: attempt.stepId, attemptId: attempt.id };
          return result === undefined
            ? {
                ...item,
                unavailable: true,
                ...(kind && { provenance: kind }),
                ...(error && { error }),
              }
            : {
                ...item,
                provenance: provenanceOf(attempt),
                result,
                ...(error && { error }),
              };
        });
        const nextOffset = offset + items.length;
        return success("results", {
          items,
          ...(nextOffset < filtered.length ? { nextCursor: String(nextOffset) } : {}),
        });
      }
      case "stop": {
        // Even an interrupted snapshot can be undergoing continuation. Acquire the
        // lease and reload unless this controller already owns the registered run.
        const active = this.active.get(id);
        if (active?.lease.root === location.root) return success("stop", await this.stop(active));
        // A fully verified completed run cannot be resumed or recovered into more work.
        // Avoid creating a permanent lease generation for this idempotent no-op.
        if (
          journal.state === "completed" &&
          journal.plan.steps.every((step) => isVerified(currentAttempt(journal, step.id)?.state))
        )
          return success("stop", statusOf(journal));
        return success("stop", statusOf(await this.interruptOrStop(location, id)));
      }
      case "continue":
        return success("continue", await this.continueRun(ctx, location, id));
      case "recover":
        return success("recover", await this.recoverRun(location, journal, request.params));
    }
  }
}

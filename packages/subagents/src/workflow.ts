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
} from "node:fs/promises";
import path from "node:path";
import { type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import type { WorkflowRequest } from "./contract.js";
import {
  DEFINITION_NAME,
  definitionSha256,
  MAX_INPUT_BYTES,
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
import { type PlannerConfig, planWithPlanner } from "./planner.js";
import { RunFailure } from "./service.js";
import {
  defaultCliPath,
  type Outcome,
  type Profile,
  type RunError,
  runChild,
} from "./transport.js";

export type WorkflowAttemptState =
  | "pending"
  | "running"
  | "succeeded_observed"
  | "failed_observed"
  | "uncertain"
  | "cancellation_requested"
  | "cancelled_observed";
type WorkflowRunState = "active" | "interrupted" | "completed" | "failed" | "stopping" | "stopped";
type Launch = Extract<WorkflowRequest, { action: "launch" }>["params"];
type Scope = Launch["scope"];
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
type WorkflowJournal = {
  version: 1;
  id: string;
  scope: Scope;
  origin: { sessionId: string; cwd: string };
  state: WorkflowRunState;
  plan: FrozenPlan;
  /** Additive from the saved-definition release; journals written before it stay readable. */
  definition?: DefinitionIdentity;
  effectiveSettings: {
    profile: string;
    cwd: string;
    cliPath: string;
    customArguments: boolean;
    environment: "configured" | "inherited";
    allowConfirm: boolean;
    timeoutMs: number;
    abortGraceMs: number;
    tools?: ToolPolicy;
  };
  attempt: {
    id: string;
    stepId: string;
    state: WorkflowAttemptState;
    intentAt: string;
    generation: number;
    cancellationRequestedAt?: string;
    observation?: Outcome;
  };
  createdAt: string;
  updatedAt: string;
};
type Lease = { root: string; id: string; generation: number; pid: number };
type Active = {
  lease: Lease;
  controller: AbortController;
  journal: WorkflowJournal;
  tail: Promise<unknown>;
  done: Promise<void>;
  finished?: boolean;
};
const resultLimit = 1024 * 1024;
const deadlineMs = 600_000;
// Bounded planning children; launches beyond the cap are rejected before any child spawns.
const plannerSlots = 2;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const now = () => new Date().toISOString();
const success = <A extends WorkflowRequest["action"], R>(action: A, result: R) =>
  ({ version: 1, action, ok: true, result }) as const;
const runFile = (root: string, id: string) => path.join(root, `${id}.json`);
const leaseFile = (root: string, id: string, generation: number) =>
  path.join(root, `${id}.lease.${generation}`);
const releaseFile = (lease: Lease) =>
  `${leaseFile(lease.root, lease.id, lease.generation)}.released`;
const unfinished = (journal: WorkflowJournal) =>
  journal.state === "active" || journal.state === "stopping";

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
  journal.attempt.generation = lease.generation;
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

async function storage(
  ctx: ExtensionContext,
  scope: Scope,
  create = false,
  subdirs: readonly string[] = ["workflows"],
): Promise<Location> {
  if (scope === "project" && !ctx.isProjectTrusted?.())
    throw new RunFailure("unauthorized", "Project workflow storage requires a trusted project");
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

async function load(location: Location, id: string): Promise<WorkflowJournal> {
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
      if (info.size > 2 * resultLimit)
        throw new RunFailure("result_invalid", "Workflow journal exceeds the byte limit");
      journal = JSON.parse(await file.readFile("utf8"));
    } finally {
      await file.close();
    }
    if (journal.version !== 1 || journal.id !== id || !journal.attempt || !journal.origin)
      throw new RunFailure("result_unavailable", "Workflow journal is invalid");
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

function interrupt(journal: WorkflowJournal) {
  journal.state = "interrupted";
  journal.attempt.state = "uncertain";
  journal.attempt.observation = {
    kind: "uncertain",
    error: { code: "transport_lost", message: "Controller lost after dispatch intent; no retry" },
  };
}

function statusOf(journal: WorkflowJournal) {
  const { result: _result, ...provenance } = journal.attempt.observation ?? {};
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
    effectiveSettings: journal.effectiveSettings,
    steps: [
      {
        id: journal.attempt.stepId,
        attemptId: journal.attempt.id,
        state: journal.attempt.state,
        ...(journal.attempt.observation ? { provenance } : {}),
      },
    ],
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
  constructor(
    private profiles: Record<string, Profile>,
    private abortGraceMs: number,
    private planner?: PlannerConfig,
  ) {}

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
          if (!unfinished(await load(location, id))) continue;
          await this.interruptOrStop(location, id);
        } catch {
          // Recovery of one journal must not block startup or the remaining runs.
        }
      }
    }
  }

  private async interruptOrStop(location: Location, id: string) {
    const lease = await acquire(location.root, id);
    try {
      const journal = await load(location, id);
      if (unfinished(journal)) {
        interrupt(journal);
        await persist(lease, journal);
      }
      return journal;
    } finally {
      await release(lease);
    }
  }

  private async locate(ctx: ExtensionContext, id: string) {
    for (const scope of this.scopes(ctx)) {
      const location = await storage(ctx, scope);
      try {
        return { location, journal: await load(location, id) };
      } catch (error) {
        if (!(error instanceof RunFailure) || error.code !== "unknown_run") throw error;
      }
    }
    throw new RunFailure("unknown_run", "Unknown workflow run");
  }

  private async launch(
    request: Launch,
    ctx: ExtensionContext,
    sessionId: string,
    signal?: AbortSignal,
  ) {
    const { scope, source, settings: runSettings } = structuredClone(request);
    // Authorize the scope and validate caller-controlled inputs and settings before any model
    // call; instruction sources plan only after this passes.
    if (scope === "project" && !ctx.isProjectTrusted?.())
      throw new RunFailure("unauthorized", "Project workflow storage requires a trusted project");
    const runTools = validateToolPolicy(runSettings?.tools, "Workflow run settings.tools");
    const inputs = source.inputs;
    if (Buffer.byteLength(JSON.stringify(inputs)) > MAX_INPUT_BYTES)
      throw new RunFailure("invalid_request", "Workflow inputs exceed the size limit");
    let definition: SavedDefinition | undefined;
    let definitionBytes: Buffer | undefined;
    let inputSchema: Record<string, unknown>;
    let steps: PlanSteps;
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
          definition: validateDefinition(value, source.name, candidate.scope, this.profiles),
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
        steps = await this.plan(definition.source.instructions, inputs, ctx, scope, signal);
      } else {
        steps = definition.source.plan.steps;
      }
    } else {
      inputSchema = {};
      steps = await this.plan(source.instructions, inputs, ctx, scope, signal);
    }
    if (steps.length > 1)
      throw new RunFailure(
        "unsupported_capability",
        "Dependent-step execution is not supported in this release",
      );
    const step = steps[0];
    const configured = this.profiles[step.profile];
    if (!configured) throw new RunFailure("invalid_request", "Unavailable workflow profile");
    const profile = {
      ...configured,
      args: [...(configured.args ?? [])],
      env: { ...(configured.env ?? process.env) },
    };
    const environment = configured.env ? "configured" : "inherited";
    const location = await storage(ctx, scope, true);
    const base = scope === "project" ? location.originCwd : await realpath(ctx.cwd);
    const profileBase = await realpath(configured.cwd);
    // Deny wins: denies union across the run and step layers, the most specific explicit
    // allowlist wins, and the effective allowlist subtracts the deny union. This is
    // declarative policy, not an OS sandbox.
    const effectiveTools = resolveToolPolicy(runTools, step.settings?.tools);
    const cwdRequest = step.settings?.cwd ?? runSettings?.cwd;
    profile.cliPath = path.resolve(profileBase, profile.cliPath ?? defaultCliPath);
    profile.cwd = await resolveStepCwd(cwdRequest, base, profileBase);
    const id = randomUUID();
    const lease = await acquire(location.root, id);
    const stamp = now();
    const journal: WorkflowJournal = {
      version: 1,
      id,
      scope,
      origin: { sessionId, cwd: location.originCwd },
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
      effectiveSettings: {
        profile: step.profile,
        cwd: profile.cwd,
        cliPath: profile.cliPath,
        customArguments: profile.args.length > 0,
        environment,
        allowConfirm: profile.allowConfirm === true,
        timeoutMs: deadlineMs,
        abortGraceMs: this.abortGraceMs,
        ...(effectiveTools !== undefined ? { tools: effectiveTools } : {}),
      },
      attempt: {
        id: randomUUID(),
        stepId: step.id,
        state: "running",
        intentAt: stamp,
        generation: lease.generation,
      },
      createdAt: stamp,
      updatedAt: stamp,
    };
    try {
      await persist(lease, journal);
      await assertLease(lease);
      if (this.closing) throw new RunFailure("invalid_state", "Workflow service is shutting down");
      // Final policy fence: revalidate the workspace immediately before dispatch so a
      // workspace swapped in after validation cannot receive the child.
      const dispatchWorkspace = await resolveStepCwd(cwdRequest, base, profileBase);
      if (dispatchWorkspace !== profile.cwd || !Object.hasOwn(this.profiles, step.profile)) {
        journal.state = "failed";
        journal.attempt.state = "failed_observed";
        journal.attempt.observation = {
          kind: "observed",
          error: {
            code: "unauthorized",
            message: "Workflow workspace policy changed before dispatch",
          },
        };
        await persist(lease, journal);
        throw new RunFailure("unauthorized", "Workflow workspace policy changed before dispatch");
      }
    } catch (error) {
      await release(lease);
      throw error;
    }
    const controller = new AbortController();
    const running = runChild(
      profile,
      step.prompt,
      deadlineMs,
      controller.signal,
      () => {},
      undefined,
      this.abortGraceMs,
      resultLimit,
    );
    const active: Active = {
      controller,
      journal,
      lease,
      tail: Promise.resolve(),
      done: Promise.resolve(),
    };
    this.active.set(id, active);
    active.done = this.observe(active, running);
    void active.done.catch(() => {});
    return { id, scope, planStatus: "ready" as const, state: journal.state };
  }

  private async plan(
    instructions: string,
    inputs: Record<string, unknown>,
    ctx: ExtensionContext,
    scope: Scope,
    signal?: AbortSignal,
  ): Promise<PlanSteps> {
    if (!this.planner)
      throw new RunFailure(
        "unsupported_capability",
        "Workflow planning requires a configured planner profile",
      );
    if (this.closing) throw new RunFailure("invalid_state", "Workflow service is shutting down");
    if (this.planning >= plannerSlots)
      throw new RunFailure("capacity_exceeded", "Workflow planner is at capacity");
    const base =
      scope === "project" ? await canonicalProjectRoot(ctx.cwd) : await realpath(ctx.cwd);
    this.planning++;
    const controller = new AbortController();
    this.planningControllers.add(controller);
    const relay = () => controller.abort();
    signal?.addEventListener("abort", relay, { once: true });
    if (signal?.aborted) controller.abort();
    try {
      const steps = await planWithPlanner({
        planner: this.planner,
        instructions,
        inputs,
        profiles: this.profiles,
        base,
        abortGraceMs: this.abortGraceMs,
        resultLimit,
        signal: controller.signal,
      });
      // A planner reply that lands after shutdown cannot start a run.
      if (this.closing) throw new RunFailure("invalid_state", "Workflow service is shutting down");
      return steps;
    } finally {
      signal?.removeEventListener("abort", relay);
      this.planningControllers.delete(controller);
      this.planning--;
    }
  }

  private async observe(active: Active, running: ReturnType<typeof runChild>) {
    const outcome = await running.catch(() => ({
      kind: "uncertain" as const,
      error: { code: "transport_lost" as const, message: "Could not observe the child outcome" },
      result: undefined,
    }));
    await serialize(active, async () => {
      try {
        const journal = structuredClone(active.journal);
        journal.attempt.observation = outcome;
        if (journal.state === "stopping" && outcome.error?.code === "invalid_state") {
          journal.attempt.state = outcome.kind === "uncertain" ? "uncertain" : "cancelled_observed";
          journal.state = "stopped";
        } else if (outcome.kind === "uncertain") {
          journal.attempt.state = "uncertain";
          journal.state = "interrupted";
        } else if (outcome.result !== undefined && !outcome.error) {
          journal.attempt.state = "succeeded_observed";
          journal.state = "completed";
        } else {
          journal.attempt.state = "failed_observed";
          journal.state = "failed";
        }
        await persist(active.lease, journal);
        active.journal = journal;
      } finally {
        active.finished = true;
        this.active.delete(active.journal.id);
        await release(active.lease);
      }
    });
  }

  private async stop(active: Active) {
    await serialize(active, async () => {
      if (active.finished || active.journal.state !== "active") return;
      const journal = structuredClone(active.journal);
      journal.state = "stopping";
      journal.attempt.state = "cancellation_requested";
      journal.attempt.cancellationRequestedAt = now();
      await persist(active.lease, journal);
      active.journal = journal;
      active.controller.abort();
    });
    await active.done;
    return statusOf(active.journal);
  }

  async shutdown() {
    this.closing = true;
    for (const controller of this.planningControllers) controller.abort();
    await Promise.allSettled([...this.active.values()].map((active) => this.stop(active)));
  }

  async action(
    request: WorkflowRequest,
    ctx: ExtensionContext,
    sessionId: string,
    signal?: AbortSignal,
  ) {
    if (request.action === "launch")
      return success("launch", await this.launch(request.params, ctx, sessionId, signal));
    const { id } = request.params;
    if (!uuid.test(id)) throw new RunFailure("invalid_request", "Invalid workflow ID");
    const { location, journal } = await this.locate(ctx, id);
    switch (request.action) {
      case "status": {
        if (unfinished(journal)) {
          const lease = await latestLease(location.root, id);
          if (!lease || !(await live(lease))) {
            const current = await load(location, id);
            if (unfinished(current)) interrupt(current);
            return success("status", statusOf(current));
          }
        }
        return success("status", statusOf(journal));
      }
      case "results": {
        const { result, kind, error } = journal.attempt.observation ?? {};
        if (result !== undefined && Buffer.byteLength(JSON.stringify(result)) > resultLimit)
          throw new RunFailure("result_invalid", "Workflow result exceeds the byte limit");
        const item = { stepId: journal.attempt.stepId, attemptId: journal.attempt.id };
        return success("results", {
          items: [
            result === undefined
              ? {
                  ...item,
                  unavailable: true as const,
                  ...(kind && { provenance: kind }),
                  ...(error && { error }),
                }
              : { ...item, provenance: "observed" as const, result },
          ],
        });
      }
      case "stop": {
        if (!unfinished(journal)) return success("stop", statusOf(journal));
        const active = this.active.get(id);
        if (active?.lease.root === location.root) return success("stop", await this.stop(active));
        return success("stop", statusOf(await this.interruptOrStop(location, id)));
      }
    }
  }
}

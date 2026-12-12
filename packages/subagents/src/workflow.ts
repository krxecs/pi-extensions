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
type WorkflowJournal = {
  version: 1;
  id: string;
  scope: Scope;
  origin: { sessionId: string; cwd: string };
  state: WorkflowRunState;
  plan: Launch["plan"];
  effectiveSettings: {
    profile: string;
    cwd: string;
    cliPath: string;
    customArguments: boolean;
    environment: "configured" | "inherited";
    allowConfirm: boolean;
    timeoutMs: number;
    abortGraceMs: number;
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

async function storage(ctx: ExtensionContext, scope: Scope, create = false): Promise<Location> {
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
  for (const component of scope === "project" ? [".pixt", "workflows"] : ["workflows"]) {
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
  constructor(
    private profiles: Record<string, Profile>,
    private abortGraceMs: number,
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

  private async launch(request: Launch, ctx: ExtensionContext, sessionId: string) {
    const { scope, plan } = structuredClone(request);
    if (plan.scope !== scope) throw new RunFailure("invalid_request", "Workflow scope mismatch");
    const step = plan.steps[0];
    if (!step || !Object.hasOwn(this.profiles, step.profile))
      throw new RunFailure("invalid_request", "Unavailable workflow profile");
    const configured = this.profiles[step.profile];
    if (!configured) throw new RunFailure("invalid_request", "Unavailable workflow profile");
    const profile = {
      ...configured,
      args: [...(configured.args ?? [])],
      env: { ...(configured.env ?? process.env) },
    };
    const environment = configured.env ? "configured" : "inherited";
    profile.cwd = await realpath(profile.cwd);
    profile.cliPath = path.resolve(profile.cwd, profile.cliPath ?? defaultCliPath);
    const location = await storage(ctx, scope, true);
    const id = randomUUID();
    const lease = await acquire(location.root, id);
    const stamp = now();
    const journal: WorkflowJournal = {
      version: 1,
      id,
      scope,
      origin: { sessionId, cwd: location.originCwd },
      state: "active",
      plan,
      effectiveSettings: {
        profile: step.profile,
        cwd: profile.cwd,
        cliPath: profile.cliPath,
        customArguments: profile.args.length > 0,
        environment,
        allowConfirm: profile.allowConfirm === true,
        timeoutMs: deadlineMs,
        abortGraceMs: this.abortGraceMs,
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
    await Promise.allSettled([...this.active.values()].map((active) => this.stop(active)));
  }

  async action(request: WorkflowRequest, ctx: ExtensionContext, sessionId: string) {
    if (request.action === "launch")
      return success("launch", await this.launch(request.params, ctx, sessionId));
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

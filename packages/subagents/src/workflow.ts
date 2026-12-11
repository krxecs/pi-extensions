import { randomUUID } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { RunFailure } from "./service.js";
import { type Profile, runChild } from "./transport.js";

export type WorkflowAttemptState =
  | "pending"
  | "running"
  | "succeeded_observed"
  | "failed_observed"
  | "uncertain"
  | "cancellation_requested"
  | "cancelled_observed";
type WorkflowRunState = "active" | "interrupted" | "completed" | "failed" | "stopping" | "stopped";
type WorkflowJournal = {
  version: 1;
  id: string;
  scope: "project" | "user";
  origin: { sessionId: string; cwd: string };
  state: WorkflowRunState;
  plan: {
    version: 1;
    inputs: Record<string, unknown>;
    scope: "project" | "user";
    steps: [{ id: string; prompt: string; profile: string; dependsOn: string[] }];
  };
  effectiveSettings: { profile: string; cwd: string };
  attempt: {
    id: string;
    stepId: string;
    state: WorkflowAttemptState;
    intentAt?: string;
    generation?: number;
    observation?: {
      kind: "observed" | "uncertain";
      result?: string;
      error?: { code: string; message: string };
    };
  };
  createdAt: string;
  updatedAt: string;
};
type Lease = { token: string; generation: number; acquiredAt: number; pid: number };
type Store = {
  root: string;
  token: string;
  generation: number;
  id: string;
  heartbeat?: ReturnType<typeof setInterval>;
};
const isObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const runFile = (store: Store) => path.join(store.root, `${store.id}.json`);
const leaseFile = (store: Store) => path.join(store.root, `${store.id}.lease`);
const reclaimFile = (store: Store) => path.join(store.root, `${store.id}.reclaim`);
const now = () => new Date().toISOString();
const leaseExpired = (lease: Lease) => {
  if (!Number.isSafeInteger(lease.pid) || Date.now() - lease.acquiredAt >= 30_000) return true;
  try {
    process.kill(lease.pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "EPERM";
  }
};

async function acquire(root: string, id: string): Promise<Store> {
  await mkdir(root, { recursive: true });
  const store: Store = { root, token: randomUUID(), generation: 0, id };
  const lockPath = leaseFile(store);
  let previousGeneration = 0;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const previous = JSON.parse(await readFile(lockPath, "utf8")) as Lease;
      previousGeneration = Math.max(previousGeneration, previous.generation);
      if (!leaseExpired(previous))
        throw new RunFailure("lease_conflict", "Workflow is controlled by another session");
      let reclaim: FileHandle | undefined;
      try {
        reclaim = await open(reclaimFile(store), "wx", 0o600);
        const current = JSON.parse(await readFile(lockPath, "utf8")) as Lease;
        if (current.token !== previous.token || !leaseExpired(current))
          throw new RunFailure(
            "lease_conflict",
            "Workflow lease was renewed by another controller",
          );
        await rm(lockPath, { force: true });
      } finally {
        if (reclaim) await rm(reclaimFile(store), { force: true });
        await reclaim?.close();
      }
    } catch (error) {
      if (error instanceof RunFailure) throw error;
      if ((error as NodeJS.ErrnoException).code === "EEXIST")
        throw new RunFailure("lease_conflict", "Workflow lease reclamation is in progress");
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        throw new RunFailure("internal_error", "Could not read workflow lease");
    }
    try {
      const file = await open(lockPath, "wx", 0o600);
      try {
        const journal = JSON.parse(await readFile(runFile(store), "utf8")) as WorkflowJournal;
        store.generation = Math.max(
          previousGeneration,
          (journal.attempt as { generation?: number }).generation ?? 0,
        );
      } catch {
        store.generation = 0;
      }
      await file.writeFile(
        JSON.stringify({
          token: store.token,
          generation: store.generation + 1,
          acquiredAt: Date.now(),
          pid: process.pid,
        } satisfies Lease),
      );
      await file.close();
      store.generation++;
      store.heartbeat = setInterval(async () => {
        let guard: FileHandle | undefined;
        try {
          guard = await open(reclaimFile(store), "wx", 0o600);
        } catch {
          return;
        }
        try {
          await assertLease(store);
          const temp = `${lockPath}.${store.token}.tmp`;
          const renewed = await open(temp, "w", 0o600);
          try {
            await renewed.writeFile(
              JSON.stringify({
                token: store.token,
                generation: store.generation,
                acquiredAt: Date.now(),
                pid: process.pid,
              } satisfies Lease),
            );
            await renewed.sync();
          } finally {
            await renewed.close();
          }
          await assertLease(store);
          await rename(temp, lockPath);
        } catch {
          clearInterval(store.heartbeat);
        } finally {
          await rm(reclaimFile(store), { force: true });
          await guard.close();
        }
      }, 5_000);
      store.heartbeat.unref();
      return store;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  throw new RunFailure("lease_conflict", "Could not acquire workflow lease");
}
async function acquireGuard(store: Store) {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      return await open(reclaimFile(store), "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  throw new RunFailure("lease_conflict", "Workflow mutation is already in progress");
}
async function releaseGuard(store: Store, guard: FileHandle) {
  await rm(reclaimFile(store), { force: true });
  await guard.close();
}
async function assertLease(store: Store) {
  let held: Lease;
  try {
    held = JSON.parse(await readFile(leaseFile(store), "utf8")) as Lease;
  } catch {
    throw new RunFailure("lease_conflict", "Workflow lease was lost");
  }
  if (held.token !== store.token || held.generation !== store.generation)
    throw new RunFailure("lease_conflict", "Workflow lease was fenced by another controller");
}
async function persist(store: Store, journal: WorkflowJournal) {
  const guard = await acquireGuard(store);
  try {
    await assertLease(store);
    journal.attempt.generation = store.generation;
    journal.updatedAt = now();
    const tmp = `${runFile(store)}.${store.token}.tmp`;
    const file = await open(tmp, "wx", 0o600);
    try {
      await file.writeFile(JSON.stringify(journal));
      await file.sync();
    } finally {
      await file.close();
    }
    await assertLease(store);
    await rename(tmp, runFile(store));
    const directory = await open(store.root, "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } finally {
    await releaseGuard(store, guard);
  }
}
async function release(store: Store) {
  if (store.heartbeat) clearInterval(store.heartbeat);
  try {
    await assertLease(store);
    await rm(leaseFile(store), { force: true });
  } catch {
    // A newer controller owns the lease; never remove its lock.
  }
}
function statusOf(journal: WorkflowJournal) {
  const { result: _result, ...observation } = journal.attempt.observation ?? {};
  return {
    id: journal.id,
    scope: journal.scope,
    origin: journal.origin,
    state: journal.state,
    plan: structuredClone(journal.plan),
    effectiveSettings: structuredClone(journal.effectiveSettings),
    steps: [
      {
        id: journal.attempt.stepId,
        attemptId: journal.attempt.id,
        state: journal.attempt.state,
        ...(observation ? { provenance: observation } : {}),
      },
    ],
  };
}

export class WorkflowService {
  private active = new Map<
    string,
    { controller: AbortController; promise: Promise<void>; journal: WorkflowJournal; store: Store }
  >();
  constructor(
    private profiles: Record<string, Profile>,
    private maxResultBytes = 1024 * 1024,
  ) {}

  private root(ctx: ExtensionContext, scope: "project" | "user") {
    if (scope === "project") {
      if (!ctx.isProjectTrusted())
        throw new RunFailure("unauthorized", "Project workflow storage requires a trusted project");
      return path.join(path.resolve(ctx.cwd), ".pixt", "workflows");
    }
    return path.join(homedir(), ".pi", "agent", "workflows");
  }
  async recover(ctx: ExtensionContext) {
    const roots = [
      ...(typeof ctx.isProjectTrusted === "function" && ctx.isProjectTrusted()
        ? [this.root(ctx, "project")]
        : []),
      this.root(ctx, "user"),
    ];
    for (const root of roots) {
      let files: string[];
      try {
        files = await readdir(root);
      } catch {
        continue;
      }
      for (const file of files) {
        if (!/^[0-9a-f-]{36}\.json$/i.test(file)) continue;
        const id = file.slice(0, -5);
        let store: Store;
        try {
          store = await acquire(root, id);
        } catch {
          continue;
        }
        try {
          const journal = await this.load(root, id);
          if (
            journal.attempt.state !== "running" &&
            journal.attempt.state !== "cancellation_requested"
          )
            continue;
          journal.attempt.state = "uncertain";
          journal.attempt.observation = {
            kind: "uncertain",
            error: {
              code: "transport_lost",
              message: "Controller restarted after dispatch intent; the step was not retried",
            },
          };
          journal.state = "interrupted";
          await persist(store, journal);
        } finally {
          await release(store);
        }
      }
    }
  }
  private async locate(ctx: ExtensionContext, id: string) {
    const roots = [
      ...(ctx.isProjectTrusted()
        ? [{ scope: "project" as const, root: this.root(ctx, "project") }]
        : []),
      { scope: "user" as const, root: this.root(ctx, "user") },
    ];
    for (const entry of roots) {
      try {
        await readFile(path.join(entry.root, `${id}.json`));
        return entry;
      } catch {
        // Continue to the other trusted scope.
      }
    }
    throw new RunFailure("unknown_run", "Unknown workflow run");
  }
  private async hasLiveLease(root: string, id: string) {
    try {
      const lease = JSON.parse(await readFile(path.join(root, `${id}.lease`), "utf8")) as Lease;
      return !leaseExpired(lease);
    } catch {
      return false;
    }
  }
  private async load(root: string, id: string): Promise<WorkflowJournal> {
    let value: unknown;
    try {
      value = JSON.parse(await readFile(path.join(root, `${id}.json`), "utf8"));
    } catch {
      throw new RunFailure("unknown_run", "Unknown workflow run");
    }
    if (!isObject(value) || value.version !== 1 || value.id !== id || !isObject(value.attempt))
      throw new RunFailure("result_unavailable", "Workflow journal is invalid");
    return value as WorkflowJournal;
  }
  async action(input: unknown, ctx: ExtensionContext, sessionId: string) {
    if (
      !isObject(input) ||
      input.version !== 1 ||
      typeof input.action !== "string" ||
      !isObject(input.params)
    )
      throw new RunFailure("invalid_request", "Invalid workflow action envelope");
    const { action, params } = input;
    if (action === "launch") {
      if (
        typeof params.scope !== "string" ||
        !["project", "user"].includes(params.scope) ||
        !isObject(params.plan)
      )
        throw new RunFailure("invalid_request", "Launch requires scope and a predeclared plan");
      const scope = params.scope as "project" | "user";
      const plan = params.plan as WorkflowJournal["plan"];
      if (
        plan.version !== 1 ||
        plan.scope !== scope ||
        !Array.isArray(plan.steps) ||
        plan.steps.length !== 1 ||
        !isObject(plan.inputs)
      )
        throw new RunFailure(
          "invalid_request",
          "Only a version-1 single-step predeclared plan is supported",
        );
      const step = plan.steps[0];
      if (
        !step ||
        typeof step.id !== "string" ||
        typeof step.prompt !== "string" ||
        !step.prompt ||
        typeof step.profile !== "string" ||
        !Array.isArray(step.dependsOn) ||
        step.dependsOn.length !== 0 ||
        !Object.hasOwn(this.profiles, step.profile)
      )
        throw new RunFailure("invalid_request", "Invalid workflow step or unavailable profile");
      const profile = this.profiles[step.profile];
      if (!profile) throw new RunFailure("invalid_request", "Unavailable workflow profile");
      const root = this.root(ctx, scope);
      const id = randomUUID();
      const store = await acquire(root, id);
      const stamp = now();
      const journal: WorkflowJournal = {
        version: 1,
        id,
        scope,
        origin: { sessionId, cwd: path.resolve(ctx.cwd) },
        state: "active",
        plan: structuredClone(plan),
        effectiveSettings: { profile: step.profile, cwd: path.resolve(profile.cwd) },
        attempt: { id: randomUUID(), stepId: step.id, state: "pending" },
        createdAt: stamp,
        updatedAt: stamp,
      };
      const controller = new AbortController();
      journal.attempt.state = "running";
      journal.attempt.intentAt = now();
      try {
        await persist(store, journal);
      } catch (error) {
        await release(store);
        throw error;
      }
      const promise = (async () => {
        try {
          let running: ReturnType<typeof runChild> | undefined;
          const guard = await acquireGuard(store);
          try {
            await assertLease(store);
            if (!controller.signal.aborted)
              running = runChild(
                profile,
                step.prompt,
                600_000,
                controller.signal,
                () => {},
                undefined,
                30_000,
              );
          } finally {
            await releaseGuard(store, guard);
          }
          if (!running) {
            journal.attempt.state = "cancelled_observed";
            journal.state = "stopped";
            await persist(store, journal);
            return;
          }
          const outcome = await running;
          try {
            if (
              outcome.kind === "observed" &&
              outcome.result !== undefined &&
              Buffer.byteLength(outcome.result) <= this.maxResultBytes &&
              !outcome.error
            ) {
              journal.attempt.state = "succeeded_observed";
              journal.attempt.observation = { kind: "observed", result: outcome.result };
              journal.state = "completed";
            } else {
              const uncertain = outcome.kind === "uncertain";
              journal.attempt.state = uncertain ? "uncertain" : "failed_observed";
              journal.attempt.observation = {
                kind: uncertain ? "uncertain" : "observed",
                ...(outcome.error
                  ? { error: outcome.error }
                  : {
                      error: {
                        code: "result_invalid",
                        message: "Workflow result exceeded the configured byte limit",
                      },
                    }),
              };
              journal.state = uncertain ? "interrupted" : "failed";
            }
          } catch {
            journal.attempt.state = "uncertain";
            journal.attempt.observation = {
              kind: "uncertain",
              error: { code: "internal_error", message: "Step outcome could not be observed" },
            };
            journal.state = "interrupted";
          }
          await persist(store, journal);
        } finally {
          this.active.delete(id);
          await release(store);
        }
      })();
      void promise.catch(() => {});
      this.active.set(id, { controller, promise, journal, store });
      return { id, scope, planStatus: "ready", state: journal.state };
    }
    if (typeof params.id !== "string")
      throw new RunFailure("invalid_request", "Workflow action requires an id");
    const id = params.id;
    if (!/^[0-9a-f-]{36}$/i.test(id))
      throw new RunFailure("invalid_request", "Invalid workflow ID");
    const { root, scope } = await this.locate(ctx, id);
    const journal = await this.load(root, id);
    if (scope === "project" && path.resolve(ctx.cwd) !== journal.origin.cwd)
      throw new RunFailure("unauthorized", "Workflow is not available in this project");
    if (action === "status" || action === "results") {
      if (action === "status") {
        if (
          !this.active.has(id) &&
          !(await this.hasLiveLease(root, id)) &&
          (journal.attempt.state === "running" ||
            journal.attempt.state === "cancellation_requested")
        ) {
          journal.attempt.state = "uncertain";
          journal.attempt.observation = {
            kind: "uncertain",
            error: {
              code: "transport_lost",
              message: "Controller restarted after dispatch intent; the step was not retried",
            },
          };
          journal.state = "interrupted";
        }
        return statusOf(journal);
      }
      if (
        params.limit !== undefined &&
        (!Number.isSafeInteger(params.limit) ||
          (params.limit as number) < 1 ||
          (params.limit as number) > 100)
      )
        throw new RunFailure("invalid_request", "Invalid result page size");
      const result = journal.attempt.observation?.result;
      return {
        items:
          result === undefined
            ? [{ stepId: journal.attempt.stepId, attemptId: journal.attempt.id, unavailable: true }]
            : [
                {
                  stepId: journal.attempt.stepId,
                  attemptId: journal.attempt.id,
                  provenance: "observed",
                  result,
                },
              ],
      };
    }
    if (action === "stop") {
      const active = this.active.get(id);
      if (active) {
        if (
          active.journal.scope !== scope ||
          (scope === "project" && active.journal.origin.cwd !== path.resolve(ctx.cwd))
        )
          throw new RunFailure("unauthorized", "Workflow is not available in this context");
        active.journal.attempt.state = "cancellation_requested";
        await persist(active.store, active.journal);
        active.controller.abort();
        await active.promise;
        return statusOf(active.journal);
      }
      const store = await acquire(root, id);
      try {
        const journal = await this.load(root, id);
        if (["completed", "failed", "stopped"].includes(journal.state)) return statusOf(journal);
        if (
          journal.attempt.state === "running" ||
          journal.attempt.state === "cancellation_requested"
        ) {
          journal.attempt.state = "uncertain";
          journal.attempt.observation = {
            kind: "uncertain",
            error: {
              code: "transport_lost",
              message: "Stopped after dispatch intent; outcome is uncertain",
            },
          };
          journal.state = "interrupted";
        } else if (journal.attempt.state === "pending") {
          journal.attempt.state = "cancelled_observed";
          journal.state = "stopped";
        }
        await persist(store, journal);
        return statusOf(journal);
      } finally {
        await release(store);
      }
    }
    throw new RunFailure("unsupported_method", "Unsupported workflow action");
  }
}

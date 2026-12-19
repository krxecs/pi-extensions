import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ChildCapacity } from "./capacity.js";
import { isObjectLike } from "./object.js";
import { profileDiagnosticFailure, type ResolvedProfiles, resolveProfiles } from "./profiles.js";
import {
  type ChildControl,
  type Outcome,
  type Profile,
  type Progress,
  type RawPiRpc,
  RUN_ERROR_CODES,
  type RunError,
  runChild,
} from "./transport.js";

// One-hour ceiling shared by wait timeouts and per-child deadlines.
export const MAX_TIMEOUT_MS = 3_600_000;
// Maximum prompt and steer message length, shared by tool schemas and runtime checks.
export const MAX_TEXT_LENGTH = 65_536;
// JSON payload budget for bus and tool arguments, in bytes.
export const JSON_BUDGET_BYTES = 512 * 1024;
// Channels proven exact against the pinned reference. Promotion requires a
// matching live trace (fixture.verifiedChannels); until then nothing is claimed.
export const VERIFIED_REFERENCE_CHANNELS: readonly string[] = Object.freeze<string[]>([]);

export type ChildRecord = {
  id: string;
  profile: string;
  parentSessionId: string;
  status: "starting" | "running" | "completed" | "failed" | "stopping" | "stopped" | "interrupted";
  createdAt: string;
  updatedAt: string;
  restoration: { eligible: false; reason: string };
  outcome?: Outcome;
};
type StoredRecord = ChildRecord & { locator: { cwd: string; cliPath?: string } };
type StoredRecordCandidate = Omit<StoredRecord, "outcome"> & { outcome?: unknown };
// Project the outcome at the exposure boundary: only the known Outcome and
// RunError fields are copied, so additive nested keys written by a newer
// version cannot flow into snapshots or replies. error.details stays open as
// the payload channel it is.
const snapshotError = (error: RunError) => ({
  code: error.code,
  message: error.message,
  ...(error.details === undefined ? {} : { details: structuredClone(error.details) }),
});
const snapshotOutcome = (outcome: Outcome): Outcome => ({
  kind: outcome.kind,
  ...(outcome.result === undefined ? {} : { result: outcome.result }),
  ...(outcome.error === undefined ? {} : { error: snapshotError(outcome.error) }),
});
// Explicit projection: a restored record may carry additive keys written by a
// newer version, and they must never flow into snapshots or replies. Only the
// public ChildRecord fields (plus the derived restoration and outcome) are
// copied, so the record contract cannot drift into public replies.
const snapshot = (record: StoredRecord): ChildRecord => ({
  id: record.id,
  profile: record.profile,
  parentSessionId: record.parentSessionId,
  status: record.status,
  createdAt: record.createdAt,
  updatedAt: record.updatedAt,
  restoration: { eligible: false, reason: record.restoration.reason },
  ...(record.outcome ? { outcome: snapshotOutcome(record.outcome) } : {}),
});

type RunEventBase = {
  version: 1;
  id: string;
  parentSessionId: string;
  transport: "pi-rpc";
  sequence: number;
};
export type RunUpdate = RunEventBase & {
  phase: "starting" | Progress["phase"];
  progress?: string;
  raw?: RawPiRpc;
};
export type RunTerminal = RunEventBase & {
  phase: "terminal";
  status: "completed" | "failed" | "stopped";
  result?: string;
  error?: RunError;
  capabilities: { referenceEvents: readonly string[] };
};

export type ProfileContext = {
  cwd: string;
  projectTrusted: boolean;
};

export type Config = {
  profiles: Record<string, Profile>;
  /** Opt in to discovering file-backed subagent profiles from Pi prompt directories. */
  discoverPromptProfiles?: boolean;
  childSlots?: number;
  timeoutMs?: number;
  abortGraceMs?: number;
  directRecordTtlMs?: number;
  /** Name of the profile that enables instruction planning through workflow actions. */
  plannerProfile?: string;
  /** Name of the profile that enables instruction planning only for `/ultracode`. */
  ultracodePlannerProfile?: string;
  /** Planning child deadline in milliseconds; defaults to 30 seconds. */
  plannerDeadlineMs?: number;
  /** Bounded wait for a shared child slot per workflow step; defaults to 60 seconds. */
  capacityWaitMs?: number;
  /** Parallel workflow steps per run; defaults to 2, at most the maximum plan size. */
  parallelSteps?: number;
  /** Concurrent workflow runs; defaults to 2, at most 64. */
  activeRuns?: number;
  /** Durable workflow journal quota in bytes; defaults to the contract's 100 MiB boundary. */
  journalQuotaBytes?: number;
  /** Maximum steps per workflow plan; defaults to the contract's 8, at most 64. */
  maxSteps?: number;
  /** Per-step child deadline in milliseconds; defaults to 10 minutes, at most one hour. */
  stepDeadlineMs?: number;
  /** Serialized result byte limit per step; defaults to 1 MiB, at most 64 MiB. */
  resultLimitBytes?: number;
};
/** True for the typed failure raised when a run id resolves to no stored record. */
export const isUnknownRun = (error: unknown): error is RunFailure =>
  error instanceof RunFailure && error.code === "unknown_run";
export class RunFailure extends Error {
  constructor(
    public code: RunError["code"],
    message: string,
    public details?: Record<string, unknown>,
  ) {
    super(message);
  }
}
type Running = {
  record: StoredRecord;
  controller: AbortController;
  control?: ChildControl;
  done: Promise<void>;
};
const RECORD_ENTRY = "pixt-subagents:child-record:v1";
export const DEFAULT_DIRECT_RECORD_TTL_MS = 7 * 24 * 60 * 60 * 1000;
type SessionStore = {
  getEntries(): Array<{ type?: string; customType?: string; data?: unknown }>;
  appendCustomEntry(customType: string, data?: unknown): string;
};
// Validate the nested outcome at the restore boundary: a malformed terminal
// result must not reach public records or replies. The error code is checked
// against RUN_ERROR_CODES — the same list that defines RunErrorCode — so a
// stored code outside the closed set fails explicitly instead of narrowing
// into a variant the type says cannot exist.
const isOutcome = (value: unknown): value is Outcome => {
  if (!isObjectLike(value)) return false;
  if (value.kind !== "observed" && value.kind !== "uncertain") return false;
  if (value.result !== undefined && typeof value.result !== "string") return false;
  if (value.error === undefined) return true;
  const error = value.error;
  return (
    isObjectLike(error) &&
    typeof error.code === "string" &&
    (RUN_ERROR_CODES as readonly string[]).includes(error.code) &&
    typeof error.message === "string" &&
    (error.details === undefined || isObjectLike(error.details))
  );
};
// Structural-only guard used to select the latest entry per id. The nested
// outcome is validated after selection, so a malformed outcome on a newer
// entry cannot let an older entry win. Additive keys are tolerated so records
// written by a newer version stay restorable; snapshot() projects them away.
const isChildRecordShape = (value: unknown): value is StoredRecordCandidate => {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<StoredRecordCandidate>;
  return (
    typeof record.id === "string" &&
    typeof record.profile === "string" &&
    typeof record.parentSessionId === "string" &&
    ["starting", "running", "completed", "failed", "stopping", "stopped", "interrupted"].includes(
      record.status as string,
    ) &&
    !!record.locator &&
    typeof record.locator.cwd === "string" &&
    typeof record.createdAt === "string" &&
    Number.isFinite(Date.parse(record.updatedAt ?? "")) &&
    !!record.restoration &&
    record.restoration.eligible === false &&
    typeof record.restoration.reason === "string"
  );
};
const isActive = ({ status }: ChildRecord) =>
  status === "starting" || status === "running" || status === "stopping";

export class RunService {
  private runs = new Map<string, Map<string, Running>>();
  private stores = new Map<string, SessionStore>();
  private loaded = new Set<string>();
  constructor(
    private pi: ExtensionAPI,
    private config: Config,
    // Shared with workflow steps; direct calls never wait and are rejected at the cap.
    private capacity: ChildCapacity = new ChildCapacity(config.childSlots ?? 4),
    private resolveProfileContext?: () => ProfileContext,
  ) {}
  resolveProfiles(ctx?: ProfileContext): ResolvedProfiles {
    const context = ctx ??
      this.resolveProfileContext?.() ?? {
        cwd: process.cwd(),
        projectTrusted: false,
      };
    return resolveProfiles({
      hostProfiles: this.config.profiles,
      discoverPromptProfiles: this.config.discoverPromptProfiles,
      cwd: context.cwd,
      projectTrusted: context.projectTrusted,
      includeProject: true,
    });
  }
  attachSession(sessionId: string, store: SessionStore) {
    if (!sessionId) return;
    this.stores.set(sessionId, store);
    if (this.loaded.has(sessionId)) return;
    this.loaded.add(sessionId);
    const latest = new Map<string, StoredRecordCandidate>();
    const cutoff = Date.now() - (this.config.directRecordTtlMs ?? DEFAULT_DIRECT_RECORD_TTL_MS);
    for (const entry of store.getEntries()) {
      if (entry.type !== "custom" || entry.customType !== RECORD_ENTRY) continue;
      const record = entry.data;
      if (!isChildRecordShape(record) || record.parentSessionId !== sessionId) continue;
      latest.set(record.id, record);
    }
    for (const source of latest.values()) {
      if (Date.parse(source.updatedAt) < cutoff) continue;
      // The winner was chosen by identity before outcome validation, so a
      // malformed outcome degrades to no outcome instead of letting an older
      // entry resurface; active records get a fresh outcome below either way.
      const { outcome, ...fields } = { ...source };
      const record: StoredRecord = isOutcome(outcome) ? { ...fields, outcome } : fields;
      if (isActive(record)) {
        record.status = "interrupted";
        record.outcome = {
          kind: "uncertain",
          error: {
            code: "transport_lost",
            message:
              "Parent process restarted while the child was active; its outcome is uncertain",
          },
        };
        record.updatedAt = new Date().toISOString();
        store.appendCustomEntry(RECORD_ENTRY, record);
      }
      this.session(sessionId).set(record.id, {
        record,
        controller: new AbortController(),
        done: Promise.resolve(),
      });
    }
  }
  private persist(sessionId: string, record: StoredRecord) {
    this.stores.get(sessionId)?.appendCustomEntry(RECORD_ENTRY, { ...record });
  }
  private session(id: string) {
    let runs = this.runs.get(id);
    if (!runs) {
      runs = new Map();
      this.runs.set(id, runs);
    }
    return runs;
  }
  hasRunning(sessionId: string): boolean {
    return [...this.session(sessionId).values()].some(({ record }) => isActive(record));
  }
  async shutdown(): Promise<void> {
    const active = [...this.runs.values()].flatMap((runs) =>
      [...runs.values()].filter(({ record }) => isActive(record)),
    );
    for (const run of active) this.abort(run.record.parentSessionId, run.record.id);
    await Promise.allSettled(active.map(({ done }) => done));
  }
  private isExpired(record: ChildRecord): boolean {
    if (isActive(record)) return false;
    const ttl = this.config.directRecordTtlMs ?? DEFAULT_DIRECT_RECORD_TTL_MS;
    return Date.parse(record.updatedAt) < Date.now() - ttl;
  }
  private purgeExpired(sessionId: string) {
    const runs = this.session(sessionId);
    for (const [id, run] of runs) {
      if (this.isExpired(run.record)) runs.delete(id);
    }
  }
  private entry(sessionId: string, id: string): Running {
    const runs = this.session(sessionId);
    const run = runs.get(id);
    if (!run || this.isExpired(run.record)) {
      runs.delete(id);
      throw new RunFailure("unknown_run", "Unknown run in this parent session");
    }
    return run;
  }
  getRecord(sessionId: string, id: string): ChildRecord {
    return snapshot(this.entry(sessionId, id).record);
  }
  resumeRefusal(sessionId: string, id: string): string {
    const { record } = this.entry(sessionId, id);
    const resolved = this.resolveProfiles();
    if (!Object.hasOwn(resolved.profiles, record.profile)) {
      const diagnostic = resolved.diagnostics.get(record.profile);
      if (diagnostic) return profileDiagnosticFailure(diagnostic).message;
      return `Profile '${record.profile}' is not configured`;
    }
    if (!existsSync(record.locator.cwd)) return "Original workspace is missing";
    if (!record.restoration.eligible) return record.restoration.reason;
    return "Pi RPC session restoration is not supported";
  }
  listAgents(sessionId: string): ChildRecord[] {
    this.purgeExpired(sessionId);
    return [...this.session(sessionId).values()].reverse().map(({ record }) => snapshot(record));
  }
  spawn(
    sessionId: string,
    profileName: string,
    prompt: string,
    onUpdate?: (phase: string, text?: string, record?: ChildRecord) => void,
    profileContext?: ProfileContext,
  ) {
    if (!sessionId) throw new RunFailure("invalid_state", "No active parent session");
    const resolved = this.resolveProfiles(profileContext);
    const configured = Object.hasOwn(resolved.profiles, profileName)
      ? resolved.profiles[profileName]
      : undefined;
    if (!configured) {
      const diagnostic = resolved.diagnostics.get(profileName);
      if (diagnostic) throw profileDiagnosticFailure(diagnostic);
      throw new RunFailure("invalid_request", "Unknown profile");
    }
    // Snapshot the profile at spawn time so later file edits cannot affect this child.
    const profile: Profile = {
      ...configured,
      ...(configured.args ? { args: [...configured.args] } : {}),
    };
    if (!prompt || prompt.length > MAX_TEXT_LENGTH)
      throw new RunFailure("invalid_request", "Invalid prompt");
    if (this.capacity.used >= this.capacity.limit)
      throw new RunFailure("capacity_exceeded", "All child slots are occupied");
    const now = new Date().toISOString();
    const record: StoredRecord = {
      id: randomUUID(),
      profile: profileName,
      parentSessionId: sessionId,
      status: "starting",
      locator: { cwd: profile.cwd, ...(profile.cliPath ? { cliPath: profile.cliPath } : {}) },
      createdAt: now,
      updatedAt: now,
      restoration: { eligible: false, reason: "Ephemeral RPC session cannot be restored" },
    };
    const controller = new AbortController();
    let sequence = 0;
    const nextEventBase = () => ({
      version: 1 as const,
      id: record.id,
      parentSessionId: sessionId,
      transport: "pi-rpc" as const,
      sequence: ++sequence,
    });
    const update = ({
      phase,
      text,
      raw,
    }: Progress | { phase: "starting"; text?: string; raw?: RawPiRpc }) => {
      this.pi.events.emit("multiagent:v1:run:update", {
        ...nextEventBase(),
        phase,
        ...(text ? { progress: text } : {}),
        ...(raw ? { raw } : {}),
      } satisfies RunUpdate);
      try {
        onUpdate?.(phase, text, snapshot(record));
      } catch {
        // A model-tool observer cannot stop the child.
      }
    };
    const run: Running = { record, controller, done: Promise.resolve() };
    this.persist(sessionId, record);
    this.session(sessionId).set(record.id, run);
    // Acquire at the last synchronous point before the child starts so a persist
    // failure above cannot leak a shared slot.
    if (!this.capacity.tryAcquire())
      throw new RunFailure("capacity_exceeded", "All child slots are occupied");
    run.done = Promise.resolve().then(async () => {
      let status: RunTerminal["status"] = "failed";
      try {
        if (record.status === "starting") record.status = "running";
        record.updatedAt = new Date().toISOString();
        this.persist(sessionId, record);
        update({ phase: "starting" });
        record.outcome = await runChild(
          profile,
          prompt,
          this.config.timeoutMs ?? 600_000,
          controller.signal,
          update,
          (control) => {
            run.control = control;
          },
          this.config.abortGraceMs ?? 30_000,
        );
        status = controller.signal.aborted
          ? "stopped"
          : record.outcome.error
            ? "failed"
            : "completed";
      } catch {
        record.outcome = {
          kind: "uncertain",
          error: { code: "internal_error", message: "Could not supervise the child run" },
        };
      } finally {
        this.capacity.release();
        record.status = status;
        record.updatedAt = new Date().toISOString();
        try {
          this.persist(sessionId, record);
        } catch {
          status = "failed";
          record.status = status;
          record.outcome = {
            kind: "uncertain",
            error: { code: "internal_error", message: "Could not persist the terminal record" },
          };
        }
        this.pi.events.emit("multiagent:v1:run:terminal", {
          ...nextEventBase(),
          phase: "terminal",
          status,
          ...(record.outcome?.result !== undefined ? { result: record.outcome.result } : {}),
          ...(record.outcome?.error ? { error: structuredClone(record.outcome.error) } : {}),
          capabilities: { referenceEvents: VERIFIED_REFERENCE_CHANNELS },
        } satisfies RunTerminal);
      }
    });
    return { id: record.id, record: snapshot(record) };
  }
  async settle(sessionId: string, id: string): Promise<ChildRecord> {
    const run = this.entry(sessionId, id);
    await run.done;
    return snapshot(run.record);
  }
  async wait(
    sessionId: string,
    ids?: string[],
    { timeoutMs = 30_000, signal }: { timeoutMs?: number | null; signal?: AbortSignal } = {},
  ) {
    if (
      timeoutMs !== null &&
      (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_TIMEOUT_MS)
    )
      throw new RunFailure("invalid_request", "Invalid wait timeout");
    const selected =
      ids?.map((id) => this.entry(sessionId, id)) ??
      this.listAgents(sessionId).map(({ id }) => this.entry(sessionId, id));
    const cancelled = () => new RunFailure("invalid_state", "Result wait cancelled");
    if (signal?.aborted) throw cancelled();
    if (selected.every(({ record }) => !isActive(record)))
      return { timedOut: false, records: selected.map(({ record }) => snapshot(record)) };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancel: (() => void) | undefined;
    const waitLimit = new Promise<true>((resolve, reject) => {
      if (timeoutMs !== null) timer = setTimeout(() => resolve(true), timeoutMs);
      if (signal) {
        cancel = () => reject(cancelled());
        signal.addEventListener("abort", cancel, { once: true });
      }
    });
    try {
      const timedOut = await Promise.race([
        Promise.all(selected.map(({ done }) => done)).then(() => false),
        waitLimit,
      ]);
      return { timedOut, records: selected.map(({ record }) => snapshot(record)) };
    } finally {
      if (timer) clearTimeout(timer);
      if (cancel) signal?.removeEventListener("abort", cancel);
    }
  }
  async steer(sessionId: string, id: string, message: string) {
    const run = this.entry(sessionId, id);
    if (!message || message.length > MAX_TEXT_LENGTH)
      throw new RunFailure("invalid_request", "Invalid steer message");
    if (run.record.status !== "running" || !run.control)
      throw new RunFailure("invalid_state", "Child is not running");
    const accepted = await run.control.steer(message);
    if (!accepted) throw new RunFailure("unsupported_capability", "RPC steer was not accepted");
    return { accepted: true };
  }
  abort(sessionId: string, id: string) {
    const run = this.entry(sessionId, id);
    if (run.record.status === "starting" || run.record.status === "running") {
      run.record.status = "stopping";
      run.controller.abort();
      return { accepted: true, record: snapshot(run.record) };
    }
    return { accepted: false, record: snapshot(run.record) };
  }
}

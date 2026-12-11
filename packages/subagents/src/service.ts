import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  type ChildControl,
  type Outcome,
  type Profile,
  type RunError,
  runChild,
} from "./transport.js";

export type ChildRecord = {
  id: string;
  profile: string;
  parentSessionId: string;
  status: "starting" | "running" | "completed" | "failed" | "stopping" | "stopped" | "interrupted";
  locator: { cwd: string; cliPath?: string };
  createdAt: string;
  updatedAt: string;
  restoration: { eligible: false; reason: string };
  outcome?: Outcome;
};
export type Config = {
  profiles: Record<string, Profile>;
  childSlots?: number;
  timeoutMs?: number;
  abortGraceMs?: number;
  directRecordTtlMs?: number;
};
export class RunFailure extends Error {
  constructor(
    public code: RunError["code"],
    message: string,
  ) {
    super(message);
  }
}
type Running = {
  record: ChildRecord;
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
const isChildRecord = (value: unknown): value is ChildRecord => {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<ChildRecord>;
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
export class RunService {
  private runs = new Map<string, Map<string, Running>>();
  private stores = new Map<string, SessionStore>();
  private loaded = new Set<string>();
  private active = 0;
  constructor(
    private pi: ExtensionAPI,
    private config: Config,
  ) {}
  attachSession(sessionId: string, store: SessionStore) {
    if (!sessionId) return;
    this.stores.set(sessionId, store);
    if (this.loaded.has(sessionId)) return;
    this.loaded.add(sessionId);
    const latest = new Map<string, ChildRecord>();
    const cutoff = Date.now() - (this.config.directRecordTtlMs ?? DEFAULT_DIRECT_RECORD_TTL_MS);
    for (const entry of store.getEntries()) {
      if (entry.type !== "custom" || entry.customType !== RECORD_ENTRY) continue;
      const record = entry.data;
      if (!isChildRecord(record) || record.parentSessionId !== sessionId) continue;
      latest.set(record.id, record);
    }
    for (const source of latest.values()) {
      if (Date.parse(source.updatedAt) < cutoff) continue;
      const record = { ...source };
      if (["starting", "running", "stopping"].includes(record.status)) {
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
  private persist(sessionId: string, record: ChildRecord) {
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
  private isExpired(record: ChildRecord): boolean {
    if (["starting", "running", "stopping"].includes(record.status)) return false;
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
    return { ...this.entry(sessionId, id).record };
  }
  resumeRefusal(sessionId: string, id: string): string {
    const { record } = this.entry(sessionId, id);
    if (!this.config.profiles[record.profile])
      return `Profile '${record.profile}' is not configured`;
    if (!existsSync(record.locator.cwd))
      return `Original workspace is missing: ${record.locator.cwd}`;
    if (!record.restoration.eligible) return record.restoration.reason;
    return "Pi RPC session restoration is not supported";
  }
  listAgents(sessionId: string): ChildRecord[] {
    this.purgeExpired(sessionId);
    return [...this.session(sessionId).values()].reverse().map(({ record }) => ({ ...record }));
  }
  spawn(
    sessionId: string,
    profileName: string,
    prompt: string,
    onUpdate?: (phase: string, text?: string, record?: ChildRecord) => void,
  ) {
    if (!sessionId) throw new RunFailure("invalid_state", "No active parent session");
    const profile = this.config.profiles[profileName];
    if (!profile) throw new RunFailure("invalid_request", "Unknown profile");
    if (!prompt || prompt.length > 65536) throw new RunFailure("invalid_request", "Invalid prompt");
    if (this.active >= (this.config.childSlots ?? 4))
      throw new RunFailure("capacity_exceeded", "All child slots are occupied");
    const now = new Date().toISOString();
    const record: ChildRecord = {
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
    const update = (phase: string, text?: string) => {
      this.pi.events.emit("multiagent:v1:run:update", {
        version: 1,
        id: record.id,
        parentSessionId: sessionId,
        transport: "pi-rpc",
        sequence: ++sequence,
        phase,
        ...(text ? { progress: text } : {}),
      });
      onUpdate?.(phase, text, { ...record });
    };
    const run: Running = { record, controller, done: Promise.resolve() };
    this.session(sessionId).set(record.id, run);
    this.persist(sessionId, record);
    this.active++;
    run.done = (async () => {
      try {
        record.status = "running";
        record.updatedAt = new Date().toISOString();
        this.persist(sessionId, record);
        update("starting");
        record.outcome = await runChild(
          profile,
          prompt,
          this.config.timeoutMs ?? 600_000,
          controller.signal,
          (progress) => update(progress.phase, progress.text),
          (control) => {
            run.control = control;
          },
          this.config.abortGraceMs ?? 30_000,
        );
        record.status = controller.signal.aborted
          ? "stopped"
          : record.outcome.error
            ? "failed"
            : "completed";
      } catch (cause) {
        record.outcome = {
          kind: "uncertain",
          error: { code: "internal_error", message: String(cause) },
        };
        record.status = "failed";
      } finally {
        this.active--;
        record.updatedAt = new Date().toISOString();
        this.persist(sessionId, record);
        this.pi.events.emit("multiagent:v1:run:terminal", {
          version: 1,
          id: record.id,
          parentSessionId: sessionId,
          transport: "pi-rpc",
          sequence: ++sequence,
          phase: "terminal",
          status: record.status,
          ...(record.outcome?.result !== undefined ? { result: record.outcome.result } : {}),
          ...(record.outcome?.error ? { error: record.outcome.error } : {}),
          capabilities: { referenceEvents: [] },
        });
      }
    })();
    return { id: record.id, record: { ...record } };
  }
  async settle(sessionId: string, id: string): Promise<ChildRecord> {
    const run = this.entry(sessionId, id);
    await run.done;
    return { ...run.record };
  }
  async wait(sessionId: string, ids?: string[], timeoutMs = 30_000) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 3_600_000)
      throw new RunFailure("invalid_request", "Invalid wait timeout");
    const selected =
      ids?.map((id) => this.entry(sessionId, id)) ??
      this.listAgents(sessionId).map(({ id }) => this.entry(sessionId, id));
    if (
      selected.every(({ record }) => !["starting", "running", "stopping"].includes(record.status))
    )
      return { timedOut: false, records: selected.map(({ record }) => ({ ...record })) };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = await Promise.race([
      Promise.all(selected.map(({ done }) => done)).then(() => false),
      new Promise<true>((resolve) => {
        timer = setTimeout(() => resolve(true), timeoutMs);
      }),
    ]);
    if (timer) clearTimeout(timer);
    return { timedOut, records: selected.map(({ record }) => ({ ...record })) };
  }
  async steer(sessionId: string, id: string, message: string) {
    const run = this.entry(sessionId, id);
    if (!message || message.length > 65536)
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
      return { accepted: true, record: { ...run.record } };
    }
    return { accepted: false, record: { ...run.record } };
  }
}

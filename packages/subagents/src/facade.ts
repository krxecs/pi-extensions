import {
  checked,
  emptyParams,
  methodParams,
  type ResumeResult,
  rejectOptions,
  validateJSON,
  validateSpawn,
} from "./contract.js";
import { type ChildRecord, RunFailure, type RunService } from "./service.js";

export type SpawnOptions = {
  description?: string;
  foreground?: boolean;
  model?: string;
  thinkingLevel?: string;
  maxTurns?: number;
  inheritContext?: boolean;
  bypassQueue?: boolean;
};
export type ResumeOptions = { claimOutcome?: boolean; signal?: AbortSignal };
export type SubagentRecord = ChildRecord;
export interface SubagentsService {
  readonly implementation: "@pixt/subagents";
  readonly contractVersion: 1;
  spawn(profile: string, prompt: string, options?: SpawnOptions): string;
  getRecord(id: string): SubagentRecord | undefined;
  listAgents(): SubagentRecord[];
  abort(id: string): boolean;
  steer(id: string, message: string): Promise<boolean>;
  resume(id: string, prompt: string, options?: ResumeOptions): Promise<ResumeResult>;
  waitForAll(): Promise<void>;
  hasRunning(): boolean;
  registerWorkspaceProvider(provider: unknown): never;
}

const slot = Symbol.for("@gotgenes/pi-subagents:service");
// Pi loads the source extension separately from consumers importing the built entry.
const ownSlot = Symbol.for("@pixt/subagents:direct-v1:services");
const globals = globalThis as Record<symbol, unknown>;

// Shape-check untrusted options payloads before key screening; every facade
// method rejects forbidden keys before spending the JSON budget on them.
const checkedOptions = (options: unknown, message: string): Record<string, unknown> => {
  if (!options || typeof options !== "object" || Array.isArray(options))
    throw new RunFailure("invalid_request", message);
  return options as Record<string, unknown>;
};
const registry = () =>
  Object.getOwnPropertyDescriptor(globals, ownSlot)?.value as Set<SubagentsService> | undefined;
export function getSubagentsService(): SubagentsService | undefined {
  const services = registry();
  // Without a Pi context the caller cannot disambiguate concurrent host runtimes.
  if (services?.size === 1) return services.values().next().value;
}

export function publishFacade(runs: RunService, parent: () => string) {
  const facade: SubagentsService = Object.freeze<SubagentsService>({
    implementation: "@pixt/subagents",
    contractVersion: 1,
    spawn(profile, prompt, options = {}) {
      const opts = checkedOptions(options, "Invalid spawn options");
      if (Object.hasOwn(opts, "profile") || Object.hasOwn(opts, "prompt"))
        throw new RunFailure("invalid_request", "Invalid spawn options");
      rejectOptions(opts, ["model", "thinkingLevel", "maxTurns", "inheritContext", "bypassQueue"]);
      validateJSON(opts);
      validateSpawn({ ...opts, profile, prompt });
      return runs.spawn(parent(), profile, prompt).id;
    },
    getRecord(id) {
      checked(methodParams.getRecord, { id });
      const session = parent();
      return unlessMissing(() => runs.getRecord(session, id));
    },
    listAgents: () => runs.listAgents(parent()),
    abort(id) {
      checked(methodParams.abort, { id });
      const session = parent();
      return unlessMissing(() => runs.abort(session, id).accepted) ?? false;
    },
    async steer(id, message) {
      checked(methodParams.steer, { id, message });
      const session = parent();
      try {
        return (await runs.steer(session, id, message)).accepted;
      } catch (cause) {
        if (
          cause instanceof RunFailure &&
          ["unknown_run", "invalid_state", "unsupported_capability"].includes(cause.code)
        )
          return false;
        throw cause;
      }
    },
    async resume(id, prompt, options = {}) {
      const opts = checkedOptions(options, "Invalid resume options");
      rejectOptions(opts, ["claimOutcome", "signal"]);
      validateJSON(opts);
      checked(emptyParams, opts);
      checked(methodParams.resume, { id, prompt });
      const session = parent();
      const reason = unlessMissing(() => runs.resumeRefusal(session, id)) ?? "unknown-agent";
      return { kind: "refused", reason };
    },
    async waitForAll() {
      const session = parent();
      while (runs.hasRunning(session)) {
        await runs.wait(session);
        if (parent() !== session) throw new RunFailure("invalid_state", "Parent session changed");
      }
    },
    hasRunning: () => runs.hasRunning(parent()),
    registerWorkspaceProvider() {
      throw new RunFailure("unsupported_capability", "Workspace providers are not supported");
    },
  });
  let services = registry();
  if (!services && Object.isExtensible(globals)) {
    services = new Set();
    Object.defineProperty(globals, ownSlot, { value: services, configurable: true });
  }
  services?.add(facade);
  if (!(slot in globals) && Object.isExtensible(globals)) {
    Object.defineProperty(globals, slot, { value: facade, configurable: true, writable: true });
  }
  return () => {
    services?.delete(facade);
    if (services?.size === 0 && registry() === services) Reflect.deleteProperty(globals, ownSlot);
    if (Object.getOwnPropertyDescriptor(globals, slot)?.value === facade)
      Reflect.deleteProperty(globals, slot);
  };
}

function unlessMissing<T>(call: () => T): T | undefined {
  try {
    return call();
  } catch (cause) {
    if (cause instanceof RunFailure && cause.code === "unknown_run") return undefined;
    throw cause;
  }
}

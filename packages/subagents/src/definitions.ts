import { createHash } from "node:crypto";
import { constants, type PathLike } from "node:fs";
import { type FileHandle, open, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { TSchema } from "typebox";
import { Value } from "typebox/value";
import { stepOverrideReasons } from "./contract.js";
import { isObjectLike, validateJsonNumbersAndDepth } from "./object.js";
import { MAX_TEXT_LENGTH, RunFailure } from "./service.js";

export const MAX_PLAN_STEPS = 8;
/** Built-in Pi tool names a workflow step may allow or deny. */
export const BUILTIN_TOOL_NAMES = [
  "read",
  "bash",
  "powershell",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
] as const;
export const DEFINITION_MAX_BYTES = 512 * 1024;
export const MAX_INPUT_BYTES = 64 * 1024;
export const DEFINITION_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;

export type WorkflowScope = "project" | "user";

export type WorkflowStep = {
  id: string;
  prompt: string;
  profile: string;
  dependsOn: string[];
  outputSchema?: unknown;
  settings?: { cwd?: string; tools?: ToolPolicy };
  resultRefs?: { stepId: string; key?: string }[];
};

export type ToolPolicy = { allow?: string[]; deny?: string[] };

export type PlanSteps = [WorkflowStep, ...WorkflowStep[]];

export type SavedDefinition = {
  version: 1;
  name: string;
  scope: WorkflowScope;
  inputSchema: Record<string, unknown>;
  source:
    | { kind: "dag"; plan: { version: 1; steps: PlanSteps } }
    | { kind: "instructions"; instructions: string };
};

const SUPPORTED_SCHEMA_TYPES = new Set([
  "string",
  "number",
  "integer",
  "boolean",
  "object",
  "array",
  "null",
]);
const SUPPORTED_SCHEMA_KEYWORDS = new Set([
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "minimum",
  "maximum",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
]);
const NON_NEGATIVE_KEYWORDS = ["minLength", "maxLength", "minItems", "maxItems"] as const;
const STEP_KEYS = new Set([
  "id",
  "prompt",
  "profile",
  "dependsOn",
  "outputSchema",
  "settings",
  "resultRefs",
]);
const SETTINGS_KEYS = new Set(["cwd", "tools"]);
const TOOLS_KEYS = new Set(["allow", "deny"]);
const RESULT_REF_KEYS = new Set(["stepId", "key"]);
const DEFINITION_KEYS = new Set(["version", "name", "scope", "inputSchema", "source"]);
const SOURCE_KEYS = new Set(["kind", "plan"]);
const INSTRUCTION_SOURCE_KEYS = new Set(["kind", "instructions"]);
const PLAN_KEYS = new Set(["version", "steps"]);

function invalid(message: string): RunFailure {
  return new RunFailure("invalid_request", message);
}

function rejectUnknownFields(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  what: string,
): void {
  for (const key of Object.keys(value))
    if (!allowed.has(key)) throw invalid(`${what} has an unsupported field: ${key}`);
}

function stringList(value: unknown, what: string): string[] {
  if (!Array.isArray(value)) throw invalid(`${what} must be an array`);
  for (const entry of value) {
    if (typeof entry !== "string" || entry.length < 1 || entry.length > 256)
      throw invalid(`${what} entries must be strings of 1-256 characters`);
  }
  if (new Set(value).size !== value.length) throw invalid(`${what} must not repeat entries`);
  return [...value];
}

const MAX_SCHEMA_DEPTH = 64;
const MAX_SCHEMA_JSON_DEPTH = MAX_SCHEMA_DEPTH * 2 + 1;

/**
 * Validates the supported JSON-schema subset structurally, recursing into properties and items. Any keyword or type
 * outside the subset is rejected so a definition can never smuggle in a keyword this release silently ignores.
 */
export function validateSchemaSubset(schema: unknown, what: string): void {
  validateSchemaNode(schema, what, 0);
  const numberCheck = validateJsonNumbersAndDepth(schema, MAX_SCHEMA_JSON_DEPTH);
  if (!numberCheck.ok)
    throw invalid(
      numberCheck.reason === "depth"
        ? `${what} exceeds the JSON nesting limit`
        : `${what} contains an invalid JSON number`,
    );
}

function validateSchemaNode(schema: unknown, what: string, depth: number): void {
  if (depth > MAX_SCHEMA_DEPTH) throw invalid(`${what} exceeds the schema nesting limit`);
  if (!isObjectLike(schema)) throw invalid(`${what} must be a JSON schema object`);
  for (const keyword of Object.keys(schema)) {
    if (!SUPPORTED_SCHEMA_KEYWORDS.has(keyword))
      throw new RunFailure("unsupported_capability", `Unsupported JSON-schema keyword: ${keyword}`);
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (types.length === 0) throw invalid(`${what} type must not be empty`);
    for (const type of types) {
      if (typeof type !== "string" || !SUPPORTED_SCHEMA_TYPES.has(type))
        throw invalid(`${what} type must be one of: ${[...SUPPORTED_SCHEMA_TYPES].join(", ")}`);
    }
  }
  if (schema.properties !== undefined) {
    if (!isObjectLike(schema.properties)) throw invalid(`${what} properties must be an object`);
    for (const [name, nested] of Object.entries(schema.properties))
      validateSchemaNode(nested, `${what} property "${name}"`, depth + 1);
  }
  if (schema.required !== undefined) stringList(schema.required, `${what} required`);
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== "boolean")
    throw invalid(`${what} additionalProperties must be a boolean`);
  if (schema.items !== undefined) validateSchemaNode(schema.items, `${what} items`, depth + 1);
  if (schema.enum !== undefined && !Array.isArray(schema.enum))
    throw invalid(`${what} enum must be an array`);
  for (const keyword of ["minimum", "maximum"] as const) {
    const bound = schema[keyword];
    if (bound !== undefined && typeof bound !== "number")
      throw invalid(`${what} ${keyword} must be a number`);
  }
  for (const keyword of NON_NEGATIVE_KEYWORDS) {
    const bound = schema[keyword];
    if (
      bound !== undefined &&
      (typeof bound !== "number" || !Number.isSafeInteger(bound) || bound < 0)
    )
      throw invalid(`${what} ${keyword} must be a non-negative integer`);
  }
}

/** Validates launch inputs against a definition's input schema, rejecting unknown inputs. */
export function validateInputs(inputs: unknown, inputSchema: Record<string, unknown>): void {
  if (!isObjectLike(inputs)) throw invalid("Workflow inputs must be a JSON object");
  const properties = inputSchema.properties;
  const declared = isObjectLike(properties) ? Object.keys(properties) : null;
  for (const key of Object.keys(inputs)) {
    if (declared === null || !declared.includes(key))
      throw invalid(`Unknown workflow input: ${key}`);
  }
  if (!Value.Check(inputSchema as TSchema, inputs))
    throw invalid("Workflow inputs do not match the definition input schema");
}

/** Validates one declared tool policy object; run and step settings share this shape. */
export function validateToolPolicy(value: unknown, what: string): ToolPolicy | undefined {
  if (value === undefined) return undefined;
  if (!isObjectLike(value)) throw invalid(`${what} must be an object`);
  rejectUnknownFields(value, TOOLS_KEYS, what);
  const allow = value.allow !== undefined ? stringList(value.allow, `${what}.allow`) : undefined;
  const deny = value.deny !== undefined ? stringList(value.deny, `${what}.deny`) : undefined;
  return { ...(allow !== undefined ? { allow } : {}), ...(deny !== undefined ? { deny } : {}) };
}

/**
 * Resolves run and step tool policies: the most specific explicit allowlist wins, denies union
 * across layers, and deny wins by subtracting the union from the effective allowlist.
 */
export function resolveToolPolicy(run?: ToolPolicy, step?: ToolPolicy): ToolPolicy | undefined {
  if (run === undefined && step === undefined) return undefined;
  const deny = [...new Set([...(run?.deny ?? []), ...(step?.deny ?? [])])];
  const declared = step?.allow ?? run?.allow;
  const allow =
    declared === undefined ? undefined : declared.filter((tool) => !deny.includes(tool));
  return { ...(allow !== undefined ? { allow } : {}), ...(deny.length > 0 ? { deny } : {}) };
}

function validateStep(value: unknown, index: number): WorkflowStep {
  const what = `Workflow step ${index + 1}`;
  if (!isObjectLike(value)) throw invalid(`${what} must be an object`);
  rejectUnknownFields(value, STEP_KEYS, what);
  const { id, prompt, profile, dependsOn, outputSchema, settings, resultRefs } = value;
  if (typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(id))
    throw invalid(`${what} must have a safe identifier`);
  if (typeof prompt !== "string" || prompt.length < 1 || prompt.length > MAX_TEXT_LENGTH)
    throw invalid(`${what} must have a prompt of 1-${MAX_TEXT_LENGTH} characters`);
  if (typeof profile !== "string" || profile.length < 1 || profile.length > 256)
    throw invalid(`${what} must name a profile`);
  const dependencies = stringList(dependsOn, `${what} dependsOn`);
  if (outputSchema !== undefined) validateSchemaSubset(outputSchema, `${what} outputSchema`);
  let resolvedSettings: WorkflowStep["settings"];
  if (settings !== undefined) {
    if (!isObjectLike(settings)) throw invalid(`${what} settings must be an object`);
    for (const key of Object.keys(settings)) {
      const reason = stepOverrideReasons[key as keyof typeof stepOverrideReasons];
      if (reason !== undefined)
        throw new RunFailure(
          "unsupported_capability",
          `Workflow step settings override for ${key} is not supported: ${reason}`,
        );
    }
    rejectUnknownFields(settings, SETTINGS_KEYS, `${what} settings`);
    if (settings.cwd !== undefined && (typeof settings.cwd !== "string" || settings.cwd.length < 1))
      throw invalid(`${what} settings.cwd must be a non-empty string`);
    const resolvedTools = validateToolPolicy(settings.tools, `${what} settings.tools`);
    resolvedSettings = {
      ...(typeof settings.cwd === "string" ? { cwd: settings.cwd } : {}),
      ...(resolvedTools !== undefined ? { tools: resolvedTools } : {}),
    };
  }
  let resolvedRefs: WorkflowStep["resultRefs"];
  if (resultRefs !== undefined) {
    if (!Array.isArray(resultRefs)) throw invalid(`${what} resultRefs must be an array`);
    resolvedRefs = [];
    for (const ref of resultRefs) {
      if (!isObjectLike(ref)) throw invalid(`${what} resultRefs entries must be objects`);
      rejectUnknownFields(ref, RESULT_REF_KEYS, `${what} resultRefs`);
      if (typeof ref.stepId !== "string") throw invalid(`${what} resultRefs entries need a stepId`);
      if (ref.key !== undefined && typeof ref.key !== "string")
        throw invalid(`${what} resultRefs keys must be strings`);
      resolvedRefs.push({
        stepId: ref.stepId,
        ...(ref.key !== undefined ? { key: ref.key } : {}),
      });
    }
  }
  return {
    id,
    prompt,
    profile,
    dependsOn: dependencies,
    ...(outputSchema !== undefined ? { outputSchema } : {}),
    ...(resolvedSettings !== undefined ? { settings: resolvedSettings } : {}),
    ...(resolvedRefs !== undefined ? { resultRefs: resolvedRefs } : {}),
  };
}

/**
 * Validates step structure, the dependency graph, result references, and profile availability. All failures happen
 * before any journal, lease, or child exists.
 */
export function validatePlan(
  steps: unknown,
  profiles: Record<string, unknown>,
  maxSteps: number = MAX_PLAN_STEPS,
  unavailableProfileError?: (name: string) => RunFailure,
): PlanSteps {
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > maxSteps)
    throw invalid(`Workflow plans must contain 1-${maxSteps} steps`);
  const validated = steps.map(validateStep);
  const ids = new Set<string>();
  for (const step of validated) {
    if (ids.has(step.id)) throw invalid(`Workflow step identifiers repeat: ${step.id}`);
    ids.add(step.id);
    if (!Object.hasOwn(profiles, step.profile))
      throw (
        unavailableProfileError?.(step.profile) ??
        new RunFailure("invalid_request", `Unavailable workflow profile: ${step.profile}`)
      );
  }
  for (const step of validated) {
    for (const dependency of step.dependsOn) {
      if (!ids.has(dependency))
        throw invalid(`Workflow step "${step.id}" has an undeclared dependency: ${dependency}`);
      if (dependency === step.id) throw invalid(`Workflow step "${step.id}" depends on itself`);
    }
    for (const ref of step.resultRefs ?? []) {
      if (!step.dependsOn.includes(ref.stepId))
        throw invalid(
          `Workflow step "${step.id}" references results of an undeclared dependency: ${ref.stepId}`,
        );
    }
  }
  // Kahn's algorithm over the dependency graph; leftovers form a cycle.
  const indegree = new Map(validated.map((step) => [step.id, step.dependsOn.length]));
  const dependents = new Map<string, string[]>();
  for (const step of validated) {
    for (const dependency of step.dependsOn) {
      const list = dependents.get(dependency) ?? [];
      list.push(step.id);
      dependents.set(dependency, list);
    }
  }
  const queue = validated.filter((step) => step.dependsOn.length === 0).map((step) => step.id);
  let ordered = 0;
  while (queue.length > 0) {
    const id = queue.shift();
    if (id === undefined) break;
    ordered++;
    for (const consumer of dependents.get(id) ?? []) {
      const count = (indegree.get(consumer) ?? 0) - 1;
      indegree.set(consumer, count);
      if (count === 0) queue.push(consumer);
    }
  }
  if (ordered !== validated.length) throw invalid("Workflow steps must not form a cycle");
  // The length check above guarantees at least one step, so the tuple cast is sound.
  return validated as PlanSteps;
}

export type DefinitionFile = { bytes: Buffer; value: unknown };

/** Reads one bounded definition file without following symlinks. */
export async function readDefinitionFile(file: PathLike): Promise<DefinitionFile> {
  let handle: FileHandle;
  try {
    handle = await open(String(file), constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException)?.code;
    if (code === "ELOOP") throw invalid("Workflow definition is unavailable");
    throw invalid("Workflow definition could not be read");
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw invalid("Workflow definition must be a regular file");
    if (info.size > DEFINITION_MAX_BYTES)
      throw invalid("Workflow definition exceeds the size limit");
    const bytes = await handle.readFile();
    try {
      return { bytes, value: JSON.parse(bytes.toString("utf8")) };
    } catch {
      throw invalid("Workflow definition must contain a JSON object");
    }
  } finally {
    await handle.close();
  }
}

/** Validates the stored definition envelope; name and scope must match the lookup location. */
export function validateDefinition(
  value: unknown,
  name: string,
  scope: WorkflowScope,
  profiles: Record<string, unknown>,
  maxSteps: number = MAX_PLAN_STEPS,
  unavailableProfileError?: (name: string) => RunFailure,
): SavedDefinition {
  if (!isObjectLike(value)) throw invalid("Workflow definition must be a JSON object");
  if (value.version !== 1) throw invalid("Workflow definition version must be 1");
  if (value.name !== name) throw invalid("Workflow definition name does not match its file");
  if (value.scope !== scope)
    throw invalid("Workflow definition scope does not match its directory");
  rejectUnknownFields(value, DEFINITION_KEYS, "Workflow definition");
  validateSchemaSubset(value.inputSchema, "Definition inputSchema");
  const source = value.source;
  if (!isObjectLike(source)) throw invalid("Workflow definition source must be an object");
  if (source.kind === "instructions") {
    rejectUnknownFields(source, INSTRUCTION_SOURCE_KEYS, "Definition source");
    const instructions = source.instructions;
    if (
      typeof instructions !== "string" ||
      instructions.length < 1 ||
      instructions.length > MAX_TEXT_LENGTH
    )
      throw invalid(`Definition instructions must be 1-${MAX_TEXT_LENGTH} characters`);
    return {
      version: 1,
      name,
      scope,
      inputSchema: value.inputSchema as Record<string, unknown>,
      source: { kind: "instructions", instructions },
    };
  }
  if (source.kind !== "dag")
    throw invalid("Workflow definition source must declare a dag plan or instructions");
  rejectUnknownFields(source, SOURCE_KEYS, "Definition source");
  const plan = source.plan;
  if (!isObjectLike(plan)) throw invalid("Definition plan must be an object");
  rejectUnknownFields(plan, PLAN_KEYS, "Definition plan");
  if (plan.version !== 1) throw invalid("Definition plan version must be 1");
  const steps = validatePlan(plan.steps, profiles, maxSteps, unavailableProfileError);
  return {
    version: 1,
    name,
    scope,
    inputSchema: value.inputSchema as Record<string, unknown>,
    source: { kind: "dag", plan: { version: 1, steps } },
  };
}

export function definitionSha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function realpathDirectory(target: string, what: string): Promise<string> {
  let real: string;
  try {
    real = await realpath(target);
  } catch {
    throw new RunFailure("unauthorized", `${what} is unavailable`);
  }
  const info = await stat(real).catch(() => undefined);
  if (!info?.isDirectory()) throw new RunFailure("unauthorized", `${what} must be a directory`);
  return real;
}

/** True when a resolved candidate path stays inside the trusted base directory. */
export function isWithinTrustedBase(realBase: string, candidate: string): boolean {
  const relative = path.relative(realBase, candidate);
  return relative === "" || !(relative.startsWith("..") || path.isAbsolute(relative));
}

/** Resolves a run's effective workspace; an explicit cwd must stay inside the trusted base directory. */
export async function resolveStepCwd(
  cwdRequest: string | undefined,
  base: string,
  profileCwd: string,
): Promise<string> {
  if (cwdRequest === undefined) return realpathDirectory(profileCwd, "Workflow profile workspace");
  const candidate = path.resolve(base, cwdRequest);
  const real = await realpathDirectory(candidate, "Workflow workspace");
  const realBase = await realpath(base);
  if (!isWithinTrustedBase(realBase, real))
    throw new RunFailure(
      "unauthorized",
      "Workflow step workspace escapes the trusted base directory",
    );
  return real;
}

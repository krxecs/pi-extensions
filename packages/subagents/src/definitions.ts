import { createHash } from "node:crypto";
import { constants, type PathLike } from "node:fs";
import { type FileHandle, open, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { TSchema } from "typebox";
import { Value } from "typebox/value";
import { stepOverrideReasons } from "./contract.js";
import { isObjectLike } from "./object.js";
import { MAX_TEXT_LENGTH, RunFailure } from "./service.js";

export const MAX_PLAN_STEPS = 8;
export const DEFINITION_MAX_BYTES = 512 * 1024;
export const DEFINITION_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;

export type WorkflowScope = "project" | "user";

export type WorkflowStep = {
  id: string;
  prompt: string;
  profile: string;
  dependsOn: string[];
  outputSchema?: unknown;
  settings?: { cwd?: string; tools?: { allow?: string[]; deny?: string[] } };
  resultRefs?: { stepId: string; key?: string }[];
};

type PlanSteps = [WorkflowStep, ...WorkflowStep[]];

export type SavedDefinition = {
  version: 1;
  name: string;
  scope: WorkflowScope;
  inputSchema: Record<string, unknown>;
  source: { kind: "dag"; plan: { version: 1; steps: PlanSteps } };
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

function invalid(message: string): RunFailure {
  return new RunFailure("invalid_request", message);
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

/**
 * Validates the supported JSON-schema subset structurally, recursing into properties and items. Any keyword or type
 * outside the subset is rejected so a definition can never smuggle in a keyword this release silently ignores.
 */
export function validateSchemaSubset(schema: unknown, what: string): void {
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
      validateSchemaSubset(nested, `${what} property "${name}"`);
  }
  if (schema.required !== undefined) stringList(schema.required, `${what} required`);
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== "boolean")
    throw invalid(`${what} additionalProperties must be a boolean`);
  if (schema.items !== undefined) validateSchemaSubset(schema.items, `${what} items`);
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

function validateStep(value: unknown, index: number): WorkflowStep {
  const what = `Workflow step ${index + 1}`;
  if (!isObjectLike(value)) throw invalid(`${what} must be an object`);
  for (const key of Object.keys(value)) {
    if (!STEP_KEYS.has(key)) throw invalid(`${what} has an unsupported field: ${key}`);
  }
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
      if (key !== "cwd" && key !== "tools")
        throw invalid(`${what} settings has an unsupported field: ${key}`);
    }
    if (settings.cwd !== undefined && (typeof settings.cwd !== "string" || settings.cwd.length < 1))
      throw invalid(`${what} settings.cwd must be a non-empty string`);
    let resolvedTools: { allow?: string[]; deny?: string[] } | undefined;
    if (settings.tools !== undefined) {
      if (!isObjectLike(settings.tools)) throw invalid(`${what} settings.tools must be an object`);
      for (const key of Object.keys(settings.tools)) {
        if (key !== "allow" && key !== "deny")
          throw invalid(`${what} settings.tools has an unsupported field: ${key}`);
      }
      const allow =
        settings.tools.allow !== undefined
          ? stringList(settings.tools.allow, `${what} settings.tools.allow`)
          : undefined;
      const deny =
        settings.tools.deny !== undefined
          ? stringList(settings.tools.deny, `${what} settings.tools.deny`)
          : undefined;
      resolvedTools = {
        ...(allow !== undefined ? { allow } : {}),
        ...(deny !== undefined ? { deny } : {}),
      };
    }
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
      for (const key of Object.keys(ref)) {
        if (key !== "stepId" && key !== "key")
          throw invalid(`${what} resultRefs has an unsupported field: ${key}`);
      }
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
export function validatePlan(steps: unknown, profiles: Record<string, unknown>): PlanSteps {
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > MAX_PLAN_STEPS)
    throw invalid(`Workflow plans must contain 1-${MAX_PLAN_STEPS} steps`);
  const validated = steps.map(validateStep);
  const ids = new Set<string>();
  for (const step of validated) {
    if (ids.has(step.id)) throw invalid(`Workflow step identifiers repeat: ${step.id}`);
    ids.add(step.id);
    if (!Object.hasOwn(profiles, step.profile))
      throw new RunFailure("invalid_request", `Unavailable workflow profile: ${step.profile}`);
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
): SavedDefinition {
  if (!isObjectLike(value)) throw invalid("Workflow definition must be a JSON object");
  if (value.version !== 1) throw invalid("Workflow definition version must be 1");
  if (value.name !== name) throw invalid("Workflow definition name does not match its file");
  if (value.scope !== scope)
    throw invalid("Workflow definition scope does not match its directory");
  for (const key of Object.keys(value)) {
    if (
      key !== "version" &&
      key !== "name" &&
      key !== "scope" &&
      key !== "inputSchema" &&
      key !== "source"
    )
      throw invalid(`Workflow definition has an unsupported field: ${key}`);
  }
  validateSchemaSubset(value.inputSchema, "Definition inputSchema");
  const source = value.source;
  if (!isObjectLike(source) || source.kind !== "dag")
    throw invalid("Workflow definition source must declare a dag plan");
  for (const key of Object.keys(source)) {
    if (key !== "kind" && key !== "plan")
      throw invalid(`Definition source has an unsupported field: ${key}`);
  }
  const plan = source.plan;
  if (!isObjectLike(plan)) throw invalid("Definition plan must be an object");
  for (const key of Object.keys(plan)) {
    if (key !== "version" && key !== "steps")
      throw invalid(`Definition plan has an unsupported field: ${key}`);
  }
  if (plan.version !== 1) throw invalid("Definition plan version must be 1");
  const steps = validatePlan(plan.steps, profiles);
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

/** Resolves a step's effective workspace; a step cwd must stay inside the trusted base directory. */
export async function resolveStepCwd(
  step: WorkflowStep,
  base: string,
  profileCwd: string,
): Promise<string> {
  const requested = step.settings?.cwd;
  if (requested === undefined) return realpathDirectory(profileCwd, "Workflow profile workspace");
  const candidate = path.resolve(base, requested);
  const real = await realpathDirectory(candidate, "Workflow step workspace");
  const realBase = await realpath(base);
  const relative = path.relative(realBase, real);
  if (relative !== "" && (relative.startsWith("..") || path.isAbsolute(relative)))
    throw new RunFailure(
      "unauthorized",
      "Workflow step workspace escapes the trusted base directory",
    );
  return real;
}

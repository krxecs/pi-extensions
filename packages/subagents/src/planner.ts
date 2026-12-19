import { realpath } from "node:fs/promises";
import path from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import { parseArgs } from "@earendil-works/pi-coding-agent";
import {
  BUILTIN_TOOL_NAMES,
  MAX_PLAN_STEPS,
  type PlanSteps,
  resolveStepCwd,
  validatePlan,
} from "./definitions.js";
import { isObjectLike } from "./object.js";
import { hasExplicitExtensionArgument, hasPiArgumentErrors } from "./pi-args.js";
import { type ProfileDiagnostic, profileDiagnosticFailure } from "./profiles.js";
import { RunFailure } from "./service.js";
import { defaultCliPath, type Profile, runChild } from "./transport.js";

export type PlannerConfig = {
  /** Name of the trusted profile that runs the planning child. */
  name: string;
  profile: Profile;
  deadlineMs: number;
};

const plannerFailure = (reason: string, message: string, details?: Record<string, unknown>) =>
  new RunFailure("planner_failed", message, { reason, ...details });

export function plannerArgsWithNoTools(args: readonly string[] | undefined): string[] | undefined {
  if (
    args?.includes("--") ||
    hasExplicitExtensionArgument(args ?? []) ||
    (args ?? []).some((arg) => arg === "--tools" || arg === "-t" || arg.startsWith("--tools="))
  )
    return undefined;
  const finalArgs = [...(args ?? []), "--no-tools"];
  const parsed = parseArgs(finalArgs);
  if (
    parsed.noTools !== true ||
    parsed.tools !== undefined ||
    parsed.resumeFlags.at(-1) !== "--no-tools" ||
    hasPiArgumentErrors(parsed.diagnostics)
  )
    return undefined;
  return finalArgs;
}

/**
 * The planning prompt. The planner answers with a single JSON object carrying only the step
 * list; the reply is validated with the same rules as saved plans before anything dispatches.
 */
export function plannerPrompt(
  instructions: string,
  inputs: Record<string, unknown>,
  profiles: readonly string[],
  maxSteps: number = MAX_PLAN_STEPS,
  imageCount?: number,
): string {
  return [
    `Convert the workflow instructions into a plan of 1-${maxSteps} steps.`,
    'Reply with only one JSON object in exactly this shape: {"steps":[{"id":"...","prompt":"...","profile":"...","dependsOn":[],"settings":{"cwd":"...","tools":{"allow":["..."],"deny":["..."]}}}]}',
    "Step ids are unique and match [A-Za-z0-9][A-Za-z0-9._-]{0,255}; dependsOn lists the ids of steps this step depends on.",
    `profile must be one of: ${profiles.join(", ")}.`,
    `settings is optional; include only cwd and/or tools when a step needs them. Tool names must come from: ${BUILTIN_TOOL_NAMES.join(", ")}.`,
    "outputSchema and resultRefs are optional; include resultRefs only to reference results of steps this step depends on.",
    "Include no other keys, fields, or prose.",
    ...(imageCount ? ["Use the attached images as context. Every step will receive them."] : []),
    "",
    `Inputs: ${JSON.stringify(inputs)}`,
    "Instructions:",
    instructions,
  ].join("\n");
}

/**
 * Runs the bounded planning child and validates its generated plan. Every failure here —
 * transport, timeout, malformed output, or a generated step failing validation — is a
 * planner_failed pre-dispatch failure; no journal, lease, or coding child is created.
 */
export async function planWithPlanner(
  planner: PlannerConfig,
  instructions: string,
  inputs: Record<string, unknown>,
  profiles: Record<string, Profile>,
  base: string,
  abortGraceMs: number,
  resultLimit: number,
  maxSteps: number,
  signal: AbortSignal,
  images?: ImageContent[],
  profileDiagnostics?: ReadonlyMap<string, ProfileDiagnostic>,
): Promise<PlanSteps> {
  const plannerArgs = plannerArgsWithNoTools(planner.profile.args);
  if (plannerArgs === undefined)
    throw plannerFailure(
      "invalid_profile",
      "Planner profile arguments prevent --no-tools from being parsed",
    );
  let profileBase: string;
  try {
    profileBase = await realpath(planner.profile.cwd);
  } catch {
    throw plannerFailure("planner_profile_unavailable", "Planner profile workspace is unavailable");
  }
  const outcome = await runChild(
    {
      ...planner.profile,
      // The planner never executes tools. Pi's CLI lets an explicit --tools/-t list take
      // precedence over --no-tools, so configured re-enable flags are refused at
      // configuration time, and --no-tools is appended for every planning run.
      args: plannerArgs,
      env: planner.profile.env ?? process.env,
      cliPath: path.resolve(profileBase, planner.profile.cliPath ?? defaultCliPath),
    },
    plannerPrompt(instructions, inputs, Object.keys(profiles), maxSteps, images?.length),
    planner.deadlineMs,
    signal,
    () => {},
    undefined,
    abortGraceMs,
    resultLimit,
    images,
  );
  const attemptFailure = (reason: string, message: string, details?: Record<string, unknown>) =>
    plannerFailure(reason, message, { attemptState: outcome.kind, ...details });
  if (outcome.error) {
    const { code, message } = outcome.error;
    throw attemptFailure(
      code === "deadline_exceeded" ? "deadline_exceeded" : "planning_transport",
      message,
      code === "deadline_exceeded" ? undefined : { code },
    );
  }
  if (outcome.result === undefined) throw attemptFailure("no_result", "Planner produced no result");
  let parsed: unknown;
  try {
    parsed = JSON.parse(outcome.result);
  } catch {
    throw attemptFailure("invalid_output", "Planner output is not JSON");
  }
  if (!isObjectLike(parsed) || !Object.hasOwn(parsed, "steps") || Object.keys(parsed).length !== 1)
    throw attemptFailure(
      "invalid_output",
      "Planner output must be an object with only a steps array",
    );
  let steps: PlanSteps;
  try {
    steps = validatePlan(parsed.steps, profiles, maxSteps, (name) => {
      const diagnostic = profileDiagnostics?.get(name);
      return diagnostic
        ? profileDiagnosticFailure(diagnostic)
        : new RunFailure("invalid_request", `Unavailable workflow profile: ${name}`);
    });
  } catch (cause) {
    throw cause instanceof RunFailure
      ? attemptFailure("invalid_plan", cause.message, {
          code: cause.code,
          ...(cause.details ?? {}),
        })
      : attemptFailure("invalid_plan", "Planner plan is invalid");
  }
  // Generated workspaces use the same containment rules as saved steps; a violation here is
  // a planner failure, not an unauthorized launch.
  for (const step of steps) {
    const profile = Object.hasOwn(profiles, step.profile) ? profiles[step.profile] : undefined;
    if (profile === undefined)
      throw attemptFailure("invalid_plan", `Unavailable workflow profile: ${step.profile}`);
    const stepProfileBase = await realpath(profile.cwd).catch(() => undefined);
    if (stepProfileBase === undefined)
      throw attemptFailure("invalid_plan", `Unavailable workflow profile: ${step.profile}`);
    try {
      await resolveStepCwd(step.settings?.cwd, base, stepProfileBase);
    } catch {
      throw attemptFailure(`invalid_plan`, `Planner step "${step.id}" has an unusable workspace`);
    }
  }
  return steps;
}

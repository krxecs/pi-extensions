import { realpath } from "node:fs/promises";
import path from "node:path";
import { MAX_PLAN_STEPS, type PlanSteps, resolveStepCwd, validatePlan } from "./definitions.js";
import { isObjectLike } from "./object.js";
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

/**
 * The planning prompt. The planner answers with a single JSON object carrying only the step
 * list; the reply is validated with the same rules as saved plans before anything dispatches.
 */
export function plannerPrompt(
  instructions: string,
  inputs: Record<string, unknown>,
  profiles: readonly string[],
): string {
  return [
    `Convert the workflow instructions into a plan of 1-${MAX_PLAN_STEPS} steps.`,
    'Reply with only one JSON object in exactly this shape: {"steps":[{"id":"...","prompt":"...","profile":"...","dependsOn":[]}]}',
    "Step ids are unique and match [A-Za-z0-9][A-Za-z0-9._-]{0,255}; dependsOn lists the ids of steps this step depends on.",
    `profile must be one of: ${profiles.join(", ")}.`,
    "Include no other keys, fields, or prose.",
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
export async function planWithPlanner(options: {
  planner: PlannerConfig;
  instructions: string;
  inputs: Record<string, unknown>;
  profiles: Record<string, Profile>;
  base: string;
  abortGraceMs: number;
  resultLimit: number;
  signal: AbortSignal;
}): Promise<PlanSteps> {
  const { planner, instructions, inputs, profiles, base, abortGraceMs, resultLimit, signal } =
    options;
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
      args: [...(planner.profile.args ?? []), "--no-tools"],
      env: planner.profile.env ?? process.env,
      cliPath: path.resolve(profileBase, planner.profile.cliPath ?? defaultCliPath),
    },
    plannerPrompt(instructions, inputs, Object.keys(profiles)),
    planner.deadlineMs,
    signal,
    () => {},
    undefined,
    abortGraceMs,
    resultLimit,
  );
  if (outcome.error) {
    const { code, message } = outcome.error;
    throw plannerFailure(
      code === "deadline_exceeded" ? "deadline_exceeded" : "planning_transport",
      message,
      code === "deadline_exceeded" ? undefined : { code },
    );
  }
  if (outcome.result === undefined) throw plannerFailure("no_result", "Planner produced no result");
  let parsed: unknown;
  try {
    parsed = JSON.parse(outcome.result);
  } catch {
    throw plannerFailure("invalid_output", "Planner output is not JSON");
  }
  if (!isObjectLike(parsed) || !Object.hasOwn(parsed, "steps") || Object.keys(parsed).length !== 1)
    throw plannerFailure(
      "invalid_output",
      "Planner output must be an object with only a steps array",
    );
  let steps: PlanSteps;
  try {
    steps = validatePlan(parsed.steps, profiles);
  } catch (cause) {
    throw cause instanceof RunFailure
      ? plannerFailure("invalid_plan", cause.message, { code: cause.code })
      : plannerFailure("invalid_plan", "Planner plan is invalid");
  }
  // Generated workspaces use the same containment rules as saved steps; a violation here is
  // a planner failure, not an unauthorized launch.
  for (const step of steps) {
    const profile = Object.hasOwn(profiles, step.profile) ? profiles[step.profile] : undefined;
    if (profile === undefined)
      throw plannerFailure("invalid_plan", `Unavailable workflow profile: ${step.profile}`);
    const stepProfileBase = await realpath(profile.cwd).catch(() => undefined);
    if (stepProfileBase === undefined)
      throw plannerFailure("invalid_plan", `Unavailable workflow profile: ${step.profile}`);
    try {
      await resolveStepCwd(step.settings?.cwd, base, stepProfileBase);
    } catch {
      throw plannerFailure("invalid_plan", `Planner step "${step.id}" has an unusable workspace`);
    }
  }
  return steps;
}

import { readFile } from "node:fs/promises";
import { expect } from "vitest";
import { VERIFIED_REFERENCE_CHANNELS } from "../dist/index.mjs";

export const differentialFixture = JSON.parse(
  await readFile(new URL("./fixtures/reference-25.0.5-events.json", import.meta.url), "utf8"),
);
const referenceChannels = new Set(differentialFixture.notEmitted.map(({ channel }) => channel));

// Encode a tool parameter schema as { name: "type" | "type?" } for fixture pinning.
export function toolSchemaShape(schema) {
  return Object.fromEntries(
    Object.entries(schema.properties).map(([name, property]) => [
      name,
      `${property.type}${schema.required?.includes(name) ? "" : "?"}`,
    ]),
  );
}

// Compare observed Pi behavior to the independent pinned reference traces.
// The comparison is one-sided (fixture comparisonCaveats): traces pin
// reference payloads, evidence pins Pi channel/outcome facts. Non-parity is
// structural — verifiedChannels is empty, so Pi emits none of the channels a
// non-empty trace proves the reference emits.
export function expectPiDifferential(
  scenario,
  emitted,
  evidence,
  { evidencePin, steerOutcome } = {},
) {
  const trace = differentialFixture.referenceTraces[scenario];
  const actualChannels = emitted
    .filter(({ name }) => referenceChannels.has(name))
    .map(({ name, value }) => ({ channel: name, data: value }));
  expect(actualChannels, `${scenario} Pi reference channels`).toEqual(trace.piReferenceEvents);
  // Only channels proven exact may be emitted: any subagents:* channel outside
  // the pinned reference inventory is an unverified emission and fails here.
  const unverified = emitted
    .map(({ name }) => name)
    .filter((name) => name.startsWith("subagents:") && !referenceChannels.has(name));
  expect(unverified, `${scenario} unverified subagents emissions`).toEqual([]);
  let observed = evidence;
  if (scenario === "steer") {
    const referenceSteerEvents =
      steerOutcome === "rejected" ? differentialFixture.referenceRejectedSteerEvents : trace.events;
    observed = {
      referenceAccepted: referenceSteerEvents.some(
        ({ channel }) => channel === "subagents:steered",
      ),
      ...evidence,
      piAcceptanceEvent: emitted.some(
        ({ name, value }) =>
          name === "multiagent:v1:run:update" && value.phase === "steer_accepted",
      ),
    };
  }
  // Steer evidence is pinned per outcome (accepted/rejected) via steerOutcome;
  // failure evidence is pinned per variant (crashed/observed) via evidencePin.
  const pin = scenario === "steer" ? steerOutcome : evidencePin;
  expect(observed, `${scenario} Pi native outcome`).toEqual(
    pin ? differentialFixture.piEvidence[scenario][pin] : differentialFixture.piEvidence[scenario],
  );
  expect(differentialFixture.verifiedChannels).toEqual([...VERIFIED_REFERENCE_CHANNELS]);
}

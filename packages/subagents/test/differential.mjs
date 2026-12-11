import { readFile } from "node:fs/promises";
import { expect } from "vitest";
import { VERIFIED_REFERENCE_CHANNELS } from "../dist/index.mjs";

export const differentialFixture = JSON.parse(
  await readFile(new URL("./fixtures/reference-25.0.5-events.json", import.meta.url), "utf8"),
);
const referenceChannels = new Set(differentialFixture.notEmitted.map(({ channel }) => channel));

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
  // Steer evidence is pinned per outcome (accepted/rejected); other scenarios
  // pin at most one evidence variant (failure: crashed/observed).
  const pin = scenario === "steer" ? (evidencePin ?? steerOutcome ?? "accepted") : evidencePin;
  expect(observed, `${scenario} Pi native outcome`).toEqual(
    pin ? differentialFixture.piEvidence[scenario][pin] : differentialFixture.piEvidence[scenario],
  );
  expect(differentialFixture.verifiedChannels).toEqual([...VERIFIED_REFERENCE_CHANNELS]);
}

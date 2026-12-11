import { readFile } from "node:fs/promises";
import { expect } from "vitest";

export const differentialFixture = JSON.parse(
  await readFile(new URL("./fixtures/reference-25.0.5-events.json", import.meta.url), "utf8"),
);
const referenceChannels = new Set(differentialFixture.notEmitted.map(({ channel }) => channel));

// Compare observed Pi behavior to the independent pinned reference traces, without
// treating coincidentally empty channels (notably restart) as verified parity.
export function expectPiDifferential(scenario, emitted, evidence, variant) {
  const trace = differentialFixture.referenceTraces[scenario];
  const actualChannels = emitted
    .filter(({ name }) => referenceChannels.has(name))
    .map(({ name, value }) => ({ channel: name, data: value }));
  expect(actualChannels, `${scenario} Pi reference channels`).toEqual(trace.piReferenceEvents);
  if (trace.events.length || trace.childEvents.length)
    expect(actualChannels, `${scenario} differs from reference lifecycle`).not.toEqual([
      ...trace.events,
      ...trace.childEvents,
    ]);
  const observed =
    scenario === "steer"
      ? {
          referenceAccepted: (variant === "rejected"
            ? differentialFixture.referenceRejectedSteerEvents
            : trace.events
          ).some(({ channel }) => channel === "subagents:steered"),
          ...evidence,
          piAcceptanceEvent: emitted.some(
            ({ name, value }) =>
              name === "multiagent:v1:run:update" && value.phase === "steer_accepted",
          ),
          piDeliveryObserved: emitted.some(({ value }) => value?.phase === "steer_delivered"),
        }
      : evidence;
  expect(observed, `${scenario} Pi native outcome`).toEqual(
    variant
      ? differentialFixture.piEvidence[scenario][variant]
      : differentialFixture.piEvidence[scenario],
  );
  expect(differentialFixture.verifiedChannels).toEqual([]);
}

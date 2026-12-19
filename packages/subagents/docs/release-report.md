# Release verification report (`@pixt/subagents`)

Release status: **PASS (release unblocked)**

## Tested versions and pinned artifacts

- Package: `@pixt/subagents@0.0.1`
- Node.js runtime (`devEngines`): `>=26.5.0 <27`
- Package manager: `pnpm@11.16.0`
- Pi coding agent / SDK / TUI / AI: `1.7.0` (companion Pi packages in lockfile: `@earendil-works/pi-agent-core`, `pi-codemode`, `pi-mcp`, `pi-schema`, `pi-telemetry` at `1.7.0`)
- `typebox`: `1.3.27`
- Reference parity target: `@gotgenes/pi-subagents@25.0.5`
- Interactive harness deps: `node-pty@1.1.0`, `pi-coding-agent-test@0.1.8`

## Core proof evidence

Totals: **263 passed**, **0 failed**, **0 skipped** across **18 core suites**.

| Suite | Passed | Failed | Skipped | Coverage |
| --- | ---: | ---: | ---: | --- |
| `test/object.test.mjs` | 3 | 0 | 0 | JSON and schema nesting boundary unit proofs |
| `test/v1-contract-fixtures.test.mjs` | 8 | 0 | 0 | Machine-readable v1 snapshot and positive/negative fixtures |
| `test/direct-contract.test.mjs` | 14 | 0 | 0 | Direct v1 event bus, typed facade, tool shapes, and channel absence |
| `test/reference-differential.test.mjs` | 5 | 0 | 0 | Pinned @gotgenes/pi-subagents 25.0.5 differential traces and schemas |
| `test/rpc-baseline.test.mjs` | 8 | 0 | 0 | Real Pi 1.7.0 RPC startup, correlation, and settlement baseline |
| `test/foreground.test.mjs` | 41 | 0 | 0 | Real Pi 1.7.0 foreground supervision, UI refusal/confirm opt-in, and fault injection |
| `test/background.test.mjs` | 28 | 0 | 0 | Real Pi 1.7.0 background lifecycle, steer/abort, session restore, and crash recovery |
| `test/saved-workflow.test.mjs` | 9 | 0 | 0 | Saved definitions, frozen snapshots, deny-wins tool policy, and pre-dispatch rejection |
| `test/planner-workflow.test.mjs` | 14 | 0 | 0 | Bounded instruction planner, one-off and saved instructions, and pre-dispatch failures |
| `test/dependent-steps.test.mjs` | 26 | 0 | 0 | Workflow DAG fan-out/join, provenance, shared slots, and capacity expiry |
| `test/continuation.test.mjs` | 25 | 0 | 0 | Cross-controller lease fencing, scope isolation, human recovery, and takeover |
| `test/journal-quota.test.mjs` | 6 | 0 | 0 | Durable workflow journal quota, result headroom, and terminal-only pruning |
| `test/bounds-and-load.test.mjs` | 8 | 0 | 0 | Numeric defaults, override bounds, aggregate simultaneous load, and config-shift takeover |
| `test/ultracode.test.mjs` | 23 | 0 | 0 | /ultracode command parsing, launches, and planner/runner bounds |
| `test/session-routing.test.mjs` | 26 | 0 | 0 | Session-local /ultracode routing, consent checkpoint, image preservation, and no fallback |
| `test/ultracode.pi.integration.test.mjs` | 10 | 0 | 0 | Real Pi 1.7.0 interactive TUI/PTY routing and command integration |
| `test/file-profiles.test.mjs` | 8 | 0 | 0 | File-backed subagent profiles, precedence, trust, diagnostics, RPC prompt append, and workflow identity pinning |
| `test/pack-smoke.test.mjs` | 1 | 0 | 0 | Packed @pixt/subagents tarball install, TS/ESM consumer, and real Pi 1.7.0 load |

## Skipped and failed tests

None. Zero skipped or failed core tests.

## Omitted optional parity and documented gaps

- `VERIFIED_REFERENCE_CHANNELS`: `[]` (no `subagents:*` or `subagents:child:*` channels are emitted or claimed; all 16 reference channels remain absent and documented in [README.md](../README.md)).
- Unsupported direct/step overrides (`model`, `thinking`, `maxTurns`, `timeoutMs` on direct spawn; `inheritContext`, `bypassQueue`, `registerWorkspaceProvider`, `resume`) remain omitted from advertised capabilities and fail with typed `unsupported_capability` or refusal records.
- Differential caveats pinned in `test/fixtures/reference-25.0.5-events.json`:
  - the comparison is one-sided: reference traces pin reference payloads while piEvidence pins Pi channel and outcome facts, not payload equivalence
  - subagents:* and subagents:child:* interleaving is not pinned: the two streams come from separate emitters, so only intra-stream order is compared
  - lifecycle order for success, failure, and abort is determined by the reference runtime itself: those traces are captured by driving a real SubagentManager with a stubbed session factory, not by prescribing observer calls. steer and restart are single-event captures. No cross-implementation order comparison exists because Pi emits none of the reference channels
  - child-lifecycle traces are captured by driving the reference publisher directly with runtime-shaped inputs: payloads are pinned, but cross-event scheduling is not, since the reference runtime can retain a settled child until a later sweep and the timing of events such as disposal relative to completion may differ in a live run

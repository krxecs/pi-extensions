# Coding standards

Mechanical rules live in `biome.json` and the repo gates (`pnpm lint:ci`, `pnpm typecheck`, `pnpm build`, `pnpm test`). This file records only judgement calls: conventions no check can enforce, accepted deliberately. Reviewers: do not flag these as findings; if one stops serving the code, propose a change here first.

## Tests

- Test harnesses are per file. Each `*.test.mjs` owns its host and fixture helpers; extract into a shared module (like `packages/subagents/test/saved-definitions.mjs`) only when a third consumer appears. Two similar harnesses cost less than one shared abstraction with branches.

## Workflow engine (`packages/subagents`)

- Runtime gates may deliberately repeat schema-level validation. The human-only action gate repeats what the `typebox` union expresses, so the model-facing tool path cannot reach human controls even if a schema drifts. Defense in depth is the point; do not collapse the two layers.
- Takeover and launch resolution may deliberately diverge. A continuing run dispatches frozen settings because status must stay reality; a launch resolves current config. The paths answer different questions — do not unify them without re-deriving which invariant each protects.
- A single call site takes a named parameter, not an options bag. Options bags earn their place at two or more call sites.

## Contract evolution

- When a state or field must exist that the acceptance spec's enum does not name, extend the spec doc (for example `packages/subagents/docs/workflow-v1.md`) in the same change and note the evolution in the PR. Never fork behavior from the doc silently.
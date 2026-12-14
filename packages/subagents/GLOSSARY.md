# Subagents glossary

Terms used across issues, tests, and docs for `@pixt/subagents`. Conventions live in [docs/agents/domain.md](../../docs/agents/domain.md).

| Term | Meaning |
| --- | --- |
| Pinned reference | `@gotgenes/pi-subagents` 25.0.5, the version the differential tests import and trace. Not a compatibility promise; behavior above it is unknown. |
| Reference-shaped branch | A tool argument branch mirroring a pinned-reference tool (`agent_id`/`wait`/`timeout`/`message`) inside a Pi tool schema. |
| Native shape | The Pi tool argument shape (`id`, `timeoutMs`, `message`) defined by `contract.ts` without reference mirroring. |
| Differential fixture | `test/fixtures/reference-25.0.5-events.json`: ordered reference traces per scenario, expected Pi native outcomes, and recorded gaps. |
| Channel trace | One scenario's ordered `subagents:*` (or `subagents:child:*`) emissions captured from pinned-reference code. |
| `verifiedChannels` | Fixture list of channels proven reference-equivalent; empty until live traces match keys, values, types, ordering, and meaning. |
| Evidence variant | Which Pi failure evidence a scenario pins: `crashed` (transport lost, uncertain outcome) vs `observed` (real-Pi terminal, observed outcome). The differential helper selects it via `evidencePin`; steer outcome selection uses `steerOutcome`. |
| Comparison caveat | A pinned limit of the differential fixture, recorded in `comparisonCaveats`: the payload comparison is one-sided, and child-stream interleaving is not pinned. |
| Profile | A trusted named Pi spawn configuration; replaces pinned-reference agent definitions. |
| Direct run | A child started through the Pi RPC `multiagent:v1:run/*` surface owned by this extension. |
| Ephemeral RPC session | The child session an RPC child runs in; it is never reattached, so resume is refused. |
| Restoration eligibility | Whether a persisted record is restored as interrupted/uncertain after an extension restart. |
| Native outcome | The Pi-native settlement (`completed`, `failed`, `stopped`) plus `observed`/`uncertain` evidence, distinct from reference status/payload semantics. |
| Saved definition | A version-1 `{version,name,scope,inputSchema,source}` file stored under `.pixt/definitions` (project) or `definitions` (agent dir); launches reference one by name. Its source is either a `dag` plan or `instructions` text. |
| Definition identity | The journal's record of which definition produced a run: name, scope, and sha256 of the raw definition bytes. |
| Frozen plan | The definition's validated steps plus the launch inputs and input schema, persisted in the journal before dispatch; later definition edits cannot change it. |
| Planner | The trusted host-configured profile that turns instruction sources into a bounded plan before any dispatch; it runs toolless, and any failure is a typed `planner_failed` pre-dispatch failure. |
| Run settings | Optional launch-time `cwd`/`tools` overrides, resolved between profile defaults and step settings. |
| Effective settings | The resolved profile, workspace, deadlines, and tool policy of a run, shown in status; frozen at launch, and never an OS sandbox. |
| Deny-wins | Tool-policy resolution where a denied tool is removed from the effective allowlist even when another layer allows it; denies union across layers. |
| Session mode | Session-local `/ultracode on` routing state. Starts off in every new Pi session, never persisted; only top-level interactive prompts are classified while it is on. |
| Consent checkpoint | The launch step between resolution and journal/dispatch where a session-triggered plan and its limits are presented for explicit approval; declining is a typed `consent_declined` pre-dispatch failure. |

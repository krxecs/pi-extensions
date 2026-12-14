# Pi RPC subagents (`@pixt/subagents`)

Pi RPC coding subagent extension with a versioned parent-session contract, durable project- or user-scoped workflows, and `/ultracode` routing.

## Pinned artifacts and versions

All integration claims, differential fixtures, and release gates are pinned against the lockfile ([`pnpm-lock.yaml`](../../pnpm-lock.yaml)):

| Artifact | Pinned version | Role / verified components |
| --- | --- | --- |
| `@earendil-works/pi-coding-agent` | `1.7.0` | Pi CLI/RPC (`rpc-entry`, `RpcClient`, `parseArgs`, `SettingsManager`, `getAgentDir`) and interactive TUI |
| `@earendil-works/pi-ai` | `1.7.0` | Peer SDK model/message types |
| `@earendil-works/pi-tui` | `1.7.0` | Peer TUI types |
| `@earendil-works/pi-agent-core`, `pi-codemode`, `pi-mcp`, `pi-schema`, `pi-telemetry` | `1.7.0` | Companion Pi 1.7.0 packages resolved in lockfile |
| `typebox` | `1.3.27` | Peer JSON-schema builder and validator (`typebox/value`) |
| `@gotgenes/pi-subagents` | `25.0.5` | Pinned reference differential target (`observation/subagent-events-observer.ts`, `tools/*`, `lifecycle/*`, `handlers/lifecycle.ts`, `config/agent-types.ts`, `settings.ts`) |
| `node-pty` / `pi-coding-agent-test` | `1.1.0` / `0.1.8` | Interactive PTY and Pi test harness dependencies |
| Node.js / `pnpm` | `>=26.5.0 <27` (`engines: >=20`) / `11.16.0` | `devEngines` runtime and workspace package manager |

Checked-in contract and differential fixtures:
- [`test/fixtures/v1-contract.json`](test/fixtures/v1-contract.json): machine-readable v1 contract snapshot and positive/negative fixtures.
- [`test/fixtures/reference-25.0.5-events.json`](test/fixtures/reference-25.0.5-events.json): pinned `@gotgenes/pi-subagents` 25.0.5 channel traces, tool schema gaps, and Pi native outcome pins.
- [`docs/workflow-v1.md`](docs/workflow-v1.md): normative Workflow v1 contract.
- [`docs/release-report.md`](docs/release-report.md): latest release gate report listing tested versions, evidence suites, skipped-test counts (0), and documented gaps.

## Model tools

- `subagent({profile, prompt, description?, foreground?})` uses a trusted named profile. Foreground is the default and waits for settlement. `foreground: false` returns `{id, record}` on admission. `description` is an optional label (max 1,024 characters), not a child prompt or a record field.
- `get_subagent_result({id, timeoutMs?})` returns `{timedOut, records}`. It polls by default (`timeoutMs: 0`). A wait timeout does not abort the child or insert an unsolicited message into the parent conversation.
- `steer_subagent({id, message})` returns `{accepted: true}` when Pi RPC accepts a steer. Acceptance does not prove delivery.
- `abort_subagent({id})` requests cancellation and returns `{accepted, record}`.
- `workflow({version: 1, action, params})` runs `launch`, `status`, `results`, `stop`, or `continue` against project or user workflow journals. It cannot execute human-only `recover` decisions.

The direct tools also accept the supported argument shapes from `@gotgenes/pi-subagents` 25.0.5:

- `subagent({subagent_type, prompt, description, run_in_background?})` maps `subagent_type` to a configured profile. It does not load reference agent files or fall back to another profile.
- `get_subagent_result({agent_id, wait?, timeout?})` polls by default. With `wait: true`, `timeout` is in seconds (`>0` through `3,600`), or omit it to wait until settlement. The reference accepts timeouts up to `2,147,483.647` seconds; Pi caps this branch at `3,600` seconds and rejects anything above with `invalid_request`. Zero is invalid on this reference-shaped branch; native `timeoutMs: 0` remains valid. Parent interruption ends the wait without stopping the child.
- `steer_subagent({agent_id, message})` uses the same steer operation.

Use one argument shape per call. The schemas reject unsupported options such as `inherit_context`, `max_turns`, `resume`, and `verbose`. Profiles set the workspace and tool configuration; direct calls allow no per-call tool, workspace, model, thinking, turn, or child deadline overrides.

## User commands

| Command | Behavior |
| --- | --- |
| `/workflow <json>` | Executes a version-1 JSON envelope for `launch`, `status`, `results`, `stop`, `continue`, and human-only `recover`. |
| `/workflow {"version":1,"action":"recover","params":{id,stepId,attemptId,decision,...}}` | Resolves an `uncertain` attempt. `decision: "attest"` records `actor`, `evidence`, and schema-valid `result` as `succeeded_attested` while preserving the original uncertainty. `decision: "retry"` requires `acknowledgeDuplicateEffects: true` and queues a new `pending` attempt without auto-resuming (call `continue` explicitly). `decision: "abandon"` marks the attempt `abandoned` and fails the run. |
| `/ultracode <request>` | Explicit one-request workflow shortcut in a trusted project. Requires a configured planner (`ultracodePlannerProfile` or `plannerProfile`; default extension binds `coding` for `/ultracode` only). Plans, validates, and launches in the background. |
| `/ultracode on` / `/ultracode off` | Toggles session-local routing for the current Pi session. Every new/reloaded/resumed/forked session starts `off`. |
| `/ultracode skip <request>` | Submits `<request>` verbatim once through normal Pi without changing session mode or planning. |

While `/ultracode on` is active, only top-level interactive idle prompts are classified (RPC, extension-delivered, steering, and image prompts continue untouched). Questions and lone small edits stay in normal Pi; explicit multi-step or broad-scope work is planned; ambiguous prompts ask before starting either route. Workflow-routed launches pause at a consent checkpoint presenting the frozen plan, effective settings, and enforceable limits before creating any journal or dispatching any child. Declining (`consent_declined`) or a failure offers normal Pi only as an explicit separate choice, never as an automatic fallback.

## Import and shared service

Change imports of `getSubagentsService` to `@pixt/subagents`. An unchanged import of `@gotgenes/pi-subagents` still loads that package and its types. If subagents are optional for your extension, declare `@pixt/subagents` as an optional peer and handle an unavailable import or service.

```ts
import { getSubagentsService } from "@pixt/subagents";

const service = getSubagentsService();
const id = service?.spawn("coding", "Review the current plan");
const record = id ? service?.getRecord(id) : undefined;
```

The import discovers this implementation independently of `Symbol.for("@gotgenes/pi-subagents:service")`. The accessor returns `undefined` when no direct service is loaded or multiple host runtimes make discovery ambiguous. This extension only claims an unoccupied reference slot and only removes its own value at shutdown. An occupied slot may belong to another implementation. Inspect `implementation` and `contractVersion` if discovering the service directly through the symbol.

| Facade signature | Support | Behavior |
| --- | --- | --- |
| `spawn(profile, prompt, options?): string` | Supported (subset) | Returns an admitted ID immediately. `description` and `foreground` are accepted; neither makes the facade wait. `model`, `thinkingLevel`, `maxTurns`, `inheritContext`, and `bypassQueue` throw `unsupported_capability`. Unknown options fail with `invalid_request`. |
| `getRecord(id): SubagentRecord \| undefined` | Supported | Returns a snapshot, or `undefined` for a missing run in the active parent. |
| `listAgents(): SubagentRecord[]` | Supported | Returns snapshots newest first. |
| `abort(id): boolean` | Supported | Returns `false` for missing or non-abortable runs. |
| `steer(id, message): Promise<boolean>` | Partial | Returns `false` for missing, non-running, or unaccepted steers. Acceptance does not guarantee delivery. |
| `resume(id, prompt, options?): Promise<ResumeResult>` | Refused | Returns `{kind: "refused", reason}`. Supplied `claimOutcome` or `signal` rejects with `unsupported_capability`. |
| `waitForAll(): Promise<void>`, `hasRunning(): boolean` | Supported | Wait for current parent work, including new work admitted during the wait, or check whether any is active. |
| `registerWorkspaceProvider(provider): never` | Unsupported | Throws `unsupported_capability`. |

Operations require live parent context and otherwise fail with `invalid_state`. Check `RunFailure.code` against the closed 20-code set (`invalid_request`, `unsupported_version`, `unsupported_method`, `unsupported_capability`, `unknown_run`, `unauthorized`, `invalid_state`, `capacity_exceeded`, `capacity_wait_expired`, `deadline_exceeded`, `ui_blocked`, `startup_failed`, `transport_lost`, `lease_conflict`, `human_decision_required`, `result_invalid`, `result_unavailable`, `planner_failed`, `consent_declined`, `internal_error`) rather than parsing error messages or relying on `instanceof` across loaders.

## Parent event API and per-operation support

Subscribe to `multiagent:v1:reply` before emitting `multiagent:v1:request` on Pi's parent event bus. Requests have `{version: 1, requestId, method, params}`. Successful replies have `{version: 1, requestId, method, ok: true, result}`; failures have `{version: 1, requestId, method, ok: false, error: {code, message, details?}}`. The package exports `Request`, `Reply`, and method types.

| Method / Operation | Parameters | Result / Support |
| --- | --- | --- |
| `ping` | `{}` | Exact: `{contractVersion: 1, implementation: "@pixt/subagents"}` |
| `capabilities` | `{}` | Exact: `{profiles}` keyed by trusted profile name, listing `operations`, `overrides`, `unsupported` reasons, and `referenceEvents: []` |
| `spawn` | `{profile, prompt, description?, foreground?, model?, thinking?, maxTurns?, timeoutMs?}` | Supported (`profile`, `prompt`, `description`, `foreground`); `model`, `thinking`, `maxTurns`, `timeoutMs` fail with `unsupported_capability`. Only the model tool waits in foreground mode. |
| `getRecord` | `{id}` | Supported: returns `ChildRecord` or `unknown_run`. |
| `listAgents` | `{}` | Supported: `{records}` newest first. |
| `abort` | `{id}` | Supported: `{accepted, record}`. |
| `steer` | `{id, message}` | Partial: `{accepted}` reports RPC command acceptance, not delivery. |
| `resume` | `{id, prompt}` | Refused: `{kind: "refused", reason}` (ephemeral RPC sessions are not reattached). |
| `wait` | `{ids?, timeoutMs?}` | Supported: `{timedOut, records}`. With no IDs it selects current parent records. Default wait is 30 seconds (`0..3,600,000` ms). |
| Workflow `launch` / `status` / `results` / `stop` / `continue` | Action envelope `version: 1` | Supported on `workflow` tool and `/workflow` command (instruction planning on `workflow` requires host `plannerProfile`). |
| Workflow `recover` | `{id, stepId, attemptId, decision, ...}` | Supported on `/workflow` command only; rejected with `unsupported_method` on the model tool. |

Scope comes from the active Pi parent session. Callers cannot supply session IDs. Duplicate `requestId` values within a parent runtime do not dispatch or reply again, even after settlement. Requests with a safe `requestId` receive a correlated error even when malformed; invalid `requestId` values are ignored. Replies exceeding 1 MiB return `result_invalid`.

## Per-profile support

| Profile capability | Default (`coding`) | Custom host profile | Notes |
| --- | --- | --- | --- |
| Direct subagent execution | Supported | Supported | Runs in `profile.cwd` with optional fixed `args`, `env`, `cliPath`. |
| Child UI dialogs | Refused (`ui_blocked`) | Opt-in `allowConfirm: true` | Only boolean `confirm` is answered (`confirmed: true`) when opted in; `select`, `input`, `editor`, and unknown methods remain refused. |
| Workflow step execution | Supported | Supported | Extensions and MCP disabled; explicit `--extension`/`-e` arguments rejected. |
| Planning (`plannerProfile` / `ultracodePlannerProfile`) | Enabled for `/ultracode` in default export | Host-configured | Runs with `--no-tools`; if both options are set they must match. |

## Per-event support and reference parity gaps

`multiagent:v1:run:update` emits `{version: 1, id, parentSessionId, transport: "pi-rpc", sequence, phase, progress?, raw?}` (one `starting` update plus at most 64 transport updates across `running`, `assistant_delta`, `assistant`, `tool_start`, `tool_update`, `tool_end`, `agent_end`, `steer_accepted`, and `ui_confirmed`). `multiagent:v1:run:terminal` adds `phase: "terminal"`, `status` (`completed` | `failed` | `stopped`), optional `result` or `error`, and `capabilities: {referenceEvents: []}`.

| Channel | Pi RPC status | Reason / Evidence |
| --- | --- | --- |
| `multiagent:v1:request` / `multiagent:v1:reply` | Exact | Correlated, parent-scoped JSON request/reply bus. |
| `multiagent:v1:run:update` / `multiagent:v1:run:terminal` | Exact | Monotonic per-run `sequence`, bounded progress, single terminal event, tagged `raw` RPC metadata. |
| `subagents:created`, `subagents:started`, `subagents:steered` | Absent | Native admission and steer acceptance differ in timing and payload; `VERIFIED_REFERENCE_CHANNELS` is `[]`. |
| `subagents:completed`, `subagents:failed`, `subagents:resuming`, `subagents:resumed`, `subagents:compacted` | Absent | Native run events omit reference status, usage, budgets, and compaction accounting; resume is refused. |
| `subagents:update`, `subagents:settings_loaded`, `subagents:settings_changed` | Absent | No child notification or reference settings API. |
| `subagents:child:spawning`, `subagents:child:session-created`, `subagents:child:bound`, `subagents:child:completed`, `subagents:child:disposed` | Absent | Pi RPC does not expose the child-session hooks and fields needed for these contracts. |

[`test/fixtures/reference-25.0.5-events.json`](test/fixtures/reference-25.0.5-events.json) pins ordered reference traces from `@gotgenes/pi-subagents` 25.0.5 against Pi native outcomes. `verifiedChannels` remains `[]`: the comparison is one-sided (`comparisonCaveats` records that reference payload equivalence and `subagents:*` vs `subagents:child:*` cross-emitter interleaving are not pinned, and child-lifecycle captures drive the reference publisher directly).

### Other compatibility gaps

| Surface | Reference `25.0.5` | Pi RPC `@pixt/subagents` | Gap status |
| --- | --- | --- | --- |
| Spawn tool | `subagent_type`, `prompt`, required `description`, optional `model`, `thinking`, `max_turns`, `run_in_background`, `resume`, `inherit_context` | `profile`, `prompt`, optional `description` (`<=1,024`), `foreground` (plus supported reference-shaped alias branch) | Partial: named trusted profiles replace agent files; per-spawn overrides, `resume`, `inherit_context`, and `max_turns` unsupported; `prompt` bounded to `1..65,536`. |
| Result tool | `agent_id`, `wait`, `timeout` (seconds up to `2,147,483.647`), `verbose` | `id`, `timeoutMs` (ms `0..3,600,000`); reference-shaped `timeout` (`>0..3,600` s) | Partial: no transcript/`verbose` mode; narrower wait ceiling and distinct field names/units. |
| Steer tool | `agent_id`, `message` | `id`, `message` (or `agent_id`, `message`) | Partial: `message` bounded to `1..65,536`; reports RPC acceptance, not delivery. |
| Status / usage | Reference status, token/tool usage, budgets, transcript, session data | Native `ChildRecord` status and `observed`/`uncertain` outcome | Absent/different: no token/tool usage, budget, transcript, or child-session IDs. |
| Resume / restart | May resume available session; `resuming`/`resumed` lifecycle | Restores active records as `interrupted`/`uncertain`; refuses resume | Absent/refused: ephemeral RPC sessions cannot reattach; never replays automatically. |
| Imports / service | `@gotgenes/pi-subagents` facade & service | `@pixt/subagents` facade, guarded `Symbol.for` slot | Partial: changed import, native v1 types, `registerWorkspaceProvider` throws `unsupported_capability`. |

## Supported JSON-schema subset

Used by workflow definition `inputSchema` and step `outputSchema` validation (`validateSchemaSubset` in [`src/definitions.ts`](src/definitions.ts)):

- **Allowed `type` values**: `"string"`, `"number"`, `"integer"`, `"boolean"`, `"object"`, `"array"`, `"null"` (either a single type string or a non-empty array of allowed type strings).
- **Allowed keywords**: `type`, `properties`, `required` (string array, 1–256 chars, unique), `additionalProperties` (boolean only), `items`, `enum` (array), `minimum`, `maximum` (finite JSON numbers), `minLength`, `maxLength`, `minItems`, `maxItems` (non-negative safe integers).
- **Nesting bounds**: maximum schema depth **64** (root schema at depth `0`), maximum JSON nesting depth **128** (root value at level `1`).
- **Strict rejection**: any unsupported keyword (such as `pattern`, `format`, `anyOf`, `oneOf`, `allOf`, `$ref`) fails explicitly with `unsupported_capability`; unsupported types, non-finite numbers, invalid bounds, or depth violations fail with `invalid_request`.

## Configurable defaults, override bounds, and fixed limits

Hosts configure defaults through `createSubagentsExtension(config)`. Every numeric override is validated as a safe integer at host construction; hosts may tighten or raise each cap within its validated range (with `parallelSteps` bounded above by the host's configured `maxSteps`).

| Option | Shipped default | Validated override bounds | Scope / behavior |
| --- | --- | --- | --- |
| `maxSteps` | `8` | `1..64` | Maximum steps per workflow plan (tightens or raises up to 64). |
| `parallelSteps` | `2` | `1..maxSteps` | Concurrent running steps per workflow run. |
| `activeRuns` | `2` | `1..64` | Concurrent active workflow runs per service. |
| `childSlots` | `4` | `1..64` | Shared foreground/background child pool; direct calls fail fast, workflow steps wait. |
| `capacityWaitMs` | `60,000` (60 s) | `1..3,600,000` (1 h) | Per-step monotonic wait for a shared child slot (`capacity_wait_expired` on expiry). |
| `stepDeadlineMs` | `600,000` (10 min) | `1..3,600,000` (1 h) | Per-step child execution deadline. |
| `timeoutMs` | `600,000` (10 min) | `1..3,600,000` (1 h) | Direct child execution deadline. |
| `plannerDeadlineMs` | `30,000` (30 s) | `1..3,600,000` (1 h) | Instruction-planner child deadline (`planner_failed` on expiry). |
| `abortGraceMs` | `30,000` (30 s) | `1..60,000` (60 s) | Cooperative RPC abort grace before forced process termination. |
| `resultLimitBytes` | `1,048,576` (1 MiB) | `1..67,108,864` (64 MiB) | Serialized UTF-8 JSON result cap per workflow step (`result_invalid` above). |
| `journalQuotaBytes` | `104,857,600` (100 MiB) | `1..10,737,418,240` (10 GiB) | Durable workflow journal quota including per-step result headroom; evicts oldest terminal runs only. |
| `directRecordTtlMs` | `604,800,000` (7 d) | `>= 1` (safe integer) | Retention TTL for direct parent-session child records (does not govern workflow journals). |

Fixed contract limits (not host-overridable):
- **Direct bus / tool JSON payload**: `524,288` bytes (512 KiB) and `8` container levels (root at level 1); direct reply cap `1,048,576` bytes (1 MiB); direct child assistant output `65,536` bytes (64 KiB); `description` `1,024` UTF-16 code units; `prompt` / `steer` `message` `1..65,536` UTF-16 code units; IDs `1..256` chars; `wait.ids` `<=64`; `wait.timeoutMs` `0..3,600,000` ms (`>0..3,600` s on reference branch).
- **Workflow payloads**: JSON nesting depth `128` (root at level 1); saved definition file `524,288` bytes (512 KiB); workflow `inputs` `65,536` bytes (64 KiB); `results` pagination `limit` `1..1,000`; in-flight planner cap `2`; native run updates `1` `starting` + `<=64` transport updates (`progress` `<=2,048` UTF-16 code units).

## Directory and tool trust limits

- **Scope & project trust**: `project` scope (`<project>/.pixt/definitions`, `<project>/.pixt/workflows`) requires `ctx.isProjectTrusted()` (`unauthorized` otherwise). `user` scope resolves through `getAgentDir()` (`PI_CODING_AGENT_DIR` at call time, or `~/.pi/agent`).
- **Symlink & path containment**: Definition files and journals open with `O_NOFOLLOW` so symlinks are never followed. Explicit `cwd` overrides on run or step settings must resolve via `realpath` inside the trusted base directory (`unauthorized` on symlink escape or vanished workspace) and are revalidated immediately before dispatch and on cross-session takeover.
- **Tool inventory & deny-wins**: Built-in workflow child tools are `read`, `bash`, `powershell`, `edit`, `write`, `grep`, `find`, and `ls`; the resolved default allowlist is `["read", "bash", "edit", "write"]` (or configured `defaultTools`). Run settings resolve between profile defaults and step settings; the most specific explicit allowlist wins and `deny` lists union across all layers so deny always wins.
- **Extension/MCP isolation**: Workflow children disable extensions and MCP (`--no-extensions`, `--no-mcp`, `--no-skills`, `--no-prompt-templates`, `--no-themes`, `--no-context-files`) and reject explicit `--extension`/`-e` arguments or unparseable tool-policy flags; custom extension/MCP tools are unavailable. Planner children run with `--no-tools`. **Tool selection and profiles are declarative, not an OS sandbox.**

## Verification and release gate

```bash
pnpm lint:ci
pnpm typecheck
pnpm build
pnpm test
pnpm release:gate
```

`pnpm release:gate` executes all workspace checks, runs the full Vitest integration suite with JSON reporting (including machine-readable v1 fixtures, real Pi 1.7.0 RPC/UI/PTY tests, journal crash/fencing/continuation tests, numeric default/boundary/aggregate-load tests, and the packed-package smoke test), fails if any core proof fails or is skipped, and generates a release report.

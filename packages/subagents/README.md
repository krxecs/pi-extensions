# Pi RPC subagents

## Model tools

- `subagent({profile, prompt, description?, foreground?})` uses a trusted named profile. Foreground is the default and waits for settlement. `foreground: false` returns `{id, record}` on admission. `description` is an optional label, not a child prompt or a record field.
- `get_subagent_result({id, timeoutMs?})` returns `{timedOut, records}`. It polls by default. A wait timeout does not abort the child or insert a message into the parent conversation.
- `steer_subagent({id, message})` returns `{accepted: true}` when Pi RPC accepts a steer. Acceptance does not prove delivery.
- `abort_subagent({id})` requests cancellation and returns `{accepted, record}`.

The tools also accept the supported argument shapes from `@gotgenes/pi-subagents` 25.0.5:

- `subagent({subagent_type, prompt, description, run_in_background?})` maps `subagent_type` to a configured profile. It does not load reference agent files or fall back to another profile.
- `get_subagent_result({agent_id, wait?, timeout?})` polls by default. With `wait: true`, `timeout` is in seconds (>0 through 3,600), or omit it to wait until settlement. The reference accepts timeouts up to 2,147,483.647 seconds; Pi caps this branch at 3,600 seconds, its wait limit, and rejects anything above with `invalid_request`. Zero is invalid on this reference-shaped branch; native `timeoutMs: 0` remains valid. Parent interruption ends the wait without stopping the child.
- `steer_subagent({agent_id, message})` uses the same steer operation.

Use one argument shape per call. The schemas reject unsupported options such as `inherit_context`, `max_turns`, `resume`, and `verbose`. Profiles set the workspace and tool configuration; there are no per-call tool, workspace, model, thinking, turn, or child deadline overrides.

## Import and shared service

Change imports of `getSubagentsService` to `@pixt/subagents`. An unchanged import of `@gotgenes/pi-subagents` still loads that package and its types. If subagents are optional for your extension, declare `@pixt/subagents` as an optional peer and handle an unavailable import or service.

```ts
import { getSubagentsService } from "@pixt/subagents";

const service = getSubagentsService();
const id = service?.spawn("coding", "Review the current plan");
const record = id ? service?.getRecord(id) : undefined;
```

The import discovers this implementation independently of `Symbol.for("@gotgenes/pi-subagents:service")`. The accessor returns `undefined` when no direct service is loaded or multiple host runtimes make discovery ambiguous. This extension only claims an unoccupied reference slot and only removes its own value at shutdown. An occupied slot may belong to another implementation. Inspect `implementation` and `contractVersion` if discovering the service directly through the symbol.

| Facade signature | Behavior |
| --- | --- |
| `spawn(profile, prompt, options?): string` | Returns an admitted ID immediately. `description` and `foreground` are accepted; neither makes the facade wait. `model`, `thinkingLevel`, `maxTurns`, `inheritContext`, and `bypassQueue` throw `unsupported_capability`. Unknown options fail validation. |
| `getRecord(id): SubagentRecord \| undefined` | Returns a snapshot, or `undefined` for a missing run in the active parent. |
| `listAgents(): SubagentRecord[]` | Returns snapshots newest first. |
| `abort(id): boolean` | Returns `false` for missing or non-abortable runs. |
| `steer(id, message): Promise<boolean>` | Returns `false` for missing, non-running, or unaccepted steers. |
| `resume(id, prompt, options?): Promise<ResumeResult>` | Returns `{kind: "refused", reason}`. Supplied `claimOutcome` or `signal` rejects with `unsupported_capability`. |
| `waitForAll(): Promise<void>`, `hasRunning(): boolean` | Wait for current parent work, including new work admitted during the wait, or check whether any is active. |
| `registerWorkspaceProvider(provider): never` | Throws `unsupported_capability`. |

Operations require live parent context and otherwise fail with `invalid_state`. Check the typed `RunFailure.code` rather than parsing messages or depending on class identity across module loaders. The facade reuses method names where possible; records and statuses are native v1, not reference types. There are no token/tool usage, transcript, child-session ID, queue, agent-file default, or workspace-provider compatibility claims.

## Parent event API

Subscribe to `multiagent:v1:reply` before emitting `multiagent:v1:request` on Pi's parent event bus. Requests have exactly `{version: 1, requestId, method, params}`. Successful replies have exactly `{version: 1, requestId, method, ok: true, result}`; failures have exactly `{version: 1, requestId, method, ok: false, error: {code, message, details?}}`. The package exports `Request`, `Reply`, and method types.

| Method | Parameters | Result |
| --- | --- | --- |
| `ping` | `{}` | `{contractVersion: 1, implementation: "@pixt/subagents"}` |
| `capabilities` | `{}` | `{profiles}` keyed by trusted profile name. Each entry lists operations, overrides, unsupported options with reasons, and `referenceEvents: []`. |
| `spawn` | `{profile, prompt, description?, foreground?, model?, thinking?, maxTurns?, timeoutMs?}` | `{id, record}` on admission. The last four options are known but unsupported. Only the model tool waits in foreground mode. |
| `getRecord` | `{id}` | `record` |
| `listAgents` | `{}` | `{records}` newest first |
| `abort` | `{id}` | `{accepted, record}` |
| `steer` | `{id, message}` | `{accepted}` |
| `resume` | `{id, prompt}` | `{kind: "refused", reason}` for a known run. |
| `wait` | `{ids?, timeoutMs?}` | `{timedOut, records}`. With no IDs it selects current parent records. The default wait is 30 seconds. |

Scope comes from the active Pi parent session. Callers cannot supply session IDs. Use a fresh request ID for each operation. Duplicate IDs within a parent runtime do not dispatch or reply again, even after settlement. IDs are kept for the parent runtime and are not carried across reloads. The first instance on a Pi event bus registers the responder. A stale or missing parent returns `invalid_state`. An asynchronous reply also fails with `invalid_state` if its parent context is replaced before it completes. A spawn that was admitted receives its ID before start updates are emitted. No listener means no reply. A consumer should set its own deadline, unsubscribe when done, and ignore late or unrelated replies. A consumer deadline does not cancel work.

Requests must be plain JSON data, no more than 512 KiB as UTF-8 JSON and at most eight levels deep. IDs, method names and profile names are nonempty and at most 256 characters. Prompts and steer messages allow 1–65,536 UTF-16 code units; descriptions allow up to 1,024. Wait accepts up to 64 IDs and 0–3,600,000 integer milliseconds. `maxTurns`, when present, must be a nonnegative safe integer; `thinking` must be `off`, `minimal`, `low`, `medium`, `high` or `xhigh`; a spawn deadline must be 1–3,600,000 integer milliseconds. Valid values for unsupported overrides return `unsupported_capability`. Extra keys or malformed fields return `invalid_request`; unknown integer versions and methods return `unsupported_version` and `unsupported_method`. Requests with a safe request ID receive a correlated error even when malformed; an invalid or missing method string is echoed as `""`. Invalid IDs cannot be correlated and are ignored. Replies exceeding 1 MiB return `result_invalid`; fetch individual records when a list is too large.

A record contains `id`, `profile`, `parentSessionId`, `status`, `createdAt`, `updatedAt`, `restoration`, and optional `outcome`. Timestamps are UTC; statuses are `starting`, `running`, `completed`, `failed`, `stopping`, `stopped`, and `interrupted`. Restoration is `{eligible: false, reason}` for the ephemeral Pi child. An outcome is `{kind: "observed" | "uncertain", result?, error?}`. The direct assistant result is a string with a 64 KiB serialized size limit. No optional fields are filled with `null` as a placeholder.

### Run events

`multiagent:v1:run:update` has `{version: 1, id, parentSessionId, transport: "pi-rpc", sequence, phase, progress?, raw?}`. There is one `starting` update and at most 64 transport updates. Transport phases are `running`, `assistant_delta`, `assistant`, `tool_start`, `tool_update`, `tool_end`, `agent_end`, `steer_accepted`, and `ui_confirmed`. Tool progress reports the observed tool name when available. Progress text is at most 2,048 UTF-16 code units. `raw` is `{transport: "pi-rpc", data}`. Its `data` contains only the observed RPC `type`, plus `command` and `success` for accepted prompt or steer responses, or `method` for a confirmation request. It does not copy whole RPC frames.

`multiagent:v1:run:terminal` has the same base fields, `phase: "terminal"`, `status`, optional `result` or `error`, and `capabilities: {referenceEvents: []}`. Each newly admitted run has at most 65 updates followed by one terminal event. Sequences start at 1 and increase per run. Terminal statuses are `completed`, `failed`, or `stopped`. Events are live, not replayed on restoration. No reference `subagents:*` or `subagents:child:*` channels are emitted.

| Reference channels in 25.0.5 | Pi RPC support |
| --- | --- |
| `subagents:created`, `subagents:started`, `subagents:steered` | Absent. Native admission and steer acceptance differ in timing and payload. |
| `subagents:completed`, `subagents:failed`, `subagents:resuming`, `subagents:resumed`, `subagents:compacted` | Absent. Native run events omit reference status, usage, budgets, and compaction accounting. Resume is refused. |
| `subagents:update`, `subagents:settings_loaded`, `subagents:settings_changed` | Absent. No child notification or reference settings API. |
| `subagents:child:spawning`, `subagents:child:session-created`, `subagents:child:bound`, `subagents:child:completed`, `subagents:child:disposed` | Absent. RPC does not provide the child-session hooks and fields needed for these contracts. |

`packages/subagents/test/fixtures/reference-25.0.5-events.json` stores ordered reference observer, steer, lifecycle, settings, and child-lifecycle traces for success, failure, abort, steer, restart, resume, update, compaction, and buffered steer, plus expected Pi native outcomes. Tests invoke the pinned 25.0.5 runtime to check the reference traces, schemas, and timeout boundary: the observer, steer tool (accepted, rejected, and buffered), lifecycle handler, settings manager, child-event publisher, and result and steer tools, plus a real subagent manager with a stubbed session factory that determines the success, failure, and abort lifecycle order. An aborted run is announced on `subagents:failed` with stopped status, as the pinned runtime does. Pi scenario tests compare captured native outcomes and emitted reference channels against the fixture: fake-RPC success/failure/abort/rejected steer, real Pi success/abort/accepted steer, a real-Pi foreground failure with an observed terminal, and a separate-process restoration of a persisted **active** Pi run. Reference accepted steering emits `subagents:steered`; Pi accepted steering emits only native RPC acceptance, without proof of delivery. Rejected steering emits no reference steer event, while Pi reports rejection. Restart's reference trace captures only the settings load that precedes the lifecycle handler, which itself emits no channel; Pi emits no reference channel on restart and restores the active record as interrupted/uncertain while refusing resume. The comparison is one-sided: fixture traces pin reference-side payloads while Pi evidence pins channel and outcome facts, and no machine-checked payload equivalence maps Pi events to reference payloads; `subagents:*` and `subagents:child:*` interleaving is likewise not pinned because the streams come from separate emitters, and child-lifecycle captures drive the reference publisher directly rather than observing a live runtime sweep (fixture `comparisonCaveats`). `verifiedChannels` remains empty: reference lifecycle/payload semantics are not matched. The fixture exercises pinned source with synthetic reference records and Pi with fake RPC or a local real-Pi provider, not two equivalent live end-to-end runs. Spawn-schema and TypeScript import-contract tests cover separate gaps. Promote a channel only after equivalent live traces match keys, values, types, ordering, and meaning.

### Other compatibility gaps

| Surface | Reference 25.0.5 | Pi RPC extension | Gap |
| --- | --- | --- | --- |
| Spawn tool | `subagent_type`, `prompt`, required `description`, optional `model`, `thinking`, `max_turns`, `run_in_background`, `resume`, `inherit_context` | `profile`, `prompt`, optional `description`, `foreground` | Named trusted profiles replace reference agent definitions; model/thinking overrides, resume, context inheritance, and max-turn options are not supported. Pi caps `description` at 1,024 characters; the reference schema accepts any length. In both argument shapes, Pi sets `prompt` to `minLength: 1` and `maxLength: 65536` (`MAX_TEXT_LENGTH`). The reference schema does not bound prompt length. |
| Result tool | `agent_id`, `wait`, `timeout` (seconds, up to 2,147,483.647), `verbose` | `id`, `timeoutMs` (milliseconds); reference-shaped `timeout` capped at 3,600 seconds | No conversation transcript/verbose result; timeout units, names, and upper bound differ. |
| Steer tool | `agent_id`, `message` | `id`, `message` | Acceptance is reported, not delivery. In both argument shapes, Pi sets `message` to `minLength: 1` and `maxLength: 65536` (`MAX_TEXT_LENGTH`). The reference schema does not bound message length. |
| Status/usage | Reference status, token/tool usage, budgets, transcript and session data | Native status/outcome; no usage, budget, transcript or child-session ID | Absent or structurally different; do not map native records to reference records. |
| Resume/restart | Reference may resume an available session; lifecycle includes resuming/resumed | Ephemeral RPC sessions are not reattached; restored active records become interrupted/uncertain | Resume is refused; restart does not rerun work. |
| Imports/service | `@gotgenes/pi-subagents` facade and service types | Changed import `@pixt/subagents`, native v1 types and guarded shared slot | Not drop-in compatible; no ACP or private-reference-API promise. |

## Retention and restoration

Direct child records are stored as versioned custom entries in the invoking Pi session. On extension restart, an active or stopping record is restored as `interrupted` with an `uncertain` outcome. A child is never started again automatically. Resume is refused because the current transport cannot restore the ephemeral RPC session. Unload unpublishes the service, removes the request listener, and stops owned children.

Direct records expire seven days after their last state update. This TTL applies only to direct parent-session child records; it does not govern workflow journals. The extension may be configured with `directRecordTtlMs` to override the default duration. Records from another parent session are not visible or controllable.

## Saved workflow definitions

The `workflow` tool and `/workflow` command accept a version-1 JSON action envelope. Launches select exactly one source: a saved definition or one-off `instructions` with `inputs`. Saved `dag` definitions execute their validated plan directly; instruction sources (saved `instructions` definitions and one-off launches) go through a bounded planner first. Steps run in dependency order: independent steps run up to `parallelSteps` at a time per run (default 2), a step receives only its declared result references as bounded JSON with observed provenance, and at most `activeRuns` runs are active per service (default 2). Project journals require a trusted project and live under `<project>/.pixt/workflows`. User journals live in the Pi agent directory under `workflows` (`~/.pi/agent/workflows` by default). Later actions find the journal from the current trusted project or user scope, not from a caller-supplied storage path.

Definitions live under `.pixt/definitions` in a trusted project or `definitions` in the Pi agent directory, as `<name>.json` files bounded to 512 KiB and opened without following symlinks. A project-scope launch prefers the project's definition of a name and falls back to the user's; a user-scope launch reads user storage alone. A definition that exists but is malformed rejects the launch instead of falling back. A definition declares either a `dag` plan or `instructions` text, and inputs are validated against the definition's `inputSchema` before any child starts. A definition file looks like:

```json
{"version":1,"name":"check","scope":"project","inputSchema":{"type":"object","properties":{"target":{"type":"string"}},"required":["target"],"additionalProperties":false},"source":{"kind":"dag","plan":{"version":1,"steps":[{"id":"check","prompt":"Review the changes","profile":"coding","dependsOn":[]}]}}}
```

Launch example:

```json
{"version":1,"action":"launch","params":{"scope":"project","source":{"kind":"saved","name":"check","inputs":{"target":"src"}}}}
```

Instruction planning runs before any lease or dispatch. The extension host configures a `plannerProfile` naming the trusted profile that runs the planning child, with an optional `plannerDeadlineMs` (default 30 seconds). `plannerProfile` enables instruction planning through workflow actions; `ultracodePlannerProfile` enables it only for `/ultracode`. If both are set, they must name the same profile. The default extension uses its `coding` profile only for `/ultracode`, so the model-facing `workflow` tool cannot launch instruction sources unless the host explicitly configures `plannerProfile`. The `/ultracode <request>` command is an explicit, one-request shortcut that launches this same validated project workflow; it requires a trusted project. Hosts that call `createSubagentsExtension` directly must configure one of these planner profiles or instruction launches will be refused. It does not change session routing, replay failures, or switch to normal Pi automatically. Without a configured planner profile, custom extension hosts receive a typed refusal before any child starts. The planner child runs with all tools disabled, answers with a single JSON step list, and its plan is validated with the same rules as saved plans: plan shape, profiles, dependencies, cycles, step count, and generated workspaces. Planner profile arguments must let Pi parse the appended `--no-tools` flag; a standalone `--`, an unfinished value-taking option, or an explicit `--extension`/`-e` argument is rejected. Any planner failure — transport loss, deadline expiry, malformed output, or a plan failing validation — is a typed `planner_failed` pre-dispatch failure: no journal, no lease, and no coding child is created, and correction starts a new run. A planner reply that lands after shutdown cannot start a run, and launches beyond the in-flight planner cap are rejected with a capacity failure.

Inputs are validated against the definition's `inputSchema` before any child starts; one-off launches declare no input schema and accept any bounded JSON-object inputs. A launch may also carry run settings (`settings`) with `cwd` and `tools` keys. Effective settings resolve from profile defaults, then run settings, then step settings: the most specific explicit allowlist wins and denies union across layers, so deny wins. The resolved allow, deny, workspace, and profile appear in status as effective settings. Each tool name is validated against the Pi 1.7.0 built-in inventory available to workflow children; unavailable names reject the launch before the journal is created. The resolved default tool selection is frozen as an explicit allowlist (Pi's `read`, `bash`, `edit`, and `write` defaults when no settings layer overrides it); custom extension/MCP tools are omitted because workflow children load neither. The runtime applies effective allow/deny selections to child RPC with `--tools` and `--exclude-tools`, revalidating them at dispatch and takeover. Workflow children disable extensions and MCP, so custom tool inventories are not available. A workflow profile with tool policies must let Pi parse the appended `--tools` and `--exclude-tools` flags; a standalone `--` or an unfinished value-taking option that consumes a policy flag is rejected. Workflow profiles cannot explicitly load extensions with `--extension`/`-e`, which could replace built-in tool names despite `--no-extensions`. Tool selection is not an OS sandbox.

Before dispatch, the journal records the definition identity (name, scope, and a sha256 of the raw file bytes), a snapshot of the validated definition, the validated inputs, and the frozen version-1 plan. A later edit to the definition file cannot change an existing run. Everything is validated and persisted before the first child is dispatched, and the workspace and profile are rechecked immediately before dispatch; a rejected launch starts no child. Steps share the `childSlots` pool (default 4) with direct child calls: direct calls are rejected immediately when all slots are occupied, while workflow steps wait opportunistically for a shared slot, bounded by `capacityWaitMs` (default 60 seconds, positive, at most one hour). An expired wait fails the step with a typed `capacity_wait_expired` error and halts the run without retry. Per-run step parallelism and concurrent run counts are fixed at host construction: `parallelSteps` (default 2) may be raised or lowered within 1 to the configured plan maximum, and `activeRuns` (default 2) within 1 to 64; launches beyond either cap are rejected before planning work starts. The shipped-default workflow limits are likewise host-configurable within validated positive bounds: `maxSteps` (default 8, at most 64), `stepDeadlineMs` (default 10 minutes, at most one hour), and `resultLimitBytes` (default 1 MiB, at most 64 MiB). The durable journal quota `journalQuotaBytes` (default 100 MiB, positive, at most 10 GiB) is measured when a launch persists its journal, reserving each planned step's result-limit headroom so the quota still holds after results are recorded: quota pressure evicts the oldest terminal runs only, and a launch that cannot fit even after evicting them is rejected without pruning active, interrupted, or uncertain evidence. Journals are otherwise retained until explicit deletion; a pruned run's id resolves to `unknown_run`.

Use `status` and `results` with `{id}`. Status returns the frozen plan, definition identity, effective settings, and attempt state, but omits the result body. Results returns one item per step: each result is capped at 1 MiB of UTF-8 JSON, and unsettled steps carry an unavailable marker with any recorded provenance and error. `stop` takes `{id}` and is safe to repeat. A stopped run can still have an uncertain attempt if the child may have acted before it exited. A different controller cannot stop a run while its owner holds the lease. `/workflow` accepts the same envelope as its command text, for example `/workflow {"version":1,"action":"status","params":{"id":"..."}}`.

The journal records and syncs the frozen plan, origin, execution settings, and dispatch intent before starting Pi RPC. It records the selected profile, working directory, CLI path, confirmation policy, deadlines, and whether the profile supplies arguments or an environment. Raw arguments and environment values are left out because they can contain credentials. Each mutation uses an exclusive lease generation. Another controller can take over after the owner releases the lease or its process exits. This requires a local filesystem with hard links and controllers in the same PID namespace. A suspended owner keeps its lease, and PID reuse can delay recovery. Status and results do not take a lease.

After a restart, a run with dispatch intent but no durable terminal observation becomes `uncertain`, including siblings stranded by a controller that died after halting a run. The extension never reruns it automatically. Stop cannot undo side effects, and the journal cannot prove exactly-once execution.

`continue` takes `{id}` and resumes a run whose owner is gone: it takes over the lease, revalidates the frozen profile and workspace, redispatches only never-dispatched steps, and reuses only verified completed outputs. A run that cannot proceed without a human decision rejects `continue` with `human_decision_required` and lists the pending controls instead of silently redispatching. `/workflow` adds the human-only `recover` decision for an uncertain attempt; the model tool cannot attest or authorize a new attempt. `attest` records the actor, time, evidence, and human-supplied typed result as a new `succeeded_attested` attempt while preserving the original uncertainty. `retry` requires an explicit `acknowledgeDuplicateEffects` after the duplicate-effect warning and queues a new attempt without resuming the run; the human then continues it. `abandon` closes the attempt as `abandoned` and fails the run. A decision applies to the current attempt of its step; deciding a superseded attempt is rejected.

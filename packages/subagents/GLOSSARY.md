# Subagents glossary

Canonical terms for `@pixt/subagents`. Use these names in issues, plans, tests, and code. See [terminology and lifecycle notes](docs/terminology.md) for distinctions across direct runs, workflows, recovery, and reference compatibility. The workflow contract is normative for behavior: [docs/workflow-v1.md](docs/workflow-v1.md). Broader vocabulary conventions live in [docs/agents/domain.md](../../docs/agents/domain.md).

| Term | Meaning |
| --- | --- |
| **Agent profile** | Trusted named Pi spawn configuration used to start a child. Short form: **profile**. It is configuration, not a sandbox. |
| **File-backed profile** | An agent profile declared in a prompt template that explicitly opts in. An ordinary prompt template does not define a profile. |
| **Profile identity** | The name, source, and exact contents of a file-backed profile that a workflow resolves at launch. A different version or source under the same name is not the same profile. |
| **Child** | A Pi coding agent started by the extension through Pi RPC. Use *child* for the process/session; use *subagent* when referring to the extension capability or public API. |
| **Child record** | Persisted metadata for a child, scoped to its originating parent session. A lost child is restored as interrupted, never silently rerun. Its retention TTL is separate from workflow journal retention. |
| **Child-record retention TTL** | Expiry period for persisted child records (currently seven days by default); expiry is enforced when records are read or listed as well as when loaded. |
| **Host run ID** | Opaque extension-owned identifier for a run. It is not a Pi child-session ID or a parent-session ID. |
| **Supervised JSONL transport** | Extension-owned Pi RPC process transport that monitors protocol output and child exit; distinguish it from Pi's `RpcClient`, used for the baseline feasibility probe. |
| **Direct run** | A child started through the extension-owned `multiagent:v1:run/*` RPC surface, outside workflow execution. |
| **Result wait timeout** | Maximum wait for a direct child result. Native `timeoutMs` is in milliseconds; reference-shaped `timeout` is in seconds. Do not mix their units or zero-value rules. |
| **Resume / continue** | **Resume** refers to restoring one child session and is currently refused when restoration is unsupported. Workflow **continue** reclaims a fenced run and proceeds using verified outputs; it is not a child-session resume. Reference `resuming`/`resumed` events are separate and unverified. |
| **Foreground subagent** | Synchronous model-facing subagent call. It returns the observed or uncertain outcome in the call and rejects when no shared child slot is available. |
| **Background subagent** | Asynchronous subagent call (`foreground: false`) that returns an ID for later result retrieval, waiting, or supported steering. Waiting does not cancel the child. The `run_in_background` argument is an alias in the public spawn tool, not the native field. |
| **Steer** | Send instructions to an active background subagent when the runtime advertises steering support. |
| **Workflow run** | One execution of a frozen workflow plan, tracked by a durable run record. Avoid bare *run* when both direct and workflow runs are in scope. |
| **Workflow step** | One named unit in a plan, with a prompt, profile, dependencies, and optional settings and output schema. A step may have multiple attempts. |
| **Attempt** | One dispatch of a step to a child. A retry or authorized continuation creates a new attempt; it does not erase uncertainty about an earlier dispatch. |
| **Saved definition** | Versioned `{version,name,scope,inputSchema,source}` file used to launch a workflow. Its source is either a DAG plan or instruction text. |
| **Definition identity** | Name, scope, and SHA-256 of the raw saved-definition bytes recorded with a workflow run. |
| **Workflow plan** | Validated, versioned steps and their dependencies. A **frozen plan** also includes launch inputs and the input schema and is persisted before dispatch; later edits cannot change it. |
| **DAG plan** | Workflow plan whose steps form a directed acyclic dependency graph. Use *DAG* only for the graph-shaped source, not for every workflow. |
| **Instruction source** | Natural-language workflow source that a planner turns into a bounded plan before dispatch. |
| **Planner** | Trusted host-configured profile that converts instruction sources into a bounded plan before dispatch. It runs without tools; failure is a typed pre-dispatch failure. |
| **Result reference** | A declared link from a step to a dependency's result. Only declared dependency results may be materialized for a step. |
| **Result provenance** | Whether result content is observed from execution, attested by a human, or uncertain/unavailable. Do not call an attested result observed. |
| **Effective settings** | Resolved profile, workspace, deadline, and tool policy shown for a run. They are frozen at launch and are not an OS sandbox. |
| **Run settings** | Optional launch-time `cwd` and tool-policy overrides, resolved between profile defaults and step settings. |
| **Deny-wins** | Tool-policy resolution: denies union across layers and remove tools from the effective allowlist, even if another layer allows them. |
| **Capacity wait** | Workflow-only wait for an available shared child slot. Direct calls reject when all child slots are occupied. Keep the per-run parallel-step limit, active-run limit, and shared child-slot limit distinct. |
| **Journal** | Durable records of workflow runs, dispatch intent, observations, state transitions, results, and human decisions. A dispatched attempt without a terminal observation remains uncertain. |
| **Journal quota** | Disk budget for workflow journals. Pruning removes oldest terminal-only runs; it is distinct from the child-record retention TTL. |
| **Dispatch intent** | Durable record written before RPC dispatch. If a crash leaves dispatch or observation status unknown, recovery must preserve uncertainty rather than automatically rerun the step. |
| **Lease / fencing generation** | Journal-controller ownership and its monotonically increasing generation. A stale controller must not write or dispatch after takeover. |
| **Uncertain outcome** | The extension cannot establish whether a dispatched child completed or caused effects. Distinct from a known failure or a human-attested result. |
| **Interrupted run** | A persisted run whose active execution was lost during restart. It has an uncertain outcome, not an observed failure. |
| **Observed settlement** | Terminal evidence from the child sufficient to classify its outcome. Process exit before observed settlement leaves the outcome uncertain; later pipe closure is not itself the settlement signal. |
| **Typed run error** | A `RunError` with a declared error code, such as `transport_lost`, `deadline_exceeded`, `unsupported_capability`, or `lease_conflict`. Cleanup must not replace the original failure code. |
| **Run lookup scope** | Unknown or out-of-scope run IDs return `unknown_run` to avoid leaking whether a run exists; workspace containment failures use `unauthorized`. |
| **Schema rejection** | Rejection of malformed or unsupported argument shape by tool-schema validation, before tool execution. Distinguish it from a typed runtime error for a valid-shaped request that cannot be supported. |
| **Human attestation** | A recorded human decision that supplies a trusted result or authorizes a new attempt. It does not rewrite the original uncertain outcome. |
| **Human recovery** | Explicit human-only recovery action for an uncertain workflow attempt: attest a result, retry after acknowledging possible duplicate effects, or abandon the attempt. |
| **Abandoned attempt** | First-class terminal attempt state set by human recovery. Distinct from stopped (explicit cancellation), interrupted (lost during restart), and uncertain (side-effect evidence). |
| **Consent checkpoint** | Session-triggered launch gate after plan/settings resolution and before journal or dispatch, where the user explicitly approves or declines. |
| **Session mode** | Session-local `/ultracode on|off` routing state. New sessions start off; while on, only eligible top-level interactive prompts are classified. |
| **Explicit ultracode request** | Human `/ultracode` command that launches one workflow request; distinguish it from session-mode routing of later interactive prompts. |
| **Ephemeral RPC session** | Session created for an RPC child. It is not reattached after restart; resuming it is refused. |
| **Pinned reference** | `@gotgenes/pi-subagents` 25.0.5, used by differential tests. This pins the compared version, not a compatibility promise for other versions. |
| **Reference-shaped branch** | A Pi tool-schema argument branch that mirrors a pinned-reference tool (`agent_id`/`wait`/`timeout`/`message`). |
| **Native shape** | Pi-native tool argument shape (`id`, `timeoutMs`, `message`) defined by `contract.ts`, without reference mirroring. |
| **Differential fixture** | `test/fixtures/reference-25.0.5-events.json`: ordered reference traces, expected Pi-native outcomes, and recorded comparison gaps. |
| **Channel trace** | Ordered `subagents:*` or `subagents:child:*` emissions captured for one scenario from pinned-reference code. |
| **Native run events** | Extension-owned lifecycle events emitted on the parent session, distinct from pinned-reference channels. |
| **Parent-session request/reply bus** | Correlated versioned event contract for requests and replies scoped to the parent session. |
| **Capability discovery** | Public API query for the features and channels supported in the current runtime. |
| **Verified reference channel** (`verifiedChannels`) | Fixture-listed channel proven equivalent to the reference for keys, values, types, ordering, and meaning. The list remains empty until live traces establish that equivalence. |
| **Evidence variant** | The Pi failure evidence pinned for a scenario: `crashed` (transport lost; outcome uncertain) or `observed` (terminal evidence from real Pi). `evidencePin` selects it; `steerOutcome` selects a steering outcome. |
| **Comparison caveat** | Known limit recorded in `comparisonCaveats`: payload comparison is one-sided, and child-stream interleaving is not pinned. |

Use **observed**, **attested**, and **uncertain** only for evidence/provenance; use **completed**, **failed**, and **stopped** for native settlement. Reference status and payload semantics are separate from Pi-native outcomes.

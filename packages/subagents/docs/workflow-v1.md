# Workflow v1 acceptance contract

Working copy of the normative decision on [issue #11](https://github.com/krxecs/pi-extensions/issues/11) ("Set specification acceptance criteria"), confirmed with the map owner. Issue #11 remains the authoritative source for the full acceptance contract; its parent event bus, native run events, ultracode routing, and reference parity sections are out of scope for this document. When #11 changes, update this copy.

Baseline: `@earendil-works/pi-coding-agent` **1.7.0** (see [rpc-baseline-1.7.0.md](rpc-baseline-1.7.0.md) for RPC evidence). Use JSON-compatible objects, UTF-8 strings and strict validation (reject extra discriminant keys, invalid enums, unsafe integers, NaN/Infinity, cycles and oversized payloads). IDs are opaque, nonempty strings; timestamps are ISO-8601 UTC strings; `sequence` is a monotonically increasing positive safe integer **per run**. All absent optional fields are omitted, not fabricated as `null`. `Error = {code:string,message:string,details?:object}`; error messages are diagnostic, never parsed for control.

## Workflow v1

Freeze a versioned plan `{version:1,inputs:object,inputSchema:JSONSchema,scope:"project"|"user",steps:Step[]}` before dispatch. `Step = {id:string,prompt:string,profile:string,dependsOn:string[],outputSchema?:JSONSchema,settings?:{cwd?:string,tools?:{allow?:string[],deny?:string[]},model?:string,thinking?:string,maxTurns?:number,timeoutMs?:number},resultRefs?:{stepId:string,key?:string}[]}`. `JSONSchema` here is the documented supported bounded JSON-schema subset; the spec fixture must enumerate supported types/keywords and reject unsupported keywords, not silently ignore them. References must point only to declared dependency results, are materialized as bounded JSON with observed/attested provenance, and cannot embed arbitrary undeclared results. Saved definitions are `{version:1,name:string,scope:"project"|"user",inputSchema:JSONSchema,source:{kind:"instructions",instructions:string}|{kind:"dag",plan:Plan}}`; one-off instructions use `{kind:"oneOff",instructions:string,inputs:object}`, saved launch uses `{kind:"saved",name:string,inputs:object}`. Name lookup prefers project scope; persist definition identity and snapshot; later edits never change an existing plan. Reject mixed source forms, unknown inputs, missing dependencies, cycles, duplicate IDs, untrusted cwd (including symlink escape), unavailable tools, unsupported overrides and out-of-bounds plans **before dispatch**. Planner failures are pre-dispatch failures, not partial runs. Resolution of conflicting allow/deny entries must be fixed by fixture (deny wins), and status exposes effective cwd/tools/profile; available tools may be added beyond defaults without pretending profiles are sandboxes.

`workflow` action envelopes are `{version:1,action:"launch"|"status"|"results"|"stop"|"continue",params:object}` with success `{version:1,action:string,ok:true,result:object}` or error `{version:1,action:string,ok:false,error:Error}`. Planner failures use `error.details.reason`; when the planner RPC was attempted, they also include `error.details.attemptState` (`observed` or `uncertain`) from that RPC outcome. Failures before a planner attempt omit `attemptState`. `launch` params are exactly one saved/oneOff source plus `scope`, optional run settings; result `{id,scope,planStatus:"planning"|"ready",state}`. `status({id})` returns `{id,scope,origin:{sessionId,cwd},state,plan?,definition?:{name,scope,sha256},effectiveSettings?,steps:StepState[],progress?,resultRefs?,pendingControls?}`; `results({id,stepId?,attemptId?,cursor?,limit?})` returns `{items:ResultItem[],nextCursor?,pruned?:boolean}`; `stop({id})` returns `{state,steps:StepState[]}`; `continue({id})` returns `{state,steps:StepState[],pendingControls?:object[]}` or an explicit human-decision-required error. `StepState` includes step ID, attempt ID(s), state, and observed/attested/uncertain provenance; `ResultItem` includes bounded JSON result or an explicit unavailable marker. Pin pagination, progress, output and input byte limits in schema fixtures, with no full results in status. The `/workflow` command must cover equivalent launch/status/results/stop/human recovery, including result attestation and new-attempt authorization; the model tool cannot attest or silently retry. A saved predeclared DAG bypasses planning, but not validation. Specify and fixture project/user scoped authorization derived from trusted host context, not request data.

## Durable journal

Versioned record contains id, scope, canonical project identity when relevant, origin session/branch, timestamps, saved snapshot/inputs, frozen plan, effective settings, step/attempt IDs, result references, dispatch intents, RPC observations, transitions, control requests, lease/fencing generation, and human attestation actor/time/evidence/typed result. State enums: run `active|interrupted|completed|failed|stopping|stopped`; step/attempt `pending|waiting_for_capacity|running|succeeded_observed|succeeded_attested|failed_observed|cancellation_requested|cancelled_observed|uncertain|abandoned`. Record intent durably **before** dispatch; a dispatched attempt lacking a terminal observation remains uncertain. A new attempt gets a new ID and explicit duplicate-effect warning; attestation keeps original uncertainty and marks its new trusted result as human-attested. Continuation reuses only verified completed outputs. Lease/fencing must prevent an old writer from writing **and dispatching** after takeover; readable status does not take the mutation lease. Stop idempotency is about avoiding redispatch, not pretending cancellation reversed side effects. Never claim atomic remote RPC effects or exactly-once execution. Quota evicts oldest terminal runs only; when that is insufficient, reject launches without pruning active/interrupted/uncertain evidence. Revalidate cwd, profile and tools on each dispatch and cross-session takeover.

## Numeric defaults and boundary cases

Configurable shipped defaults: **8** steps/plan; **2** parallel steps/run; **2** active workflow runs; **4** shared foreground/background child slots; **60 s** workflow capacity wait; **10 min** per-step deadline; **30 s** planner deadline; **30 s** cooperative abort grace; **1 MiB** serialized result/step; **100 MiB** durable journal quota. Strict JSON values are limited to **128 levels** of object/array nesting, with the root at level 1; supported schemas are limited to depth **64**, with the root schema at depth 0. Tests cover each accepted boundary and the first rejected level. Use binary MiB and monotonic deadlines. Document where overrides may tighten or raise each cap and a validated positive upper bound for every configurable value before implementation. Tests hit each exact boundary, one above it, aggregate simultaneous limits, expiry, and change of configuration between plan and dispatch. Direct calls reject when all four child slots are full; only workflow steps wait, without fairness or slot reservation. No hard money/token budget without transport-verifiable metering; report such measurements only if supported. Quota pressure with no terminal records rejects a new launch. Hosts override the shipped defaults through extension config: `maxSteps`, `stepDeadlineMs`, and `resultLimitBytes` join the existing `parallelSteps`, `activeRuns`, `childSlots`, `capacityWaitMs`, `plannerDeadlineMs`, `abortGraceMs`, and `journalQuotaBytes` keys, each validated within a positive upper bound at host construction. Launch admission against the journal quota also reserves each planned step's result-limit headroom, so the quota still holds after results are recorded.

## Image attachments in session routing

An otherwise eligible top-level interactive prompt can include up to 8 images and 4 MiB of serialized attachments. Questions, small edits, and image-only prompts stay in normal Pi. The planner receives the images before workflow approval. The approval screen shows the attachment count and explains that every step receives the same images in order.

Approval stores the original attachments in the private workflow journal, which counts toward the journal quota. Continuation uses that snapshot. Workflow status and approval output omit the raw attachments, and the public launch and step schemas are unchanged. Neither session-triggered nor explicit requests offer a normal-Pi fallback choice on decline or failure, and nothing automatically replays the text and images.

This preserves the attachments sent to Pi, not necessarily the bytes sent to the model. Each child's Pi settings and model control image normalization, blocking, and support. A text-only model may not see the images.

## Workflow integration fixtures

The full matrix lives in issue #11; the workflow-relevant mandates:

> Exercise workflow DAG fan-out/join, results and provenance, planner invalid/timeout, pre-dispatch rejection, schema/size errors, capacity timeout, sibling cancellation and post-dispatch limit breach. Crash at intent-before-dispatch, dispatch-before-observation and observation-before-durable-write; restart with competing controllers and stale leases; test cross-session scope authorization, trust-root symlink escape, attestation, frozen-definition edits and terminal-only pruning.

Run them with real Pi 1.7.0 RPC processes, temporary projects, and harmless fake tools; do not execute untrusted extension tools merely to test a refusal.

## Implementation status (non-normative)

As of [PR #43](https://github.com/krxecs/pi-extensions/pull/43) (issue #24): saved-definition lookup (project precedence over user, fallback only on absence), saved-source launches, frozen journal fields (definition identity with sha256 of raw bytes, snapshot, inputs, plan), input validation with a 64 KiB serialized bound, single-step dispatch with workspace containment and pre-dispatch recheck. #25 adds one-off and instructions planning; #26 adds dependent-step execution and the per-run capacity caps; #27 adds continuation.

#29 adds `/ultracode on|off` session-local routing: a new session starts off, only top-level interactive idle prompts are classified (questions/small edits/image-only prompts stay in normal Pi, explicit multi-step/broad work is planned, the rest ask first), and a session-triggered launch must pass a consent checkpoint — after resolution, before journal or dispatch — that presents the frozen plan, effective settings, and enforceable limits. Decline is the typed `consent_declined` pre-dispatch failure; neither session-triggered nor explicit requests offer a normal-Pi fallback choice or automatically replay on decline or failure.

### Lease ownership

A controller can acquire the next generation only after the previous owner process dies or writes its release marker. Lease generations do not expire. The lease check before a write or dispatch is not atomic with that operation. Safety depends on when the owner releases the lease.

Startup recovery, inactive-run stop, human recovery, and pre-execution launch or continue paths finish their own journal writes before releasing. Continue reserves a run slot during activation but does not register the run for stop or shutdown until its initial journal write finishes. Once execution takes ownership, it waits for every step driver and the final serialized journal write before releasing. Stop and shutdown request cancellation through that same write queue and do not release the execution lease themselves.

The continuation tests pause the controller after a successful lease check and attempt takeover through the normal workflow actions. They cover shutdown during continuation persistence and shutdown at the child dispatch fence. They do not model external edits to lease files or guarantee that an RPC child cannot have effects after its controller dies.

Known gaps recorded here so they are not rediscovered:

- Pi 1.7.0 accepts child tool policies through `--tools` and `--exclude-tools`. Workflow children disable extensions and MCP and reject explicit extension paths in planner/workflow profile arguments, so this implementation validates against the built-in tool inventory, freezes the resolved default tool allowlist, applies the policy at dispatch, and revalidates on takeover. Custom extension/MCP tool inventories are not available. Tool selection is not an OS sandbox; profiles are not sandboxes.
- User-scope storage resolves through `getAgentDir()`, which reads `PI_CODING_AGENT_DIR` from the parent process env **at call time**. Tests must set it on `process.env` (with save/restore), not only in the child profile env.

### File-backed profile identity

When a workflow step uses a file-backed profile (discovered from `<cwd>/.pi/prompts/<name>.md` in trusted project scope or `$PI_CODING_AGENT_DIR/prompts/<name>.md` in project or user scope), its `effectiveSettings` record pins an additive `profileIdentity` field:

```json
{
  "kind": "file",
  "name": "review",
  "source": "project",
  "path": "/canonical/path/to/.pi/prompts/review.md",
  "sha256": "<hex sha256 of raw file bytes>"
}
```

Workflow continuation and the pre-dispatch fence revalidate `profileIdentity` and its authorization (project trust, scope eligibility, no host shadowing, same source, same canonical path, and same SHA-256 of raw bytes) rather than persisting Markdown instruction bodies in the journal or resolving profile names again without verification:

- **No copied bodies:** Storing full Markdown bodies inside every run's durable metadata would duplicate user-owned instructions across run journals and retain stale copies after edits or revocations.
- **No silent substitution:** Re-resolving profile names without verification would let an edited file, a deleted project profile falling back to a global profile, a newly added shadowing profile, or a lost-trust project change what a continuing workflow executes under the same name.
- **Fail closed before dispatch:** If the pinned file changed, disappeared, was shadowed, or lost authorization, dispatch and continuation fail with `unauthorized` before starting any affected child. Host-configured profile steps omit `profileIdentity` and stay strictly host-resolved.
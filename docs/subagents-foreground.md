# Foreground subagent (#18)

`@pixt/subagents` registers `subagent({profile,prompt,description?,foreground?})`. The default trusted `coding` profile runs the pinned Pi RPC CLI in the current working directory with an ephemeral session and no discovered extensions, MCP, skills, templates, themes or context files. The profile is **not** an OS sandbox: Pi's built-in coding tools can still access files and run commands. Only load the extension and choose profiles in environments you trust. The host can configure profiles through `createSubagentsExtension({profiles,childSlots?,timeoutMs?})`; a model cannot supply a CLI path, arguments, cwd or tool list. Custom profiles and executable paths are trusted host configuration, not user input.

The default limit is four occupied child slots (range 1–64) and a ten-minute per-child deadline (range 1–3,600,000 ms). Direct calls reject at capacity; they never queue. The Pi `typebox` schema rejects unknown arguments, including per-spawn executable, cwd and tool selection. `model`, `thinking`, `maxTurns`, `timeoutMs`, and `foreground:false` receive `unsupported_capability`. The profile may set fixed CLI arguments, cwd and environment. No per-call overrides are advertised. The tool returns the #11 record with an opaque ID, parent session ID, timestamps, status and `outcome:{kind:"observed"|"uncertain",result?|error?}`. Its `restoration` is ineligible: this ephemeral child cannot be resumed. A failed tool result has `isError:true`.

The transport subscribes to stdout, stderr, stdin and child lifecycle before sending `get_state`, then `prompt`. It validates matching request ID and command, disposition, and settlement. Only `agent_settled` plus a final assistant with stop reason `stop` and no final tool error can produce an observed success. After a possible prompt write, lost framing, process exit, or deadline produces an uncertain outcome, never a replay. UI dialogs are cancelled immediately and the run fails with `ui_blocked`; confirmation opt-in has **not** been verified and is not supported. Shutdown ends stdin and force-kills an unresponsive owned process after a bounded grace. Native run update and terminal events are ordered per run and progress is capped at 64 updates; no reference-compatible event channels are claimed.

Run `pnpm build && pnpm --filter @pixt/subagents test`. `foreground.test.mjs` uses real Pi 1.7.0 against a local test provider for success, provider and tool failure, and unattended confirm/select/input/editor refusal; real-Pi proxy faults exercise child crash, malformed/truncated JSONL, lost stdout and stdin, and exit during a pending command. Narrow child-process fault scripts exercise wrong responses, deadlines and event ordering. No network API key is required. The older `rpc-baseline.test.mjs` tests the test-only feasibility probe separately.

| Area | Support | Gap |
| --- | --- | --- |
| Foreground named profile / direct capacity | Partial | In-memory records only; no background spawn, persistence or retrieval facade yet. |
| RPC settlement and supervision | Partial | No steer, abort command or restoration; forced cleanup is bounded. |
| UI | Default dialog refusal | Boolean confirmation opt-in remains unverified and unsupported. |
| Direct overrides | Explicitly unsupported | No per-spawn model, thinking, turn, deadline, executable, cwd or tool override. |
| `multiagent:v1:run:*` | Partial | Only update and terminal for foreground; no complete parent request/reply bus. |
| Reference `subagents:*` | Absent | No differential fixture or compatible event claim. |

This is an incremental #18 implementation, **not** a claim that the #11 first-release gate has passed. Workflow, persistence, other direct methods and parity are separate work.

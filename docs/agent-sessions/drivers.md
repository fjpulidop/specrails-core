# Session drivers

A driver connects one provider to the [session model](architecture.md). Hosts
discover drivers in the `initialize` response and choose one with
`session.open { driver }`. The application never branches on a provider name.
It adapts to each driver's declared capabilities.

## Capability matrix

| Capability | `claude` | `codex` | `gemini`, `kimi` (executor-backed) |
| --- | --- | --- | --- |
| Resident process across turns | yes | yes | no; the provider session is resumed per input |
| Native input queue and receipts | yes | no; Core holds input while a turn runs | no |
| Sub-agents | yes (`Agent`/`Task`, background tasks and their shells) | yes (child threads: `spawnAgent` on 0.153, `subAgentActivity` on 0.160) | no |
| Disable sub-agents (`policy.subagents: 'disabled'`) | `--disallowedTools Agent,Task` | `features.multi_agent=false`; Core also stops any sub-agent the model starts anyway | always off |
| Sub-agent model (`subagentRuntime.model`, native) | `CLAUDE_CODE_SUBAGENT_MODEL` | `agents.default_subagent_model` | — |
| Sub-agent effort (`subagentRuntime.effort`, native) | not available (`policy_unenforceable`) | `agents.default_subagent_reasoning_effort` | — |
| Reaction when sub-agents finish | the provider continues on its own (`provider-native`) | Core asks the agent to collect results (`resume-agent`, bounded) | — |
| Steer into a running turn | yes | yes (`turn/steer`) | no |
| Fresh provider session (`session.update { providerSession: 'fresh' }`) | next process without `--resume` | next process with `thread/start` instead of `thread/resume` | next invocation without a resume id, system prompt sent again |
| Interrupt delivery (`capabilities.interrupt`) | `native`: `control_request interrupt`, then the input with `priority: 'now'` | `native`: `turn/interrupt`, then `turn/start` once the turn completed (Core holds the input) | `emulated`: the invocation is aborted, the input runs next and resumes the provider session |
| Text as it is written (`turn.output`, `messageId`) | yes: `--include-partial-messages`, and the start of each call (`turn.tool-input`); whole messages when the project's settings have a `MessageDisplay` hook, which changes them once written, and after the first message that came changed (a plugin can bring the hook) | yes: `item/agentMessage/delta` | as the executor gives it, without `messageId` |
| Tool filtering (`policy.tools`) | yes; `read-only` is `--tools Read,Grep,Glob,ToolSearch`, plus `Agent,Task` when native sub-agents are allowed, with `Write,Edit,MultiEdit,NotebookEdit,Bash` denied so sub-agents stay read-only | no (refused) | no (refused) |
| Billed USD | per session, cumulative; Core records per-turn deltas | none (estimated only with a host rate card) | as reported |
| Tokens | per turn | cumulative per thread (deltas) | per turn |
| Context window fill (`turn.completed.context`) | last main-agent request + `modelUsage` window | `tokenUsage.last` + `modelContextWindow` | not reported |
| Deferred MCP tools (`capabilities.deferredMcpTools`) | `true`: tool search (`ToolSearch`) stays in every tool set, so MCP tools load on demand | `false` | `false` |
| Usage limits (`capabilities.reportsRateLimits`, `provider.rate-limit`) | `true`: `rate_limit_event` per request | `true`: `account/rateLimits/updated` | `false` |
| MCP isolation (`inheritUserScope: false`) | `--strict-mcp-config` | user servers disabled one by one | provider default |

A policy a driver cannot enforce fails `session.open` with
`policy_unenforceable`. It is never silently ignored. The provider switch is
the first line of defence. If a provider starts a sub-agent anyway, Core stops
it, marks it `stopped` with reason `policy` and journals a
`policy.subagent_blocked` diagnostic. This happens on codex-cli 0.160.1 with
`gpt-6.1-sol`, whose multi-agent tools ignore `features.multi_agent=false`.

## Behaviour verified against real CLIs

The drivers are pinned by recorded transcripts of Claude Code 2.1.285,
2.1.299 and 2.1.356, and codex-cli 0.153.4 and 0.160.1. The ones that matter most:

- **Claude:**
  - A sub-agent's status is re-entrant: it reports completion, then restarts when a shell it backgrounded finishes.
  - The parent agent may say a sub-agent is done before it is. Hosts should show the sub-agent's state, not the parent's prose.
  - A native sub-agent keeps the parent's `--tools` restriction (Claude Code 2.1.309: the general-purpose sub-agent of a `Read,Grep,Glob,Agent` session saw only those tools and could not write). An unknown name in `--tools`, such as the legacy `Task`, is ignored.
  - Tool search needs the `ToolSearch` built-in in `--tools`: a list without it loads every MCP tool schema up front, and neither `--allowedTools` nor `ENABLE_TOOL_SEARCH` restores deferral. With it, a haiku replica of a Desktop session deferred its connectors and the mid-turn cache rewrite fell from 14.8k to 2.5k tokens.
  - With `--include-partial-messages` a text arrives twice: in pieces, and whole in an `assistant` frame with the same message id before its block ends. One of nothing but blanks comes only in pieces, and is no text for the driver. An answer that is cut in its first text is asked again under another id, from the beginning; one that is cut later goes on in another message, and the call it was writing never comes. A resumed session streams nothing old, and `/compact` does not stream its summary (2.1.356).
  - When the API gives no answer, the CLI writes its own sentence as a message of the model `<synthetic>` (`is_api_error_message`, `error: 'authentication_failed' | 'billing_error' | 'rate_limit' | 'server_error' | 'model_not_found' | 'invalid_request'`) and again as the `result`, with `is_error: true` and `subtype: 'success'`. The `result` has the API's answer (`api_error_status`, `api_error_type`, `api_error: 'connection_failed'`) and `stop_reason: 'refusal'` for a refusal. A 403 is `authentication_failed` too, with the type `permission_error`: that person is signed in. The driver gives it as the turn's error only (2.1.356).
  - An option the CLI does not know ends it at once (`error: unknown option`, exit 1). `--include-partial-messages` exists since 1.0.109, before other flags that Core always passed, so it asks for no newer CLI.
- **Codex:**
  - A sub-agent keeps running after the parent's turn completes, as long as the resident process lives.
  - The parent only reacts when it calls `wait` or receives new input.
  - 0.160 announces a sub-agent with a `subAgentActivity` item (`started`, `interacted`, `interrupted`, `completed`). The item has a path name (`/root/run_tests`) and no prompt, and it arrives before the child's first turn.
  - A thread is written down with its first turn. One without turns ends with the process, and `thread/resume` answers `no rollout found for thread id`; so the driver reports the thread (`session.provider-ref`) with its first turn (0.177.4).
  - A turn that fails types why in `turn.error.codexErrorInfo`: a name (`usageLimitExceeded`, `rateLimitExceeded`, `serverOverloaded`, `internalServerError`, `cyberPolicy`, `contextWindowExceeded`, `modelNotFound`), an object with the HTTP status (`{ httpConnectionFailed: { httpStatusCode: 401 } }`), or `other`. Without network it does not fail: it waits and says `Reconnecting... waiting for network` with `willRetry: true` (0.177.4).
- **Interrupt delivery** (Claude Code 2.1.299, codex-cli 0.160.1):
  - Claude answers `control_request interrupt` with `still_queued` and ends the turn with an `error_during_execution` result without text. It then reports the cut turn's input `cancelled`; the driver ignores that, because the result settled it.
  - With the default or `next` priority, Claude batches an input written after the stop with the commands already queued, into one turn, queued ones first. With `priority: 'now'` the input runs alone in the next turn and queued commands follow in their own turn.
  - Codex answers `turn/interrupt` with `{}` and reports `turn/completed { status: 'interrupted' }`; a `turn/start` sent afterwards starts the correction on the same thread.
  - Both can be stopped as soon as the turn has started, before the model has said anything, and keep the message they were given. Claude notes in its session that the person stopped it (2.1.356); Codex answered a `turn/interrupt` sent 3 ms after `turn/started` in 13 ms (0.177.4).
- **Both:** on Stop, Claude reports stopped tasks before it exits. Codex sub-agents stop individually by interrupting their own thread.

## Tests and fixtures

Every driver passes the shared conformance kit
(`specrails-core/agent-runtime/session/testing` → `DRIVER_CONFORMANCE`).
Claude and Codex are tested by replaying the recorded transcripts through
their real transport and translator. Re-capture them with:

```sh
SPECRAILS_LIVE_PROVIDER_SMOKE=1 node scripts/capture-session-fixtures.mjs all
```

This calls paid providers with cheap models and never runs in CI. Source-level
details, including the driver contract and process ownership, are in
[`src/agent-runtime/session/drivers/README.md`](../../src/agent-runtime/session/drivers/README.md).

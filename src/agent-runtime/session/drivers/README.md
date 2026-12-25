# Session drivers

A driver turns one provider's wire protocol into the session model. Its folder
is the only place where that provider's vocabulary appears. The architecture
test enforces this: no code outside `drivers/` compares ids with provider names.

## Contract

| Piece | Role |
| --- | --- |
| `DriverDescriptor` | Frozen identity and capabilities. The application adapts to these declarations, never to provider ids. |
| `DriverFactory.open(spec, sink)` | Starts a provider session for one session generation and reports normalized `DriverEvent`s to `sink`. |
| `DriverSession` | `send`, `interrupt`, `stopSubagents`, `close` (idempotent; no events after it resolves). |
| Translator | Turns one wire frame into normalized events. Deterministic and free of I/O. Unknown frames become one `provider.unknown` diagnostic and never fail a turn. |
| Transport | Process or RPC plumbing (`common/process.ts`, `codex/rpc.ts`). |

### Capabilities

| Capability | Claude | Codex | Executor-backed (Gemini, Kimi, OpenAI-compatible) |
| --- | --- | --- | --- |
| `resident` | yes | yes | no (one invocation per input, provider session resumed) |
| `nativeInputQueue` | yes (`command_lifecycle`) | no (the application holds input) | no |
| `subagents` / `subagentDisable` | supported / yes (`--disallowedTools Agent,Task`) | supported / yes (`features.multi_agent=false`) | unsupported |
| `autonomousContinuation` | yes (task-notification turns) | no (policy `resume-agent` asks the agent to collect) | no |
| `steer` | yes (`priority: next`) | yes (`turn/steer`) | no |
| `interrupt` | `native` (receives `delivery: 'interrupt'`: `control_request interrupt` once per turn, input with `priority: now`) | `native` (application calls `interrupt()` = `turn/interrupt`, then releases the input as `turn/start`) | `emulated` (abort, then the input runs next) |
| `toolFiltering` | yes (`--tools`, `--allowedTools`, `--disallowedTools`) | no | no |
| `deferredMcpTools` | yes (`ToolSearch` kept in every `--tools` list: MCP tools load on demand) | no | no |
| `reportsRateLimits` | yes (`rate_limit_event` → `rate-limit`) | yes (`account/rateLimits/updated` → `rate-limit`) | no (an executor's `rate-limit` agent event is still forwarded) |
| `usage` | USD session-cumulative, tokens per turn | no USD, tokens cumulative per thread | per turn |

### Text as it is written

- `turn.output` and `subagent.output` carry only what is new. A driver that also gets the whole message adds what is left of it, never the whole again (`claude/streamed-text.ts`, `CodexTranslator`).
- `messageId` is the provider's message, for the main agent's text and notes. Leave it out when the provider does not tell its messages apart.
- `ended: true` says that a text is complete, with or without a last delta. Until then the application holds a sub-agent's text, and of the main agent's the word that may go on, because the rest of it could make it a secret: a driver sends it with every whole message and before the call that follows a text, or else before the end of its turn.
- `ended: 'cut'` says that nothing of a text follows because it was left in the middle. Its end is redacted as if it were the beginning of a secret, so a driver says it only when the provider does. A text that is still open when its turn ends counts as cut.
- `activity` stands for a frame with nothing to show (the input of a call, a note that is being written), so that the inactivity limits know the provider is working.
- `turn.tool-input` announces a call that is being written, once, when the provider says so.

### Process ownership

Resident drivers spawn through `common/process.ts`: cross-spawn, their own
process group on POSIX, and two-phase tree-kill (SIGTERM, grace period, then
SIGKILL; `taskkill /T`, then `/F` on Windows). Claude reports stopped tasks
while it shuts down, so those notices are recorded before the process exits.

## Conformance

`testing/driver-conformance.ts` defines framework-free checks that every
driver must pass:

- valid and coherent descriptor;
- unenforceable policies refused;
- ordered receipts and terminal turns;
- the text a turn streams is the text it ends with, once;
- usage reported per its declared semantics;
- a fresh provider session on request: the next process opens without a provider session to resume and reports a new reference;
- idempotent close with no events afterwards.

`conformance.test.ts` runs them against every driver. Claude and Codex run
through the fixture replayer (`testing/fixture-replayer.ts`): it plays recorded
transcripts as a `ProcessSpawner`, gates on the driver's input and remaps
request ids and uuids. Tests never mock `child_process` and never call a provider.

## Adding a provider

1. Capture transcripts with the real CLI (see below) and record the behaviour
   in the OpenSpec change's `reference/provider-findings.md`.
2. Create `drivers/<id>/` with argv/config mapping, a pure translator and a
   transport, and declare only what the provider actually does.
3. Register it in `registry.ts`.
4. Add a conformance harness and fixture scenarios, then run
   `npx vitest run src/agent-runtime/session`.

## Re-capturing fixtures

```sh
SPECRAILS_LIVE_PROVIDER_SMOKE=1 node scripts/capture-session-fixtures.mjs claude
SPECRAILS_LIVE_PROVIDER_SMOKE=1 node scripts/capture-session-fixtures.mjs codex
SPECRAILS_LIVE_PROVIDER_SMOKE=1 node scripts/capture-session-fixtures.mjs claude-streamed   # one of them
```

The script calls paid providers with cheap models, which costs a few cents.
It refuses to run without the flag and is never part of CI. Paths, host and
installation ids are sanitized. Review the diff before committing.

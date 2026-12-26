# Session protocol (version 1)

A host talks to `specrails-core runtime host --stdio --scope <scope>` using
JSON-RPC 2.0. Each message is one JSON object on one line (NDJSON) of at most
2 MiB. stdout carries protocol messages only; diagnostics go to stderr.

`runtime api` advertises `capabilities.sessions = 1` when this protocol is
available, `capabilities.flowSessions = 1` when `session.send` accepts
`delivery: 'interrupt'`, `capabilities.sessionBackgroundLimits = 1` when
policies accept the [background limits](#background-limits) and
`session.updated` can report `superseded` or `dropped`, and
`capabilities.sessionFreshProvider = 1` when `session.update` accepts
[`providerSession: 'fresh'` and `freshSeed`](#fresh-provider-session). `integration-contract.json` → `agentRuntime.sessions`
lists the protocol versions, the CLI operation, the journal root, the event
types, the `initialize` capabilities and the deliveries; a contract test keeps
them in sync with the code.

## Lifecycle

1. The host spawns `runtime host --stdio --scope <projectKey|global>`.
2. The host sends `initialize`. Nothing else is accepted before it succeeds.
3. The host opens or resumes sessions, sends input and receives `session.event` notifications.
4. The host sends `host.shutdown`, or terminates the process. Live work is recorded as interrupted with reason `shutdown`.

A scope has at most one live host. A second host for the same scope fails
`initialize` with `journal_locked`.

## Methods

| Method | Params | Result |
| --- | --- | --- |
| `initialize` | `{ protocolVersions: number[], host: { name, version }, scope }` | `{ protocolVersion, runtime: RuntimeIdentity, capabilities, drivers: DriverDescriptor[] }` |
| `session.open` | `{ sessionId?, resume?: { sessionId }, driver, model, effort?, cwd, systemPrompt?, policy: SessionPolicy, metadata?, env? }` | `{ sessionId, snapshot: SessionSnapshot }` |
| `session.send` | `{ sessionId, input: { inputId, text, attachments?, delivery: 'queue' \| 'steer' \| 'interrupt' } }` | `{ inputId, state }` (idempotent by `inputId`) |
| `session.interrupt` | `{ sessionId }` | `{ turnId: string \| null, inputIds: string[] }` (see [Stop](#stop)) |
| `session.stopSubagents` | `{ sessionId, subagentIds? }` | `{ stopped: string[] }` (native and delegated) |
| `session.delegate` | `{ sessionId, description, prompt, agentType?, contextTurns? }` | `{ subagentId }`, or `limit_reached` |
| `session.waitSubagents` | `{ sessionId, subagentIds?, timeoutMs }` | `{ results: [{ subagentId, description, status, result }], running: string[] }` |
| `session.update` | `{ sessionId, model?, effort?, systemPrompt?, policy?, providerSession?: 'fresh', freshSeed?: string }` | `{ outcome: 'applied' \| 'deferred' }` |
| `session.close` | `{ sessionId, reason }` | `{}` |
| `session.snapshot` | `{ sessionId }` | `SessionSnapshot` |
| `session.events` | `{ sessionId, afterSeq, limit? }` | `{ events: SessionEvent[], nextSeq, hasMore }` |
| `session.list` | `{ state?: 'open' \| 'closed' \| 'all' }` | `{ sessions: SessionSummary[] }` |
| `host.ping` | `{}` | `{ uptimeMs, sessions, residentProcesses }` |
| `host.shutdown` | `{ graceMs? }` | `{}` (sent before the process exits) |

`initialize` returns `capabilities: { sessions: 1, delegation: 1, flowSessions: 1, sessionBackgroundLimits: 1, sessionFreshProvider: 1, sessionEnv: 1 }`.
Each driver descriptor in `drivers` may carry `capabilities.interrupt:
'native' | 'emulated'`; treat its absence as "interrupt delivery unsupported"
(an older Core). `capabilities.deferredMcpTools: true` means the driver defers
MCP tools: only their names reach the prompt and a tool's schema loads when the
model searches for it, so attached connectors cost almost no context until
used. It is `true` for `claude` and `false` for the others; treat its absence
as `false` (an older Core). `capabilities.reportsRateLimits: true` means the
driver journals the provider account's usage limits as `provider.rate-limit`
events (see [Usage limits](#usage-limits)); it is `true` for `claude` and
`codex`, `false` for the executor-backed drivers, and absent on an older Core.

### Deliveries

| `delivery` | Turn running | Session idle |
| --- | --- | --- |
| `queue` | Runs as a later turn, after inputs queued before it. | Starts a turn. |
| `steer` | Delivered into the running turn (drivers with `steer`); otherwise queued. | Starts a turn. |
| `interrupt` | Cuts the running turn and runs this input as the next turn, ahead of inputs queued before it. | Exactly like `queue`. |

`interrupt` is a user correcting the agent mid-turn. Core picks the mechanism
per driver (`capabilities.interrupt`): `native` uses the provider's stop
primitive and keeps its session (Claude `control_request interrupt` plus the
input with `priority: 'now'`; Codex `turn/interrupt`, then `turn/start` once the
turn completed); `emulated` stops the turn like `session.interrupt` and runs the
input next (executor-backed drivers resume the provider session).

Event order for an interrupt during a turn:

1. `input.accepted { inputId, delivery: 'interrupt' }`
2. `input.state { state: 'queued' }` when the provider queues it (Claude)
3. `turn.completed { turnId: <cut turn>, status: 'interrupted', text: <partial text> }`; the cut turn's own inputs complete with it
4. `input.state { state: 'started' }` and `turn.started { inputIds: [<interrupting input>] }`
5. later, turns for the inputs that were queued before it, in their order

If the turn finished on its own before the stop landed, step 3 carries the
provider's status (`completed`, `failed`). An `interrupt` sent while an earlier
one has not started yet does not stop again: it runs right after the earlier
one, still ahead of queued inputs. If the provider does not end the turn within
the interrupt grace (5 s), Core retires the process (`session.process retired`,
reason `user_stop`), records the turn `interrupted`, and delivers the
interrupting input and any input Core still held to a new process; inputs that
were inside the dead provider's own queue are recorded `interrupted`
(reason `user_interrupt`) and reported by the next interruption notice. After a
host restart an interrupted turn is never re-run, and an interrupting input that
had not started is recorded `interrupted` (reason `restart`), like any input.

### Stop

`session.interrupt` stops what the agent does, now or in a moment. Its answer says what it found:

| Asked for | Answer | What happens |
| --- | --- | --- |
| While a turn runs | `{ turnId, inputIds: [] }` | The turn ends `stopped`, with its partial text. Inputs that wait behind it go on. |
| Before the turn of an input has begun | `{ turnId: null, inputIds }`: every input given before the stop whose turn had not begun | An input the provider has not received (its process is still starting, or a fresh provider session is pending) ends at once: `input.state { state: 'interrupted', reason: 'user_stop' }`. For one it has, the stop is kept: its turn is stopped as soon as it starts, and ends `stopped`. |
| While an `interrupt` input cuts the turn | `{ turnId: <the turn being cut>, inputIds: [<the interrupting inputs>] }` | The interrupting inputs are stopped like any input whose turn has not begun. |
| With nothing to stop | `{ turnId: null, inputIds: [] }` | Nothing. |

Inputs sent after the stop go on; a turn that the provider gives to one of them
together with a stopped one is not stopped. If the provider does not end the
turn, or does not begin the one that was stopped, within the interrupt grace
(5 s), Core retires the process (reason `user_stop`): the turn ends `stopped`,
an input that had not begun ends `interrupted`.

An older Core (before contract 6.1) answers without `inputIds` and forgets a
stop asked for before the turn began: the host has to ask again when it starts.

### Session environment

`session.open { …, env: { PORT: '4100', SPECRAILS_RUN_PORT_RANGE_START: '4100', … } }` (with
`sessionEnv`; an older Core rejects the field) gives the provider process extra environment
variables, merged over the environment it inherits after Core prepares it: the given values win.
A host uses it to hand a session the port block and browser tool of the checkout it works in.

- Accepted keys: `PORT`, `SPECRAILS_RUN_PORT`, `SPECRAILS_RUN_PORT_RANGE_START`,
  `SPECRAILS_RUN_PORT_RANGE_END`, `SPECRAILS_BROWSE`, `SPECRAILS_BROWSE_EVIDENCE`. Any other key
  fails the open with `invalid_params` naming it (`detail.path: 'env.<KEY>'`).
- Values are strings of at most 4096 characters, without NUL or line breaks.
- The env belongs to the session, like its `cwd`: it is journaled when the session opens and every
  later provider process of the session gets it (a fresh provider session, a resume after a host
  restart, a delegated sub-agent). `session.update` does not change it.

### Configuration updates

`session.update` replaces the fields it carries; `policy` is resolved as a whole, so send the complete policy. An update that leaves the effective configuration unchanged is a no-op: nothing is journaled and the resident process keeps running. Hosts may re-send their configuration before every turn. A real change retires the process, because provider flags are fixed at spawn, so it applies at once only when that would cut nothing. It is `deferred` while any of these runs:

- a turn (the user's, a continuation or a system turn);
- a native sub-agent (delegated sub-agents are child sessions and do not block it);
- an input already written to the provider whose turn has not started, or an input Core holds for delivery.

A deferred change is never left pending. It applies at the first point where nothing blocks it: when the session goes idle, right after any process retirement (idle, stall, limit, stop, interrupt grace, shutdown) or crash, at host startup (`snapshot.pendingUpdate` carries it across a restart), before the next `session.send`, and on the next `session.update`. `session.update` returns `applied` whenever the effective configuration is the requested one, including when it applied a change that was pending.

Every `deferred` is followed, for the pending change as a whole, by exactly one `session.updated` with a terminal outcome:

| `outcome` | Meaning |
| --- | --- |
| `applied` | The change is in place; `changes` lists what differed. Later deferrals merge into one pending change, so one `applied` settles all of them. |
| `superseded` | Nothing is left to apply: a later update reverted it (`reason: 'reverted'`; that update returns `applied`), or it equals the configuration when it applies (`reason: 'unchanged'`). The process keeps running. |
| `dropped` | It was never applied; `reason` says why (`session_closed`: the session closed first). |

A host that holds user input until a deferred change applies waits for the next `session.updated` whose outcome is not `deferred`.

### Fresh provider session

`session.update { sessionId, providerSession: 'fresh', freshSeed? }` (with `sessionFreshProvider`; an older Core rejects both fields) asks for the next turn to start a new provider session: no resume and no provider history. A host uses it to renew a long conversation at a step boundary with its own handoff, without closing the Core session. It works the same for every driver: the next process opens without a provider session to resume (Claude without `--resume`, Codex `thread/start`, executor-backed drivers without a resume id and with the system prompt again).

It is a request, not configuration: send it only when you want the reset. It applies at the first point where nothing would be cut, which is stricter than for a configuration change:

- no turn, and no interrupt waiting for its turn;
- no input sent before the request still on its way (held by Core, or written to the provider and not started);
- no sub-agent running, delegated ones included (their results belong to this conversation), and the session settled (`subagents.settled`).

When it applies, Core journals `session.updated { changes: { providerSession: 'fresh' }, outcome: 'applied' }`, which clears `snapshot.providerSessionRef` and the pending interruption notice (it described the old provider session's work). A live process then retires with `session.process { state: 'retired', reason: 'fresh_session' }`; nothing that process still reports is journaled. The next turn journals a new `session.provider-ref`, and its usage starts from zero.

When the session is busy the call returns `deferred` and journals `session.updated { changes: { providerSession: 'fresh' }, outcome: 'deferred' }`. The pending request follows the deferred-change rules above: it is never stranded (it applies when the session settles, after any retirement or crash, at host startup through `snapshot.pendingUpdate`, before the next `session.send` and on the next `session.update`) and gets exactly one terminal outcome: `applied`, `superseded` (`reason: 'unchanged'`: no provider history was left to drop) or `dropped` (`reason: 'session_closed'`).

While it is pending, nothing new reaches the old provider session:

| What | Happens |
| --- | --- |
| `session.send` (any delivery) | Accepted and held by Core (`input.state` stays `accepted`). Once the request applies, held inputs go to the fresh process in order, as queued inputs; the first one starts its first turn. The journal keeps the delivery the host sent. |
| `delivery: 'interrupt'` | Also stops the running turn (it ends `interrupted`, partial text kept) and goes ahead of the held inputs that are not interrupts. If the provider ignores the stop for the interrupt grace (5 s), the process retires (`user_stop`, running native sub-agents end `interrupted`) and the request applies once nothing else blocks it. |
| Inputs sent before the request | Run in the old provider session first, in order; the request applies after them. |
| Sub-agent results | Core starts no turn of its own in the old provider session (`resume-agent` collection, delegated results). Delegated results still owed are delivered after the first turn of the fresh session, so the host's handoff comes first. |
| A turn the provider starts on its own | A continuation the provider starts itself while the request waits (Claude, after a background sub-agent finishes) belongs to the work that is running: it ends before the request applies. |
| Endings | A provider crash, stall or any other retirement is a safe point: the request applies and the held inputs go to the fresh process. `session.close` drops the request and interrupts the held inputs. A host shutdown applies the request without starting a process; held inputs end `interrupted` (`shutdown`). After a host restart the request applies at startup; held inputs, which lived in the old host, are recorded `interrupted` (`restart`). |

Repeated requests coalesce: while one is pending, another returns `deferred` and journals nothing; a session with no provider history to drop (no provider session reference and no process) answers `applied` and journals nothing. Configuration changes sent in the same update, or still pending from an earlier one, apply together with it in one `applied` outcome; the process retires once, with reason `fresh_session`.

#### Seed

`freshSeed` (1 to 1,048,576 characters, only together with `providerSession: 'fresh'`) is the context the fresh provider session starts with, typically the host's structured handoff. `sessionFreshProvider: 1` includes it. Core prefixes it, followed by a blank line, to the first input the new provider session receives, whatever starts that first turn:

- a host input (sent before or after the request applied);
- a turn Core starts itself with delegated sub-agent results. Without a seed such a turn waits for the host's first turn; with a seed it may start the fresh session, unless a host input is waiting (the input goes first and carries the seed).

A provider cannot start a turn on its own in a session that has had none, so every first turn starts from one of these inputs.

- **Persistence.** The seed travels in `session.updated.changes` (deferred and applied; host-supplied, so not redacted, like `systemPrompt`). A pending seed is in `snapshot.pendingUpdate.freshSeed`; an applied one waits in `snapshot.freshSeed` until it is delivered. Both survive a host restart.
- **Coalescing.** The latest seed wins: a request with a different seed journals a new `deferred`; one without a seed keeps the pending seed. On a session that is already fresh (no turn yet), a different seed is journaled as `applied` and replaces the armed one; the same seed is a no-op.
- **Delivery.** `notice.seed { inputId, chars }` is journaled just before that input is written (`chars` is the seed length) and clears `snapshot.freshSeed`. `input.accepted` keeps the host's own text. If the write fails, the next input carries the seed and gets its own `notice.seed`.

Event order for a request made during a turn, with a handoff sent right after it:

1. `session.updated { changes: { providerSession: 'fresh' }, outcome: 'deferred' }`
2. `input.accepted { inputId: <handoff> }` (held)
3. `turn.completed` for the running turn (never cut)
4. `session.updated { changes: { providerSession: 'fresh' }, outcome: 'applied' }`
5. `session.process { state: 'retired', reason: 'fresh_session' }`
6. `session.process { state: 'started' }`, then `notice.seed` when the request carried a seed, the handoff's `input.state` and `turn.started`, and a new `session.provider-ref`

`resume` reopens a closed, retired or interrupted session from the journal.
The provider session is resumed (Claude `--resume`, Codex `thread/resume`)
the next time a turn needs a process.

## Notifications

`session.event` → `{ sessionId, seq, event: SessionEvent }`

`session.lagged` → `{ sessionId, deliveredSeq }` (queued notifications after `deliveredSeq` were discarded; read them with `session.events`)

`host.leaseLost` → `{}` (another host took over the scope; this host stops serving and exits)

- Notifications are sent only after the event is committed to the journal.
- Notifications, `session.events` replay and `session.open`/`session.snapshot` snapshots carry the journal's redacted text: recognisable secrets in tool I/O and free text read `[REDACTED]` ([journal](journal.md#secret-redaction)). Shapes and usage numbers are unchanged.
- `seq` is gap-free per session and starts at 1. The journal is the source of truth and notifications are a live feed of it.
- A client applies events idempotently by `(sessionId, seq)`. When it sees a gap, it fetches the missing range with `session.events`.
- Under backpressure the host may discard queued notifications of the busiest session. It first sends `session.lagged { sessionId, deliveredSeq }`. Nothing is lost: the client catches up with `session.events`.

## Events

Every event has `{ type, at }`, where `at` is an ISO-8601 commit time.

| Type | Payload |
| --- | --- |
| `session.opened` | `driver, model, effort?, policy, resumed, providerSessionRef \| null` |
| `session.phase` | `phase: 'idle' \| 'turn' \| 'background'` |
| `session.process` | `state: 'started' \| 'retired' \| 'exited', generation, reason?, exitCode?, limit?: LimitRetirement` (`limit` only when a [background limit](#background-limits) retired the process, `reason: 'limit'`; `reason: 'fresh_session'` when a [fresh provider session](#fresh-provider-session) replaced it) |
| `session.provider-ref` | `providerSessionRef` (provider session/thread id, learned after the first turn, and again after a [fresh provider session](#fresh-provider-session)) |
| `session.updated` | `changes, outcome: 'applied' \| 'deferred' \| 'superseded' \| 'dropped', reason?` (see [configuration updates](#configuration-updates)) |
| `session.closed` | `reason` |
| `input.accepted` | `inputId, delivery, text, attachments?` |
| `input.state` | `inputId, state: 'queued' \| 'started' \| 'completed' \| 'rejected' \| 'interrupted', turnId?, reason?, failure?: TurnFailure` (`failure`: see [Why a turn failed](#why-a-turn-failed)) |
| `turn.started` | `turnId, origin: 'user' \| 'subagent' \| 'system', inputIds, trigger?: { subagentIds }` |
| `turn.output` | `turnId, channel: 'text' \| 'thinking', delta, messageId?` — what is new of a message while it is written (see [Text as it is written](#text-as-it-is-written)) |
| `turn.tool-input` | `turnId, toolUseId, name` — the agent is writing this call (see [Text as it is written](#text-as-it-is-written)) |
| `turn.tool` | `turnId, toolUseId, name, phase: 'started' \| 'completed', input?, output?, isError?` |
| `turn.image` | `turnId, imageId, path, mimeType, prompt?` — an image the provider generated in the turn, saved by the provider at the absolute local `path` (Codex `imageGeneration`). Image bytes never enter the journal; the host copies the file if it keeps it |
| `turn.completed` | `turnId, status: 'completed' \| 'failed' \| 'stopped' \| 'interrupted', text, error?, failure?: TurnFailure, usage: Usage, context?: ContextUsage` (`error`, `failure`: see [Why a turn failed](#why-a-turn-failed)) |
| `subagent.started` | `subagentId, parentId \| null, kind: 'foreground' \| 'background', agentType?, description, prompt?` |
| `subagent.phase` | `subagentId, phase: 'running' \| 'idle' \| 'failed' \| 'stopped' \| 'killed' \| 'interrupted', reason?` |
| `subagent.output` | `subagentId, channel: 'text' \| 'tool', delta?, tool?: { toolUseId, name, phase, input?, output?, isError? }` |
| `subagent.usage` | `subagentId, usage: Usage, toolUses?, durationMs?, billing?, consumed?: TokenCounts, context?: ContextUsage` |
| `subagent.result` | `subagentId, summary` |
| `subagents.settled` | `settled: boolean, live: number` |
| `output.truncated` | `scope: { turnId } \| { subagentId }, droppedEvents, droppedBytes` |
| `notice.interruption` | `subagentIds, inputIds` (the notice was prefixed to the next input) |
| `notice.seed` | `inputId, chars` (a [fresh provider session](#fresh-provider-session)'s `freshSeed`, `chars` long, was prefixed to this input, which starts its first turn) |
| `provider.diagnostic` | `level: 'info' \| 'warning', code, message` |
| `provider.rate-limit` | `rateLimit: RateLimitInfo` — the account's usage-limit state as last reported (see [Usage limits](#usage-limits)) |

Tool call inputs are capped at 16,384 JSON characters and sub-agent
descriptions at 4,096 characters; a cut string ends with
`…[truncated from N chars]` ([size bounds](journal.md#size-bounds)). The
snapshot's `subagents` holds running sub-agents and the most recently finished
ones (`limits.subagentHistory`); a host that needs every sub-agent folds the
events.

### Why a turn failed

A `failed` turn has three things to say, and they are not mixed:

- `text`: what the agent had said until then, perhaps nothing.
- `error`: the sentence of who failed, as it was written: the provider's own, or
  Core's (`Provider process exited (code 1)`). Since contract 6.1 the provider's own
  error is never in `text` nor in a `turn.output`: it is not something that the agent said.
  An older Core gives Claude Code's in all three.
- `failure`: why, when Core can tell.

```ts
type TurnFailure = (
  | { kind: 'provider_unavailable', network: boolean } // contract 5.25
  | { kind: 'signed_out' | 'limit' | 'refused' | 'not_installed' | 'not_started' | 'exited' } // contract 6.1
) & { said?: string }
```

| `kind` | Why |
| --- | --- |
| `provider_unavailable` | The provider's service, or the network to it, failed for a moment and the CLI's own retries are spent. `network` is true when the API could not be reached or the connection dropped, false when the service answered with an error (5xx, overloaded). A host may run the turn again once the provider is reachable |
| `signed_out` | The provider asks the person to sign in, or does not take their key |
| `limit` | The account has no usage left until its limit resets, or no credit |
| `refused` | The provider declined to answer this |
| `not_installed` | The provider's CLI is not there |
| `not_started` | Its process could not be opened, or ended before its first turn |
| `exited` | Its process ended in the middle of its work |

`said` is what the CLI wrote last outside its protocol, when it was its process that ended: at
most 600 characters, without secrets, colours, stack frames or warnings. It says more than the
exit code: `error: unknown option …`, `out of memory`.

A process that ends, or cannot be started, before the turn of an input leaves no `turn.completed`:
then `failure` is on its `input.state { state: 'interrupted', reason: 'crashed' | 'delivery_failed' }`,
and `session.send` fails with `driver_unavailable` and the same `detail.failure` when it was the opening that failed.

A driver types it from what its provider types (Claude Code: the category of its own message and
the API's answer in the `result`; Codex: `codexErrorInfo`; executors: the code of the error). For
the rest the provider CLI's own failure sentence is read, with the rule of the run failure classifier
(`src/shared/provider-outage.ts`, `src/shared/provider-account.ts`), the same for every driver. Tool or
verification output (a local test server, a package registry) never produces it. Kinds may be added: a
host shows one it does not know as any other failure. Claude Code's own request retries appear as
`provider.diagnostic { level: 'warning', code: 'provider.retrying' }`.

### Text as it is written

The main agent's text comes while the provider writes it (Codex always did;
Claude since contract 6.1). A `turn.output` carries only what is new, gathered
for 50 ms, and nothing is sent twice.

- **Whose text it is.** Deltas with the same `messageId` are one text, also with
  other events between them; another id is another message. The id is the
  provider's, or that and `#2`, `#3`… when the provider uses one again. It is
  absent on older Cores and with drivers that do not tell messages apart
  (executor-backed ones).
- **Between messages.** The text of a message starts with a blank line when the
  turn already had text, for hosts that show a turn as one text. Hosts that show
  each message apart drop it.
- **Notes and sub-agents.** A `thinking` delta is a whole note with an id of its
  own (`<message>:<block>`). `subagent.output` gives each text of a sub-agent
  whole, native or delegated, also when the provider streams it.
- **What waits.** A delta ends where nothing that follows can change what is
  redacted of it: after a space, or between two characters that are not ASCII.
  A word without its end, `password:` without its value or a private key without
  its END line wait for the rest, for the end of the message, or for the turn to
  end, whichever way it ends ([secret redaction](journal.md#secret-redaction)).
  A word that can be no part of a secret also comes after a second of silence:
  not every provider says that a message is over.
- **An answer that is cut.** What was sent is never taken back. When the provider
  writes the answer again, only what goes on from it is sent, or all of it as
  another message when it says something else.
- **Calls.** A call can take long to write (the content of a file).
  `turn.tool-input` says so once, after the text before it and before its
  `turn.tool`. The call may never come, when the answer is cut while it is
  written: it is over with the next text, call or end of the turn. Claude only.

`parentId: null` means the session's main agent. A sub-agent's phase can return
from `idle` to `running`, because providers restart sub-agents. `subagents.settled`
is the authoritative "all sub-agent work is done" signal; it is computed with a
debounce window and the provider roster.

```ts
interface Usage {
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  costUsd: number | null      // per-turn delta; never added on top of by sub-agent usage
  costEstimated: boolean      // true when derived from a rate card, not billed by the provider
  model: string | null
  allAgents?: TokenCounts     // 5.26: every request of the provider process in the turn
}

interface TokenCounts {       // 5.26: one meaning for every provider
  inputTokens: number | null       // fresh input only: never cache reads or writes
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  outputTokens: number | null      // includes reasoning
}
```

A missing provider value is `null`, never `0`. `Usage`'s own token fields keep the
provider's meaning (Codex counts cached input inside `inputTokens`); `TokenCounts`
never does.

### Consumption by agent (contract 5.26)

Context (below) says how full one window is; consumption says how many tokens
each agent processed. Both are reported, never estimated.

- `turn.completed.usage.allAgents`: the tokens of every request the provider
  process made during the turn — the main agent, its native sub-agents and the
  CLI's auxiliary calls (titles, summaries). Claude: the delta of
  `result.modelUsage` summed over its models, which is session-cumulative across
  `--resume` like the cost; the last totals are kept in the usage baseline, so a
  turn whose baseline is unknown (a session resumed from history Core never saw,
  or a baseline stored before 5.26) omits it. Codex reports each thread apart, so
  it does not send it: the main thread's `usage` plus the children's `consumed` is
  the total. Absent for executor-backed drivers.
- `subagent.usage.consumed` (also on the snapshot's `subagents[].consumed`): the
  cumulative tokens the sub-agent itself processed, as far as the provider
  itemizes them. Claude: the prompt side of each streamed sub-agent request,
  counted once per message id (the CLI repeats a message per content block);
  `outputTokens` is `null` because streamed messages carry a partial output
  count, and a foreground sub-agent's last answer may not be streamed at all.
  The difference with `allAgents` is what the provider did not itemize. Codex:
  the child thread's `tokenUsage.total`, with cached input taken out of
  `inputTokens`.
- `subagent.usage.context` (also on `subagents[].context`): how full the
  sub-agent's own window is. Claude: `usedTokens` is the progress frame's
  `total_tokens` (the size of its conversation so far), `windowTokens` the
  window `result.modelUsage` reported for its model (`null` until a result
  names that model), `model` its message model (`null` before its first
  request). Codex: the child's `tokenUsage.last.totalTokens` and
  `modelContextWindow`.

`turn.completed.context` (also kept on the snapshot's `turns[].context`) is how
full the main agent's context window was when the turn ended. It is a snapshot,
not a delta, and is absent when the driver reports nothing (executor-backed
drivers, or a turn without a measured request). Events journaled before the
field existed have no `context`.

```ts
interface ContextUsage {
  usedTokens: number | null   // size of the last main-agent request; null after a compaction
  windowTokens: number | null // the model's context window
  model: string | null
  compacted?: boolean         // true when the provider compacted after the last measured request
}
```

- Claude: `usedTokens` is `input_tokens + cache_creation_input_tokens + cache_read_input_tokens`
  of the newest main-agent `assistant` frame with non-zero usage (sub-agent and
  sidechain frames ignored, output never counted, never summed across frames).
  A later `system/compact_boundary` makes it `null` with `compacted: true`.
  `windowTokens` is `result.modelUsage[<model>].contextWindow` for the
  `system/init` model, else the assistant message model, else the largest window;
  a `…[1m]` model without one is `1000000`.
- Codex: `usedTokens` is the root thread's `tokenUsage.last.totalTokens` and
  `windowTokens` its `tokenUsage.modelContextWindow`, from the last
  `thread/tokenUsage/updated` of the turn.

## Usage limits

`provider.rate-limit` carries the provider account's usage-limit state. It is
a snapshot that replaces the previous one, journaled only when it changes and
kept on the session snapshot as `rateLimit` (absent until the driver reports
one). It is account-wide: every session on the same account sees the same
windows. A closed session still accepts it.

```ts
interface RateLimitInfo {
  status: 'allowed' | 'allowed_warning' | 'rejected'  // rejected: requests are refused until the window resets
  rateLimitType: string | null    // the binding window (provider id, e.g. five_hour, seven_day, codex:primary)
  resetsAt: string | null         // ISO-8601 reset of that window
  utilization: number | null      // 0..1 of that window
  windows: Record<string, { utilization: number | null; resetsAt: string | null; windowMinutes?: number }>
  overage: { status: 'allowed' | 'allowed_warning' | 'rejected' | null; inUse: boolean; disabledReason: string | null; resetsAt: string | null } | null
}
```

- Claude: one `rate_limit_event` per request. `rate_limit_info.status`,
  `rateLimitType`, `resetsAt` (epoch seconds), `utilization` and
  `unifiedWindows.<id>.{utilization, resetsAt}` map one to one;
  `overageStatus`, `isUsingOverage`, `overageDisabledReason` and
  `overageResetsAt` fill `overage`. A `rejected` status covered by allowed or
  in-use overage still serves requests.
- Codex: `account/rateLimits/updated` (no thread). `primary`/`secondary`
  become `<limitId>:primary` / `<limitId>:secondary` with
  `usedPercent / 100` and `windowDurationMins`; `rateLimitReachedType` set
  means `rejected` on the window it names, otherwise the fullest window is the
  binding one. Codex reports no warning state; hosts derive thresholds from
  `utilization`.
- Malformed reports are dropped (Claude journals a `provider.unknown`
  diagnostic once); values are never guessed.

## Policy

```ts
interface SessionPolicy {
  subagents: 'enabled' | 'disabled'
  onSubagentsSettled: 'provider-native' | 'resume-agent' | 'notify-only'
  tools: { mode: 'default' | 'read-only' | 'none'; allow?: string[]; deny?: string[] }
  permissions: 'bypass' | 'workspace-write' | 'read-only'
  mcp: { servers: McpServerSpec[]; inheritUserScope: boolean }
  limits?: Partial<SessionLimits>   // idleMs, stallMs, backgroundMaxMs, limitGraceMs, backgroundBudgetUsd, turnInactivityMs, toolInactivityMs, maxSettleHandoffs, settleDebounceMs, subagentHistory
  subagentRuntime?:                  // who launches sub-agents (default: native)
    | { mode: 'native'; model?: string; effort?: string }
    | { mode: 'delegated'; driver: string; model?: string; effort?: string; maxConcurrent?: number }
}

interface McpServerSpec {
  name: string
  command?: string; args?: string[]; env?: Record<string, string>   // stdio
  url?: string; headers?: Record<string, string>                     // http
  autoApprove?: boolean   // the host authorizes each call; providers must not gate its tools
}
```

Set `autoApprove` only for servers the host authorizes itself, such as a
capability-bound bridge. Codex otherwise refuses MCP tools it cannot classify
under its non-interactive approval policy. Claude ignores the flag: its
permissions come from `policy.permissions`.

`subagentRuntime.mode = 'native'` keeps the provider's own sub-agents, with an
optional model and effort when the driver declares `subagentModel` /
`subagentEffort`. `'delegated'` makes Core launch each sub-agent as a child
session on `driver` and switches the provider's own tool off (see
[the delegation section](#delegated-sub-agents)).

`session.open` fails with `policy_unenforceable` when the selected driver cannot
enforce a requested value. For example, `subagents: 'disabled'` on a driver that
supports sub-agents but cannot turn them off.

### Limits

| Limit | Default | Bounds | What it does |
| --- | --- | --- | --- |
| `idleMs` | 10 min | 1 s – 24 h | Retire a resident process after this long `idle`. |
| `stallMs` | 15 min | 1 s – 24 h | In `background`, retire when no provider frame arrives for this long (hang guard). |
| `backgroundMaxMs` | 2 h | 1 s – 7 d | Cap on autonomous work; see [background limits](#background-limits). |
| `limitGraceMs` | 10 min | 0 – 24 h | How long a running turn may still finish after a background cap is reached. |
| `backgroundBudgetUsd` | none | 0.01 – 100000 | Optional USD cap on autonomous work since the last user input. |
| `turnInactivityMs` | 5 min | 1 s – 24 h | Fail a running turn with no provider frame (sub-agent frames count) for this long. |
| `toolInactivityMs` | 60 min | 1 s – 24 h | Replaces `turnInactivityMs` while a tool call runs. |
| `maxSettleHandoffs` | 3 | 0 – 20 | Core-initiated turns per settle cycle (`resume-agent`, delegated results). |
| `settleDebounceMs` | 1.5 s | 0 – 60 s | Debounce before an empty sub-agent roster counts as settled. |
| `subagentHistory` | 100 | 0 – 10000 | Finished sub-agents the snapshot keeps (most recent first); running ones are always kept and the journal keeps every event. See [size bounds](journal.md#size-bounds). |

Durations and counts are integers; `backgroundBudgetUsd` is any number in its
bounds. Send `limitGraceMs`, `backgroundBudgetUsd` and `subagentHistory` only when `initialize`
advertises `sessionBackgroundLimits`: an older Core rejects them. A policy
journaled by an older Core replays with the newer limits at their defaults.

### Background limits

These apply to every driver alike. Autonomous work is everything the session
does without the user: continuation turns the provider starts by itself,
system turns Core starts (collecting sub-agents, delegated results), and
background sub-agents. `backgroundMaxMs` counts from the later of the last user
input and the end of the last user turn; `backgroundBudgetUsd` adds up the
cost (billed or rate-card estimated) of autonomous turns and of separately
billed delegated sub-agents since the last user input. Native sub-agents' spend
is part of their parent's turn cost and counts when that turn completes. With
no reported cost the budget cannot trigger. The user's own turn is never capped.

Reaching a cap never cuts work outright:

1. With no turn and no tool call running, the process retires at once (background sub-agents end `stopped`, reason `limit`).
2. Otherwise the cap is soft: Core journals `provider.diagnostic { code: 'session.limit_reached' }` and the process retires when the turn ends, without cutting it.
3. After `limitGraceMs` Core stops waiting for the turn and retires at the first point where no tool call (the turn's or a sub-agent's) is in flight; the turn ends `stopped`.
4. A tool call still running `toolInactivityMs` after the grace is cut.

A user input clears a soft cap and restarts both caps, and Core never retires
for a cap while a user input is waiting. When autonomous work ends by itself
(the session goes `idle`), a soft cap is dropped: nothing is left to stop.
`stallMs`, `turnInactivityMs` and `toolInactivityMs` still guard against hangs
independently of the caps.

The retirement is `session.process { state: 'retired', reason: 'limit', limit }`:

```ts
interface LimitRetirement {
  kind: 'time' | 'budget'
  sinceLastUserTurnMs: number | null  // last user input → retirement; null when Core never saw one
  spentUsd: number | null             // autonomous spend since the last user input; null when no cost was reported
  limitMs?: number                    // the backgroundMaxMs that was reached (kind 'time')
  budgetUsd?: number                  // the backgroundBudgetUsd that was reached (kind 'budget')
  turnCut: boolean                    // a running turn was ended (the grace ran out)
  toolCut: boolean                    // a tool call was cut (it outlived the grace plus toolInactivityMs)
}
```

After it, Core starts no autonomous turn of its own (delegated results wait)
until the next user input. A host that wants work to go on, for example a user
who asked for an overnight run, resumes it by sending an input; the next
process resumes the provider session.

## Delegated sub-agents

With `policy.subagentRuntime.mode = 'delegated'` (initialize advertises
`capabilities.delegation: 1`), Core launches sub-agents itself:

- `session.delegate` opens a **child session** on the runtime's driver, model and effort. The child has the parent's cwd, env, permissions and MCP servers, and its sub-agents are disabled. It returns the sub-agent id at once. The parent journals `subagent.started` with `delegated: { driver, model }`.
- The child's text (each one whole, in both sessions) and tools appear in the parent as `subagent.output`. Its final answer becomes `subagent.result`, its spend `subagent.usage` with `billing: 'separate'` (native sub-agents report `'included'`). The child session then closes.
- `session.waitSubagents` returns finished results; those are never sent to the agent again. Results nobody waited for are delivered to the parent in a `system` turn once its sub-agents settle, for every driver, bounded by `limits.maxSettleHandoffs`.
- Delegated children outlive the parent's provider process. They end with their own session, an explicit `session.stopSubagents`, or the parent's `session.close`. After a host restart they are recorded as interrupted and their child sessions are closed.
- At most `subagentRuntime.maxConcurrent` (default 4) run at once; further delegations fail with `limit_reached`.

## Errors

JSON-RPC errors carry `data: { code, retryable, detail? }`.

| `data.code` | Meaning | Retryable |
| --- | --- | --- |
| `protocol_mismatch` | No common protocol version | no |
| `not_initialized` | Method before `initialize` | no |
| `invalid_params` | Schema violation (`detail.path`) | no |
| `payload_too_large` | Line above the framing limit | no |
| `session_not_found` | Unknown session id | no |
| `session_closed` | Operation on a closed session | no |
| `driver_unavailable` | Driver not registered, or its CLI is missing | no |
| `policy_unenforceable` | Policy cannot be enforced by the driver | no |
| `input_conflict` | Same `inputId` with different content | no |
| `journal_locked` | Another live host owns the scope | yes |
| `store_incompatible` | Journal written by a newer schema | no |
| `busy` | Transient contention | yes |
| `internal` | Unexpected failure; see host stderr | yes |

## Versioning

- `protocolVersion` is an integer negotiated at `initialize`.
- New optional fields and new event types are not breaking. Hosts must ignore unknown event types.
- Removing or changing a field's meaning requires a new protocol version. Core keeps the previous version for at least one Desktop release window.

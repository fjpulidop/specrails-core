# Session journal

Each scope (a project key or `global`) has one journal. Session state never
lives inside a repository.

```
~/.specrails/sessions/<scope>/sessions.sqlite
```

`SPECRAILS_REGISTRY_HOME` relocates `~`, the same way it does for the registry
and workspaces.

## What is stored

| Data | Purpose |
| --- | --- |
| Session records | Driver, working directory, host metadata (for example a conversation id) |
| Events | The append-only, gap-free sequence of every session; the source of truth |
| Snapshots | The folded state of each session, committed with its events (latest 100 turns, 500 finished inputs, running sub-agents plus the `limits.subagentHistory` most recently finished ones, 100 by default; `turnCount` counts all turns) |
| Usage baselines | The last cumulative provider totals per provider session, so per-turn usage stays correct across processes and `--resume` |
| Host lease | One live host per scope, fenced by an epoch |

## Guarantees

- **Atomic:** a batch of events, its snapshot and its baseline commit in one transaction, or not at all. A SIGKILL mid-write leaves no partial batch.
- **No replay:** an input is committed before it is written to the provider. If the host stops in between, the input is recorded as `interrupted`, never sent twice.
- **Interruptions are explicit:**
  - A restarted host marks running turns, inputs and sub-agents `interrupted`. The reason is `restart`, or `host_lost` when the previous owner died without releasing the lease.
  - Nothing is relaunched.
  - The next user input carries a one-time notice listing the affected work.
  - A configuration change that was still deferred (`snapshot.pendingUpdate`) is applied at startup, so it always reaches a terminal `session.updated` outcome. A pending fresh provider session (`pendingUpdate.providerSession: 'fresh'`) is one of them: applying it clears `providerSessionRef`, so the next turn starts a new provider session, and arms its `freshSeed` in `snapshot.freshSeed` until `notice.seed` delivers it.
- **One owner:** a second host for the same scope fails with `journal_locked`. A host whose lease was taken over gets `host.leaseLost` and stops.
- **Schema evolution:** ordered, forward-only migrations. A journal written by a newer Core is refused (`store_incompatible`) and left untouched.
- **Private:** directory 0700 and file 0600 on POSIX; current-user ACLs on Windows.
- **Redacted:** secrets in tool I/O and free text are replaced with `[REDACTED]` before they are stored (see below).

## Size bounds

A long session must not make each commit slower. Three rules keep the cost of
a commit proportional to what it changed:

- **Bounded snapshot.** The snapshot keeps every running sub-agent and the
  `policy.limits.subagentHistory` (default 100, 0–10000) most recently
  finished ones, plus any an interruption notice still names and the ancestors
  of every kept node. Older finished sub-agents leave the snapshot when another
  one finishes or a turn starts; their events stay in the journal. Pruning is
  part of the fold, so a snapshot plus the events after it gives exactly the
  state of the whole log. A sub-agent a provider restarts after it left the
  snapshot reappears as a new node.
- **Incremental redaction.** The fold keeps unchanged parts of the snapshot as
  the same objects, so only the sub-agents and open turn a batch touched are
  redacted again. The result is identical to a full redaction; a snapshot read
  back from disk is redacted in full on its first commit.
- **Payload caps.** Tool call inputs (`turn.tool.input`,
  `subagent.output.tool.input`) are capped at 16,384 JSON characters and
  `subagent.started.description` at 4,096 characters, at the commit and again
  at the journal. Keys, numbers, booleans and array lengths are kept; the
  longest strings are cut to a common length and end with
  `…[truncated from N chars]`, `N` being the original length. Tool outputs were
  already capped at 16,384 characters by the drivers. Capping is idempotent.

On a 23-hour mission journal (1,288 sub-agents, 2.4 MB snapshot) a commit
went from 140–245 ms to 3–6 ms, and the snapshot to 0.29 MB.

Text that is being written is gathered for 50 ms before each commit. An answer of
4,100 words that Claude writes in 69 s takes 745 events (some eleven updates a
second, as fast as its pieces come), 136 KB of events and 0.5 s of commits. The
same answer as one event took 48 KB. Gathering for 100 ms saves a third of the
events and leaves seven updates a second.

## Secret redaction

Tool calls routinely carry credentials: environment dumps, `export TOKEN=...`,
`Authorization` headers, API keys on command lines, `.env` reads. The journal
redacts them before anything is persisted.

**Where it applies.** The journal adapter (`journal/sqlite-journal.ts`) folds
each batch as produced and then stores, returns and replays redacted copies.
Because the application publishes the envelopes the journal returns, the live
`session.event` feed, `session.events` replay and the stored events are the same
redacted stream. `session.open` and `session.snapshot` redact the snapshot they
return, including the in-memory snapshot of a live session. What the provider
receives is never changed: input is delivered as the host sent it.

**What is redacted.** Free text and tool I/O: `input.accepted.text`,
`turn.output.delta`, `turn.tool.input`/`output`, `turn.image.prompt`, `turn.completed.text`/`error`,
`subagent.started.description`/`prompt`, `subagent.output.delta`/`tool`,
`subagent.result.summary`, `reason` fields and `provider.diagnostic.message`;
in snapshots, the open turn text and sub-agent descriptions, reasons and
results. Every redacted value becomes `[REDACTED]`; shapes, identifiers,
sequence numbers and usage numbers are unchanged, and the protocol version
stays 1.

**What is not redacted.** Host-supplied configuration (`systemPrompt`,
`session.updated.changes` including a fresh session's `freshSeed`, `snapshot.freshSeed`, `policy`) and session metadata: a resumed session
reads its configuration back from the snapshot, so changing it would change
what the provider receives. Input fingerprints are computed from the text as
sent, so an idempotent retry of the same input still matches.

**Rules** (`src/shared/secret-redaction.ts`):

- Object keys whose name is secret-like have their string values replaced at
  any depth (for example `env.GITHUB_TOKEN`, `headers.Authorization`,
  `credentials.*`). Numbers, booleans and null are kept.
- Secret-like names contain `token`, `secret`, `password`/`passwd`,
  `passphrase`, `api_key`, `access_key`, `private_key`, `credential`, `auth` as
  a whole word, `authorization`, `bearer`, `cookie`, or
  `session_token`/`session_secret`/`session_key`/`session_cookie`. CamelCase,
  kebab-case and dotted names are split into words first.
- In strings: `NAME=value`, `NAME: value` and `"name": "value"` for those names;
  `Authorization: <scheme> <value>` (the scheme is kept); a standalone
  `Bearer <token>` of 16 or more characters; `--token v`, `--api-key=v`,
  `--password "v"` and other flags whose name ends with a secret word;
  `scheme://user:password@host`; well-known formats (`sk-…`, `ghp_`/`gho_`/
  `ghu_`/`ghs_`/`ghr_…`, `github_pat_…`, `glpat-…`, `npm_…`, `xox[abeoprs]-…`,
  `xapp-…`, `AKIA…`/`ASIA…`, `AIza…`, JSON Web Tokens) and
  `-----BEGIN … PRIVATE KEY-----` blocks, including a truncated block without
  its END line. A first line with 200 characters after it and nothing of a key in
  them is only named, and takes nothing with it. A value may be in quotes or
  backticks, and its name in bold (`**Password:** …`); a quote that is not closed
  on its line takes one word. The mark that opens right before a name closes right
  after it, so what follows `` `password:` `` or `split('token=')` is not a value.

**Text that is being written** is redacted event by event, like everything else,
so it is cut only where redacting the parts gives the same as redacting the whole
(`redactableLength`). `application/output-buffer.ts` asks for that place at every
flush and keeps the rest until the text goes on or is complete, or its turn
ends, whichever way it ends. After a second of silence it also gives a word that
can be no part of a secret; what follows is redacted together with that word. The
text of a sub-agent is not cut: it is one event, when it is complete or when the
sub-agent ends. What the buffer keeps is in the memory of the host, like the text
of the last 50 ms: a host that is killed loses it.

**Text that was cut** can end in the middle of a secret, and only who cut it
knows: the output of a call that is longer than its limit, an answer that was
stopped, that failed or that its provider left in the middle (`redactCutText`,
`cutText`). Only there is the open end redacted too: a key of a known format
without its last characters, a password in a URL without the `@` after it (a few
digits after `localhost` or a name with a dot are a port), all of a value in
quotes that do not close. At the end of a complete text those are a branch called
`sk-login-2024` and an apostrophe.

**Trade-offs.** The rules prefer redacting too much over leaking: a value after
a secret-like name is replaced even when it is code (`token = readToken()`
shows `token = [REDACTED]()`). Ordinary words are kept: `author`, `authority`,
`authenticate`, `max_tokens`, `tokenizer`, bare `session`/`sessionId`, values
such as `true`, `null` or `string`, and `$VARIABLE` references. Known gaps:
short flags such as `mysql -pSECRET`, names whose Markdown closes before the
colon (`` `password`: x ``), cells of a table, a secret that the agent splits
between two messages, a key of which the cap of a call's input or of a
description left only the beginning, and secrets with no recognisable name or
format are not detected.

**Cost.** Every pattern is bounded and linear in the input length; PEM blocks
are located with `indexOf`. A 1 MB adversarial string redacts in milliseconds.

**Existing journals are not rewritten.** Events stored by an older Core stay as
they were. Remove old sessions with `sweepClosed`, or delete
`~/.specrails/sessions/<scope>/` while no host is running.

## Retention

Closed sessions can be swept after a retention window; open sessions never
are. Hosts own the retention policy. The runtime exposes `sweepClosed`.

Implementation notes and tests:
[`src/agent-runtime/session/journal/README.md`](../../src/agent-runtime/session/journal/README.md).

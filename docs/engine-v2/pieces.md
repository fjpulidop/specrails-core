# Piece catalog

A piece is a node kind the engine knows how to execute. The catalog is closed: `createPieceRegistry(dependencies)` (`src/agent-runtime/engine/pieces/index.ts`) binds the reviewed pieces to one execution, and `validationPieceRegistry()` returns the same descriptors and parameter validators without initializing providers, a journal or a project store. A definition selects kinds from this catalog by name; it cannot register code, callbacks or expressions that execute JavaScript.

`specrails-core runtime workflows list` emits `{ type: 'runtime-workflows', nodeKindsVersion, nodeKinds: PieceDescriptor[], definitionSchema, builtins }`. The current catalog is `nodeKindsVersion` 10 with 22 kinds (`NODE_KINDS_VERSION` in `src/agent-runtime/engine/piece-registry.ts`). This branch advertises engine 2 and the same catalog through `runtime api` and `integration-contract.json`. Required integration and package/platform gates must pass before publication.

## Descriptor model

Every piece publishes a `PieceDescriptor` (`src/agent-runtime/engine/contracts.ts`):

| Field | Meaning |
| --- | --- |
| `kind` | The `kind` value used in a definition node. |
| `paramsSchema` | A closed JSON Schema (Ajv 2020, strict, `additionalProperties: false`) validated by `workflows validate` and again at run admission. |
| `outcomes` | The declared edge labels. A node's `ends` must contain exactly the labels the piece resolves for its parameters (`invalid_outcomes` otherwise). |
| `effect` | `read`, `write` or `derived`. A write piece takes the exclusive repository gate, invalidates `$verified` at admission and refreshes `$candidate` at settlement. `derived` means the effect is resolved per node: `prompt` from `params.access`, `role-turn` from the configured role's `access`, `component`/`map` from the referenced body (write if any child writes). |
| `requiresAI` | The piece performs provider inference: it takes a shared AI permit (`policies.concurrency` plus map limits), defaults to two physical attempts, counts toward `policies.failFast` and, for `prompt` and `role-turn`, claims pending operator steering at admission. |
| `storeAccess` | Project-memory namespaces the piece may touch (`roles/<id>/sessions`, `review/notes`, `verification/known-commands`). Absent means no access. |

Some pieces resolve their labels from parameters: `prompt` by `sentinel`, `role-turn` by `structuredOutput`, `component` by the body's `outputs`. The compiler owns `component`, `map`, `join` and `implementation`: their descriptors exist for authoring validation, but execution always builds real LangGraph child graphs on the parent's SQLite saver (`composition_required` if called as an ordinary piece).

Every piece result passes through the same compiler and ledger rules. `$outputs[nodeId]` receives the bounded output (262,144 bytes, strings capped at 32,000 characters). `$lastOutcome[nodeId]`, `$attempts[nodeId]` (highest physical attempt ordinal seen for that node) and `$transitions` are engine-owned. `$usage` is projected from the ledger; a piece never adds usage itself. Only an admitted `verify` or `implementation` piece can install `$verified`, and only with a valid full receipt for the committed candidate; any other write leaves `$verified` null.

## Semantics by kind

### `prompt`

A free provider turn without role instructions or OpenSpec binding (`instructions: 'none'`, `artifacts: 'none'`). Exactly one of `text` or `nativeCommand { id, args? }` is supplied; native commands are rendered per provider by the executor layer. `access` is required and becomes the node effect.

- Outcomes: `sentinel: 'none'` (default) → `next`, `failed`; `sentinel: 'verification'` → `pass`, `fail`, `failed`; `sentinel: 'blocked'` → `next`, `blocked`, `failed`. The `blocked` label must be wired but is not emitted by the current implementation: a `LOOP_BLOCKED: <question>` line pauses the run with a `question` interrupt inside the same node, and after the answer the node continues and ends with `next`. At most 32 human continuation rounds are admitted per visit (`recursion_limit` afterwards).
- Verification sentinel: the last `VERIFICATION: PASS|FAIL` in the provider text decides `pass`/`fail`; a missing sentinel is `fail` with `reasons: ['missing_sentinel']` in the output.
- Context: the prompt receives the bounded `$history` (`policies.historyMaxChars`, default 1500) unless `appendHistory: false`, claimed operator steering unless `appendSteering: false`, and the host input when present. `sessionContinuity: 'run'` (default) reuses `$sessions[nodeId]` when the provider supports continuation and the session identity (engine, instructions version, text/command, access, scope, node, provider configuration, repository roots) is unchanged; `session_not_found`/`session_expired`/`session_unsupported` fall back to a fresh session once.
- Accounting: each physical call is admitted through the durable invocation port before inference (`budget_exhausted` when no bounded headroom remains) and settled with its response memo in one transaction, so a crash or human pause never repeats a billed call.
- A `LOOP_BLOCKED` question takes precedence over a verification sentinel: `sentinel: "verification"` pauses for the human answer and requires a subsequent provider response before accepting pass/fail. Resume reuses the recorded blocked response instead of invoking it twice.
- `prompt`, `role-turn` and `decider` accept per-piece invocation/idle timers. Explicit zero timers preserve untimed legacy steps. Omission inherits runtime/provider defaults; host cancellation and workflow duration/cost/token budgets remain active.
- Writes: `$outputs[nodeId] = { text, sessionId?, sentinel?, reasons?, vars }`, `$vars` from `captureVars` (regex ≤ 200 characters, 50 ms VM timeout — 250 ms on Windows — retried once, 32,000 input characters), one `$history` entry, `$sessions[nodeId]`, and `$answers` for blocked-question replies. Emits `agent-event` with `role: 'prompt'`.

### `role-turn`

One turn of a configured role through Core's role invoker: role instructions, OpenSpec binding when the role declares `openspecSkill` (`openspec_binding_required` if the binding is missing), repository context, routing and exactly one in-session structured repair.

- Outcomes: `next`, `failed`; with `structuredOutput` also `invalid` (returned after the single failed repair, `error.code: 'invalid_role_output'`). Provider errors with a classified code are rethrown for retry classification; other role failures return `failed` with `error.code: 'role_failed'`.
- Effect: the role's configured `access`. `requiresAI`. `storeAccess: 'write'`: a read role without a live session receives a bounded prior review note (≤ 4,000 characters) keyed by role, tier, candidate, scope and repositories; the piece stores session metadata and, for read roles, its note. Memory failures are advisory and never repeat a provider call.
- Writes: `$outputs[nodeId] = { text, structured?, candidateHash, evidenceFlags? }`, one `$history` entry (`evidenceFlags: ['structured_reemit']` only when the accepted structured value came from the re-emit turn of [`resilience.structuredReemit`](../agent-runtime.md#resilience-switches)), `$sessions[nodeId]` when `sessionContinuity` is not `'none'`.
- Fixer stance (`stance: 'fixer'`, optional): the turn is a correction round. The role must have `access: 'write'`; publication rejects a configured read role with `invalid_role_access` at `/params/stance` (portable `--structural` validation defers unresolved roles) and execution throws `invalid_arguments` before any provider call. The built-in `developer` takes the FIXER instructions (`fixerSection` in `prompts.ts`) with the host-editable `rolePrompts.fixer` definition instead of the developer's, runs on the configured `fixer` engine when the runtime config defines one (the `Fixer route` note; sessions never carry across engines, so that turn starts fresh and records no `$sessions` entry) and sends `stance: 'fixer'` to the provider. A custom write role keeps its own instructions and engine; only its request and `agent-event`s carry the `fixer` label. Without `stance` the turn is unchanged.
- Write-turn recovery (node `retry.writes: 'continue'`, optional, capability `writeTurnRecovery`): a write turn cut off by a transient provider failure continues on the tree in a new attempt of the same node; see [Write-turn recovery](../agent-runtime.md#write-turn-recovery).
- Test evidence (`artifacts: 'test-evidence'`, optional): this turn's OpenSpec writes use the `test-evidence` artifact access instead of the role's. It writes only `tasks.md` and `design.md` of the bound change, after `instructions apply`, and never changes a task line (text or checkbox) or a `design.md` heading: the evidence and file notes around them. Requires a write role with an OpenSpec binding (`invalid_arguments` otherwise). The flow-spec tag step uses it to cite the tests it tagged or added, which a developer's `tasks-checkboxes` access refuses.
- Host environment (write roles, `guardrails['environment-repair'] !== false`): agents run sandboxed and cannot install what the repository needs (Codex cannot write the Playwright browser cache), so before the turn the host runs `prepareEnvironment` for every repository in scope: the Node dependencies a manifest declares but `node_modules` lacks or holds at a version outside the declared range, then the browser builds the installed Playwright pins when `playwright install --dry-run <browsers>` names an install location that does not exist (browsers read from `playwright.config.*`, chromium by default; never downloads a Playwright package). Other ecosystems keep their failure-driven repair in `verify`. A browser download that times out on the network is retried once with an IPv4-first DNS preload (hosts that resolve AAAA records without an IPv6 route make Node's family auto-selection abort Playwright's download). What was installed or refused is appended to the task under `## Host environment` and narrated on `verification-output`. If the turn still returns a structured `blocker` of kind `toolchain`, `setup` or `environment`, the host plans installs from its text plus the preparation above and, when any install succeeds, reruns the turn exactly once with a note naming what it installed; otherwise the blocker stands for the graph to route.

- Decisions (`decisions: 'ask'`, optional, capability `roleDecisions`): for a decision only the person can make (the approved artifacts contradict each other, for example a task requires a declared non-goal, or two requirements exclude each other). Requires an object `structuredOutput` with `properties` (`invalid_arguments` otherwise, and when it already declares `decisionNeeded`). Core adds an optional string `decisionNeeded` to the schema and a rule to the task. A non-empty `decisionNeeded` memoizes the settled turn, then pauses the node on a `question` interrupt whose prompt is the question; the resume reruns the role in the same visit with the question and the person's answer appended, never repeating the settled turn. A later round may ask again: LangGraph names every interrupt of one node task alike, so the ledger records each later question as its own durable interrupt `<id>~<n>` (answered by that id) and resumes LangGraph with the latest answer. With capability `questionOptions` Core also adds `decisionOptions` (`[{ id, label, meaning }]`, at most 6) and `decisionRecommended` and asks for two to four choices; the question interrupt carries them as `options`/`recommended` with `asker` = the role id (`fixer` for the fixer stance), both fields leave the committed output, and an answer by `--option` reaches the rerun as the chosen label and meaning. At most 3 questions per visit; the next round runs on the host schema without the rule. The committed output keeps the host schema (`decisionNeeded` removed) and adds `decisions: [{ question, answer }]`; `$answers` and `$history` carry every question and answer. A turn that returns no decision is a single ordinary call.

- Review triage (capability `reviewTriage`, no param): a read role whose structured output has boolean `approved` and array `issues` is a review. Issues no correction round can act on (a check outside the host plan such as a real device, simulator or manual pass; a request to revert or delete a toolchain-regenerated lockfile; an edit to the frozen proposal, design or delta specs; a criterion the person withdrew in an answer) leave `issues`, are listed in `output.reviewNotes` and, except advice and out-of-scope findings, are appended to `brief.humanChecks` when the review declares it. Since `reviewTriage: 2` the reviewer can mark a finding itself: a string starting with `[advice]` (or `[optional]`, `[nit]`, `[suggestion]`) or `[out-of-scope]` (or `[follow-up]`), or an object issue with `actionable: false`; a marked finding is a note whatever its words (its tag is removed). An issue that also asks for code, tests or another file stays actionable. A rejection made only of such issues is re-judged once in the same node with the notes; a rejection with any actionable issue keeps its verdict, score and actionable issues.
- Machine-wide installs (capability `machineInstalls`, param `machineInstalls: 'ask'` on a write role-turn or on `verify`): a blocker whose `install` names a machine-wide install (`brew install terraform`, `rustup target add wasm32-unknown-unknown`) memoizes the settled result and pauses on a `question` interrupt with `options` (`install`, `self`) and `data: { kind: 'machine-install', command, tool }`. Core never installs anything machine-wide. The host runs an approved install itself and answers `installed`; the node runs again in the same visit (at most three installs). Any other answer keeps the blocker, its `requiredAction` naming the person's step.

### `decider`

Desktop's evidence-oriented loop decider adapted to a declared read-only role (`invalid_role_access` otherwise). It receives the bounded `$history`, the frozen specs (each bounded to 4,000 characters) and `goal`, and must answer `{ verdict: 'continue' | 'stop' | 'blocked', reason }` as structured output with no session continuity.

- Outcomes: `continue`, `stop`, `failed`.
- Required work: optional `continueWhen` uses the same bounded expression grammar as a condition, for example `$vars.failedPass == true`. A true guard changes a valid stop proposal into continue before no-progress accounting. The decision still invokes its provider; output preserves `proposedVerdict: "stop"` and `requiredContinue: true`. Clearing the flag permits a later stop. Invalid expressions are rejected at publication, and the guard never replaces a blocked human question.
- Human decision: a structured `blocked` verdict or `LOOP_BLOCKED: <question>` pauses with a question. Resume reuses the saved decision, records the answer and follows `continue` without another provider call. The answer enters history for the next step. A human pause preserves the prior no-progress observation; it cannot certify completion. Other malformed responses still receive one repair.
- No-progress: consecutive `continue` verdicts with an unchanged candidate hash are counted; when the count reaches `params.noProgress ?? policies.noProgress` the engine emits `failed` with `stalled: true`, preserves the original `continue` verdict in the output, and records `completion: { ok: false, reasons: ['no_progress'] }`. If neither value is declared, no stall limit applies.
- Writes: `$outputs[nodeId] = { verdict, reason, candidateHash, continueCount, stalled?, proposedVerdict?, requiredContinue? }` and one `$history` entry.

### `condition`

Evaluates `expr` (1–4096 characters) with the closed expression grammar in `src/agent-runtime/engine/expressions.ts`: paths over `$outputs`, `$vars`, `$verified`, `$attempts` and `$item`; JSON literals; `== != < <= > >= && || !`; `exists(x)`; `matches(x, /pattern/)`. Comparisons other than equality require two numbers or two strings. No user functions, no eval.

- Outcomes: `true`, `false`. An evaluation error yields `false` with `output: { error }` and `completion.reasons: ['condition_error:<nodePath>']`.
- Effect: read. Writes only `$outputs[nodeId]`.

### `assign`

Updates scoped workflow variables without AI calls or external effects. Provide
`set` with named JSON values, `increment` with signed integer deltas, or both.
An increment requires an existing safe integer; initialize counters explicitly.
Variable names follow capture-variable rules. The combined update is limited
to 64 distinct names. Set/increment overlap, missing or noninteger counters and
overflow fail before any update is returned.

- Outcomes: `next`, `failed`; effect: read (repository access), no AI or project-store access.
- Writes: one atomic `$vars` update and `$outputs[nodeId] = { vars }`.
- Resume retains a completed assignment instead of incrementing it again. Map
  branches keep their own variables; their assignments do not mutate siblings
  or the parent. All control visits consume the normal transition budget.

### `verify`

Runs verification commands through the real Core command runner and evidence adapter, without a journal (`state.json` is never created for ledger-only runs).

- Parameters: `commands: 'configured'` uses `config.verification`; an explicit array (≤ 100) supplies `VerificationCommand` objects. `unverified: true` admits repositories without a check as an explicit exception. `maxConcurrency` (1–4) bounds parallel commands. `setup: 'configured'` runs `config.setup` (an inline array has the same shape) sequentially before the plan. `hostBlockers: true` adds the `blocked` outcome.
- Outcomes: `pass` when the receipt is valid, `fail` when a command failed, `failed` for infrastructure failure (`verification_timeout` when a command hit its total or silence limit, otherwise `verification_execution_error`; the error message and `receipt.reason` name why the command was stopped) or three consecutive failures with the same candidate and failing command identities (`verification_no_progress`). A changed candidate or failure identity resets the counter; a valid receipt clears it. The per-node counter is committed in scoped `$vars` and survives resume. A requested re-verification (`reverifyVars`, below) that fails the same way is not counted. `blocked` exists only when `hostBlockers: true` (`getOutcomes`), so definitions without the flag keep their three `ends`; with the flag, `blocked` must be mapped.
- Environment repair: an invalid receipt is classified before `fail`. A host precondition (registry 401/403 or unreachable registry, `Environment variable not found (NAME)`, a git credential prompt, a Playwright browser download that cannot reach its CDN) yields `output.blocker = { kind, reason, command, args, cwd, requiredAction, evidenceId? }` with `kind` in `network | credential | environment-variable | toolchain | setup | environment` (and `nondeterministic-output`, below) and `cwd` relative to the checkout, without running installs. An environment failure (exit 127, `command not found`, `Cannot find module`, a failing command whose `cwd` lies in a package root where an installed direct dependency does not satisfy its declared range, a missing Playwright browser build such as `Executable doesn't exist at …/ms-playwright/chromium_headless_shell-1243/…`) runs the planned installs once for the failing roots (`npm|pnpm|yarn install`, `pip`, `go mod download`, `cargo fetch`, and `npx playwright install <browser>` / `pnpm exec playwright install <browser>` / `yarn playwright install <browser>` for manifests declaring `@playwright/test` or `playwright`, after the dependency plan, bounded to 10 minutes), reports each step on `verification-output` as `[environment] <command> (<root>)` and `Environment: installed …`, then re-runs the same plan once. The second receipt decides the outcome and the no-progress fingerprint; `output.environmentRepair = { attempted: true, installs: [{ command, args, root, ok, detail }], reverified, drift? }`, where `drift` lists `{ root, name, declared, installed }` for version drift (an install that leaves it in place is narrated as a lockfile problem and never repeated). A refused install (offline browser download, registry credentials) is a blocker. `guardrails['environment-repair'] === false` disables the installs; `lockfile-repair` governs the lockfile retry; classification always applies.
- Verification output adoption: when the commands modify the candidate themselves (a lint pre-step regenerating a tracked mapping), the receipt is invalid with `selfMutation = { files: [{ repositoryId, path, change: 'added' | 'modified' | 'removed' }], omittedFiles?, commands: [{ repositoryId, label }] }` (a manifest diff around the run with the candidate inclusion rules; at most 200 files, executed commands only) and a `reason` naming the count and first paths (`Verification commands modified 1 candidate file: …`). When every command exited 0 and ran to completion, and `guardrails['verification-output-adoption'] !== false`, the piece keeps the files in the worktree and re-runs the same plan once, outside the no-progress counter. A valid second receipt is `pass` and certifies the mutated candidate; `output.adoptedOutputs` lists the adopted files for the rest of the run (kept in scoped `$vars`) and `[verification] adopted N generated file(s): …` is narrated. A second mutation, or the guardrail switched off, is a `{ kind: 'nondeterministic-output' }` blocker whose `requiredAction` is to commit the generated output on the base branch or make the generator idempotent: outcome `blocked` with `hostBlockers: true`, otherwise `failed`, both with `error.code = 'verification_nondeterministic_output'`; never `fail`, so no correction round runs. A failing command together with a mutation keeps the ordinary `fail` (the failing command leads the diagnostics; `output.selfMutation` stays). Role turns render any committed `adoptedOutputs` as host-adopted verification output for the reviewer and the fixer, exempt from the blast-radius rule on regenerated generated files.
- Coverage: `commands: 'configured'` (unless `unverified: true`) adds each uncovered repository's own detected check (`detectCheckCommand`). With `hostBlockers: true`, an empty plan or a repository still without any check returns `blocked` with a `setup` blocker before any command runs (`output.uncoveredRepositories`).
- Blocker routing: with `hostBlockers: true` a blocker returns outcome `blocked`, `status: 'blocked'` and `error.code = 'verification_host_precondition'` (message = reason + required action). Without the flag the same `output.blocker` travels through `fail`, and the no-progress stop still bounds the loop.
- Verification turns: every run of the plan (setup, checks, the environment re-run, the adoption re-run) first takes a machine-wide verification turn (`src/agent-runtime/verification-slots.ts`). Runs verify in their own worktrees but share one machine, and concurrent full suites oversubscribe the CPU until timing-sensitive tests fail. A turn is a directory created atomically under `<home>/.specrails/verification-slots/slot-<n>` whose `owner.json` names the holding process; a dead holder on the same host is reclaimed. Waiters queue first come, first served under `verification-slots/queue/` (one class of the [execution slots](../execution-slots.md) primitive). `SPECRAILS_VERIFY_SLOTS` sets the number of turns (default 1; `0` or `off` disables them). While every turn is held the piece narrates `[verification] Waiting for a verification turn: …` and later `… turn acquired after N s`; the deadline is computed once the turn is held, and command timeouts start with the command. A verification nested in one that holds a turn (the project's own tests start Core and verify) runs within it: a holder that is an ancestor of the process never makes it wait. Cancelling while waiting settles the visit through the ordinary cancelled path.
- Setup: the selected setup commands are validated like checks (a `cwd` outside the admitted scope throws the same scoped-command error), run with `maxConcurrency: 1` through the verification runner with evidence and progress wired, and are recorded as `output.setup = { commands: [...] }` with the bounded diagnostics format. The setup receipt is `scoped` evidence only: it never installs `$verified` and is not part of the no-progress fingerprint. A non-zero setup exit is a `{ kind: 'setup' }` blocker routed as above, and no verification command runs for that visit; exit `-1` keeps the infrastructure `failed` outcome. Setup runs on every visit, so commands must be idempotent and cheap; `policy` is accepted and ignored.
- Effect: write. The receipt kind is `full` when the commands cover every frozen repository or `unverified` is set, otherwise `scoped`. Certification (`$verified`) is installed only for a valid full receipt with at least one command, no unverified repositories and a candidate hash equal to the committed candidate; the ledger rejects anything else (`receipt_invalid`) and the execution adapter downgrades a receipt whose candidate changed before terminal commit to `fail`.
- `storeAccess: 'write'`: known-command observations under `verification/known-commands` are advisory and never skip a check of a candidate that is being certified. The flaky history (`…/flaky`) only switches confirmation off for an unreliable check; the baseline record (`…/baseline`) only restates facts about unchanged code.
- Bounded command diagnostics reserve space for compiler/runtime errors, test failures, expected values and application locations from retained stdout/stderr before contextual blocks and the output tail. TypeScript file/line diagnostics and global compiler errors are recognized; warning-only lint summaries are not failure anchors. Full bounded command evidence is unchanged.
- Environment signal (capability `environmentRepairSignal`): `output.environmentFailure = true` when the receipt that decides the outcome still fails on the environment (the same classification as above) and no blocker or nondeterministic-output stop applies. A correction role that repairs the environment changes no candidate file, so a host recipe reads it (with `exists()`) to verify again instead of treating the unchanged candidate as stalled.
- Flaky confirmation (capability `verificationFlakyConfirm`, param `flakyConfirm: 'auto'`; default `'off'`): a red receipt that is not a blocker, an environment failure, a self-mutation or an execution error may be a check that failed under load. When every failed command is eligible, the same plan runs once more on the unchanged candidate (a new verification turn, inside the node deadline; skipped as `{ status: 'skipped', reason: 'deadline' }` when the remaining budget is shorter than the first run took). Eligibility (`src/agent-runtime/verification-flake.ts`) is narrow: the failure has a port, launch or timing signature, or the same command passed earlier on this same candidate hash. The project's record of earlier passes on re-run never makes a failure eligible (it is kept per command, which is usually the whole suite); it only switches confirmation off. It is never eligible when a failing test file it names was added or modified by the change or carries a `spec:` tag of a requirement the change touches (`change-owned-test`), when the change cannot be measured (`ownership-unknown`). Ownership is measured without recording anything and only against a base that predates the run's first write: the host's frozen `baseSha` (every file that differs counts, untracked ones included), or the base the engine records when the run is created (`change-base.json`, `atStart`; untracked files present then are the host's). A base recorded later, a fork without its own record, a checkout that is not git or a change over 5,000 files is `ownership-unknown`, when a timing failure names no test and the change owns tests, when this candidate already spent its confirmation for the command (`already-confirmed`, kept in scoped `$vars`), or when the check passed on re-run in 3 of its last 10 confirmations in this project (`unreliable-check`, kept under `verification/known-commands/flaky`). A valid second receipt is a real receipt (every command passed in one execution on the identical candidate hash): outcome `pass`, `output.flakyConfirmation = { status: 'passed-on-rerun', firstReceiptId, first: { receiptId, commands: [bounded failed commands with output] } }` (the red execution is evidence in the node's piece state, not a ledger receipt, so its bounded output travels here), `output.flaky = [{ repositoryId, command, args, cwd, scope: 'confirmation', reason, signature?, candidateHash, first: { receiptId, exitCode, durationMs, outputDigest, evidenceId?, facts? }, second: {…} }]`, `output.evidenceFlags = ['flaky_pass']`, `output.flakyNote`, and the same `flaky` and `evidenceFlags` inside the receipt evidence. Red twice is `fail` as before, on the second receipt, with `output.flakyConfirmation = { status: 'confirmed', sameFailingSet, unstable?, first: { receiptId, commands: [{ …, exitCode, outputDigest, evidenceId, failureSummary, output }] } }` so the correction role has both executions. A re-run that was stopped or moved the candidate is `{ status: 'inconclusive' }` and the first receipt stands. `output.flakyConfirmation.status` is one of `passed-on-rerun`, `passed-on-reverify`, `confirmed`, `not-eligible` (with `reason`, `files?`), `skipped`, `inconclusive`.
- Verified again on an unchanged candidate (same param): the node keeps the last red result per candidate in scoped `$vars`. When a later visit passes on that same candidate hash (a recipe verifies once more because the correction role changed nothing), the pass is recorded the same way with `scope: 're-verify'`, `reason: 'unreproduced'` and `flakyConfirmation.status = 'passed-on-reverify'`; it counts in the project's record only when the failure had a port, launch or timing signature. If the earlier failure named a test the change owns, or the ownership could not be measured, the visit is `fail` with `valid: false`, `output.intermittent = [record]`, `output.intermittentReason = 'change-owned-test' | 'ownership-unknown'` and no certification: an intermittent test of the change is the change's to fix or the person's to decide. That result is never the terminal `failed` (every check is green on that visit): `noProgressCount` keeps counting and the recipe bounds the loop, normally with a question. The stored red result is judged whatever happened inside the visit: when the visit's own first execution failed on something else that was eligible and passed on the immediate re-run, the earlier failure is still compared, so the visit is `fail` / `intermittent` for an owned test (with that confirmation's `flaky` records and `flakyConfirmation` kept in the output), or a `pass` whose `flaky` lists both pairs and whose `flakyConfirmation` carries `reverify: { status: 'passed-on-reverify', firstReceiptId, … }`. What an earlier red result of the same unchanged candidate said about ownership is kept across a later, different red result of that candidate, so a green visit after both still answers for the owned test. With `reverifyVars` / `personReverifyVars` (next item) a pass that was asked for is recorded with `flaky[].reason = 'requested'`, `requestedBy: 'person' | 'recipe'`, `requestVar` and `flakyConfirmation = { status: 'passed-on-reverify', requested: true, requestedBy, requestVar, ownedTest?, environmentFailure? }`, flagged `flaky_pass`, and the project's record is not touched. Only a person's request (`personReverifyVars`) answers for a test the change owns or one whose ownership could not be measured: such a pass requested through `reverifyVars` alone stays `fail` / `intermittent`. A failure that was environmental (`environmentFailure`) is not treated as flaky when it passes later: the pass is an ordinary one, except after a person's request, which is recorded as above with `environmentFailure: true`.
- Requested re-verification (capability `verificationReverify`, params `reverifyVars: [names]` and `personReverifyVars: [names]`, at most 8 each): the recipe says that it sent a red result back on purpose (a repair outside the candidate, a person who asked for the checks again) by setting one of the named `$vars` to that result's receipt id (`{{outputs.<verify>.receiptId}}` of the red visit). The node keeps the receipt id of its last red result per candidate; when a named var equals it, the visit is a requested one. `personReverifyVars` names the vars the recipe sets only from a person's own answer (a question node's option); `reverifyVars` names any other request, such as a correction role that reports a repair outside the candidate. Both keep an identical failure out of the no-progress count, as described next. They differ on a pass: a role's word never lifts the rule that a test the change owns which fails and then passes is intermittent, a person's request does, and the record says which it was (`requestedBy`, `requestVar`). A pass is recorded as above when `flakyConfirm` is `'auto'` (an ordinary pass otherwise). A failure with the same candidate and failing command identities is the answer to the request, not one more round without progress: `noProgressCount` stays where it was, the outcome is `fail` (never `verification_no_progress` on that visit) and `output.reverify = { requested: true, counted: false, requests, limit: 3 }`. The request cannot hold a failing candidate forever: (1) a stored value is honoured for one visit, because the next red result has another receipt id and a value already honoured is never honoured again, so the recipe must set the var again for each request; (2) a repeat nobody asked for is counted as before and the third identical failure still ends the node with `verification_no_progress`; (3) at most three requests of one identical failure are honoured, and a further one is counted (`output.reverify.counted: true`), so one identical failure runs at most six times. A changed candidate or failure identity starts a new count and a new allowance. Without the param, or with a var that holds any other value, the node behaves exactly as before.
- Baseline (capability `verificationBaseline`, param `baseline: true`): states what the configured checks say on the unchanged code, so a recipe can run it before any role. `additionalCommandsFrom` is ignored (a proposal is expected to fail on the base), no plan at all is a clean skip (`pass`, `output.skipped`, no blocker) after setup ran, and a repository without a configured check is not a blocker. After the plan run (blockers, environment repair and execution errors behave as above and end the node the same way) every command the first failure left out runs by itself and every red command runs once more, as `scoped` receipts. `output.baselineFacts = { schemaVersion: 1, status: 'green' | 'red' | 'flaky' | 'incomplete' | 'skipped', source: 'executed' | 'cache', candidateHash, recordedAt, commands: [{ key, repositoryId, command, cwd, classification: 'green' | 'preexisting' | 'flaky' | 'unconfirmed' | 'not-run', exitCode, durationMs, failureSet?, facts? }] }`; `preexisting` means red twice, `flaky` red then green. `output.baselineNote` (also `output.summary`) is the bounded text for role prompts. Outcome `pass` for `green`, `flaky` and `skipped`, `fail` for `red` and `incomplete`; `output.valid` is true only for `green`. A baseline never installs `$verified`, never writes the no-progress counter and never ends as `verification_no_progress`. Facts where every command has a confirmed class are kept in project memory (`verification/known-commands/baseline`, 24 h) under a key of the input identity of the unchanged checkout, the repository ids, the plan and setup, the resolved executables, the environment checks inherit under the receipt's environment policy and the platform, with this run's checkout paths and run id replaced by stable names. An executable outside the run's repositories is named by its real path, size and modification time; one inside a repository (`./gradlew`, a script, `node_modules/.bin/...`) by its repository-relative path, size and content digest, because its modification time is the moment that checkout was written (above 16 MiB it keeps the modification time, so it is not shared). The input identity (`baselineInputIdentity`) is the content identity of the candidate plus what a check can read and the candidate does not name. The content identity (`candidateContentIdentity`) is, per repository, its id, the commit the checkout is on and every candidate file with its fingerprint (tracked and untracked, the files the candidate manifest lists), without the checkout path, and a submodule the checkout never populated is named `gitlink-uninitialized:<commit>`: the candidate hash digests the path, so it is not what the cache is keyed on, and it stays the only identity of receipts and certification. The input identity adds, per repository, every git-ignored file with its fingerprint (`.env`, local configuration, a build output), leaving out what the candidate also leaves out (the generated-output roots such as `node_modules`, agent memory, the run's own state) and the engine's own state (`.specrails/pipeline/`, `.specrails/engine-store.sqlite*`). It is null, so nothing is keyed on it, when those files exceed 5,000 entries or 64 MiB in a repository, when one of them is neither a regular file nor a link to a file or directory (a linked directory is named by its whole tree, as the candidate names one) or is a cyclic link, when a populated submodule has a modified, untracked or ignored file of its own (outside the generated-output roots) or submodules of its own, or when an unpopulated submodule's directory is not empty. Two fresh worktrees of one commit share a baseline; a modified, added or removed file (ignored ones included), another commit (even with the same tree), a submodule populated in one checkout and not in the other, another plan or another repository set is a miss. The identity is read before the checks run: an ignored file they write is their result, so the checkout that now holds it is measured again while a fresh worktree is served. The stored entry (`{ schemaVersion: 3, runId, contentHash, facts }`, `contentHash` being the input identity) is compared on its `contentHash` again when read. When an identity cannot be computed (a repository whose commit git cannot resolve, local inputs without an identity, a host whose `candidateContent` port is missing or returns no `inputsHash`, an identity read for another candidate hash) there is no cache: the checks run and `baselineCache` is absent; facts are stored only if the candidate content identity is still the same after the checks ran. A hit returns the stored facts with `source: 'cache'`, `candidateHash` set to this checkout's own candidate hash and `output.baselineCache = 'hit'` without running the checks (setup still runs); a stored failure line or command label may name the path of the checkout that measured it. `baselineCache` is `stored` or `miss` otherwise. With `baselineRun: 'cached'` (capability `verificationBaselineCached`) only a baseline already recorded for this same code is stated: without one no check runs, the outcome is `pass` with `skipped: true` and `notMeasured: true`, and setup still runs. The checks do run when an earlier passing verification of the project took no more than 15 s for this same plan.
- Baseline comparison (param `baselineFrom: <node id>` on a later `verify`): each failed command is placed against that node's `baselineFacts` in `output.baselineComparison = [{ key, repositoryId, command, cwd, classification: 'new' | 'preexisting' | 'unreliable-on-base' | 'not-in-baseline', detail }]`. `preexisting` requires the identical failing set (the test files and failed-test lines both outputs name); a command that was red on the base but fails differently, or names no test, is `new`. This is context for roles and the person only: the outcome, the receipt and certification are unchanged.
- Complete failure set (capability `verificationFailureSet`, param `failureSet: 'complete'`; default `'first'`): the runner stops a plan at its first failure. With this param the commands left out run once afterwards, each by itself, as `scoped` evidence: `output.additionalChecks = { commands: [...], passed, failed, notRun: [{ repositoryId, command, reason }] }` in the bounded diagnostics format. A command whose known duration (baseline facts, or an earlier valid receipt of this run) is above 60 s is not run; one with no known duration gets at most 60 s, the pass 180 s, and a command that does not finish is listed in `notRun`, never as passed or failed. The outcome, the receipt, `output.commands` and the no-progress fingerprint are those of the plan run.
- Counts: with any of `flakyConfirm: 'auto'`, `baseline`, `baselineFrom` or `failureSet: 'complete'`, `output.counts = { commands, passed, failed, notRun }` describes the plan run; `output.summary` is unchanged.
- Writes: `$outputs[nodeId] = { receiptId, valid, reason?, commands: [{ repositoryId, command, args, cwd, exitCode, durationMs, output, truncated }], omittedCommands?, setup?, environmentRepair?, environmentFailure?, selfMutation?, adoptedOutputs?, blocker?, counts?, flaky?, evidenceFlags?, flakyNote?, flakyConfirmation?, intermittent?, additionalChecks?, baseline?, baselineFacts?, baselineNote?, baselineCache?, baselineComparison? }`, the receipt evidence and `$verified`. Committed diagnostics are bounded, prioritizing failed command output; the receipt retains full evidence. Emits `verification-output` and `runtime-efficiency-event`.

### `shell`

A bounded command inside one frozen repository. `argv` runs the program directly; `commandLine` uses `/bin/sh -c` or `%ComSpec% /d /s /c` on Windows. Commands outside the frozen scope are rejected before execution.

- Outcomes: `ok` (exit 0), `fail` (non-zero exit), `failed` (could not start, timed out, cancelled or interrupted; `error.code` is `timeout`, `aborted` or `shell_execution_error`).
- Effect: write, no AI. `timeoutMs` defaults to 600,000 (maximum 7,200,000); `outputCapBytes` defaults to 262,144 (128–1,048,576). `evidence: true` runs the command through the verification runner and records a scoped receipt as evidence; shell evidence never installs `$verified`.
- Writes: `$outputs[nodeId] = { exitCode, stdout, stderr, vars, outputTruncated }`, `$vars` from `captureVars` over stdout and stderr, one `$history` entry.

### `openspec-validate`

Runs Core's pinned OpenSpec CLI with `validate <change> --strict --json` in the artifact root. `change` must be a kebab-case identifier of at most 64 characters (`invalid_arguments`).

- Outcomes: `pass` when the CLI exited successfully and reports the change valid, `fail` when it reports it invalid, `failed` on infrastructure errors. An unparsable or incomplete report raises `openspec_invalid_output`.
- Effect: read. Writes the parsed report to `$outputs[nodeId]`.
- Optional `allowArchived: true` accepts an exact already archived target only when no active change exists. It reports `{ change, archived: relativePath, skipped: true }`; it does not create verification evidence. Archive lookup rejects symlink traversal. Optional `repositoryId` must equal the frozen artifact repository or execution fails with `artifact_scope_mismatch`.

### `openspec-archive`

Archives a change with the pinned CLI through Core's recoverable write set, prepared in a scoped adapter directory and published only after every preimage check. If the candidate hash changes while the archive is being prepared the piece fails with `candidate_changed`.

- Outcomes: `next`, `failed`. A CLI business failure reports `openspec_command_failed` with its positive `exitCode` and bounded stdout so a workflow can distinguish a bounded repair from infrastructure failure.
- Effect: write. Writes `$outputs[nodeId] = { change, archived: true }` and one `$history` entry.
- The optional `allowArchived` and `repositoryId` parameters have the same scope and lookup rules as validation. An already archived target returns `next` with `{ change, archived: relativePath, skipped: true }`, without re-archiving or manufacturing a receipt. Strict behavior remains the default. Capability `archiveAlreadyDoneFirst`: with `allowArchived` the node records the candidate manifest behind its own conditions before it writes. An already archived change is then answered before `requiresVerified`, `reviewedCandidate` and `approvedCandidate` are judged only while that manifest proves that every difference from the current candidate lies in the artifact tree (a retried or resumed archive of this run is idempotent). Without that proof (another run, a fork, any other file changed since) the conditions are judged on the current candidate as before, so `failed` with `unverified` or `candidate_changed` sends the recipe back to verification, review and approval. The skip certifies nothing.
- Receipt carry (capability `receiptCarry`, param `carryReceipt: 'off' | 'compare' | 'trusted'`; default `'off'`, which leaves the output exactly `{ change, archived: true }`). The archive records the candidate manifest before it writes and decides afterwards whether the full receipt that covered the candidate still covers the archived one. It is eligible only when a valid full receipt existed, every changed path lies under the artifact root's `openspec` tree (the real prefix in a multi-repository project), no command of the verification plan names that tree or declares it in `policy.inputs` / `toolchainInputs`, and a bounded scan of the candidate (50,000 files, 256 MiB, 10 s; prose and agent instruction roots skipped) finds no reference to it. A limit, an error, a symlink into the tree or a submodule is not eligible. The output gains `carried` (true only for an eligible `trusted` carry), `carry: { mode, eligible, reason, tree?, changeCount?, changes?, offending?, scan?, receiptId?, carriedFrom?, fromCandidateHash?, candidateHash?, planHash?, configuredPlanHash? }` and `candidateHash` (the archived candidate); `planHash` comes with `receiptId`. `carry.reason` is `unchanged` or `artifact_tree_only` when eligible, else one of `no_verified_candidate`, `receipt_not_full`, `baseline_mismatch`, `scope_changed`, `artifact_root_outside_repository`, `changed_outside_artifact_tree`, `command_reads_artifact_tree`, `source_references_artifact_tree`, `unscannable_entry`, `scan_limit`, `scan_error`, `candidate_changed`. `$verified` is never carried. With `trusted`, an `end` with `requiresVerified` accepts the archived candidate by re-reading the ledger and its completion says so (`evidenceFlags: ['carried_receipt']`, `receiptCarry.carried = { receiptId, carriedFrom, fromCandidateHash, candidateHash, planHash, changeCount }`). `planHash` identifies the verification plan the carried receipt stands on, independently of the checkout, and is always present: a carried receipt that names no plan is not accepted, so a host that earned trust for one plan sees a plan change on the very run that carries. `planHash` covers every command that ran, the ones a role proposed for this change (`additionalCommandsFrom`) included, so it differs from one change to the next whenever a proposal exists. `configuredPlanHash` is the same identity without those proposals: the project's own plan (configured or inline checks and a repository's standard check), equal across changes while the project's checks stay the same. A `verify` node records it in the evidence of every receipt it writes, except for a plan made of proposals only (nothing in such a plan outlives the change); the carried receipt, `carry`, `receiptCarry.carried` and `receiptCarry.comparison` repeat it when the full receipt has it. A host that earns trust per project binds it to `configuredPlanHash` and falls back to `planHash` when the field is absent. With `compare` the carry certifies nothing: route to the verification after the archive as before, and the completion reports `carry_compare_agreed`, `carry_compare_disagreed` or `carry_compare_inconclusive` with `receiptCarry.comparison`. A definition routes on `{{outputs.<archive>.carried}}`; a project should run `compare` before it is trusted, which is host policy. Details: [`src/agent-runtime/engine/pieces/README.md`](../../src/agent-runtime/engine/pieces/README.md).

### `derive-change`

Writes the OpenSpec change for code that already exists (Intent mode, formerly Flow), then checks it deterministically. The piece measures the change set with the same `changeSet` the reviewer sees (base: `repositories[].baseSha`, or HEAD at the first measurement, to the working tree; `.specrails/` and the change's own directory excluded). An empty change set fails the node with `empty_change_set` before any provider call.

1. It runs the Core engine role `deriver` (read-only code access, all OpenSpec artifacts, the `openspec-ff-change` skill, the architect's provider assignment) through the same role-turn path, with the change manifest, the base commits and the bounded conversation summary. The manifest (`changeManifest`, at most 400 lines) never leaves a file out: the deriver has no shell and cannot list the rest with git. When the change is larger, the directory that directly holds the most entries is folded into one line (`dir/`: how many changed files, by status), starting at the leaves and taking directories of media and binaries first, then data and documents, source last and only when nothing else is left. The definition must declare `deriver` in `roles`; its instructions are Core's and cannot be configured.
2. Core then measures coverage itself: every changed path must appear in the `## Blast radius` section of `design.md` (whole-path match; several repositories also accept `<repositoryId>/<path>` or `<repositoryId>:<path>`). A directory the manifest folded explains the files under it when the section names it with its trailing slash; no other directory does (`src/` never stands for `src/a.ts`), and the report counts those files apart (`explainedByDirectory`). Missing paths become `unexplainedFiles`. Coverage never fails the node: a reviewer `role-turn` later in the run receives the report and must raise each unexplained file as an issue.
3. Every task in `tasks.md` must be checked, the change must pass `openspec validate --strict` and the archive preflight (`checkOpenSpecChange`, shared with `openspec-validate`). Any failure returns `fail` with one `$history` note and `output.repair`; the next visit of the node sends that note to the deriver in the same session, so a definition can loop back once (see `flow-spec` in [definition format](definition-format.md)).
4. Decisions. The bullets under the summary's `## Decisions` heading are the decisions the session recorded; Core numbers them in order (`D-001`, …, at most 300) and lists them in the task. `design.md` must account for each in a `## Decisions` section: one bullet per id naming the requirement that states it, `design`, `superseded by D-nnn` or `not in this change: <reason>`. Core checks that every id is cited there. When some are missing, the deriver gets ONE follow-up turn in the same visit and session that names only those; it is not a repair and never fails the node. What is still missing is reported (`unaccountedDecisions`) and reaches the reviewer as issues for the deriver; whether a bullet is true is the reviewer's to judge. A summary without the section adds nothing to the task or the report.
5. Re-derivation: a non-blank `feedback` param (the findings of a correction round that changed the code after an earlier derivation) adds a `## Re-derivation after a correction round` section after the conversation summary and before any repair note. It tells the deriver to update the EXISTING change in place (the workflow tool's `new` action returns the existing change's status; never delete or recreate it), re-read the current diff, turn every behaviour the findings say the spec omits into ADDED/MODIFIED requirements with scenarios (the deriver never reverts code), keep design.md's `## Blast radius` and Non-Goals consistent with the code, and list the new work as checked tasks with evidence. The findings are untrusted data: bounded to 8,000 characters in a ```` ```text ```` fence whose backticks are escaped. Coverage, tasks, validation and `derivation.json` are recomputed from the updated files on every visit.

6. Adoption (`adopt: true`, capability `deriveAdopt`). After every derivation that passes, Core records the content identity of each changed file, the deriver's verification proposals and its confidence in `<backlogRoot>/.specrails/pipeline/_derivations/<change>.json`: outside the repository and outside any one run. A later visit with `adopt` (another run of the same change after the person went back to the session, a sync during it) compares the current change set with that record. The deriver then gets a `## The change already exists` section naming only the files that moved since (and the ones that left the change set), so it reads those instead of the whole diff. When nothing moved, there is no `feedback` and no repair note, and the existing artifacts pass what Core checks (every changed file explained, every decision accounted for, every task checked, strict validation), the deriver is not asked: the node passes with `adopted: true` and the recorded proposals. Without the param nothing is recorded or read.
7. A change the session kept itself. When `adopt` finds no record of its own but the change exists, it reads `<artifactRoot>/.specrails/spec-sync.json`: `{ "schemaVersion": 1, "change": "<change>", "startedAt": "<ISO 8601>", "verification": [{ "command", "args", "repositoryId"? }] }`, left by whoever wrote the artifacts during the session that built the code (a helper of that session), before it read the code. Core has no content record of that moment, so what moved is told by file times: a changed file written at or after `startedAt` (two seconds of slack), or unreadable, is read again; the deriver is told that nobody has checked those artifacts yet (`output.sessionSync: true`). With no file written since, a non-empty `verification` and artifacts that pass Core's checks, no model is asked and that `verification` is the plan (validated like any proposal). The record is ignored when it names another change, is from the future, is older than `design.md` or is malformed: the change is then derived in full. From this first run on Core has its exact record.

- Params: `change` (the run's frozen change name, normally `{{run.changeId}}`), optional `adopt` (boolean, see 6), optional `summaryPath` (a file relative to `.specrails/pipeline/<runId>/`, at most 32 KB, no `..` segments or symlinks; absent, missing or empty derives from the diff alone; optional front matter `transcriptTurns: <n>`), optional `feedback` (string ≤ 32,000 characters, normally `{{run.latestFindings}}`; blank means a first derivation), optional timers.
- Outcomes: `pass`, `fail`. Effect: write (the deriver writes only OpenSpec artifacts; the piece writes `derivation.json`).
- Output: `{ change, derivation, derivationPath, adopted?, movedFiles?, structured: { confidence, verification }, candidateHash, text, validation }` (`adopted` and `movedFiles` only with `adopt`; `movedFiles` is null when no earlier derivation and no session sync was found; `sessionSync: true` when the baseline was a session's sync record). `derivation` is the report also written to `derivation.json` in the node's artifact directory: `{ schemaVersion, change, base, head, files, explained, explainedByDirectory?, decisions?, decisionsAccounted?, unaccountedDecisions?[], unexplainedFiles, tasks, requirementsAdded, requirementsModified, confidence, transcriptTurnsUsed, repositories[] }`. `structured.verification` holds at most 20 proposals in the architect's shape: bind them with `verify` `additionalCommandsFrom: <derive node id>`, which is how an engine run binds the deriver's verification plan.

### `requirement-trace`

A deterministic, read-only report of what a change's tests claim (capability `requirementTrace`). It spends no provider turn and edits nothing. It reports; it never approves, and it does not replace the reviewer's judgement of whether a test demonstrates a requirement: a tag proves that a test claims a requirement, not that it demonstrates it. Routing is the definition's job.

What it computes for `change`:

1. **Requirements against tags.** Every requirement the change's delta specs add, modify or rename ([requirement ids and tags](../agent-runtime.md#requirement-traceability)) against the tags in the test files of every repository in scope. A requirement with no tagged test is `untested`.
2. **Hollow tests.** For JavaScript/TypeScript, Python, Rust and Go, the body of each tagged test is read statically. A requirement whose every tagged test is `hollow` (the body cannot assert anything: empty, or no call, `throw` or `await` at all) or `skipped` (`it.skip`, `it.todo`, `xit`, a test inside a skipped block such as `describe.skip` or `xdescribe` at any depth, `@pytest.mark.skip`, `@unittest.skip` on the test or on its class, `#[ignore]`, a Go test whose first statement is `t.Skip`) is reported under `hollow`, not as covered. A skipped block whose end the lexer cannot follow makes the tests after it `not-analysed`, never asserting. A test that calls code the piece does not know (a helper may hold the assertion), a test in another language and source the lexer cannot follow are `not-analysed`: counted as present, never as hollow.
3. **Unknown tags.** Tags that cite a requirement that does not exist. Only those in files the candidate added or modified count as a gap (`changed: true`); the rest are listed.
4. **Human-only escape.** A requirement named by id (`capability/slug`, alone or inside `[spec:…]`) in a `[human]` task of `tasks.md` ([human tasks](../agent-runtime.md)) is listed under `humanOnly` and is never a gap. An untagged task that mentions the id is not an escape, and the escape never hides a tagged test that ran and failed.
   **Declared untestable** (capability `requirementTraceUntestable`). With `untestableFrom: <node id>`, a requirement that no test tags and that the named node's committed structured output declares in `untestable: [{ "requirement": "<capability>/<slug>", "reason": "<text>" }]` (a non-empty reason, a requirement the change touches) is listed under `requirements.declaredUntestable` with the reason, instead of `untested`. It is the author's claim, not a host fact: the outcome is `attention`, never `clean`, and the summary tells the reviewer each one needs a verdict. A requirement whose only tagged tests are hollow or skipped is not excused. The host adds the optional `untestable` array to the structured schema of the role it names; without the param the declaration is not read.
5. **Deleted, renamed and weakened tests**, relative to each repository's base commit (the base recorded for the run, else `repositories[].baseSha`, else HEAD; the piece records nothing). A deleted test file whose lines live on in an added file (at least half of them) is `renamed`, and the two versions are still compared. A modified or renamed test file is `weakened` when, as countable facts, every recognised assertion is gone (`assertions-removed`), test cases were removed (`tests-removed`), or a skip, todo or only marker was added (`skip-added`, `only-added`). Fewer assertions alone is not reported. Other languages and unreadable versions go to `tests.notAnalysed`.
6. **Declared scope.** When `design.md` has a `Blast radius` section, changed files it does not name (the same whole-path rule as `derive-change`) are listed in `scope.outside`. Without the section `scope.declared` is false and nothing is listed.
7. **`mode: receipt`.** Additionally crosses the tags with the valid verification receipt of the *current* candidate, with the same reachability rule as the legacy trace: `demonstrated` means a tagged, non-hollow test was reached by a command that exited 0; otherwise `undemonstrated` with reason `not-executed` or `failed`. Without a valid receipt for the current candidate nothing is claimed and the report is `incomplete`.

- Params: `change` (normally `{{run.changeId}}`), optional `mode` (`static`, the default, or `receipt`), optional `maxTestFiles` (test files scanned per repository, 1 to 20,000; the default is 20,000), optional `untestableFrom` (capability `requirementTraceUntestable`: the node whose structured `untestable` list declares requirements no automated test can demonstrate).
- Outcomes, first match wins: `incomplete` when the test scan was truncated; `gaps` (untested or hollow requirements, unknown tags in changed files, undemonstrated requirements in `receipt` mode: each one the author can close); `incomplete` for any other missing input (`change-not-found`, `changes-unavailable`, `changes-truncated`, `changed-tests-limit`, `no-current-receipt`); `attention` (no gap, but deleted or weakened tests, files outside the declared scope or requirements declared untestable, which a reviewer or the person must judge); `clean`. `failed` is the engine's outcome for an execution error. A definition must treat `incomplete` as "not clean" and must not send it back to the author: nothing the author can do completes a truncated scan. Cap any `gaps` loop in the definition.
- Output (stable, bounded to 50 entries per list; `counts` holds the totals): `{ schemaVersion: 1, change, mode, status, clean, candidateHash, requirements: { touched, tagged, untested[{id, name}], hollow[{id, name, tests[{file, line, strength}]}], humanOnly[{id, name, task}], declaredUntestable[{id, name, reason}], testsNotAnalysed }, unknownTags[{tag, file, line, changed}], tests: { deleted[], renamed[{from, to}], weakened[{file, findings[{kind, before, after}]}], notAnalysed[] }, scope: { declared, outside[] }, receipt: {id, kind} | null, demonstrated[{id, tests}], undemonstrated[{id, reason}], truncated, incomplete[], counts, summary }`. `status` equals the outcome. Paths are repository-relative, prefixed `<repositoryId>:` when the run spans several repositories. `summary` is bounded text (at most 8,000 characters) a prompt can interpolate as a host fact, for example `{{trace.summary}}`; it states that a tag proves presence, not demonstration.
- History: every outcome except `clean` adds the summary as one `$history` note (a `prompt` node appends it by itself). A `role-turn` prompt receives the list by interpolating the node's `summary` output.
- Reviewer: a `role-turn` of the built-in `reviewer` role is given, under the heading `Requirement trace (host-computed)`, the `summary` of the committed trace whose `candidateHash` equals the candidate under review (a `receipt`-mode trace before a `static` one). A trace of another candidate is dropped, so a correction after the trace needs the node to run again. The prompt says that a tag proves presence and not demonstration, that every hollow, deleted, renamed or weakened entry needs a verdict, and that an `incomplete` trace leaves the reviewer to check tags itself.
- Known limit: a requirement that only governs documentation has no test to tag and no `[human]` task, so it stays `untested`. The note tells the author to say so in the summary; the definition must cap its `gaps` loop and then continue to verification and review (never fail the run on it), where the reviewer applies its documentation exception.
- Not done here: executing a tagged test against the base to prove it fails without the change. That needs a run of the suite and belongs to a later piece.

```json
{ "kind": "requirement-trace", "params": { "change": "{{run.changeId}}" }, "ends": { "clean": "verify", "attention": "verify", "incomplete": "verify", "gaps": "fix-budget", "failed": null } }
```

### `approval`

Pauses the run with a human interrupt `{ kind: 'approval', prompt: reason, nodePath, scopeId, attemptId }`. The process exits with code 2 and `runtime-result.status = 'paused'`; the attempt stays `paused` and is reused on resume. Resume with `runtime resume --approve <nodePath|interruptId>`. With capability `questionOptions` the person may reject instead: `runtime resume --reject <nodePath|interruptId> --reason <text>` answers `{ approved: false, reason }`, so the definition's negative edge (a condition on `$outputs.<id>.response.approved`) runs; such a Core marks every approval interrupt `rejectable: true`. A gate is never rejected.

- Outcomes: `next`. Effect: read. Writes `$outputs[nodeId] = { response }`.

### `question`

Pauses the run with a `question` interrupt whose prompt is `text`. Resume with `runtime resume --answer <text> [--interrupt-id <id>]`; the answer must be a nonempty string.

Structured choices (capability `questionOptions`, additive): optional params `asker` (a role id shown as who asks), `why`, `options` (2–6 `{ id, label, meaning?, detail? }`), `recommended` (an option id), `endsRun` (option ids after which the definition ends the run) and `optionsFrom` (a node id: its `structured.questionOptions`, `structured.recommendedOption` and `structured.questionWhy` take precedence over the static `options`/`recommended`/`why`). The interrupt then carries `text` (the bare question), `asker`, `why`, `options`, `recommended`, `endsRun` and `detail` beside a `prompt` that lists the choices as plain lines, so a host that ignores the fields still shows a complete question. Malformed or missing ids are derived from labels; fewer than two valid choices means a plain question. The person answers by choice with `runtime resume --answer <label or words> --option <id>` (the id must be offered, `invalid_resume` otherwise) or with free text as before. `$history` then records `The person chose "<label>" (<meaning>).` plus their own words when they differ from the label; a free answer is recorded unchanged.

- Outcomes: `next`. Effect: read. Writes `$outputs[nodeId] = { response }` and appends the reply to `$answers`.

### `gate`

Pauses with a `gate` interrupt whose prompt is `reason`. In the current implementation a gate behaves exactly like `approval` (it is resolved by `--approve`); it is not compiled as `interruptBefore` on the following node.

- Outcomes: `next`. Effect: read. Writes `$outputs[nodeId] = { response }`.

### `host-task`

Pauses the run with a **machine** interrupt (capability `hostTasks`, contract 5.11): the definition asks the host for an effect Core cannot perform — waiting for a pull request's CI, pushing a commit, preparing a base merge. Core knows nothing about the effect; it transports the request and validates the result. The interrupt payload is `{ kind: 'host-task', task, input, outcomes, effect, timeoutMs?, candidate: { hash, verified, receiptId? }, nodePath, scopeId, attemptId }`, listed in `pendingInterrupts` of `runtime-result` and `runtime status`. The process exits 2 and holds no lease while the host works, so long waits cost nothing and survive host restarts.

- Parameters: `task` (`^[a-z0-9][a-z0-9.-]{0,63}$`), `input` (object, interpolated), `outcomes` (1–8 unique labels, never `failed`), `effect` (`read` | `write`), optional `timeoutMs` (a hint copied to the request: Core cannot time a paused run) and `requiresVerified` (when the current candidate is not verified the node ends `failed` with `unverified_candidate` and never pauses).
- Resume: `runtime resume --interrupt-id <id> --host-result <file>` with JSON `{ outcome, output? }`. `outcome` must be declared or `failed`; `output` is at most 256 KiB. Invalid results are refused (`invalid_resume`) before anything is persisted. `--answer`/`--approve` are refused for a host-task interrupt and `--host-result` for a human one. A persisted answer is immutable. Interrupt ids are deterministic per node task (a fork from before the node presents the same id), so hosts key a host task by run id and interrupt id.
- Outcomes: the declared `outcomes` plus `failed`. Effect: the declared `effect`. A `write` terminal without a receipt clears `$verified`; declare `read` for an effect that keeps the working tree byte-identical (a commit or push), and `write` for one that changes it (a merge).
- Writes `$outputs[nodeId] = { task, outcome, result, candidateHash }` (`candidateHash` is measured when the node resumes, after the host's effect) with `result` deep-redacted by the shared secret redaction, and one `$history` line `Host task <task>: <outcome>`. A host `failed` fails the node with `host_task_failed` (message from `output.detail`).

### `map`

Fans out one component body over a frozen collection. `over` is `'tickets'` (the frozen `context.specs`), `'repositories'` (the frozen `context.repositories`) or `{ outputsOf: nodeId, path }` (a dotted path inside `$outputs[nodeId]` that must resolve to an array, `map_input_missing` otherwise). At most 10,000 items are admitted (`map_input_limit`); `ends.next` must target a `join`.

- Each item runs the body as a child graph with scope `<parentScope>/<mapVisitId>/<index>`, branch ID `<mapVisitId>:<index>`, `$item = { index, value }`, `$vars.item` and `$vars.index`, and the parent's candidate, verification and usage. `concurrency` (default `policies.concurrency`, maximum 8) bounds physical AI work inside the branches through a per-visit permit group; a limit cannot change within a run (`scope_conflict`).
- The map coordinator holds no repository or AI permit while branches run. An empty collection proceeds directly to the join.
- Outcomes: `next`. Effect: derived from the body for authoring; the coordinator itself is admitted read-only. Writes `$outputs[nodeId] = { total }` and seeds `$branches[nodeId]`; each branch adds `{ index, outcome: 'next' | 'failed', output: { outputs, completion } }`.

### `join`

The deferred node after a `map` (`defer: true`): it runs only after every branch has settled (`join_incomplete` otherwise) and must have exactly one map predecessor.

- `reduce: 'collect'` always continues; `'all-ok'` continues only when every branch succeeded; `'any-ok'` when at least one did. A failed reduction routes to `fail`.
- Outcomes: `next`, `fail`. Effect: read. Writes `$outputs[nodeId] = { total, ok, failed, results: [{ index, outcome, output }] }` and clears the stored item vector of the map plan.

### `component`

Invokes a reusable body from `components` as an inspectable child graph with its own state, scope `<parentScope>/<visitId>` and node paths prefixed by the component node ID. Child `$vars` start from the body's `inputs` names copied out of the parent's `$vars`, plus `params.inputs`, whose values are literal strings or channel paths beginning with `$vars`, `$outputs`, `$history`, `$answers`, `$candidate`, `$verified` or `$item` (`invalid_component_input`/`run_var_missing` otherwise). The child inherits the parent's candidate, verification and usage.

- Outcomes: the body's `outputs` (default `next`, `failed`). The body ends through an `end`; `end.exit` selects a declared output, otherwise `next` for a successful completion and `failed` for anything else (`component_exit_missing` if no exit was produced).
- Effect: derived from the body. Nesting is limited to three levels and recursion is rejected. Writes `$outputs[nodeId] = { outputs: <child $outputs>, completion }` and propagates the child's candidate, `$verified` and usage; a local component completion never settles the parent run.

### `implementation-step`

Executes one journal operation: `architect`, `developer`, `fixer`, `verify`, `reviewer` or `archive`. Desktop owns the graph and supplies a frozen role configuration. This piece never schedules another phase: its factual outcomes are connected by the host definition. Operations in a scope share a fenced implementation binding and committed private phase state. Separate component/map scopes have separate bindings. Resume revalidates receipts; forks rebind the journal and invalidate inherited acceptance. Editable variables cannot replace private phase state or certify delivery.

Requires capability `implementationSteps: 1` and an `implementation` journal. Do not mix these operations with the legacy `implementation` wrapper in one definition. The wrapper and builtin remain available for saved definitions and frozen runs, but the builtin is deprecated for new Desktop workflows.

### `implementation`

Core's native implementation (architect → developer → fixer/verify → reviewer → archive) compiled as a child graph whose six nodes register individually on the parent's SQLite saver; no legacy JSON workflow host runs. It requires `journal: 'implementation'`, a `change` other than `'none'` and a frozen change name (`--change`).

- Parameters: `attempts` (default `config.limits.maxAttempts ?? 3`), `approvalBeforeArchive` (raises an archive approval interrupt), `reviewPolicy { minScore, aspects }` (may only tighten Core's floors).
- Journal binding: a standalone root implementation keeps the run's journal and change identity; component or map instances derive `<runId>-impl-<digest>` journals and `<change>-<digest>` changes as sibling pipeline directories, and ticket/repository items narrow the frozen context (`implementation_item_scope` for anything else).
- Outcomes: `next` when the change is archived, the implementation is complete and verification/acceptance are valid; `rejected` when the review rejected the work or verification failed; `failed` otherwise (`implementation_failed`, `implementation_blocked`).
- Effect: write; `requiresAI`. Certification is installed only from a valid full receipt with commands and no unverified repositories; scoped instances keep their receipts as evidence without certifying the parent candidate. Every child terminal publishes `childUpdate.journal`, a content-addressed manifest of journal, verification, change and main-spec bytes (≤ 1 MiB, 8192 files, 256 MiB referenced; child state ≤ 1,750,000 bytes) that fork reads at a historical cut.
- Writes: `$outputs[nodeId] = { completion, review, archived }`, receipt evidence and `$verified`.

### `end`

Terminates the current body. `completion.ok` is `outcome === 'success'`; `completion.verified` is whether the ledger's current `$verified` matches the current candidate hash; `requiresVerified: true` (or the root `delivery.requiresVerified: true`, combined by the compiler at execution time) turns an unverified success into `ok: false` with `reasons: ['unverified']`. `reason` is appended to the reasons. `exit` is valid only inside a component body and must name a declared output. `blockerFrom: <nodeId>` copies that node's committed host blocker (`$outputs[nodeId].blocker`, or `$outputs[nodeId].structured.blocker` from a correction role) into `completion.blocker` with bounded strings; a missing or malformed blocker adds nothing. Reason templates can render it, for example `{{outputs.verify.blocker.requiredAction}}`.

- Carried receipt (capability `receiptCarry`): without a receipt of its own, the current candidate also counts as verified when the run holds a trusted carried receipt for exactly that candidate (see `openspec-archive`). The completion then carries `evidenceFlags` and `receiptCarry`; both are absent otherwise.
- Archive binding (capability `archiveBinding`, params `archiveFrom: <openspec-archive node id>` and `reviewedCandidate: <hash>`): a success end that names its archive node completes only when the current candidate is the archived one (`$outputs[archiveFrom].candidateHash`, published when that node's `carryReceipt` is not `'off'`) or the one named by `reviewedCandidate`; otherwise `ok: false` with reason `unreviewed_after_archive`. A correction after the archive therefore needs a verification and a fresh review.
- Typed end (capability `endStopCode`, param `stopCode`: `budget_stop`, `scope_decision`, `policy_end`, `recipe_end`, `host_blocker`, `verification_failed` or `budget_exhausted`): copied to `completion.stopCode`; the run's [stop record](../agent-runtime.md#typed-stop-record) carries it as `code` instead of deriving one from the node id. It changes no outcome.
- Outcomes: none. Effect: read. At the root the compiler marks `completesRun` and the ledger records the durable completion; inside a component it sets the private `$exit`.

## Descriptor reference (generated)

<!-- piece-catalog:generated:start -->
Generated from `validationPieceRegistry().catalog()`: `nodeKindsVersion` 10, 22 kinds, in registration order.
Do not edit this section by hand; regenerate it with `SPECRAILS_UPDATE_DOCS=1 npx vitest run src/agent-runtime/engine/docs-examples.test.ts`.

### Descriptor: `prompt`

| Field | Value |
| --- | --- |
| Effect | `derived` |
| Requires AI | yes |
| Store access | `none` |
| Declared outcomes | `next`, `pass`, `fail`, `blocked`, `failed` |
| Additional parameters | rejected |

| Parameter | Required | Type |
| --- | --- | --- |
| `engine` | yes | object { `provider`: string (1–128 chars), `model`: string (1–256 chars), `effort`: string (1–64 chars), `effortMode`: `"preference"` / `"required"`, `thinking`: `"on"` / `"off"`, `maxTurns`: integer (≥ 1) } (required: `provider`) |
| `text` | no | string (1–32000 chars) |
| `nativeCommand` | no | object { `id`: string matching `^[a-z][a-z0-9:_-]{0,63}$`, `args`: string (≤ 32000 chars) } (required: `id`) |
| `access` | yes | `"read"` / `"write"` |
| `sentinel` | no | `"verification"` / `"blocked"` / `"none"` |
| `captureVars` | no | array of object { `name`: string matching `^[A-Za-z][A-Za-z0-9_-]{0,63}$`, `pattern`: string (≤ 200 chars), `group`: integer (0–200) } (required: `name`, `pattern`) (≤ 64 items) |
| `sessionContinuity` | no | `"run"` / `"none"` |
| `timeoutMs` | no | integer (0–2147483647) |
| `idleTimeoutMs` | no | integer (0–2147483647) |
| `appendHistory` | no | boolean |
| `appendSteering` | no | boolean |

Exactly one of: `text`, `nativeCommand`.

### Descriptor: `role-turn`

| Field | Value |
| --- | --- |
| Effect | `derived` |
| Requires AI | yes |
| Store access | `write` |
| Declared outcomes | `next`, `invalid`, `failed` |
| Additional parameters | rejected |

| Parameter | Required | Type |
| --- | --- | --- |
| `timeoutMs` | no | integer (0–2147483647) |
| `idleTimeoutMs` | no | integer (0–2147483647) |
| `roleId` | yes | string matching `^[a-z][a-z0-9-]{0,63}$` |
| `prompt` | yes | string (1–32000 chars) |
| `structuredOutput` | no | object |
| `sessionContinuity` | no | `"run"` / `"none"` |
| `stance` | no | `"fixer"` |
| `artifacts` | no | `"test-evidence"` |
| `verificationProposalsFrom` | no | string (1–128 chars) |
| `decisions` | no | `"ask"` |
| `machineInstalls` | no | `"ask"` |

### Descriptor: `decider`

| Field | Value |
| --- | --- |
| Effect | `read` |
| Requires AI | yes |
| Store access | `none` |
| Declared outcomes | `continue`, `stop`, `failed` |
| Additional parameters | rejected |

| Parameter | Required | Type |
| --- | --- | --- |
| `timeoutMs` | no | integer (0–2147483647) |
| `idleTimeoutMs` | no | integer (0–2147483647) |
| `roleId` | yes | string matching `^[a-z][a-z0-9-]{0,63}$` |
| `goal` | yes | string (1–32000 chars) |
| `continueWhen` | no | string (1–4096 chars) |
| `noProgress` | no | integer (1–100000) |

### Descriptor: `verify`

| Field | Value |
| --- | --- |
| Effect | `write` |
| Requires AI | no |
| Store access | `write` |
| Declared outcomes | `pass`, `fail`, `failed`, `blocked` |
| Additional parameters | rejected |

| Parameter | Required | Type |
| --- | --- | --- |
| `commands` | yes | `"configured"` / array of object { `repositoryId`: string (1–128 chars), `command`: string (1–4096 chars), `args`: array of string (≤ 32000 chars) (≤ 1024 items), `cwd`: string (≤ 4096 chars), `env`: object of string (≤ 32000 chars), `timeoutMs`: integer (1–7200000), `key`: string (≤ 128 chars), `label`: string (1–256 chars), `policy`: object } (required: `repositoryId`, `command`, `args`) (≤ 100 items) |
| `additionalCommandsFrom` | no | string (1–128 chars) |
| `unverified` | no | boolean |
| `maxConcurrency` | no | integer (1–4) |
| `setup` | no | `"configured"` / array of object { `repositoryId`: string (1–128 chars), `command`: string (1–4096 chars), `args`: array of string (≤ 32000 chars) (≤ 1024 items), `cwd`: string (≤ 4096 chars), `env`: object of string (≤ 32000 chars), `timeoutMs`: integer (1–7200000), `key`: string (≤ 128 chars), `label`: string (1–256 chars), `policy`: object } (required: `repositoryId`, `command`, `args`) (≤ 100 items) |
| `hostBlockers` | no | boolean |
| `machineInstalls` | no | `"ask"` |
| `flakyConfirm` | no | `"off"` / `"auto"` |
| `reverifyVars` | no | array of string (1–128 chars) (≤ 8 items) |
| `personReverifyVars` | no | array of string (1–128 chars) (≤ 8 items) |
| `baseline` | no | boolean |
| `baselineRun` | no | `"always"` / `"cached"` |
| `baselineFrom` | no | string (1–128 chars) |
| `failureSet` | no | `"first"` / `"complete"` |

### Descriptor: `shell`

| Field | Value |
| --- | --- |
| Effect | `write` |
| Requires AI | no |
| Store access | `none` |
| Declared outcomes | `ok`, `fail`, `failed` |
| Additional parameters | rejected |

| Parameter | Required | Type |
| --- | --- | --- |
| `argv` | no | array of string (≤ 32000 chars) (1–1024 items) |
| `commandLine` | no | string (1–32000 chars) |
| `repositoryId` | yes | string (1–128 chars) |
| `cwd` | no | string (≤ 4096 chars) |
| `env` | no | object of string (≤ 32000 chars) |
| `timeoutMs` | no | integer (1–7200000) |
| `captureVars` | no | array of object { `name`: string matching `^[A-Za-z][A-Za-z0-9_-]{0,63}$`, `pattern`: string (≤ 200 chars), `group`: integer (0–200) } (required: `name`, `pattern`) (≤ 64 items) |
| `evidence` | no | boolean |
| `outputCapBytes` | no | integer (128–1048576) |

Exactly one of: `argv`, `commandLine`.

### Descriptor: `artifact-contract`

| Field | Value |
| --- | --- |
| Effect | `read` |
| Requires AI | no |
| Store access | `none` |
| Declared outcomes | `pass`, `fail`, `failed` |
| Additional parameters | rejected |

| Parameter | Required | Type |
| --- | --- | --- |
| `change` | yes | string (1–128 chars) |
| `contractId` | yes | string matching `^[a-z][a-z0-9-]{0,63}$` |
| `action` | yes | `"freeze"` / `"check"` |
| `requireCompletedTasks` | no | boolean |

### Descriptor: `openspec-validate`

| Field | Value |
| --- | --- |
| Effect | `read` |
| Requires AI | no |
| Store access | `none` |
| Declared outcomes | `pass`, `fail`, `failed` |
| Additional parameters | rejected |

| Parameter | Required | Type |
| --- | --- | --- |
| `change` | yes | string (1–128 chars) |
| `allowArchived` | no | boolean |
| `repositoryId` | no | string (1–128 chars) |

### Descriptor: `openspec-archive`

| Field | Value |
| --- | --- |
| Effect | `write` |
| Requires AI | no |
| Store access | `none` |
| Declared outcomes | `next`, `failed` |
| Additional parameters | rejected |

| Parameter | Required | Type |
| --- | --- | --- |
| `change` | yes | string (1–128 chars) |
| `allowArchived` | no | boolean |
| `repositoryId` | no | string (1–128 chars) |
| `requiresVerified` | no | boolean |
| `reviewedCandidate` | no | string |
| `approvedCandidate` | no | string |
| `carryReceipt` | no | `"off"` / `"compare"` / `"trusted"` |

### Descriptor: `condition`

| Field | Value |
| --- | --- |
| Effect | `read` |
| Requires AI | no |
| Store access | `none` |
| Declared outcomes | `true`, `false` |
| Additional parameters | rejected |

| Parameter | Required | Type |
| --- | --- | --- |
| `expr` | yes | string (1–4096 chars) |

### Descriptor: `end`

| Field | Value |
| --- | --- |
| Effect | `read` |
| Requires AI | no |
| Store access | `none` |
| Declared outcomes | (none: terminal) |
| Additional parameters | rejected |

| Parameter | Required | Type |
| --- | --- | --- |
| `outcome` | yes | `"success"` / `"failure"` |
| `requiresVerified` | no | boolean |
| `reason` | no | string (≤ 32000 chars) |
| `exit` | no | string matching `^[a-z][a-z0-9-]{0,63}$` |
| `blockerFrom` | no | string matching `^[a-z][a-z0-9-]{0,63}$` |
| `archiveFrom` | no | string matching `^[a-z][a-z0-9-]{0,63}$` |
| `reviewedCandidate` | no | string (≤ 32000 chars) |
| `stopCode` | no | `"budget_stop"` / `"scope_decision"` / `"policy_end"` / `"recipe_end"` / `"host_blocker"` / `"verification_failed"` / `"budget_exhausted"` |

### Descriptor: `approval`

| Field | Value |
| --- | --- |
| Effect | `read` |
| Requires AI | no |
| Store access | `none` |
| Declared outcomes | `next` |
| Additional parameters | rejected |

| Parameter | Required | Type |
| --- | --- | --- |
| `reason` | yes | string (1–32000 chars) |
| `bindCandidate` | no | boolean |
| `enabled` | no | boolean |

### Descriptor: `question`

| Field | Value |
| --- | --- |
| Effect | `read` |
| Requires AI | no |
| Store access | `none` |
| Declared outcomes | `next` |
| Additional parameters | rejected |

| Parameter | Required | Type |
| --- | --- | --- |
| `text` | yes | string (1–32000 chars) |
| `bindCandidate` | no | boolean |
| `enabled` | no | boolean |
| `asker` | no | string matching `^[a-z][a-z0-9-]{0,63}$` |
| `why` | no | string (≤ 600 chars) |
| `options` | no | array of object (≤ 6 items) |
| `recommended` | no | string (≤ 40 chars) |
| `endsRun` | no | array of string (≤ 40 chars) (≤ 6 items) |
| `optionsFrom` | no | string matching `^[a-z][a-z0-9-]{0,63}$` |

### Descriptor: `gate`

| Field | Value |
| --- | --- |
| Effect | `read` |
| Requires AI | no |
| Store access | `none` |
| Declared outcomes | `next` |
| Additional parameters | rejected |

| Parameter | Required | Type |
| --- | --- | --- |
| `reason` | yes | string (1–32000 chars) |
| `bindCandidate` | no | boolean |
| `enabled` | no | boolean |

### Descriptor: `assign`

| Field | Value |
| --- | --- |
| Effect | `read` |
| Requires AI | no |
| Store access | `none` |
| Declared outcomes | `next`, `failed` |
| Additional parameters | rejected |

| Parameter | Required | Type |
| --- | --- | --- |
| `set` | no | object |
| `increment` | no | object of integer (-9007199254740991–9007199254740991) |

### Descriptor: `implementation-step`

| Field | Value |
| --- | --- |
| Effect | `write` |
| Requires AI | yes |
| Store access | `none` |
| Declared outcomes | `next`, `incomplete`, `rejected`, `replan`, `reverify`, `rereview`, `failed` |
| Additional parameters | rejected |

| Parameter | Required | Type |
| --- | --- | --- |
| `phase` | yes | `"architect"` / `"developer"` / `"fixer"` / `"verify"` / `"reviewer"` / `"archive"` |

### Descriptor: `component`

| Field | Value |
| --- | --- |
| Effect | `derived` |
| Requires AI | no |
| Store access | `none` |
| Declared outcomes | `next`, `failed` |
| Additional parameters | rejected |

| Parameter | Required | Type |
| --- | --- | --- |
| `ref` | yes | string matching `^[a-z][a-z0-9-]{0,63}$` |
| `inputs` | no | object of string (≤ 32000 chars) |

### Descriptor: `map`

| Field | Value |
| --- | --- |
| Effect | `derived` |
| Requires AI | no |
| Store access | `none` |
| Declared outcomes | `next` |
| Additional parameters | rejected |

| Parameter | Required | Type |
| --- | --- | --- |
| `over` | yes | `"tickets"` / `"repositories"` / object { `outputsOf`: string matching `^[a-z][a-z0-9-]{0,63}$`, `path`: string (≤ 32000 chars) } (required: `outputsOf`, `path`) |
| `body` | yes | string matching `^[a-z][a-z0-9-]{0,63}$` |
| `concurrency` | no | integer (1–8) |

### Descriptor: `implementation`

| Field | Value |
| --- | --- |
| Effect | `write` |
| Requires AI | yes |
| Store access | `none` |
| Declared outcomes | `next`, `rejected`, `failed` |
| Additional parameters | rejected |

| Parameter | Required | Type |
| --- | --- | --- |
| `attempts` | no | integer (1–100) |
| `approvalBeforeArchive` | no | boolean |
| `reviewPolicy` | no | object { `minScore`: number (0–100), `aspects`: object of number (0–100) } |

### Descriptor: `join`

| Field | Value |
| --- | --- |
| Effect | `read` |
| Requires AI | no |
| Store access | `none` |
| Declared outcomes | `next`, `fail` |
| Additional parameters | rejected |

| Parameter | Required | Type |
| --- | --- | --- |
| `reduce` | yes | `"collect"` / `"all-ok"` / `"any-ok"` |

### Descriptor: `derive-change`

| Field | Value |
| --- | --- |
| Effect | `write` |
| Requires AI | yes |
| Store access | `none` |
| Declared outcomes | `pass`, `fail` |
| Additional parameters | rejected |

| Parameter | Required | Type |
| --- | --- | --- |
| `timeoutMs` | no | integer (0–2147483647) |
| `idleTimeoutMs` | no | integer (0–2147483647) |
| `change` | yes | string (1–128 chars) |
| `summaryPath` | no | string (1–512 chars) matching `^(?![\\/])(?![A-Za-z]:)(?!.*(?:^|[\\/])\.{1,2}(?:[\\/]|$))[^\u0000]+$` |
| `feedback` | no | string (≤ 32000 chars) |
| `adopt` | no | boolean |

### Descriptor: `host-task`

| Field | Value |
| --- | --- |
| Effect | `derived` |
| Requires AI | no |
| Store access | `none` |
| Declared outcomes | `failed` |
| Additional parameters | rejected |

| Parameter | Required | Type |
| --- | --- | --- |
| `task` | yes | string matching `^[a-z0-9][a-z0-9.-]{0,63}$` |
| `input` | no | object |
| `outcomes` | yes | array of string matching `^[a-z][a-z0-9-]{0,31}$` (1–8 items) |
| `effect` | yes | `"read"` / `"write"` |
| `timeoutMs` | no | integer (1–2147483647) |
| `requiresVerified` | no | boolean |

### Descriptor: `requirement-trace`

| Field | Value |
| --- | --- |
| Effect | `read` |
| Requires AI | no |
| Store access | `none` |
| Declared outcomes | `clean`, `attention`, `gaps`, `incomplete`, `failed` |
| Additional parameters | rejected |

| Parameter | Required | Type |
| --- | --- | --- |
| `change` | yes | string (1–128 chars) |
| `mode` | no | `"static"` / `"receipt"` |
| `maxTestFiles` | no | integer (1–20000) |
| `untestableFrom` | no | string (1–128 chars) |
<!-- piece-catalog:generated:end -->

## Workflow-defined agents (catalog 7)

`workflowAgentSteps: 1` allows Desktop recipes to compose arbitrary configured
`role-turn` agents. Core does not assign phase order, role names, task schemas or
review thresholds for these graphs. Legacy implementation pieces are retained
for existing definitions and snapshots.

### `artifact-contract`

`artifact-contract` takes `change`, `contractId`, `action: freeze | check` and
optional `requireCompletedTasks`. It reads bounded ordinary OpenSpec files,
rejects symlinks, and retains the fingerprint in scope-owned private state.
Proposal, design, specs and task descriptions must remain identical; task
checkboxes may change. Missing, empty, changed or incomplete artifacts emit
`fail`, while unsafe paths/limits fail execution. Outcomes: `pass`, `fail`, `failed`.
`freeze` also refuses a plan whose tasks edit the change's proposal.md, design.md or
delta specs (the artifact is the object of an editing verb, or the target of recording
evidence): such a task can never be completed after the freeze. It emits `fail` with
`reason: 'tasks_edit_frozen_artifacts'`, the offending `tasks`, and a history note the
planning role repairs from. Citing those artifacts ("as described in design.md") is fine.
It also refuses (`reason: 'tasks_need_manual_check'`) an untagged task that asks for a
manual or visual check without saying how the run performs it. Once per contract it refuses
(`reason: 'tasks_contradict_non_goals'`, `tasks`, `nonGoals`) a plan whose task seems to
require a bullet of a `Non-Goals` or `Out of scope` section of design.md or proposal.md
(capability `roleDecisions`): a self-contradicting plan would stop the developer at a
decision only the person can make. The history note asks the planner to drop the non-goal,
drop or rewrite the task, or ask the person with low confidence; a plan frozen again after
that review passes, so an apparent overlap costs one repair and never the run. A non-goal
that protects existing code instead of excluding a feature ("No change to `total(items)`",
"… Not changed here", "Changing the public API", "left as is") conflicts only with a task
clause whose alteration verb (change, update, rename, remove, refactor, …) comes right before
a word of its subject ("rewrite the mix signature"); a task that merely names it as an anchor
or a style to follow, or alters something else next to it ("change the import to { total, … }"),
agrees with it. A task tagged
`- [ ] N.M [human] …` (contract 5.15, capability `humanTasks`) is a person's check:
`check` never counts it as incomplete, the frozen fingerprint ignores the tag on an
unticked task, and the output reports `incompleteTasks` and `humanChecks` (see
[Human checks](../agent-runtime.md#human-checks)).

`verify.additionalCommandsFrom` reads `structured.verification` from a committed
agent output. All host-configured checks remain mandatory; proposals supplement
repositories lacking configured commands. A repository with configured checks
gains only proposals that run exactly one package script it declares in its
`package.json` (`npm test`, `npm run <script>`, `pnpm|yarn [run] <script>`, no
extra arguments), so a change whose acceptance needs, say, `npm run test:e2e`
gets host evidence for it. It also gains proposals that run a file the repository
holds with a plain interpreter (`python3.11 scripts/check_startup.py`,
`.venv/bin/python …`, `node`, `bash`, `sh`, `ruby`, `php`): the file must exist
when verification runs and stay inside the repository, and inline code (`-c`,
`-m`, `-e`) is refused. A Python or shell project's real acceptance check (for
example a real-container startup) then gets host receipts too. Other proposals
are ignored, and so is one whose `env` names a `SPECRAILS_*` variable that
verification withholds from checked programs. A proposal that repeats a command
already in the plan is dropped, so a suite never runs twice per verification:
the same repository, resolved directory (however `cwd` is spelled: absent, `.`,
relative, absolute or through a symlink), executable, arguments and `env`. A
proposal that names no `env` also repeats a configured command that declares
one. The configured command always wins and keeps its key, label, environment
and timeout; among proposals the first one stays as written. A repeat never
adds a run or changes a timeout
(`verification-proposals.ts`, shared with the plan `role-turn` shows writers via
`verificationProposalsFrom`). The normal scoped command validation,
subprocess execution and full receipt requirements apply. This cannot accept an
agent's claim that tests passed.

`role-turn` emits the actual host candidate hash with its result. An approval
with `bindCandidate: true` memoizes its pre-interrupt candidate; resume retains
that binding. `enabled: false` on an approval emits an approved response without
an interrupt. Graph conditions decide how to handle denial. Generic archive can
require current full host verification (`requiresVerified`) and exact
`reviewedCandidate`/`approvedCandidate` hashes. Write admission revokes global
certification; the archive checks the immutable pre-write checkpoint against an
actual valid receipt, then applies the existing candidate/preimage guards.

Parameters may interpolate `{{outputs.<node>.<path>}}` from committed outputs
and `{{history.text}}` from bounded execution history. Missing output paths fail;
prototype traversal is rejected; `{{{{` escapes a literal token.

Generic forks copy an active OpenSpec change under their own allocated name,
reject unsafe artifacts, rebind `run.changeId`, preserve private scope contracts
and clear verification. Source journals remain unchanged. A cut before planning
has no change to copy; an archived source is not reopened.

# Programmatic agent runtime

For immutable definitions, composition, forks and steering, see the
[engine v2 guide](engine-v2/README.md). The built-in implementation workflow
described here remains available through its retained runtime identity.
Interactive, multi-turn agent sessions (missions, chats, sub-agents) use the
separate [agent session runtime](agent-sessions/architecture.md) and its
[session protocol](agent-sessions/protocol.md).

Core executes implementation as a local TypeScript workflow:

```text
architect → developer → verify → reviewer → archive
    │           ↑          │         │
    │           └──────────┴─────────┘  bounded corrections
    └─ investigate once, then ask (or proceed on stated assumptions)
```

The workflow is a [LangGraph](https://docs.langchain.com/oss/javascript/langgraph/overview) state graph. LangGraph owns the traversal, the typed state and its reducers, the checkpoint history, dynamic interrupts (approvals and questions) and time travel; Core owns the role reports, the OpenSpec workflow binding, the verification subprocesses, the acceptance evidence, the receipts, budgets, leases and interrupted-write recovery. Provider adapters execute one role and load its official OpenSpec skill through the explicit headless tool binding; they never invoke the retired implementation orchestrator.

The developer role has the same autonomy the legacy Implement step had: it edits files and runs commands without an OS sandbox (Claude `--tools default --dangerously-skip-permissions` with nested agents and skills disallowed, Codex `--sandbox danger-full-access` like Desktop's legacy rail runs), so it can run the project's tests before handing off, including local servers and browsers: Codex's `workspace-write` seatbelt denies a localhost listen, Chromium's macOS Mach bootstrap registration and the shared browser cache. The architect reads code and authors change artifacts through confined OpenSpec tools; the reviewer stays read-only. Claude roles load only project settings (`--setting-sources project,local`), so `CLAUDE.md` and `.claude/rules` apply while the user's global memory and plugins do not.

This page describes the current source implementation, **runtime API 1**, workflow version 7, checkpoint envelope format 2. An older published Core package can have the same major version and lack this export. Build the paired checkout when developing this feature; do not assume `@latest` contains unreleased changes.

## Requirements and ownership

- Node.js **22.22.3+** and Git on macOS, Linux or Windows. Individual provider CLIs may require a newer Node release.
- Installed and authenticated Claude Code, Codex, Gemini or Kimi CLIs for whichever roles use them; alternatively, a reachable OpenAI-compatible endpoint with tool support.
- A frozen execution context and a new change name. Verification commands are optional: configured commands run as given, the architect proposes the project's own checks for repositories that have none, and a repository with no automated check is admitted and recorded as unverified in the receipt.
- `ownership.git: "host"`. The runtime implements and archives; its caller owns worktrees, commits, pushes, pull requests and backlog delivery. It rejects Core-owned Git delivery rather than reporting success while shipping remains pending.

Specrails, LangGraph and the runtime infrastructure are open source and require no paid orchestration service, tracing backend, Python daemon or database server. Model inference, hardware and existing provider CLIs retain their own costs and license terms. No model download or provider subscription is included.

## Configure providers and roles

Save this as `.specrails/agent-runtime.json`, adapting the verification command to your repository:

```json
{
  "schemaVersion": 1,
  "enabled": true,
  "providers": [
    { "id": "claude", "kind": "cli", "cli": "claude" },
    { "id": "codex", "kind": "cli", "cli": "codex" },
    {
      "id": "local",
      "kind": "openai-compatible",
      "baseUrl": "http://127.0.0.1:11434/v1"
    }
  ],
  "agents": {
    "architect": { "provider": "claude" },
    "developer": { "provider": "codex" },
    "reviewer": { "provider": "claude" }
  },
  "limits": { "maxAttempts": 3, "timeoutMs": 900000 },
  "verification": [
    { "repositoryId": "app", "command": "node", "args": ["--test"] }
  ],
  "review": { "minScore": 80, "aspects": { "security": 85 } },
  "architect": { "onLowConfidence": "ask", "clarifications": "ask-on-high" },
  "approvalBeforeArchive": false
}
```

`setup` is an optional array with the same entry shape as `verification` (`repositoryId`, `command`, `args`, optional `cwd`, `env`, `timeoutMs`, `key`, `label`; `policy` is accepted and ignored). Validation applies the same rules, including the refusal of credential-like `env` keys and one `key` per check across both lists. The engine v2 `verify` piece runs these commands sequentially inside the admitted workspace before each verification plan (`setup: 'configured'` on the node); they must be idempotent and cheap because they run on every verify visit. A failing setup command blocks the run with a `setup` blocker instead of starting a correction round. Example: `"setup": [{ "repositoryId": "app", "command": "npx", "args": ["playwright", "install", "chromium"] }]`.

`verification` may be an empty array. At run time Core builds the effective plan from the configured commands plus the architect's proposals for uncovered repositories; the plan is frozen in the graph state and reused by every verification and resume. A repository that neither covers gets its own standard check (`detectCheckCommand` in `src/agent-runtime/compact/environment.ts`: the `test` script of its `package.json` run with npm, pnpm or yarn by lockfile, `python3 -m pytest -q` for the whole suite, `go test ./...` or `cargo test`), because a plan that leaves one repository out is scoped and a scoped receipt never certifies the candidate.

What happens when coverage is still missing depends on `hostBlockers`:
- With `hostBlockers: true`, a plan with no command at all, or one that leaves a repository with no check, stops the `verify` piece as `blocked` before running anything. The `setup` blocker names the repositories and the check to add (`uncoveredRepositories` in its output). A host can route that outcome to its own path, for example Desktop's option to leave verification to CI.
- Without `hostBlockers`, the run still passes through task completion and review, and the receipt lists those repositories under `unverifiedRepositories`.

`review` tightens the review gate. Core's own gate is the floor: overall score at least 70, `security` at least 75, every other aspect at least 60. A lower value is rejected by validation, because the pipeline journal enforces the floor regardless of configuration. The reviewer is told the effective thresholds.

`architect.onLowConfidence` decides what happens when the architect still reports low confidence after its investigation pass (see [Questions and approvals](#questions-and-approvals)): `ask` (default) pauses the run with the architect's question; `proceed` continues on the assumptions the architect stated, recording `design-confidence.json` as `medium` with `assumed: true` and the original `reportedConfidence`. `architect.clarifications` decides whether a high-impact clarification without a safe default pauses the run before planning (`ask-on-high`, default) or the architect proceeds on stated assumptions (`always-proceed`); see [Architect clarifications](#architect-clarifications).

A CLI role's optional `model` is passed to that provider; omitting it uses the CLI's default. Provider IDs are aliases, so you can configure several endpoints or replace an executor without changing workflow code.

To use the local endpoint, set the desired role to `{"provider":"local","model":"your-installed-model-id"}`. The endpoint must support `POST <baseUrl>/chat/completions`, OpenAI-style function tool calls and a final assistant result. Its model must actually be able to use these tools; a chat-only endpoint is insufficient for the developer role. The example port is a placeholder for your own running server.

For an authenticated endpoint, add `"apiKeyEnv":"MY_MODEL_API_KEY"` to its provider configuration and set that variable in the process launching Core. Omit `apiKeyEnv` when no key is required. URLs cannot contain credentials, query parameters or fragments. Verification commands inherit process credentials; do not put secrets into their persisted `env` overrides.

The configuration schema is [agent-runtime.schema.json](../schemas/agent-runtime.schema.json). `validateRuntimeConfig()` also checks relationships such as role-to-provider references and the review floors. Runtime configuration is separate from Desktop-owned profiles; it does not translate legacy profile routing into programmatic phases.

The [integration contract](../integration-contract.json) is schema 5.26, API 1, legacy workflow 7 and role instructions 19. Its CLI operation catalog includes every machine operation, including offline `evaluate`; `help` is a presentation operation. This source also advertises engine 2, JSON definitions and the implemented piece catalog. Hosts must inspect the selected runtime's capabilities: older retained runtimes still report engine 1 and an empty piece catalog. Source capability support does not establish publication or rollout acceptance.

Legacy resume identity is protected by `definitionFingerprint()` and `implementationWorkflowDefinition()`. The fingerprint fixture covers both normal and compact-developer transition budgets against the actual node descriptors, preserving declaration order, effects, retries and exits. Keep that fixture unchanged during additive engine work; existing runs must continue through their retained original runtime package.

## Declared roles and explicit permissions

The required `agents` assignments remain architect, developer and reviewer. Add optional roles without changing their built-in prompts, invocation argv or workflow identity:

```json
{
  "roles": {
    "security-reviewer": {
      "provider": "claude",
      "access": "read",
      "artifacts": "none",
      "prompt": "Inspect the change for security regressions and report concrete evidence."
    }
  }
}
```

This fragment extends the configuration above. Role IDs match `^[a-z][a-z0-9-]{0,63}$`; `fixer` remains reserved for developer corrections and `deriver` for the Core engine role below. `access` controls source tools and native CLI policies. `artifacts` controls scoped OpenSpec tools: `all` permits proposal/design/specs/tasks, `tasks-checkboxes` permits only task checkbox changes, and `none` denies writes. Progress records require `all` or `tasks-checkboxes`. Native CLIs retain their own workspace sandbox; artifact permissions are not an operating-system filesystem ACL.

A role can declare `openspecSkill` as `openspec-ff-change`, `openspec-apply-change` or `openspec-verify-change`; absent means no OpenSpec binding. `rolePrompts` can override the prompt of a declared role. Built-ins retain implicit read/all, write/tasks-checkboxes and read/none policies respectively. Explicit built-in descriptors must match their assignment and policy. Validation of saved configuration adds no fields; new-run normalization materializes descriptors without editing the original document.

### Engine role `deriver`

`deriver` is a Core engine role used only by the engine v2 `derive-change` piece (capability `deriveChange: 1`). It needs no configuration: it takes `agents.architect`'s provider assignment with the fixed policy `access: read`, `artifacts: all`, `openspecSkill: openspec-ff-change`, and its instructions belong to Core (`prompts.ts`, versioned by `ROLE_INSTRUCTIONS_VERSION`). Its posture is the architect's, inverted: it writes the OpenSpec change for code that already exists and must not invent requirements. A definition that uses `derive-change` declares `deriver` in `roles`; `configuredRoles(config)` always admits it. It is not a pipeline phase and does not appear in `roleIds(config)`, the legacy efficiency summary or `configuredCapabilities`. A reviewer turn in the same run receives the piece's `derivation.json` coverage report and must raise every unexplained file as an issue. After a correction round changed the code (in the `flow-spec` reference definition, a `developer` `role-turn` with `stance: "fixer"`), the piece's `feedback` param re-runs the deriver on the existing change, which it updates in place; see [`derive-change`](engine-v2/pieces.md#derive-change).

`resolveRoleDescriptor(config, id)` and `roleInstructions(descriptor, context, change)` are public APIs. Custom roles use the guarded free loop on OpenAI-compatible providers; the compact architect/developer/reviewer pipelines remain specific to those built-in protocols. Existing context limits, read reuse, budgets, nullable accounting, review gates and verification stay in force. Select models and effort explicitly; no new automatic escalation or cheaper-model policy is inferred for custom roles.

Programmatic `AgentRequest` accepts `access`, `artifacts`, `instructions: 'role'|'none'` and optional `nativeCommand: { id, args? }`. Old built-in requests retain compatible defaults; custom requests require explicit policy. A free request receives no appended role instructions. Native requests use an empty `prompt`, `instructions: 'none'` and no OpenSpec binding; arguments are literal data and cannot contain NUL.

Claude receives `/<id> <args>` and Codex `$<id> <args>`. Unknown namespaces, missing skills and OpenAI-compatible native commands fail with `native_command_unsupported` before provider inference.

`runtime api` advertises `openRoles: 1` together with the engine v2 capabilities listed under [Run from the CLI](#run-from-the-cli). Desktop schema/settings support is paired through D1b. Existing frozen runs continue to use their retained runtime package.

## Run from the CLI

Use an installed Core package that exposes runtime API 1. For a source checkout, run `npm ci` and `npm run build` in Core, then replace `specrails-core` below with `node /path/to/specrails-core/bin/specrails-core.mjs`.

Desktop constructs the execution context automatically. For standalone use, create a context JSON with absolute paths:

```json
{
  "schemaVersion": 1,
  "runId": "feature-navigation-01",
  "backlogRoot": "/absolute/path/to/app",
  "artifactRoot": "/absolute/path/to/app",
  "artifactRepositoryId": "app",
  "repositories": [
    { "id": "app", "name": "App", "path": "/absolute/path/to/app" }
  ],
  "ownership": { "git": "host", "backlog": "host", "worktrees": "host" },
  "specs": [
    {
      "id": "navigation",
      "title": "Keyboard navigation",
      "description": "Implement the agreed keyboard navigation behavior.",
      "repositoryIds": ["app"],
      "acceptanceCriteria": ["Every setting can be reached using the keyboard."]
    }
  ]
}
```

On Windows use absolute paths such as `C:/work/app` or JSON-escaped `C:\\work\\app`. Repository paths must identify existing Git repositories. Multi-repository contexts list every selected repository; `artifactRoot` must be the path of `artifactRepositoryId`. Choose a fresh, portable run ID and a new kebab-case change name. Every acceptance criterion (or the description when a spec has none) becomes a frozen requirement the reviewer must certify.

```sh
specrails-core runtime api
specrails-core runtime validate --config .specrails/agent-runtime.json
specrails-core runtime run --context .specrails/context.json --config .specrails/agent-runtime.json --change keyboard-navigation
specrails-core runtime status --context .specrails/context.json
specrails-core runtime resume --context .specrails/context.json --answer "Keep the existing shortcut map"
specrails-core runtime resume --context .specrails/context.json --approve archive
```

The commands work in macOS shells and PowerShell; quote paths and answers containing spaces. Verification uses `command` plus an `args` array, not a shell command string. Prefer portable Node/npm commands over Bash scripts when the project supports Windows.

Run and resume emit JSON lines: `workflow-event` (the durable ledger events; a step that ends with the `fail` outcome, such as `openspec-validate` sending the plan back, carries a bounded `reason` taken from its history note so hosts can show why under the step), `agent-event` (role narration, tool activity and, since contract 5.14, `rate-limit` events whose `event.provider` names the CLI and whose `event.rateLimit` is the provider account's usage-limit state in the session protocol's [`RateLimitInfo`](agent-sessions/protocol.md#usage-limits) shape; the Claude CLI executor reports each `rate_limit_event`), `verification-output`, `span` (one per finished role attempt, with `traceId`, `spanId`, timing, status and usage, ready for an OpenTelemetry bridge) and a final `runtime-result`. The direct runtime entry point is `dist/agent-runtime/cli.js`; it also emits JSON errors. The main package CLI can report command-validation errors on stderr. Exit codes are `0` for success, `2` for a pause (approval or question pending), and `1` for failure, blocking or cancellation. A successful Core result means implementation, verification, review, acceptance evidence and archive completed; host delivery remains separate.

`runtime api` returns `{type:"runtime-api",apiVersion:1,coreVersion,runtimeIdentity,workflowVersions:["7"],engineVersion:2,engines:[1,2],nodeKindsVersion,nodeKinds,capabilities,guardrails}` without invoking providers. `nodeKinds` lists the 21 piece kinds of catalog `nodeKindsVersion` 9 registered by the validation registry (`prompt`, `role-turn`, `decider`, `verify`, `shell`, `artifact-contract`, `openspec-validate`, `openspec-archive`, `condition`, `end`, `approval`, `question`, `gate`, `assign`, `implementation-step`, `component`, `map`, `implementation`, `join`, `derive-change`, `host-task`); `runtime workflows list` returns their full descriptors and `integration-contract.json` (`agentRuntime.engine`, `agentRuntime.nodeKinds`) mirrors the same catalog and `nodeKindsVersion`. Every capability value is a positive integer:

| Capability | Meaning |
| --- | --- |
| `engineV2: 1` | `runtime run --definition` executes published workflow definitions on the SQLite-backed engine; `status`, `resume`, `fork`, `signal`, `cancel` and `pause` operate on those runs |
| `workflowAgentSteps: 1` | Definitions compose arbitrary configured `role-turn` agents and `artifact-contract` checks (see [workflow-defined agents](engine-v2/pieces.md#workflow-defined-agents-catalog-7)) |
| `implementationSteps: 1` | Legacy `implementation-step` piece, retained for saved definitions and frozen runs |
| `workflowDefinitions: 1` | `runtime workflows list` and `runtime workflows validate --stdin` expose the piece catalog, definition schema and Core-computed definition hash |
| `openRoles: 1` | Declared roles with explicit access, artifact and instruction policies |
| `fanOut: 1` | `map`/`join` fan-out with bounded concurrency and deferred joins |
| `fork: 1` | `runtime fork` and `resume --invalidate` create a new run from a selected historical visit without modifying the original |
| `forkIdempotency: 1` | `runtime fork --request-id` retries an interrupted fork safely (see [recovery](engine-v2/recovery.md)) |
| `forkRouteOverrides: 1` | `runtime fork --route-overrides <file>` starts the next attempt of a settled run with roles moved to another provider (see [route overrides](#route-overrides)) |
| `effortPreference: 1` | `effortMode: "preference" \| "required"` on role assignments, route overrides and prompt engines: a preferred effort the transport cannot confirm runs at the provider default instead of failing, a required one is refused only at admission, and every invocation records the applied effort (see [effort mode](#effort-mode)) |
| `steeringInbox: 1` | `runtime signal --stdin` queues bounded operator messages claimed at the next AI attempt; `runtime cancel` is the idempotent cancellation inbox |
| `pauseRuns: 1` | `runtime pause` asks a running workflow to stop cooperatively after its admitted attempts settle; the run is `paused` with a reason and resumable with `runtime resume` (see [Pausing a run](#pausing-a-run)) |
| `hostTasks: 1` | The `host-task` piece pauses a definition on a machine interrupt for a host-owned effect; the host resumes it with `runtime resume --interrupt-id <id> --host-result <file>` (see [docs/engine-v2/pieces.md](engine-v2/pieces.md#host-task), contract 5.11) |
| `hostTaskInline: 1` | `runtime run` / `resume --host-tasks inline`: each pause on a host task is a `runtime-host-task` line and the host answers on standard input (`{interruptId, result}` or `{release: true}`), so the run continues in the same process instead of exiting and being resumed (see [docs/engine-v2/desktop-integration.md](engine-v2/desktop-integration.md#host-tasks), contract 5.18) |
| `humanTasks: 1` | `tasks.md` accepts `- [ ] N.M [human] <check>` for a check only a person can make; `artifact-contract` never requires it ticked, reports `incompleteTasks` and `humanChecks`, and refuses to freeze an untagged manual check (see [Human checks](#human-checks), contract 5.15) |
| `roleDecisions: 1` | `role-turn` accepts `decisions: 'ask'`: a role that hits a decision only the person can make (contradicting artifacts or requirements) returns `decisionNeeded`, the node pauses on an ordinary `question` interrupt and reruns with the answer; `artifact-contract` freeze refuses once a task that contradicts a declared non-goal (see [docs/engine-v2/pieces.md](engine-v2/pieces.md#role-turn), contract 5.17) |
| `questionOptions: 1` | Question interrupts may carry structured choices (`text`, `asker`, `why`, `options [{id,label,meaning?,detail?}]`, `recommended`, `endsRun`, `detail`) beside the self-contained `prompt`; `role-turn` decisions and the `question` piece (`options`, `optionsFrom`) fill them; `runtime resume --answer <text> --option <id>` answers by choice and `--reject <node|id> --reason <text>` rejects an approval (see [docs/engine-v2/pieces.md](engine-v2/pieces.md#question), contract 5.17) |
| `reviewTriage: 2` | A review `role-turn` (read role with `approved` and `issues`) moves issues the run cannot act on (host-only checks, regenerated lockfiles, frozen artifacts, criteria the person withdrew, and since version 2 findings the reviewer marked `[advice]` or `[out-of-scope]`) to the person's notes (`output.reviewNotes`) and re-judges a rejection made only of them once (see [docs/engine-v2/pieces.md](engine-v2/pieces.md#role-turn), contract 5.17) |
| `environmentRepairSignal: 1` | A failed `verify` output carries `environmentFailure: true` when the failure that survives the host's own repair is still environmental, so a host recipe can verify again after a correction role repaired the environment without changing the candidate (see [docs/engine-v2/pieces.md](engine-v2/pieces.md#verify)) |
| `machineInstalls: 1` | A blocker may name the exact machine-wide install (`install`, `tool`); with `machineInstalls: 'ask'` a write `role-turn` or `verify` asks the person once through an ordinary question interrupt (structured `options` and `data.kind: 'machine-install'`), the host runs the approved install outside the run and answers `installed`, and the node runs again (see [docs/engine-v2/pieces.md](engine-v2/pieces.md#role-turn), contract 5.17) |
| `verificationReverify: 1` | `verify` accepts `reverifyVars` and `personReverifyVars`: a recipe that sends a red result back on purpose names the `$vars` it sets to that result's receipt id; the requested visit does not count toward the no-progress stop when it fails the same way (at most three requests per identical failure) and a pass is recorded as `requested`, with who asked. Only a var listed in `personReverifyVars` (set from a person's own answer) lets a pass of a test the change owns through; any other request leaves it `intermittent` (see [docs/engine-v2/pieces.md](engine-v2/pieces.md#verify)). Announced separately from `verificationFlakyConfirm` because the param was added after it |
| `requirementTraceUntestable: 1` | `requirement-trace` accepts `untestableFrom`: requirements the author declared untestable are listed as `declaredUntestable` (outcome `attention`), never as a gap and never clean (see [docs/engine-v2/pieces.md](engine-v2/pieces.md#requirement-trace)). Announced separately from `requirementTrace` because the param was added after it |
| `unlimitedTurns: 1` | A role or engine without `maxTurns` runs with no turn limit (Claude gets no `--max-turns`; Codex, Gemini, Kimi and OpenAI-compatible loops stop counting). Older Cores applied a default of 100. Timeouts and cost budgets still bound the run |
| `scopedRecovery: 1` | `runtime recovery --context <json> --stdin` (see [Scoped recovery API](#scoped-recovery-api)) |
| `hostBlockers: 1` | The `verify` piece classifies host preconditions and environment failures before a correction round, repairs the environment once, and exposes a structured `blocker` (`kind`, `reason`, `command`, `args`, `cwd`, `requiredAction`) in its output; `hostBlockers: true` adds the `blocked` outcome and `end.blockerFrom` copies the blocker into `completion.blocker` |
| `setupCommands: 1` | The runtime configuration accepts `setup` and the `verify` piece runs it before each plan (`setup: 'configured'` or an inline list) |
| `deriveChange: 1` | The `derive-change` piece and the `deriver` engine role: derive an OpenSpec change from an existing diff (Intent mode, formerly Flow), with deterministic Blast-radius coverage in `derivation.json` (see `agentRuntime.deriveChange` in `integration-contract.json`) |
| `deriveAdopt: 1` | `derive-change` accepts `adopt: true`: Core keeps, beside the runs of a backlog, what every changed file held when the change was last derived. A later run of the same change (a relaunch, a sync during the session) is told only what moved since, and when nothing moved and the artifacts pass every check Core runs on them (every changed file explained, every decision accounted for, every task checked, strict validation) the deriver is not asked at all (`output.adopted: true`) |
| `sessions: 1` | `runtime host --stdio --scope <projectKey\|global>` serves long-lived agent sessions (Claude, Codex, executor-backed providers) with sub-agents, durable journals under `~/.specrails/sessions/<scope>/` and the [session protocol](agent-sessions/protocol.md). Batch operations are unaffected. |
| `flowSessions: 1` | `session.send` accepts `delivery: 'interrupt'`: the running turn ends `interrupted` and the input runs next, ahead of queued inputs; drivers declare `capabilities.interrupt` (`native` or `emulated`). See [deliveries](agent-sessions/protocol.md#deliveries). |
| `sessionBackgroundLimits: 1` | Session policies accept `limits.limitGraceMs`, `limits.backgroundBudgetUsd` and `limits.subagentHistory`; a background cap never cuts a running turn or tool call outright, a retirement at a cap carries `session.process.limit`, and `session.updated` may report `superseded` or `dropped`. See [background limits](agent-sessions/protocol.md#background-limits). |
| `sessionFreshProvider: 1` | `session.update` accepts `providerSession: 'fresh'`: the next turn starts a new provider session (no resume, no provider history), applied at the first point nothing would be cut; inputs sent meanwhile are held for it. Optional `freshSeed` is prefixed to that session's first turn, whatever starts it (`notice.seed`). Every driver. See [fresh provider session](agent-sessions/protocol.md#fresh-provider-session), contract 5.24. |
| `reviewBrief: 1` | The reviewer returns an optional advisory risk brief, recorded at every verdict and exposed in `runtime-result.reviewBrief` (see [Reviewer risk brief](#reviewer-risk-brief)) |
| `environmentFacts: 1`, `verificationSummary: 1` | See [Environment facts](#environment-facts) |
| `architectClarifications: 1`, `specTrace: 1`, `baselineOnTouch: 1`, `rulesInventory: 1`, `failureClassification: 1`, `findingLocations: 1` | Described in their own sections below |
| `efficientRoleExecution: 1`, `reproducibleVerification: 1`, `implementationEfficiencyMetrics: 1`, `compactAgentLoop: 1`, `configurableGuardrails: 1`, `compactOutputBudget: 1`, `roleThinkingControl: 1`, `repositoryScope: 1` | Existing built-in workflow capabilities; unchanged |

`engines` lists the engines this package can launch: `1` is the legacy built-in pipeline (`runtime run` without `--definition`) and `2` is workflow definitions. `integration-contract.json` mirrors it as `agentRuntime.engines`. A Core without engine 1 (planned for Core 7) advertises `[2]`; hosts then refuse a legacy launch before admission with `legacy_engine_unavailable`. Hosts that meet a Core predating the field treat it as `[1, 2]` when `engineV2: 1` is advertised, otherwise `[1]`.

Hosts negotiate on these capability keys, never on the Core major version. Saved runs keep working with the package that created them: the frozen `agent-runtime-request.json` records which engine owns the run, and `resume`/`status` honor that record instead of guessing from the installed package. Hosts can send a JSON configuration through stdin to `runtime validate --stdin` (maximum 2 MiB), avoiding temporary files and platform-specific shell quoting. It is mutually exclusive with `--config`. Use `runtime status --context <file> --compact` for process/UI integration: it retains the run and trace identities, phase status and visits, `pendingApproval`, `pendingQuestion`, usage, the completion verdict and the acceptance summary while omitting accumulated outputs, history and frozen context. Omit `--compact` for full inspection.

## Verification output and correction limits

A verification failure caused by the environment is the host's to repair, never the fixer's. Both the legacy graph and the engine v2 `verify` piece share one classifier (`src/agent-runtime/verification-repair.ts`): a host precondition (a registry that rejects the available credentials or cannot be reached, an `Environment variable not found (NAME)` from a package-manager configuration, a git credential prompt, a Playwright browser download that cannot reach its CDN, a failing `setup` command) stops the run as `blocked` with a structured blocker and its `requiredAction`; an environment failure (exit 127, `command not found`, `Cannot find module`, a missing Playwright browser build) triggers the planned installs once (`npm|pnpm|yarn install`, `pip install`, `go mod download`, `cargo fetch`, `npx playwright install <browser>` bounded to 10 minutes) and one re-run of the same plan, narrated in the verification output with the `[environment]` prefix. The `environment-repair` and `lockfile-repair` guardrails switch the installs off; classification always applies. An ordinary assertion failure is untouched. See [engine v2 pieces](engine-v2/pieces.md#verify). The host also prepares the environment before every writer turn (missing Node dependencies and Playwright browser builds) and repairs a `toolchain`/`setup`/`environment` blocker a writer reports, rerunning that turn once; see [`role-turn`](engine-v2/pieces.md#role-turn).

Concurrent runs take turns to verify. Each run works in its own worktree, but they all share the machine's CPU: several full test suites at once oversubscribe it and timing-sensitive tests fail although the code is right. The engine v2 `verify` piece therefore takes one of `SPECRAILS_VERIFY_SLOTS` machine-wide turns (default 1; `0`/`off` disables them) before running its plan, waits with a `[verification] Waiting for a verification turn` note while every turn is held, and releases the turn as soon as the plan ends. Planning, implementing, reviewing and correcting stay parallel. Waiting runs get the turn first come, first served. A dead holder is reclaimed, and a verification nested inside one that holds a turn runs within it. Turns are one class of the machine-wide [execution slots](execution-slots.md). See [engine v2 pieces](engine-v2/pieces.md#verify).

Project commands (the planned installs, Playwright checks and every verification command) and the agent processes Core starts (`agentProcessEnvironment` in `src/agent-runtime/cli-process.ts`) run with the PATH the user's login shell builds (`$SHELL -l -c`). Agents get it from Core rather than from their own shell, because an agent shell does not reliably re-read the login profile and would otherwise keep the host's Node. The entries Core inherited from its host stay after it, so a machine without its own Node still finds the host's bundled runtime. A host such as Desktop starts Core with its private runtime first; running checks with that Node while agents use the user's own would break native addons on one side (`NODE_MODULE_VERSION` mismatch). The probe runs once per process, is skipped on Windows, and `SPECRAILS_PROJECT_LOGIN_PATH=0` keeps the inherited PATH. An explicit `PATH` in the verification plan still wins (`projectCommandEnvironment` in `src/pipeline/pipeline-state.ts`).

If a check still fails because a native addon was built for another Node (`was compiled against a different Node.js version using NODE_MODULE_VERSION …`), the failure is environmental, not a defect in the change: the host runs `npm rebuild <package>` (`pnpm rebuild` in a pnpm project) for the packages the error names, with the verifying Node, and verifies again without starting a correction round (`nativeAddonMismatch` in `src/agent-runtime/compact/environment.ts`).

A yarn install that fails only because the machine's Node is outside the package's declared `engines` range (`The engine "node" is incompatible with this module`) is retried once with `--ignore-engines`, and the verification output says so: the range is advisory for an install whose checks run on the host's Node anyway. Install outcomes name the package (or Go module) they ran in, never a ticket worktree directory.

Version drift is an environment failure too. `driftedNodeDependencies(root)` (`src/agent-runtime/compact/environment.ts`) compares each direct dependency a `package.json` declares (`dependencies`, `devDependencies`, `optionalDependencies`) with the version installed in `node_modules/<name>/package.json`, using npm range semantics (`semver.satisfies`, prereleases excluded). It skips specifiers with no locally checkable version (`workspace:`, `file:`, `link:`, `portal:`, `patch:`, `npm:` aliases, git or URL specifiers, dist-tags), never reports absent packages (those are missing dependencies), never throws and reports at most 20. Drift plans the same runner install as a missing dependency (`npm install` / `yarn install` / `pnpm install`), so the preparation before a writer turn repairs a stale warm-linked tree up front, and its outcome names up to five packages (`installed node dependencies in app (@acme/experiments 5.23.0 does not satisfy ^5.24.0)`). At verification, a failed check whose `cwd` lies inside a package root with drift is classified as an environment failure whatever its output says (a lint error on an untouched file): the host installs once, verifies again, and records the drifted packages in `environmentRepair.drift` (`[{ root, name, declared, installed }]`) in the engine `verify` piece and as an `[environment]` note in the legacy graph. When a successful install leaves a package drifted, the lockfile itself resolves the old version: the host says so (`the lockfile still resolves the drifted version`) and never installs a second time; the second receipt becomes feedback. All of this stays under the `environment-repair` guardrail.

Verification that rewrites candidate files itself (a lint pre-step regenerating a tracked mapping) is not a code failure either. Core diffs the candidate manifest taken before the commands with the one after them, using the candidate's own inclusion rules (ignored files, `node_modules`, `coverage` and other generated-output roots, agent memory and owned OpenSpec artifacts never count), so the receipt names the files in `selfMutation` (`files: [{ repositoryId, path, change }]`, `omittedFiles?`, `commands: [{ repositoryId, label }]`) and its `reason` reads `Verification commands modified N candidate file(s): …` instead of the bare `Candidate changed during verification`. When every command exited 0, the `verification-output-adoption` guardrail (host phase, on by default) keeps those files in the candidate and runs the same plan once more; a stable second run passes and the files are reported as host-adopted verification output (`adoptedOutputs`), which the reviewer and fixer instructions list as exempt from the blast-radius rule on regenerated generated files for the rest of the run. Output that changes again on that re-run, or any self-mutation with the guardrail switched off, stops the run as `blocked` (`nondeterministic-output` blocker, error code `verification_nondeterministic_output`) with the required action to commit the generated output on the base branch or make the generator idempotent; no correction round is spent on it. A failing command keeps the ordinary correction path, led by that command. The legacy graph and the engine v2 `verify` piece share this behaviour (`selfMutationOnly` and `nondeterministicOutputBlocker` in `verification-repair.ts`).

The `exit-code-honesty` guardrail catches test harnesses that print failures but exit with code 0. It recognizes complete count summaries (including TAP `# fail N`, Jest/Vitest test totals and Mocha-style counts) and explicit failure markers. Passing test names such as `rethrows non-404 failures` are descriptions, not failure counts. ANSI colors and Windows line endings are normalized; a partial line at the diagnostic tail boundary is discarded. TAP TODO/SKIP results are not treated as ordinary failed tests. A green suite does not erase another suite's explicit failure.

This is a conservative text diagnostic over the last 16,000 characters of captured output, not a universal parser for every test framework. Test commands must still propagate real failures through their exit status. When the guardrail rejects output, the log includes the matching line so the reported failure can be checked against the runner's results.

Verification failures return to the fixer. `limits.maxAttempts` bounds fixer invocations (default: 3), after which Core blocks with `Implementation correction limit reached`. An explicit resume grants a fresh budget. If the fixer repeatedly reports no defect, inspect the quoted verification evidence before resuming; rerunning an unchanged command cannot correct a diagnostic false positive.

A verification command without its own `timeoutMs` runs for at most 15 minutes (`DEFAULT_VERIFICATION_TIMEOUT_MS`): tests, lint and type checks. An admitted proposal that runs a repository script (an acceptance check such as an uncached container build, migrations and a restart) gets 60 minutes (`ACCEPTANCE_SCRIPT_TIMEOUT_MS`). Either way, a command that prints nothing for 5 minutes is stopped (`SPECRAILS_VERIFY_IDLE_TIMEOUT_MS`, guardrail `verify-idle-timeout`).

Both bounds count the time the machine was awake. A machine that sleeps in the middle of a suite did not let it run for that long, so the suspended time is left out, the silence bound restarts at the resume, and the live log says so (`[specrails] the machine was suspended for about …`). A command stopped by a bound carries a typed `limit` on its command receipt (`reason`: `total_timeout`, `idle_timeout` or `deadline_exhausted`, with `limitMs`, `awakeMs`, `suspendedMs` and `suspensions`), and any command that ran across a sleep carries `suspendedMs`. The reason of a time-limit stop does not claim a re-run will stop the same way: the same stop comes from a suite slower than its limit, from a hang and from a machine busy with other work.

## Environment facts

Every role's repository reference starts with environment facts the host measures for the checkout (`environment-facts.ts`, capability `environmentFacts: 1`), cached for ten minutes:

- Toolchain targets: Python and Node versions from `FROM python:`/`FROM node:` lines in Dockerfiles (root and one directory down), `.python-version`, `runtime.txt`, `.nvmrc`, `.node-version`, `.tool-versions` (pinned) and `requires-python` (a range is not a pin).
- Interpreters on the host PATH (`python3`, the pinned `python3.X`, `node`), and whether a project virtual environment (`.venv`, `venv`) exists. A bare `python3` that does not satisfy the pinned target is called out, so checks run in a venv instead of on a newer system Python.
- Installed iOS simulators (macOS, Apple projects only), with the one verification falls back to. An `xcodebuild` check whose `-destination 'platform=iOS Simulator,name=…'` names a device this machine does not have runs on an installed simulator instead (a booted one first, an iPhone before an iPad), and the verification output says which (`iosSimulatorDestinationFallback` in `src/pipeline/pipeline-state.ts`).
- Docker reachability (`docker info`) when the repository has Dockerfiles or Compose files. A read-only sandboxed role may be denied the Docker socket; the facts say that is a sandbox limit, not a host blocker.

Roles are told to trust these facts over older notes. Verification also classifies two host preconditions: a system Python that refuses installs (PEP 668, `externally-managed-environment`, kind `toolchain`, with a venv action) and an unreachable Docker daemon (kind `environment`).

Each `verify` output carries a bounded `summary` (one line per command with its exit code and first failure facts; capability `verificationSummary: 1`), small enough for a host to template into a role prompt, for example a baseline run before the developer.

## Headless commands

The person keeps using the machine while a run works, so nothing a run starts may open a window over theirs or take focus. Every agent process (`agentProcessEnvironment` in `cli-process.ts`) and every verification or group check (`headlessEnvironment` in `pipeline-state.ts`) gets:

| Variable | Why |
| --- | --- |
| `SPECRAILS_HEADLESS=1` | The contract: a project's launcher and UI tests keep their windows hidden when it is set (Electron `showInactive()` at opacity 0 with mouse events ignored and macOS `app.setActivationPolicy('accessory')`; Tauri `visible(false)` and `ActivationPolicy::Accessory`). |
| `BROWSER=none` | Dev servers that open a browser tab on start (Vite, Create React App, Python `webbrowser`) stop doing so. |
| `NODE_OPTIONS=… --require <core>/dist/pipeline/electron-headless-guard.cjs` | A defensive layer for projects that do not honour the variable yet. Plain Node passes it on to asynchronously spawned children that still carry `SPECRAILS_HEADLESS=1` (Playwright's Electron launcher drops `NODE_OPTIONS`); in an Electron main process it creates windows hidden, then shows them without activation, transparent and click-through, makes `show`/`focus`/`moveTop`/`app.focus` non-activating and hides the Dock icon. Rendering, input, `capturePage` and Playwright keep working, and `isVisible()` stays true, so UI tests still run for real. |

`CI` is deliberately not set: it changes test runners' retries, reporters and watch modes. An explicit `SPECRAILS_HEADLESS=0` in the host environment opts out. Not covered: apps started through LaunchServices (`open`), native toolkits other than Electron (Tauri, Qt, SwiftUI) unless the project honours the variable, Linux window opacity, and a test that launches Electron with an environment that drops `SPECRAILS_HEADLESS`. Roles are told the same rules in their boundaries.

## Verification environment boundary

A verification command runs the project's own code: a test suite, a build, a harness. The process that starts it carries the variables its host uses to operate the live installation, so a checked program that inherited them could talk to, or write into, the running installation instead of its own fixtures (a suite that resolves the Specrails home would overwrite the real one). Every command that goes through `executeCheck` in `src/pipeline/pipeline-state.ts` (`verifyPipeline`, `executeVerification` and the receipt-less `executeVerificationCommand` behind the engine's `shell` piece) therefore gets an environment built by `verificationEnvironment`, and so does the compact developer's group check (`runGroupCheck` in `compact/environment.ts`), which runs the repository's suite between task groups with a scratch home of its own in the system temporary directory:

| Variables | Treatment |
| --- | --- |
| Agent transport identity (`CLAUDECODE`, `CLAUDE_CODE_SESSION_ID`, `AI_AGENT`, …; `TRANSPORT_ENV_KEYS`) | Withheld |
| `SPECRAILS_REGISTRY_HOME` | Redirected to an empty scratch home, `<backlogRoot>/.specrails/pipeline/<runId>/verification-home/<execution>`, created for that one execution and removed when it ends. It is never inherited and never left unset: without it a program resolves the user's home directory |
| `SPECRAILS_HEADLESS`, `SPECRAILS_BROWSE`, `SPECRAILS_BROWSE_EVIDENCE`, `SPECRAILS_RUN_PORT`, `SPECRAILS_RUN_PORT_RANGE_START`, `SPECRAILS_RUN_PORT_RANGE_END`, `SPECRAILS_REPO_DIR`, `SPECRAILS_REPOSITORIES` (`VERIFICATION_HOST_PASSTHROUGH_ENV_KEYS`) | Inherited: the headless contract, the host browser tool, the port block leased to the run and the run's own checkouts (the browser tool reads them to decide which `file://` roots belong to the run) |
| Every other `SPECRAILS_*` variable | Withheld. This covers the host's control and MCP ports, capability tokens, log directory, the run's journal, manifest, backlog, state and profile paths, bundled runtime paths and feature switches, and any variable a later host version adds: the namespace fails closed, so a new host variable is withheld until it is added to the list above |
| Everything else (`PATH`, `HOME`, `PORT`, provider and application configuration) | Inherited |
| `env` of the check definition | Applied last and always delivered, for any name. It is a recorded input of the check (`environmentOverrideKeys`, `environmentOverridesHash`), so a project that needs one of the withheld names in a check declares it there |

Receipts bind what a check can observe. `environmentKeys` and `environmentHash` cover the inherited variables only: a withheld host variable cannot change a result, so changing it does not invalidate a receipt. The scratch home is engine-owned and identified by the policy name `environmentPolicy: "hermetic-host-v1"`; its per-execution path is not part of the hash, so reuse within a run and across runs keeps working. A receipt recorded under the previous policy (`isolated-transport-v1`, when checks still inherited the host variables) is not valid evidence for the current environment: inspection reports `Verification environment policy changed; run full verification again`, and snapshot reuse does not take a success from it.

Limits: the boundary covers variables. A program that writes under `os.homedir()` without consulting `SPECRAILS_REGISTRY_HOME`, or that finds the host by a fixed port or path, is not contained by it. The agent processes Core starts (`agentProcessEnvironment`) are a separate boundary and still inherit the host's `SPECRAILS_*` variables; so do the planned dependency installs and the Playwright browser probes and downloads of `compact/environment.ts`, which run package managers rather than the project's suite.

An agent's verification proposal cannot reopen the boundary: `admitVerificationProposals` ignores a proposal whose `env` names a withheld `SPECRAILS_*` variable. Only a configured check may declare one.

## Questions and approvals

The graph pauses through LangGraph interrupts; the host resumes it with the matching answer.

- **Low design confidence.** When the architect reports `low`, Core first asks the same architect session to investigate the code once more and decide from evidence. If confidence is still low, the run pauses with the architect's single blocking question (`pendingQuestion`), the draft proposal is left on disk for inspection, and `resume --answer <text>` re-runs the architect with the answer as authoritative input. With `architect.onLowConfidence: "proceed"` the run continues on the stated assumptions instead of pausing.
- **High-impact clarifications.** Before planning the architect lists its clarifications; with `architect.clarifications: "ask-on-high"` (default) a `high` one without a safe default pauses the run the same way (`pendingQuestion`, `resume --answer`). See [Architect clarifications](#architect-clarifications).
- **Archive approval.** With `approvalBeforeArchive: true` the run pauses before archive (`pendingApproval`); `resume --approve archive` grants it. The default is no approval, so a fully autonomous run implements, verifies, reviews and archives without a human in the loop.

A resumed node collects its answer before doing any work, so the pass that asked the question is never repeated. Approvals and answers are persisted; a granted approval survives interruption, but invalidated candidate evidence clears it.

## Architect clarifications

The architect's first job is to say what it does not know. Its structured reply carries an optional `clarifications` list (`ARCHITECT_OUTPUT_SCHEMA.clarifications`, at most five):

```json
{"confidence":"high","clarifications":[{"question":"Should archived projects appear in search?","impact":"high","default":null},{"question":"Page size?","impact":"low","default":"25, as in the projects list"}]}
```

- `impact` is `high` (a different answer changes user-visible behaviour, persisted data, a public contract or most of the plan), `medium` or `low`. `default` is the answer the architect would assume, or `null` when no default is safe. A clear ticket has no clarifications.
- **Policy** `architect.clarifications` in `.specrails/agent-runtime.json` (`schemas/agent-runtime.schema.json`):
  - `ask-on-high` (default): when at least one `high` clarification has `default: null`, the architect authors no artifacts and Core pauses the run before planning with `pendingQuestion` (the single question, or a numbered list when several block). `resume --answer <text>` re-runs the architect with the answer as authoritative input, exactly like the low-confidence question. If the architect also reported `low` confidence, its question joins the same pause.
  - `always-proceed`: the run never pauses for clarifications; the architect states a default for each one.
- When the run proceeds, the architect records every clarification it planned on under `## Assumptions` in `design.md`.
- **Design sections.** Whenever the architect proceeds, Core checks the active change's `design.md`: it must contain a `Non-Goals` section (a `## Non-Goals` heading or OpenSpec's `**Non-Goals:**` label) with at least one line of content, and an `Assumptions` section when clarifications were listed. Template placeholders (`<!-- … -->`) do not count. A missing section spends the architect's single structured-output repair turn (`Invalid design.md: …`) in the same session; the run fails if the repaired design is still incomplete.

Where hosts read it:

| Location | Content |
| --- | --- |
| `<backlogRoot>/.specrails/pipeline/<runId>/clarifications.json` | Rewritten when the architect pauses (`status: "awaiting-answers"`, `blocking` lists the questions) and when it proceeds (`status: "proceeded"`, `assumptions` copies the Assumptions lines of `design.md`): `{schemaVersion:1, change, policy, status, recordedAt, clarifications, blocking, answers, assumptions}`. Engine 2 implementation steps write it in their own implementation pipeline directory. Desktop can post the questions or the assumptions to the ticket's tracker from this file. |
| `runtime-result.clarifications` (engine 1 `runtime run`/`resume`) | The same record read at settle, or `null` when the architect has not recorded one. |
| Architect step output (`runtime status`, non-compact) → `clarifications` | Graph state `architecture.clarifications` (omitted when empty). |

The capability is announced as `architectClarifications: 1` by `runtime api` and as `agentRuntime.architectClarifications` in `integration-contract.json` (since schema 5.7). A Core without the capability never pauses for clarifications and writes no record. Desktop copies `schemas/agent-runtime.schema.json` byte for byte; the new `architect.clarifications` key is optional.

## Recovery and durable state

State lives below `<backlogRoot>/.specrails/pipeline/<runId>/`:

| File | Purpose |
| --- | --- |
| `state.json` and `receipts/` | Authoritative Core gates, verification and acceptance evidence |
| `agent-runtime-request.json` | Frozen CLI change name, runtime configuration, runtime identity and `workflow: { id, version, source: builtin \| definition, definitionHash, engine: 1 \| 2 }`. Written once with no overwrite by both engines (a fork destination receives its own); `resume`/`status` select the engine from `workflow.engine`, a request without the block is a legacy run, and `definitionHash` is `null` for the built-in workflow whose identity is the checkpoint `workflowFingerprint` |
| `agent-workflow/<runId>/checkpoint.json` | Legacy engine: one atomic envelope with the host ledger (attempts, receipts, usage, ordered events, pending interrupts) and the complete LangGraph checkpoint history |
| `agent-workflow/<runId>/.lease/` | Legacy engine: exclusive runtime process ownership |
| `agent-workflow/run.sqlite` | Engine v2: the frozen definition, config and context, LangGraph checkpoints, ledger, events, leases and steering inbox in one SQLite database |

Resume uses the saved configuration and change. It rejects a different frozen input, Core/instruction identity or workflow definition. Valid completed phases are retained; stale evidence invalidates the affected phase and everything declared after it, and the graph travels back in time to the checkpoint taken right before that phase last ran, so its predecessors' state is exactly what it saw then. The ledger is authoritative for which node runs next: if LangGraph's own position disagrees after a crash, traversal follows the ledger. Once archived, changed evidence requires a new run.

Correction loops: when verification or review sends work back, the developer receives the feedback together with the change made so far. Session reuse depends on the provider's declared `continuation` capability. Claude CLI declares it `supported` when `claude --help` lists `--resume`: a correction resumes the role's previous session (same role, provider, model, instructions and worktree) with a short correction prompt and an incremental repository packet, so the provider's prompt cache and the turn's own reasoning carry over. A resumed Claude session whose transcript is gone fails before inference ("No conversation found"); Core reports it as `session_not_found` and starts a fresh full turn. Codex CLI declares it `supported` when `codex exec resume --help` exposes the expected flags; the previous session is resumed with `exec resume`, but because a resume may fall back cold (`resumeRequiresFullContext`) the full role prompt is resent rather than a short correction prompt. Only a provider that supports continuation without requiring full context receives the short correction prompt and an incremental repository packet. If a resumable session is gone the developer starts a fresh full turn with the same feedback. Unchecked tasks in `tasks.md` are returned to the developer as feedback, not treated as a workflow failure. A run blocked at `limits.maxAttempts` can be resumed explicitly: the resume grants a fresh attempt budget and transition ceiling; visits and history keep the complete record.

Architect and reviewer replies are validated against a JSON Schema (Claude `--json-schema`, Codex `--output-schema`; other providers are parsed leniently, accepting fenced or prefixed objects). The developer finishes with a structured summary (files, tests, verification run, incomplete tasks) validated the same way; a provider that returns prose instead is recorded as such rather than repaired. An unusable architect or reviewer reply gets one repair turn inside the same session before the phase fails. Omitting the assigned OpenSpec workflow uses that same single repair budget: the role must load and execute its official skill, not merely resend JSON. Sessionless providers receive the full original role prompt for this correction. Evidence from an older role visit cannot satisfy a new invocation.

```sh
# Retry a reported failure with the same frozen configuration.
specrails-core runtime resume --context .specrails/context.json

# After inspecting partial edits, explicitly allow an interrupted write to run again.
specrails-core runtime resume --context .specrails/context.json --recover developer

# Recheck evidence explicitly; this also invalidates downstream review/archive.
specrails-core runtime resume --context .specrails/context.json --invalidate verify
```

Inspect the saved phase and worktree before using `--recover`; it authorizes repeating an effect whose completion was not durably recorded. Dead local process leases can be reclaimed. Live, remote or unverifiable leases are never silently stolen. Do not delete a lease while its process may still be running.

Cancellation propagates to owned provider and verification processes. Programmatic callbacks must cooperate with `AbortSignal` and finish subprocess cleanup before returning; the engine retains its lease until they settle. A write step that settles after cancellation is recorded as interrupted and requires explicit recovery.

### Pausing a run

`runtime pause --context <json> [--request-id <id>] [--reason <token>]` (capability `pauseRuns: 1`, engine 2 runs) stops a workflow without cancelling it, for example when the host's daily budget is spent (`--reason budget`; the default reason is `requested`). Unlike `cancel` it never aborts work in flight: every attempt already admitted finishes and commits, the next admission is refused, and the owner records status `paused`, releases its lease and exits with code `2`. `runtime status` and `runtime-result` report `state.pause {requestId, reason, at}`; there are no pending interrupts. `runtime resume --context <json>` continues from the last committed step without repeating it and discards pause requests that arrived before the resume.

The command always exits `0` with one `{type:"runtime-pause-result", runId, requestId, reason, outcome, status, createdAt?}` line. `outcome` is `requested` (a live owner will stop at its next admission; a repeated request ID returns the original record), `paused` (an ownerless run still marked running was settled directly), or a no-op: `already-paused`, `not-running` (failed, interrupted, blocked) or `terminal` (succeeded, cancelled, completed). Only the Core package that started the run may pause it (`resume_incompatible` otherwise). Recording the request upgrades a run database created before this capability (schema 1 to 2) in place.

## Acceptance evidence

Core 5.2 requires acceptance evidence before a change can be archived. The runtime produces it without a separate role:

- The reviewer receives every frozen acceptance criterion with stable coordinates (`specId`, `criterionIndex`) and certifies each one as `met`, `exception`, `blocked` or `pending` with concrete evidence. A reviewer may only accept a non-material exception itself; material scope changes stay `blocked`.
- Core records the verification commands it actually ran as required checks (passed or failed by exit code, with the receipt id as evidence), repositories admitted without a check as unavailable checks, and the reviewer's own inspections as supplementary, never required, checks.
- The report is validated against the frozen scope inside the reviewer turn (a malformed report gets the repair turn), then bound to the exact candidate before the reviewer verdict is recorded. Unresolved requirements or a failed required check block review and archive; the CLI status exposes the reasons.

## Reviewer risk brief

After its verdict the reviewer may add an optional `brief` object to the same structured reply (`REVIEW_OUTPUT_SCHEMA.brief`). The brief is advisory for the human who merges the change: the approval gate (`review-policy.ts`) never reads it, so a brief full of `high` risks does not block an approval and an empty brief does not weaken a rejection.

```json
{"brief":{
  "behaviourChanges":[{"what":"…","where":"src/x.ts:41","userVisible":true}],
  "invariantsTouched":[{"invariant":"…","evidence":"src/q.ts:120-138","status":"kept|changed|at-risk"}],
  "untested":[{"path":"src/x.ts","why":"…"}],
  "risks":[{"severity":"high|medium|low","area":"data|security|api|ux|performance|ops|other","whatToLookAt":"…","ref":"file:line"}],
  "humanChecks":["…"],
  "divergences":[{"capability":"…","requirement":"…","observed":"…"}]
}}
```

- Every section is optional and may be empty; a reply without `brief` (an older reviewer, a custom reviewer definition that ignores it) is valid and records no brief. The reviewer is told that every risk points to `file:line`, that `untested` lists code paths the diff touches which no test in the verification plan exercises, and that `humanChecks` lists what it cannot verify read-only. `divergences` lists spec claims of a touched capability that the code contradicts (reviewer check 9, see [Requirement traceability](#requirement-traceability)); it is empty when the specs and the code agree.
- Core validates the brief after the verdict and the acceptance report. Text fields are trimmed and bounded (2,000 characters, 20 items per list). Core orders `risks` by severity (stable within a severity) and keeps the first five; the remaining risks are appended to `acceptance.findings` as `Additional <severity> <area> risk (beyond the brief's top 5): <whatToLookAt> (<ref>)`.
- A malformed brief on the first reply spends the reviewer's single structured-output repair turn (`Invalid review brief: …`). If the repaired reply still carries a malformed brief, Core keeps the repaired verdict, drops the brief and records a diagnostic (`briefDiagnostic`, plus a reviewer narration line) instead of failing the review.
- The compact (OpenAI-compatible) reviewer passes a `brief` through unchanged when its model sends one; it is not prompted for it.

Where hosts read it:

| Location | Content |
| --- | --- |
| `<backlogRoot>/.specrails/pipeline/<runId>/review-brief.json` | Rewritten at every reviewer verdict, approved or not: `{schemaVersion:1, change, approved, score, recordedAt, brief: ReviewBrief \| null, diagnostic?}`. Engine 2 implementation steps write it in their own implementation pipeline directory. |
| `runtime-result.reviewBrief` (engine 1 `runtime run`/`resume`) | The same record read at settle, or `null` when no reviewer verdict was recorded. |
| `openspec/changes/<change>/confidence-score.json` → `brief` | Approved verdicts only; archived with the change. Absent when there is no brief. |
| Reviewer step output (`runtime status`, non-compact) → `brief`, `briefDiagnostic` | Graph state `review`; the engine 2 `implementation` piece output carries it as `review.brief`. |

The capability is announced as `reviewBrief: 1` by `runtime api` and as `agentRuntime.reviewBrief` in `integration-contract.json` (since schema 5.5). Hosts must treat every field as optional.

## Requirement traceability

Every OpenSpec requirement has a stable id and tests claim the requirements they demonstrate. `src/pipeline/spec-trace.ts` (Node built-ins only; installed projects get it as `.specrails/runtime/spec-trace.mjs`) crosses both with verification receipts.

- **Requirement id.** `<capability>/<slug>`: `capability` is the directory under `openspec/specs/`, `slug` comes from the `### Requirement: <name>` heading: Unicode NFKD with accents removed, lowercase, every run of non-alphanumeric characters one `-`, no leading or trailing `-`. `### Requirement: Pausa con pregunta: ¿qué ocurre?` in `openspec/specs/runs/spec.md` is `runs/pausa-con-pregunta-que-ocurre`. The OpenSpec format is unchanged.
- **Test tag.** `[spec:<id>]` anywhere in a test title, or a comment `// spec: <id>` (`# spec: <id>` in Python and shell; `--`, `;`, `%` and block-comment openers work too) on the line before the test. Any language.
- **Test files.** Found by name (`x.test.ts`, `x.spec.js`, `test_x.py`, `x_test.go`, `x_spec.rb`, `XTest.java`, `x.bats`, …). A source file under a test directory (`tests/`, `test/`, `__tests__/`, `spec/`) whose name fits none of those shapes (`tests/suite.lua`, `test/all.nim`) is a test file when it carries a tag: a suite in a language Core has no shape for is traced like any other. Data, documents, binaries and fixture directories are never read as tests. `--tests <glob>` (`testGlobs`) replaces the discovery entirely.
- **States.** `demonstrated`: a tagged test file was reached by a verification command that exited 0. `undemonstrated`: `no-test` (no tag), `not-executed` (tagged but no passing command reached the file, or no evidence) or `failed` (only failing commands reached it). `untagged`: a tag that matches no requirement (a typo, or a renamed or removed requirement); advisory.
- **Touched requirements.** The ADDED, MODIFIED and RENAMED (new name) requirements of the change's delta specs (`openspec/changes/<change>/specs/`, or its archive). They count as requirements before the change is archived; REMOVED and renamed-from requirements no longer count.
- **Test files.** Every test-shaped file of each repository (`*.test.*`, `*.spec.*`, `test_*.py|sh`, `*_test.*`, `*_spec.rb`, `*Test.java`, `*.bats`; `node_modules`, `dist`, `build`, `.git`, `.specrails`, `openspec` and similar are skipped), optionally restricted to `--tests` globs, plus the files the developer reported.

**In a run.** After every passing verification the verify node writes `<backlogRoot>/.specrails/pipeline/<runId>/spec-trace.json` (bound to the receipt id; Core's test-reachability check decides which commands reached which files) and puts a summary in the verification record (`verifyResult.specTrace`). The trace is advisory: it never changes the verification outcome or the acceptance status. The acceptance report records it as a finding, `Spec trace (advisory, receipt <id>): Requirements demonstrated X/Y; touched by this change A/B (not demonstrated: …).`

- The developer prompt lists the requirement ids the change touches under `## Requirement tags` and asks for one tagged test per id.
- The reviewer receives the trace with the verification result. A touched requirement that is not demonstrated is an issue naming the id (check 3). Check 9 compares the claims of each touched capability's specs with the code and reports contradictions in `brief.divergences` (`{capability, requirement, observed}`).

| Location | Content |
| --- | --- |
| `<backlogRoot>/.specrails/pipeline/<runId>/spec-trace.json` | `{schemaVersion:1, generatedAt, changes, evidence: "receipt", receiptId, requirements, demonstrated[{id, name, tests}], undemonstrated[{id, name, reason, tests}], untagged[{tag, repositoryId, file, line, form}], touched, touchedUndemonstrated, scannedFiles, truncated}` (`truncated`, since contract 5.21: a repository holds more test files than the scan bound of 20,000, or a test file was unreadable or larger than 1 MiB, so an absent tag may sit in a file that was not read). Desktop shows "Requirements demonstrated `demonstrated.length`/`requirements`" from it. |
| `runtime-result.specTrace` (engine 1 `runtime run`/`resume`) | The same report, or `null` before the first passing verification. |

**From the CLI or CI.**

```sh
specrails-core pipeline trace [--root <dir>] [--context <context.json>] [--change <name>[,…]] [--tests <glob>[,…]] [--tests-passed] [--check] [--json] [--out <file>]
node .specrails/runtime/trace.mjs --check --tests-passed   # inside an installed project
```

- Without `--context` it scans `--root` (default: the working directory) and checks the active changes under `openspec/changes/` (or `--change`). It has no receipt, so nothing is executed unless `--tests-passed` says the tests already passed in this job. With `--context` it reads the run's receipt from `state.json` and the run's change.
- Normal mode never fails: it reports and exits 0, even when it cannot read something. `--check` exits 1 when a requirement touched by the change is not demonstrated (or the scan fails).
- A CI step after the test suite: `"spec:check": "specrails-core pipeline trace --check --tests-passed"` in `package.json`, run as `npm test && npm run spec:check`.

**Drift sweep.** `src/agent-runtime/engine/__fixtures__/drift-sweep.json` is a read-only reference definition that runs check 9 across every capability on demand: one `role-turn` of a host-declared read role `drift-auditor` (`roles: {"drift-auditor": {provider, access: "read", artifacts: "none"}}`) with structured output `{divergences: [{capability, requirement, observed}], unchecked: [string]}`. Remove its `version`, bind the provider and publish it like any definition.

The capability is announced as `specTrace: 1` by `runtime api` and as `agentRuntime.specTrace` in `integration-contract.json` (since schema 5.7).

## Baseline on touch

With `baselineOnTouch: true` in `.specrails/agent-runtime.json` (default `false`), a change that reaches code no capability describes starts by describing it: characterization tests of today's behaviour and a minimal as-built spec, proven on the unchanged code before the developer edits the module.

1. **Capability map.** The archive step maintains `openspec/capability-map.json`: `{schemaVersion: 1, capabilities: {<capability>: {files, changes}}}`, merging the files each archived change touched (from Core's change set, OpenSpec and `.specrails/` paths excluded; `<repositoryId>:` prefix outside the artifact repository) into every capability of its delta specs. The file is Core metadata: new journals exclude it from the reviewed candidate, and it is committed with the change by the host. It is updated whether or not `baselineOnTouch` is on, so coverage accumulates before the setting is enabled.
2. **Detection.** After planning, Core reads the `Blast radius` section of `design.md` (backticked paths, or the first path of each bullet; `<repositoryId>:path` for other repositories). A file needs a baseline when it exists, is code (tests, documentation, lockfiles and OpenSpec files are skipped), is not listed in the capability map, and neither its path nor one of its specific directories (`src/search/`, not a bare `src/`) appears in any `openspec/specs/*/spec.md`.
3. **Plan.** Uncovered files send the architect, in the same session, an extra turn (invocation kind `baseline`) to insert a `## 0. Baseline` task group before the change tasks (characterization tests per module) and an as-built spec under `## ADDED Requirements` with requirements tagged per [requirement traceability](#requirement-traceability). Core validates both and spends the single repair turn otherwise.
4. **Hard rule.** The developer's first turn (kind `baseline`) completes only the Baseline group. Core then refuses any non-test edit, checks that the verification plan reaches the characterization tests and runs the full plan on the unchanged code. A non-test edit, an unreached test, a missing verification command or a failing receipt stops the run as `blocked` with error code `baseline_characterization_failed` and a sentence naming what to fix; resume reruns the stage. Only a passing receipt lets the visit continue with the change tasks.
5. **Review.** The developer and reviewer prompts carry a `## Baseline` section with the receipt and the characterization tests. The reviewer checks that every as-built requirement describes behaviour its tagged test demonstrates on the base code; one that does not is an issue.

| Location | Content |
| --- | --- |
| `<backlogRoot>/.specrails/pipeline/<runId>/baseline.json` | `{schemaVersion: 1, change, status: "not-needed" \| "planned" \| "passed" \| "failed" \| "violated", recordedAt, detection: {blastRadius, covered, uncovered, skipped}, tests, receiptId?, reason?}` |
| `runtime-result.baseline` (engine 1 `runtime run`/`resume`) | The same record, or `null` when the setting is off. |
| `efficiencySummary.invocations.byKind.baseline`, `efficiencySummary.baseline` | Baseline turns counted apart: `{invocations, roles, costUsd, inputTokens, outputTokens}` (null when a provider reported no value). The receipts of the base-code run are ordinary verification receipts. |

The capability is announced as `baselineOnTouch: 1` by `runtime api` and as `agentRuntime.baselineOnTouch` in `integration-contract.json` (since schema 5.7).

## Project rules inventory

`specrails-core rules inventory` records what a repository already enforces and how each of its written rules is checked, in `.specrails/rules.json`. It is re-runnable; `init` runs it offline after installing.

```sh
specrails-core rules inventory [--root <repo>] [--artifact-root <dir>] [--offline] [--reclassify] [--json]
```

1. **Gates (deterministic).** Package scripts (`lint`, `format`, `typecheck`, `test`, architecture and OpenSpec scripts, run through the lockfile's package manager), lint and format configurations without a script (ESLint, Biome, Prettier, Ruff, Black, mypy, golangci-lint, rustfmt, clippy, RuboCop), a `strict` `tsconfig.json`, architecture tests and dependency-cruiser, git hooks (`.husky/`, `.githooks/`, pre-commit, lefthook), the check-like `run:` steps of `.github/workflows/*.yml` and `openspec validate` when `openspec/` exists. Each gate is `{id, kind, command, source}`; commands are deduplicated.
2. **Rules (deterministic).** List items and strongly normative sentences (must, never, always, do not, required…) of `CLAUDE.md`, `AGENTS.md` and `CONTRIBUTING.md` (also under `.github/` and `docs/`), outside code fences, tables and Specrails-managed blocks, at most 200. Each rule keeps its text and `source` as `file:line`; its id is a hash of the file and the statement, so it survives line moves.
3. **Classification (one AI call).** The `agents.architect` provider of `.specrails/agent-runtime.json` receives the gates and the rules not yet classified, read-only and without role instructions, and returns a status per id: `enforcedBy` (with the gate id or test that enforces it), `automatable` (with `proposedCheck`) or `humanOnly`. The model cannot add, drop or reword a rule; unknown ids and statuses are ignored. Offline (`--offline`, `init`), without a configuration or on a failed call, rules stay `unclassified` and `classification.status` says why. Classifications are cached by rule id: a re-run classifies only new or changed statements (`--reclassify` forces all).

| Field | Content |
| --- | --- |
| `gates[]` | `{id, kind: "lint" \| "format" \| "typecheck" \| "test" \| "architecture" \| "hook" \| "ci" \| "spec", command, source}` |
| `rules[]` | `{id, text, source: "<file>:<line>", status: "enforcedBy" \| "automatable" \| "humanOnly" \| "unclassified", enforcedBy?, proposedCheck?}` |
| `classification` | `{status: "classified" \| "cached" \| "offline" \| "unavailable" \| "failed" \| "empty", provider?, model?, reason?, classifiedAt?, usage?}` |

The runtime reads `<backlogRoot>/.specrails/rules.json`, then `<artifactRoot>/.specrails/rules.json`:

- The reviewer receives the `humanOnly` rules under `## Project rules that need a human` and copies the ones the change could break into `brief.humanChecks`. They never become issues for the developer.
- When the host configured no verification command, the architect receives the discovered gates under `## Project gates (default verification)` as the default verification proposal for the artifact repository; it keeps only the gates that exercise the change.

Claude Code installs also get a Specrails-managed block in the root `CLAUDE.md` (between `<!-- specrails-managed:start -->` and `<!-- specrails-managed:end -->`, content outside it preserved), as Codex (`AGENTS.md`), Gemini (`GEMINI.md`) and Kimi (`.kimi-code/AGENTS.md`) already did. It points the agent at `.specrails/rules.json`.

The capability is announced as `rulesInventory: 1` by `runtime api` and as `agentRuntime.rulesInventory` in `integration-contract.json` (since schema 5.7).

## Failure classification

A run that ends `failed` or `blocked` reports why in one typed record, so a host can offer a remedy without parsing prose. `runtime-result.failure` and `runtime-status.failure` (both engines) carry:

```json
{ "kind": "tests_failed", "phase": "fixer", "rounds": 4, "detail": "...", "resumablePhase": "fixer", "confidence": "high" }
```

| `kind` | Meaning |
| --- | --- |
| `tests_failed` | Verification kept failing, or the correction loop stopped on the same failing change |
| `provider_limit` | The provider reported a session, usage, rate or quota limit. `provider` names the refusing CLI when the typed refusal names it. `resetAt` is the provider's own wording of when it resets, never reformatted. `resetsAt` (contract 5.14) is the ISO-8601 reset of the refusing window when the provider refused the invocation with a typed usage-limit report (the CLI executor then fails with error code `provider_limit` and the message `<provider> usage limit reached (<window> window, resets <ISO>)`) |
| `provider_unavailable` | The provider's service, or the network to it, failed for a moment and kept failing through the CLI executor's retries (contract 5.17): Codex's `workspace routing discovery failed` or `timed out`, `stream disconnected before completion`, `exceeded retry limit, last status: 5xx`, an overloaded API, a reset connection. Nothing about the work is wrong. `detail` names the provider's words; `resumablePhase` reruns the same step. A host continues the run after a short wait |
| `environment` | The host environment cannot run verification: credentials, toolchain, a failing setup command, non-deterministic generated output, edits outside the scope |
| `blocked` | A configured limit stopped the run: baseline characterization, attempt or budget limits, a reviewer rejecting the same change |
| `timeout` | The total execution or active-duration limit elapsed, or a verification command hit its total or silence limit (`detail` names which). Limits count awake time: machine sleep is left out and named in `detail` |
| `tool_inactivity` | The agent produced no tool call, reply or usage within the idle limit |
| `crash` | The provider process, endpoint, lease or storage failed under the run |
| `incomplete_tasks` | The run ended with approved tasks still unticked (a stall or an exhausted implementation budget). `incompleteTasks` (contract 5.15) names them, at most 20 |
| `spec_invalid` | OpenSpec or the plan contract rejected the change's artifacts (validation, freeze or archive) and planning could not repair them |
| `workflow_protocol` | A role ended its turn without the required OpenSpec workflow steps (`load_skill`, `instructions tasks` or `instructions apply`) and its one corrective turn did not execute them either: the model did not follow the tool protocol (contract 5.16). `role` names the role, `provider` and `model` what it ran on, `missingSteps` the skipped steps; `resumablePhase` reruns the role. A host offers to continue from that step, ideally with a stronger model for that role |
| `unknown` | No documented signal matched; always `confidence: "low"` |

The classification is derived only from signals the run already produced (status, the failing step or node, error codes and messages). It never guesses: an unmatched failure is `unknown`, and a host must present it as an unknown cause next to the raw log tail. `phase` is the failing step id (engine 1) or node path (engine 2), `rounds` counts visits of correction steps, `detail` is one bounded sentence from the run's own error, and `resumablePhase` names the step `runtime resume` continues from when resuming can help (blocked runs and the transient kinds). It is absent for a plain failed verification, which needs a change rather than a resume.

A workflow definition that stops at a failure `end` node has no run error. Since contract 5.15 its completion is classified instead: `completion.blocker` or a host-blocker reason is `environment`, a reason naming approved tasks still incomplete is `incomplete_tasks` (the list comes from the reason's `Incomplete: [...]` JSON array), an OpenSpec validation, plan contract or archive rejection is `spec_invalid`, an exhausted implementation budget or an unchanged correction is `blocked`, and `phase` is the end node id. An end reason the classifier does not know stays `unknown`.

A role turn that ends without its required OpenSpec steps is never failed at once. A planner that asks (confidence `low`, or a high-impact clarification without a default) is exempt, whatever the role is called, because a question precedes the artifacts. Otherwise Core gives the role one corrective turn that names each missing step and lists the exact scoped-tool calls that complete the workflow from the change's current state (for a planner: `new` when the change does not exist, then `instructions` and `write_artifact` for each artifact OpenSpec reports as not done, then `validate`). Like any protocol repair, a configured role (and the built-in reviewer) takes that turn on its declared `escalation` model. It is separate from the single repair of a malformed reply, so a role gets at most two extra turns. Only when the corrective turn also skips the steps does the turn fail: engine 2 reports error code `openspec_workflow_omitted`, and both engines report the message `Required OpenSpec role workflow was not executed: <role> must execute <skill> (missing <steps>); the <role> model (<provider>/<model>) skipped the required OpenSpec steps again after one corrective reminder`, classified as `workflow_protocol`.

`write_artifact` takes the change-relative path (`proposal.md`, `design.md`, `specs/<capability>/spec.md`, `tasks.md`). It also accepts the repository-relative (`openspec/changes/<change>/proposal.md`) or absolute spelling of the same file of this change. A refused call says what to send instead: missing content, an artifact over 256 KB, or the accepted paths.

A provider CLI invocation that fails before the provider did any work is re-run by the CLI executor after 15 s and again after 45 s (the outage case always; the dead-launch case when the run's configuration sets `resilience.launchRetry`, see [Resilience switches](#resilience-switches)), and the role's live output says so (`codex service unavailable (…); retrying in 15 s`, `claude stopped before doing any work (exit 1, no diagnostic); launch retry 1 of 2 in 15 s`). This is the launch retry (capability `launchRetry`), and the executor is the only layer that owns it. Two cases are re-run:

- a transient outage of the provider's own service that refused the turn (no model turn, no tool call started);
- a provider process that died at launch without reporting a failure in its own protocol: no model turn, no tool call started, no reply text, no output token, no failure event and no terminal result. A failed MCP bridge handshake and an exit with no diagnostic are this case.

"No work" is read from the invocation's own stream record, never from the error text, so the retry is safe for a write role too: such an invocation cannot have changed the candidate. A turn that did any work is never re-run by the executor, and neither is a deterministic failure: a usage limit (`provider_limit`), a signed-out CLI, a configuration problem (a missing key, an untrusted project configuration that is the error and not Codex's start-up warning) or a failure the provider reported in its protocol. When the outage outlasts the waits the executor fails with error code `provider_unavailable` (classified `provider_unavailable`, not `crash`) and the message gains the sentence `The provider stayed unavailable through N retries.`, which the engine's node retry reads so it does not wait for the same outage again; when a launch keeps failing it fails with `launch_failed`. The failure message otherwise keeps its form (`<provider> execution failed (exit N). <diagnostic>`), so `kind` stays what an older host maps. A signed-out CLI now fails with error code `provider_auth` and a configuration problem with `provider_configuration`, with the same message as before. `CliExecutor` option `launchRetry: false` keeps only the outage retry.

A fatal argument or configuration error (a run that never started) carries no classification. The capability is announced as `failureClassification: 5` by `runtime api` and as `agentRuntime.failureClassification` in `integration-contract.json` (since schema 5.8; version 2 in 5.15, version 3 with `workflow_protocol` in 5.16, version 4 with `provider_unavailable` in 5.17, version 5 with the typed cause below). The change is additive: a host that does not know the field ignores it, and an older Core never emits it.

### Typed stop record

Since `failureClassification: 5` the failure record also carries the typed cause: `code`, `nodeId`, `attempt`, `retryable` and `actor`. `kind` stays the coarse family; a host that ignores the new fields loses nothing.

Every run that is not running, whatever its status, also carries one stop record (capability `stopRecord`): `runtime-result.stop`, and the same record from `stopOfRun(directory)` for a later reader. It covers `failed`, `blocked`, `interrupted`, `cancelled`, `paused` and `succeeded`:

```json
{ "code": "idle_timeout", "nodeId": "developer", "attempt": 1, "retryable": true, "actor": "host", "detail": "Agent produced no output for 900000 ms (idle timeout)" }
```

| Field | Meaning |
| --- | --- |
| `code` | One value of the closed list below |
| `nodeId` | The node path (engine 2) or step id (engine 1): the failing or interrupted node, the end node, or the node that asks |
| `attempt` | The physical attempt of that node's visit |
| `retryable` | Running the same step again, with nothing changed by a person, can succeed. `unknown` is never retryable |
| `actor` | Who has to act for the work to go on: `engine` (nobody, the run finished), `host` (the host can continue on its own: resume, recover, re-run the step), `provider` (the provider's service has to recover; the host waits and retries), `person` (a person must decide or repair something) |
| `cause` | The raw error code when it is another word than `code` (`timeout`, `provider_spawn_error`, `owner_lost`), or `text:<kind>` when no typed code existed and the cause was read from the run's sentences |
| `reason` | An end node's declared reason, or a pause reason, passed through verbatim (at most 600 characters) |
| `detail` | One bounded sentence for display. Never parse it |

| `code` | When | `actor` | `retryable` |
| --- | --- | --- | --- |
| `succeeded` | The run reached a success end | engine | no |
| `question` | The run waits for a person's answer, approval or gate | person | no |
| `host_task` | The run waits for an effect only the host can perform | host | no |
| `paused` | A requested pause; `reason` is the pause reason | host | yes |
| `idle_timeout` | The provider went silent for the idle limit, a tool-call window included | host | yes |
| `total_timeout` | A role turn reached its total execution limit (error code `timeout`) | host | yes |
| `output_limit` | The provider's output passed the transport's cap | host | yes |
| `max_turns` | The provider reached the configured turn limit | person | no |
| `provider_unavailable` | The provider's service, or the network to it, failed for a moment | provider | yes |
| `provider_execution_error` | The provider failed after its turn had started work, for no reason Core can type (also the API executor's `provider_request_error`) | provider | yes |
| `incomplete_response` | The provider exited without a final result | provider | yes |
| `provider_limit` | A usage, rate or quota limit; retryable after the reset | provider | yes |
| `provider_auth` | The provider CLI is signed out or its credentials expired | person | no |
| `provider_configuration` | A deterministic configuration failure: CLI not installed, missing key, unsupported capability or limit, untrusted project configuration | person | no |
| `launch_failed` | The invocation failed before any work and kept failing through the launch retries | provider | yes |
| `invalid_role_output` | The reply did not match the role's schema after the repair turn and the re-emit turn | host | yes |
| `workflow_protocol` | The role skipped its required OpenSpec steps, also after the corrective turn | host | yes |
| `definition_invalid` | The definition, a parameter, an expression, a template or a piece outcome is invalid | host | no |
| `engine_error` | An engine invariant failed (missing completion, corrupt storage, terminal conflict), a piece met a state its tooling should never produce (`openspec_invalid_output`, `invalid_piece_output`), or a reply to an interrupt was not acceptable (`invalid_resume`) | host | no |
| `lease_lost` | Another owner took the run, or the owning process died mid-attempt | host | yes |
| `recover_required` | An interrupted write attempt needs `--recover` before the run continues | host | yes |
| `cancelled_by_signal` | The owning process was told to stop | host | no |
| `cancelled_by_person` | Cancellation was requested through `runtime cancel` | person | no |
| `budget_exhausted` | The run's own budget (tokens, cost, active duration, transitions) is spent | person | no |
| `retry_exhausted` | The visit used every physical attempt the definition allows | person | no |
| `verification_failed` | The change does not pass verification (also the verify node's own stop after three identical failures on an unchanged candidate, `cause: "verification_no_progress"`), or a node requires the verified, reviewed candidate and there is none or it is another one (`unverified`, `unverified_candidate`, `candidate_changed`) | person | no |
| `verification_environment` | Verification cannot run in this environment | person | no |
| `verification_timeout` | A verification command reached its own limit | host | yes |
| `host_blocker` | A role or the host reported a precondition only the host or the person can repair; also a failed OpenSpec command (`openspec_command_failed`), a failed host task (`host_task_failed`) and a derivation with no change to derive (`empty_change_set`) | person | no |
| `budget_stop` | A recipe budget stopped the run (the end node declares it, or its id ends in `exhausted` or names a `budget`) | person | no |
| `scope_decision` | The run stopped for a person's scope decision (end node `scope-decision`) | person | no |
| `policy_end` | Another deliberate policy end the recipe declares, or a decider that stopped on its own no-progress bound (`cause: "no_progress"`) | person | no |
| `recipe_end` | A failure end with no typed code: `nodeId` is the end node and `reason` its sentence | person | no |
| `unknown` | No documented signal explains the stop. Never continue it automatically | person | no |

The record is a pure function of what the run already stored: what it waits for, a success end, the end node's own declaration, the run-level typed error, then the failing or interrupted attempt's typed error. Text is read only where a provider CLI reports its cause as a sentence and nothing typed exists (a limit, a sign-in, a configuration problem, an outage), and for a run whose error is a sentence without a code (engine 1, a piece that threw a plain error); the second case is marked `cause: "text:<kind>"`. The engine's own facts are never guessed: the stopping process records who cancelled and which engine limit ended the run, and writes the record on the run's `workflow_failed` or `workflow_cancelled` event (`payload.stop`), so the ledger alone answers why.

A write node that a limit or a lost lease cut mid-work stays `interrupted`, as before, and resuming it still needs an authorized recovery. Its record now names the cause and is `retryable: true` with `actor: "host"`, so a host can continue it without a person. A deterministic cause (`provider_auth`, `provider_configuration`) never becomes retryable because the run was interrupted.

Every error code a piece can end its node with has a stop code (a test fails for one that has none), so a node that failed with no route is recorded with its `nodeId`, its `attempt` and the piece's own message in `detail`; the raw code is in `cause`. A code Core does not know still keeps the node and the attempt, with `code: "unknown"`.

An end node's completion may carry `stopCode` (`budget_stop`, `scope_decision`, `policy_end`, `recipe_end`, `host_blocker`, `verification_failed`, `budget_exhausted`); it then decides `code`. Without it the end node's id is the recipe's identifier of the end and its reason is passed through unparsed.

### Node retry

A node's `retry` object declares the engine's retry: `maxAttempts` (default 2 for a node that calls a provider, else 1), `backoffMs` (default 5000, doubled per attempt) and `retryOn`. The default `retryOn` is unchanged (`idle_timeout`, `provider_request_error`), so a definition that says nothing behaves as before. Since capability `nodeRetryCodes` a definition may also list the codes a provider CLI really fails with: `provider_unavailable`, `provider_execution_error`, `incomplete_response`. An outage is waited for by one layer only: a `provider_unavailable` whose message ends with `The provider stayed unavailable through N retries.` already used the CLI executor's own waits and is not retried by the node; one that cut a turn after it did work was not retried by the executor, and a read node that lists the code runs that turn again. A usage limit the provider only words (`provider_execution_error` with the limit sentence) is not retried either.

- Only a `read` node is retried. Its failed attempt left nothing behind, so the next attempt is a fresh full turn with the same request, never a shortened re-ask.
- A `write` node that fails mid-work is never re-run by the engine, whatever its `retryOn` lists, unless it is a role turn that opts into [write-turn recovery](#write-turn-recovery).
- A deterministic failure is never retried, whatever the definition lists: a signed-out CLI, a configuration problem, an unsupported capability, a spent turn or budget limit.
- `launch_failed` is never retried by a node and is not accepted in `retryOn`: the executor's launch retry already retried it, so one failure is never retried by two layers.
- The bound is per visit and stored in the ledger: a resume replays a retried node from its committed attempts and never spends another one.

### Write-turn recovery

Capability `writeTurnRecovery`. A `role-turn` node whose role writes may set `retry.writes: "continue"`:

```json
"retry": { "writes": "continue", "maxAttempts": 2, "backoffMs": 5000 }
```

When a transient failure cuts such a turn off (`provider_unavailable`, `provider_execution_error`, `incomplete_response`, `idle_timeout` or `provider_request_error`; `retryOn` narrows the list and may name no other code), the engine opens another attempt of the same node on the tree as it is. Without the field nothing changes.

- The turn's first attempt records a checkpoint before anything can write: the candidate hash and a digest of the artifact paths that hash leaves out (the OpenSpec change). It writes nothing to git. Files git ignores are not compared.
- Nothing changed since the checkpoint: the same turn runs again. Something changed: the task also says that an earlier attempt was interrupted, that its partial edits are in the worktree, to inspect them with `git status` and `git diff` and finish, and never to assume they are complete. Operator messages the interrupted attempt received are given again, and a question the person already answered is not asked twice.
- `maxAttempts` (default 2) bounds the visit's physical attempts, across resumes. An attempt a usage limit refused does not count.
- Never continued: a cancellation, a usage limit (it holds), a sign-in or configuration failure, the total time limit, an output or turn limit, an invalid reply, `launch_failed`, an outage the CLI executor already waited for, or a run that would not admit another attempt (its budget, with what calls of unknown usage still reserve, or `failFast`). Those, and the last attempt, end as without the field. A process that dies mid-attempt still leaves an interrupted write that needs an authorized recovery.
- The interrupted attempt stays `failed` in the ledger with its usage. It commits no output, and each admission of the turn drops the verified state as any write does, so the gates after the node judge only the finished tree. Artifact access is the same on every attempt.
- A host sees `step_retrying` and then `step_continued` (`previousAttempt`, `code`, `treeChanged`), and `state.continuations` in `runtime status`. The continued attempt stays in `recentFailures` with `continued: true` and is never reported as the cause of a later stop.

### Structured replies

A role's structured reply is validated by the host on every provider. Three steps stand between a malformed reply and an `invalid` turn:

1. On Codex the role's schema also constrains a resumed turn when the installed CLI lists `--output-schema` for `codex exec resume` (probed once per process; `runtime capabilities` reports `schemaOnResume: true` for such a transport). An older CLI resumes unconstrained, as before.
2. One repair turn in the role's own session (unchanged).
3. One fresh re-emit turn (capability `structuredReemit`, only when the run's configuration sets `resilience.structuredReemit`; without it the reply is `invalid` after step 2, as before). A new session with read access, no role instructions, no artifact access and no OpenSpec binding is given the invalid reply and must re-emit it in the schema, with no new work. It answers `{"impossible": [...], "result": {...}}`: a value the reply does not state, or states outside an enumeration, goes in `impossible` and the reply stays invalid. The host then checks that every verdict of the re-emitted object, at any depth, is in the reply it came from: every boolean (`true` or `false`), number and enumerated string, and the length of every list, because a dropped finding or an invented score decides a review as much as `approved` does. When the reply is a JSON object, a value is grounded by the same value at the same place in it and a list by a list of the same length there. A top-level value may also be grounded by the reply's text: a boolean needs the reply to state it (`approved: true`) and nowhere to state the opposite, an enumerated value needs that exact word and no other value of the same enumeration, a number needs that number. A list in a reply that is not JSON cannot be counted and is never grounded. The role's own validation still decides, and no value is coerced. An accepted re-emitted value is flagged on the node output (`evidenceFlags: ["structured_reemit"]`). The turn is on the record: a line in the run log, its usage, and a provider invocation with `kind: "repair"` and the route reason `Fresh read-only re-emit of an invalid structured reply`.

A turn that submitted several different structured results is ambiguous rather than malformed and is not re-emitted. A re-emit turn that itself fails (a provider outage, a transport without a read-only mode) leaves the reply invalid with its own cause, error code `invalid_role_output`.

### Resilience switches

Three recovery behaviours of a role turn are opt-in, so a host that does not ask for them gets exactly the behaviour of a Core that predates them. They live in the runtime configuration and each is announced by a capability of the same name in `runtime api`:

```json
{ "resilience": { "launchRetry": true, "structuredReemit": true, "toolIdleWindow": true } }
```

| Switch | Capability | Effect when `true` |
| --- | --- | --- |
| `launchRetry` | `launchRetry: 1` | The CLI executor also re-runs (15 s, 45 s) an invocation whose provider process died before any work, for read and write roles; when spent, the step fails with `launch_failed`. Without it only a provider outage is waited for. |
| `structuredReemit` | `structuredReemit: 1` | A structured reply still invalid after its repair turn gets the one fresh read-only re-emit turn described under [Structured replies](#structured-replies). An accepted re-emitted value is flagged on the `role-turn` output as `evidenceFlags: ["structured_reemit"]`. |
| `toolIdleWindow` | `toolIdleWindow: 1` | While a tool call a CLI role started has produced no further output, the silence limit is the longest configured verification or setup command timeout (default 15 min) plus 2 min, at most 60 min, instead of the plain idle limit. See [Time and output limits of a role turn](#time-and-output-limits-of-a-role-turn). |

An older Core rejects the unknown `resilience` key, so a host sends a switch only when the capability is advertised. Every switch defaults to `false`. The typed error codes `provider_auth` and `provider_configuration`, the typed stop record and the awake-time limits are not switches: they change no outcome of a run that was not asleep.

## Route overrides

A definition (engine 2) run can move some of its roles to another provider for the rest of that run, for example after its provider refused on a usage limit. `runtime api` advertises `routeOverrides: 1` (and `agentRuntime.routeOverrides` in `integration-contract.json`, schema 5.17, additive).

```sh
specrails-core runtime resume --context <json> --route-overrides moves.json
```

```json
{ "schemaVersion": 1, "requestId": "desktop-switch:run-1:1", "reason": "provider-limit", "fromProvider": "codex",
  "routes": { "developer": { "provider": "claude", "model": "haiku", "effort": "low" }, "fixer": { "provider": "claude", "model": "haiku" } } }
```

- `routes` names roles (`architect`, `developer`, `reviewer`, `fixer` or a configured custom role) and their new `provider`, optional `model` and `effort`. An `effort` may carry `effortMode` ([effort mode](#effort-mode)): a `required` level the new transport does not confirm refuses the override, a `preference` never does. The moved selection keeps only the role's `maxTurns`; `escalation` and `thinking` belong to the old engine. An unknown role is `invalid_route_override`.
- `providers` may add CLI connections (`{ id, kind: "cli", cli }`) the frozen configuration lacks. API connections cannot be added.
- The frozen request (`agent-runtime-request.json`, the ledger's `request_json`) is never rewritten. The accepted request is a durable `routes_overridden` ledger event, also streamed as a `workflow-event`; every later admission of the run applies the recorded overrides in order on top of the frozen configuration and validates the result as a new run would (configured provider, confirmed effort).
- The resumed run re-runs the stopped step on the new route; later steps of those roles use it too. Worktree, candidate and evidence are kept. A role session never carries across providers: the session identity includes the selection, so the moved role starts a fresh session with its full context.
- Invocations keep the provider and model they ran on, so spend stays attributed per provider.
- The same `requestId` with the same body applies once (a repeated resume is idempotent); a different body under that id is `control_conflict`. The flag cannot be combined with `--answer`, `--approve`, `--reject`, `--option`, `--host-result`, `--invalidate` or `--interrupt-id`; `--recover` is allowed. A finished run refuses it; an engine 1 run answers `engine_unsupported`.
- A fork inherits the overrides recorded before its cut.

A run that already settled (it failed on the limit, or stopped) is never resumed: its next attempt is a fork. With `forkRouteOverrides: 1` (`agentRuntime.forkRouteOverrides`, schema 5.17, additive) the fork itself carries the move:

```sh
specrails-core runtime fork --context <json> --from fixer --run-id <newRunId> --request-id <id> --route-overrides moves.json
```

- The request is the same file as on resume. Core applies the overrides inherited before the cut and then this one to the frozen configuration and admits the result as a new run would (known role, configured provider, confirmed effort) before it publishes anything; a refused request leaves no fork behind.
- The accepted request is the new run's own `routes_overridden` event, so every later resume of the fork (the host's, a restart's, the one after a later limit) replays it, and a fork of the fork inherits it. The source run, its ledger and its frozen request are untouched.
- The `runtime-forked` result echoes the accepted request as `routesOverridden`, so the host can record it without resuming first.
- The override is part of the fork's request identity: a retry with the same `--request-id` and the same file returns the published child; other routes under that id are `run_exists`.
- The flag cannot be combined with `--answer`, `--approve`, `--reject`, `--option`, `--host-result`, `--invalidate`, `--interrupt-id` or `--recover`, which belong to `runtime resume`.

## Human checks

Every task in `tasks.md` must be completable and checkable by the run: with commands, or with the host's headless browser tool when it exports `$SPECRAILS_BROWSE`. A check only a person can make (taste, a real device, real credentials) is written with the `[human]` tag after the task number:

```markdown
- [x] 3.2 Add the TETRIS title and its fade-out
- [ ] 4.1 [human] Judge the push-in on a real phone
```

With `humanTasks: 1` (contract 5.15) the `artifact-contract` piece:

- never counts an unticked `[human]` task as incomplete, so `requireCompletedTasks` passes without it;
- reports `incompleteTasks` (unticked untagged tasks) and `humanChecks` (every `[human]` task without its tag) in its output, at most 20 entries of 300 characters each, so a host can hand them to the reviewer and to the person;
- ignores the tag on unticked tasks when it compares the frozen fingerprint, so a later turn can turn a task the run truly cannot check into a visible human check; any other change to the task text is still `artifacts_changed`;
- refuses to freeze (`tasks_need_manual_check`) a plan with an untagged task that asks for a manual or visual check without saying how the run performs it ("a manual check of the running game", "visually verify in a browser"). The history entry tells the planner to rewrite the task as a check the run performs, or to tag it.

An older Core treats a `[human]` task as an ordinary task, so hosts only ask for the tag when `runtime api` advertises `humanTasks: 1`.

## Finding locations

The reviewer may anchor a finding to a place in the change with `acceptance.findingLocations`, an optional array of `{ "finding": 0, "path": "src/a.ts", "line": 12, "endLine": 18 }`. `finding` indexes `acceptance.findings` (which stays a string array); `path` is repository-relative; `line`/`endLine` are 1-based and optional. Core validates each anchor, drops malformed ones instead of failing the review, keeps one per finding (at most 50) and never invents a location. Findings Core appends itself (the spec trace, overflow risks) come after the reviewer's and carry none. The record is persisted in `state.json` under `acceptance`, and announced as `findingLocations: 1` by `runtime api` and as `agentRuntime.findingLocations` in `integration-contract.json` (since schema 5.9). It is additive: a host ignores an absent field and shows the finding unanchored.

## Budgets and provider capability differences

| Setting | Behavior |
| --- | --- |
| `agents.<role>.maxTurns` | Optional role/tool interaction limit. Unset means no turn limit (timeouts and cost budgets still apply); when set, provider transports enforce it on their available turn/tool events |
| `limits.maxAttempts` | Maximum development visits per invocation, including correction cycles, default 3; an explicit resume starts a fresh budget |
| `limits.timeoutMs` | Workflow duration limit and provider timeout. When omitted, CLI providers (Claude, Codex, Gemini, Kimi CLI and ACP) run with no total time limit and stop only after 15 minutes without output (idle timeout); the OpenAI-compatible loop keeps its 15-minute default (45 minutes for compact role pipelines) |
| `limits.maxTokens` | Rejects missing required usage or an observed overrun; CLI accounting may arrive only after a call |
| `limits.maxCostUsd` | Accepted by the built-in Claude executor through its native dollar limit; rejected by built-in Codex and OpenAI-compatible executors |

Do not configure `maxCostUsd` for a mixed-provider run unless every selected custom executor can enforce the requested cap. An observed token limit cannot guarantee that an opaque CLI stops before spending those tokens. Provider spend is accounted the moment each call returns, so a pause or failure after a call never loses it. Unknown usage stays `null`; known spend is tracked as a lower bound, never fabricated as zero. Local endpoints can report zero cost, but absent billing data remains unknown.

### Time and output limits of a role turn

Every limit that can end a role turn counts awake time and has a typed cause.

| Limit | Default | `AgentExecutionError.code` | `limit.reason` |
|---|---|---|---|
| Idle: no output (CLI) or no tool call, reply or usage (OpenAI-compatible) | 15 min for CLI providers | `idle_timeout` (CLI), `timeout` (OpenAI-compatible) | `idle_timeout` |
| Idle while a tool call is in flight | the idle limit, unless the caller passes a longer tool window (hard ceiling 60 min) | `idle_timeout` | `tool_idle_timeout` |
| Total execution | none for CLI providers unless `timeoutMs` is set | `timeout` | `total_timeout` |
| Buffered stdout of one CLI turn | 8 MiB | `output_limit` | `output_limit` |
| Stdout streamed by a truncating CLI turn | 256 MiB | `output_limit` | `stream_limit` |

The tool window is installed only when the run's configuration sets [`resilience.toolIdleWindow`](#resilience-switches): the role invoker then passes the longest configured verification or setup command timeout plus 2 min, and the CLI executor marks each tool call the provider's stream announces. Without the switch no tool call is tracked and a silent turn ends with `limit.reason: idle_timeout` exactly as before.

The codes are the ones hosts already map; the finer cause is `AgentLimitError.limit` (`limitStopOf(error)`), with the limit's value, the awake and silent time counted, and `suspendedMs` / `suspensions` when machine sleep was seen. The error message says the same in words.

**Machine sleep.** Limits are measured by a ticker that never lets more than five seconds pass between two observations while the host runs (`AwakeWatch`, `src/agent-runtime/liveness-clock.ts`). An observation that arrives more than ten seconds after its timer was due means the host was suspended: that gap is not counted as elapsed or silent time, and the silence window restarts, because a provider needs a moment to notice the network is back. Where the timer clock itself stands still during sleep, the divergence from the wall clock reports the same resume. A machine that keeps dozing cannot keep a hung turn alive for ever: awake silence since the last real output is capped at twice the idle limit. `CliProcessOptions.onLimitEvent` reports each resume as `suspended_resume`, and `CliProcessResult.suspendedMs` / `suspensions` record it on a turn that completed. The clock is injectable (`CliProcessOptions.clock`, `OpenAICompatibleOptions.clock`, `executeVerificationCommand(…, { clock })`); `manualLivenessClock()` drives it in tests and sleep fixtures.

**Tool calls.** A role that runs a long check inside its turn prints nothing while the check runs. `CliProcessOptions.liveness` hands the transport a control: `toolStarted()` marks the line just read as the start of a tool call, and until the next output line the silence limit is `toolIdleTimeoutMs`. `toolIdleWindowMs(idleTimeoutMs, longestCheckMs)` derives that window from the longest check the project allows plus a two-minute margin, never shorter than the idle limit and never longer than 60 minutes; without a known check it is the idle limit, so a stuck tool is not waited for longer than before. What each transport can signal:

| Transport | Tool start | Tool end |
|---|---|---|
| Claude Code CLI (`stream-json`) | `assistant` message with a `tool_use` block | not reported as such; the next line (the `user` tool result or the next message) closes the window |
| Codex CLI (`--json`) | `item.started` for shell, MCP, function and file-change items | not parsed as a tool end; the next line (normally `item.completed`) closes the window |
| Gemini CLI (`stream-json`) | `tool_use` event | not parsed; the next line closes the window |
| Kimi CLI print mode | assistant message with `tool_calls` | not reported; the next line closes the window |
| Kimi ACP | `session/update` tool calls arrive as lines, so they reset the idle limit; the ACP transport does not mark tool starts today | same |
| OpenAI-compatible | the host runs the tools: the tool event and the tool's return both reset the idle limit | the tool's return |

The window is bound to output, not to a tool-end event, so stderr noise does not close it and any stdout line does. A turn stopped inside the window reports `tool_idle_timeout`.

**Output cap.** By default a turn whose stdout exceeds 8 MiB ends with `output_limit`; every line read until then has reached `onLine`, so usage and the session id are kept. A caller that takes its totals from `onLine` can pass `outputOverflow: 'truncate'`: every line still reaches `onLine`, and the buffered result keeps the first whole lines (about 1 MiB) and a rolling tail of whole lines, so the session line and the terminal result line survive (`stdoutTruncated`, `stdoutDroppedBytes`, event `output_truncated`). A single line larger than the cap, or more than 256 MiB in one turn, still ends the turn, typed.

## Embed and extend

Import the public ESM entry point; TypeScript declarations are included:

```ts
import { readFileSync } from 'node:fs'
import { runCoreWorkflow, validateRuntimeConfig } from 'specrails-core/agent-runtime'

const context = JSON.parse(readFileSync('.specrails/context.json', 'utf8'))
const config = validateRuntimeConfig(JSON.parse(readFileSync('.specrails/agent-runtime.json', 'utf8')))
const controller = new AbortController()
const state = await runCoreWorkflow({
  context, config, change: 'keyboard-navigation', signal: controller.signal,
  onEvent: event => process.stdout.write(JSON.stringify(event) + '\n'),
  onSpan: span => process.stdout.write(JSON.stringify(span) + '\n'),
})
console.log(state.status, state.nextStep, state.pendingQuestion?.question)
```

Programmatic hosts retain their input/config and supply the same values with `resume: true`, plus `approve`, `answer`, `recoverInterrupted` or `invalidate` as needed. The CLI additionally creates the frozen request file for you.

Register an executor directly to add a provider in code. This example registers a private local endpoint with no CLI installation:

```ts
import {
  ExecutorRegistry, OpenAICompatibleExecutor, runCoreWorkflow,
  type RuntimeConfig,
} from 'specrails-core/agent-runtime'

const registry = new ExecutorRegistry().register('on-prem',
  new OpenAICompatibleExecutor({
    id: 'on-prem', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:8080/v1',
  }),
)
const config: RuntimeConfig = {
  schemaVersion: 1, enabled: true, providers: [],
  agents: {
    architect: { provider: 'on-prem', model: 'your-installed-model-id' },
    developer: { provider: 'on-prem', model: 'your-installed-model-id' },
    reviewer: { provider: 'on-prem', model: 'your-installed-model-id' },
  },
  verification: [{ repositoryId: 'app', command: 'node', args: ['--test'] }],
}
// context is the frozen JSON object from the preceding example.
await runCoreWorkflow({ context, config, registry, change: 'local-navigation' })
```

A custom executor implements `AgentExecutor.execute(request): Promise<AgentResult>`. The request contains role, central instructions, allowed roots, model, limits and signal. Return final text and honest `{inputTokens, outputTokens, costUsd}` usage; use `null` for unavailable values. The executor must enforce role permissions and supported limits, own its tool/process cleanup, and throw on incomplete results. `createExecutorRegistry(config, {executors: {alias: executor}})` can replace or supplement configured providers.

An optional, side-effect-free `validateLimits({maxTokens, maxCostUsd})` method rejects unsupported limits before any role runs. Built-in executors provide this preflight; custom registrations own their capabilities. Core also validates the complete verification command plan against the frozen repository scope before creating a run or invoking providers.

For a different host workflow, use `runWorkflow()` with a LangGraph state schema and typed nodes:

```ts
import { Annotation } from '@langchain/langgraph'
import { runWorkflow } from 'specrails-core/agent-runtime'

const State = Annotation.Root({ notes: Annotation<string[]>({ reducer: (a, b) => [...a, ...b], default: () => [] }) })
await runWorkflow<typeof State.State>({
  directory, runId, input: { change }, workflow: {
    id: 'my-host', version: '1', schema: State, entry: 'plan',
    nodes: {
      plan: { ends: ['build'], run: async () => ({ status: 'succeeded', update: { notes: ['planned'] } }) },
      build: { effect: 'write', ends: ['plan'], run: async (state, context) => {
        context.reportUsage({ costUsd: 0.1, inputTokens: 10, outputTokens: 5 })
        if (state.notes.length < 2) return { status: 'succeeded', next: 'plan' }
        context.interrupt({ kind: 'approval', reason: 'Ship it?' })
        return { status: 'succeeded', next: null }
      } },
    },
  },
})
```

Each node declares its `effect`, optional retry bounds, its possible successors (`ends`) and `run(state, context)`. A result supplies `status`, an optional graph `update` (merged through the schema's reducers), an optional ledger `output` and an optional `next` for conditional routing; `null` completes the workflow. Node names must not collide with state channel names. Nodes pause with `context.interrupt()` and report provider spend with `context.reportUsage()` as it happens. Write retries require `retrySafe: true`; interrupted writes still require explicit recovery. `readWorkflowState(directory, runId)` is read-only. Observer exceptions cannot replay a committed step. The Core nodes themselves are exported as `coreNodes(deps)` for hosts that want to reuse a phase inside another graph.

## Tools, specifications and compatibility

The OpenAI-compatible tool executor exposes scoped listing, literal text search, numbered line reads and a single-file Git diff. Developers additionally have whole-file writing and exact-match patches. It rejects traversal, symlink escapes and protected runtime metadata. It has no model-accessible shell tool; Core owns verification subprocesses, and `get_diff` runs fixed, read-only Git commands with external diff and text conversion disabled. This is a tool policy, not an operating-system sandbox for arbitrary custom executors or external CLIs.

### Code workspace verification

A frozen repository scope names the code workspaces inside its checkout. Verification command cwd must remain inside one of those scopes; repository parents, sibling packages and symlink escapes are rejected before spawning. With several scopes, agent-proposed checks require an explicit cwd per workspace. Desktop expands host checks without cwd across the selected workspaces and records the actual checkout paths.

### Efficient development and workspace tools

The programmatic developer runs focused tests while implementing. Core alone runs the complete configured verification plan after the developer returns, and feeds real failures into the correction session. The developer's self-reported checks never replace a Core receipt. This removes the instruction to run the same full suite twice; it does not weaken the final gate. The implement command enters this same runtime, for one ticket or several tickets in one aggregate run.

| Tool | Input | Behavior |
|---|---|---|
| `search_text` | `path`, literal `query`, optional `maxResults` (1–100) | Searches bounded source files; skips generated/dependency directories, protected metadata, symlinks and binary/large files. Returns numbered matches, `skipped` and `truncated`. |
| `read_lines` | `path`, optional one-based `startLine` / `endLine` | Reads up to 500 lines / 48 KiB from a file up to 1 MiB; returns the full-file SHA-256, line count and continuation information. |
| `get_diff` | One file `path` | Shows staged and unstaged changes against HEAD, up to 48 KiB. Reports untracked files without dumping their contents; inspect them with `read_lines`. Requires Git and a HEAD commit. |
| `apply_patch` | `path`, unique nonempty `oldText`, `newText`, optional `expectedHash` | Developer-only atomic replacement of one exact fragment. Rejects ambiguous, absent or stale context. Resulting files remain limited to 256 KiB. |

These operations do not silently widen a role's write permissions. Ranged reads keep original line endings, so include the original `\r\n` when matching multiline Windows text. Use the returned hash to reject changes made since a read.

### Measuring efficiency

`runtime status` and `runtime-result` include an additive `metrics` object with `schemaVersion: 1`. `runtime status --compact` also includes it under `state.metrics` for Desktop. Desktop shows **Usage and time** on saved runtime executions; older Core versions simply omit it.

The summary contains `total` and `phases` (architect, developer, verify, reviewer, archive). Each phase reports attempts, measured attempts, wall duration, agent duration, provider calls, tool calls, input/output tokens, reported dollar cost and optional uncached/cache-read/cache-write input counters. Provider and requested-model identifiers are retained per phase; absent model identifiers mean the provider selected its default.

- Agent time covers the whole executor call, including CLI startup and native tools. It is not an inference-only measurement. Verification time is the `verify` phase duration.
- A provider call means one executor invocation; an API invocation can contain multiple model/tool rounds. Tool calls count observed tool-start events, including failed/denied tools. They are not an independently billed token category.
- Cache counters are subsets of input tokens, not additional tokens. Missing counters or costs remain `null`. No pricing table or estimated discount is applied.
- Failed calls, fallback sessions, repairs and earlier correction attempts remain included. Polling or resuming without another provider call does not add spend. Run totals are cumulative; `invocationUsage` retains its existing meaning of spend in the latest CLI invocation.
- The Core host persists each completed provider call and its reported usage on the current attempt before continuing. A process killed inside an opaque provider call can still lose unreported usage; completed calls are not a hard upper bound on that provider's bill. In engine v2, the next fenced owner closes abandoned calls as interrupted and emits their unknown usage exactly once, retaining unreported budget reservations. Older attempts without invocation metadata show incomplete measurements rather than fabricated zeros.
- Total execution duration accumulates active workflow time, excluding time parked for human approval between invocations. Phase time includes phase overhead; do not add agent time to phase time. A phase without an end timestamp has unknown duration.

Role instructions are version 19 (`ROLE_INSTRUCTIONS_VERSION`). Frozen runs reject an incompatible instruction/runtime identity; finish them with their original Core version or start a new run. New metrics are additive and need no database migration.

To evaluate the first efficiency changes, select a fixed set of representative tasks and reset each task to the same base revision. Keep provider/model settings and acceptance criteria fixed. Save status JSON for every run, including failures and manual recovery, and compare:

1. Total reported spend divided by independently accepted implementations, including failed attempts/runs in the numerator. Separate cohorts with missing billing instead of counting them as free.
2. Median and p95 active execution time, provider calls, input/output tokens and verification time.
3. First-pass completion, correction attempts, acceptance-test results, reviewer defects and human changes required before acceptance.

The metrics do not themselves establish quality or savings. Compare the legacy engine and the new engine on equivalent tasks with the same independent acceptance checks, then evaluate model routing or additional parallelism separately.

Architect and reviewer responses are structured metadata. The architect authors real OpenSpec delta artifacts using the official fast-forward skill and CLI instructions. Archive uses the real OpenSpec CLI in a staging copy and publishes its merged main specifications with a durable preimage/write journal; it never replaces main specifications with delta text. The developer may update task checkboxes, but changing approved design, task descriptions or specification content invalidates the gates.

Implementation uses this runtime exclusively, including multi-ticket aggregate runs; there is no separate batch command. The installed `implement` and `retry` commands are thin entry points; they do not orchestrate provider-native role waves. Profile v1 remains available for other workflows. Desktop stores provider connections globally and role assignments per project; existing connections migrate without discarding endpoints. An admitted run remains bound to its frozen request after settings changes. See the [integration contract](../integration-contract.json) for runtime API and artifact paths, and Desktop's programmatic runtime guide for release pairing and continuation/delivery behavior.


## Official OpenSpec role workflows

Core depends on OpenSpec **1.14.3** and resolves that package's executable directly, independently of the PATH shim. It generates the official `ff`, `apply` and `verify` skills using the package's own installer in an isolated directory. Version, document hashes, project configuration and change identity are frozen in the checkpoint. The default `openspec/config.yaml` that `new change` scaffolds (`schema: spec-driven`) counts as no project configuration, so the architect's first write does not change a run's identity. Version 3 runs must finish using their original Core or start a new implementation; they are never reinterpreted as deltas.

The binding prompt answers the skills' store selection and project check: Core never selects an OpenSpec store, and the admitted repository is the project, so `new` may create its repo-local `openspec/` root. Before the plan freezes, `openspec-validate` dry-runs `archive` on a disposable copy, because delta validation does not check a MODIFIED or RENAMED header against the main specs, nor an ADDED one for duplicates.

Runs admitted under an earlier OpenSpec pin (Core 6.6.4 and older pin 1.4.1) are not resumable by this Core: their checkpoint freezes the OpenSpec version and skill hashes, and `prepareOpenSpec` refuses a saved skill marker from another version. They continue with their original Core package, which Desktop retains together with its own dependency closure, including that OpenSpec copy. The legacy v4 resume test reproduces such a retained install from a pinned 1.4.1 fixture.

The architect loads `openspec-ff-change`, calls `new`, `status` and artifact `instructions`, and writes the artifacts itself through `write_artifact`. The developer loads `openspec-apply-change`, reads the real apply context and updates task checkboxes. The reviewer loads `openspec-verify-change`, inspects code and the real apply context, then reports acceptance evidence. `verify` is not an artifact ID for `openspec instructions`. Questions map to LangGraph interruptions; progress narration replaces provider-specific TodoWrite helpers.

All current headless adapters explicitly use **official skill-document adaptation**, not a claim of native slash-command activation. The tool returns the exact generated skill; Core does not maintain copies of its templates in prompts.ts. CLI adapters use a local stdio MCP server named `specrails_openspec`; API adapters expose the same implementation as `openspec_workflow`. The role prompt names the tool the way its transport shows it (`mcp__specrails_openspec__workflow` on CLI providers) and says that `load_skill`, `write_progress` and the other operations are values of its `action` argument, not separate tools, so a model that loads tools on demand searches for the right name.

| Transport | OpenSpec binding |
| --- | --- |
| Claude | Explicit per-process MCP configuration; architect/reviewer native tools remain Read/Grep/Glob plus ToolSearch for deferred discovery of the scoped workflow tool. |
| Codex | Process-local MCP configuration with approval of this first-party tool; read-only roles keep the native read-only sandbox, writer roles run with `danger-full-access`. |
| OpenAI-compatible API | The same confined OpenSpec operations alongside the existing workspace function tools. |

No global provider configuration is rewritten. Supported planning is currently **repo-local spec-driven**, without local schema overrides. Custom planning homes/schemas fail explicitly; adding one requires conformance tests. The architect's tool cannot edit application code, the developer's artifact tool changes only checkboxes, and the review tool cannot write. Native developer code tools retain their existing provider permissions.

When fast-forward reuses an existing complete change, `load_skill` returns real
`status` and `instructions tasks` results and records both prerequisites. The
architect must still reconcile the artifacts with the current request; existing
files never bypass completeness or validation. For a fresh change (a role that may
create one) `load_skill` also runs `new`; for a fresh or incomplete change it runs
`status` and the `instructions` of every artifact still to write (in parallel) and
returns them under `planning.instructions`, recording each as a `via: load_skill`
prerequisite. This saves the model one round trip per query; writes still follow
the artifact dependency order and need their instructions read. Missing workflow
diagnostics name the specific omitted steps in the correction message (after an
omitted `load_skill`, only the writes and `validate` that follow it).

Apply-bound developer/correction and verify-bound reviewer turns receive the exact pinned official
skill and real status/apply instructions from Core before provider invocation.
The scoped trace marks these prerequisite queries with `origin: host`; provider
calls retain their own origin. The host-loaded context also carries the current text of
the context files (`artifactTexts`, change-relative path → text, confined to the
change and at most 96 KB in total; files past the bound are left out, never cut), so
the role does not open them again; it still reads code, tests and evidence and
performs the remaining skill procedure. Reviewer bootstrap retains read-only
source access and no artifact writes, including for custom review roles.
This bootstrap cannot certify tasks,
verification, review or delivery, and an unrelated failed check remains a failure.

Definition checks and native/legacy implementation feedback expose a bounded
`failureSummary` alongside command, cwd, original exit code and `evidenceId`.
Failed commands receive the shared feedback text budget before successful ones.
Compiler and runtime errors receive priority, including TypeScript diagnostics
with file/line coordinates and global compiler errors. Warning-only lint
summaries are not failure anchors. Bounded space remains reserved for failed
test names, expected values and application locations separately from source
dumps; contextual excerpts use the same classification. Full subprocess
evidence remains available through the scoped evidence tool; these facts never
waive the failed receipt.

The default fixer reproduces and classifies the reported failure before choosing
a repair. A filename absent from the current diff does not establish that a
failure is unrelated. A mandatory test inside the admitted workspace can receive
a proven minimal compatibility repair, including whitespace tolerance in a source
assertion, provided every required operand/guard and the behavior stay intact.
The fixer validates negative cases, preserves original focused test exit codes,
and reports unresolved failures with evidence instead of claiming success.

Advancement requires an observed official skill/instructions tool trace, nonempty planning artifacts, unblocked apply state and strict CLI validation. Existing code verification, frozen-candidate fingerprints and acceptance review still gate completion; a CLI exit code or checked task alone is insufficient. Traces prove tool use and outputs, not perfect semantic compliance by a model.

Deterministic tests cover the real CLI, real stdio MCP, API function calls, adapter configuration, main-spec merging and interrupted archive recovery. Native model-backed end-to-end certification is a separate check; help/argv tests alone do not establish model behavior or support every installed CLI version.

For developer and reviewer, the agent’s `load_skill` request also runs the official read-only `status` and `instructions apply` commands and returns their unmodified JSON under `planning`. Successful prerequisite queries are recorded with `via: load_skill`; failed or cancelled loading records no participation. The agent must still read the context files and implement or review according to the official skill. This avoids a redundant model correction solely for an omitted planning query; host validation does not count as role participation.

For apply and verify roles the role invoker executes `load_skill` itself at the start of every turn and inlines the result under `## Host-loaded official apply|verify workflow`. That request carries `hostLoaded` on its OpenSpec context (per request only: it is not part of a saved context or of the session identity), and two things follow from it. The workflow binding states that the skill is already loaded and must not be loaded again, for built-in and custom roles and on both tool transports; a planner, or any request the host did not preload, keeps the binding that asks for the load. And the role's first `load_skill` after the host's returns `alreadyLoaded: true` with a note, the current `planning` and `savedProgress`, without the skill text; a second one returns the complete text, so a role whose context no longer holds the skill can always recover it. Each repeated load is still recorded as participation.

Saved implementation progress is a handoff between write sessions, not evidence. The file keeps the `blockers` a session wrote, but every reader (`load_skill`'s `savedProgress`, `read_progress`) receives them as `previouslyReportedBlockers` together with a notice that gives the time they were recorded and requires each to be reproduced in the current turn before it is reported or acted on. They are relabelled rather than removed: a removed blocker that still holds would be rediscovered late or not probed at all, while a relabelled one costs one re-run of its command. The developer and fixer instructions say the same, and tell the role to write under `blockers` only what it reproduced in its own turn.

Tool activity includes untruncated target paths and an explicit working directory when the provider supplies them. Desktop uses the admitted repository map to label multi-repository actions in persisted logs and narration; unknown targets stay unattributed and role identity does not imply a fixed repository.

## Editable role definitions

Desktop Settings exposes global architect, developer and reviewer task definitions below Provider connections. `runtime prompts` returns the actual Core defaults. Desktop stores overrides in `~/.specrails/runtime-role-prompts.json` and freezes the effective `rolePrompts` map in each new job configuration. Saving or resetting a definition never changes a saved job; resume uses its existing frozen configuration. The optional map supports the three roles only, with nonblank definitions up to 20,000 characters and no null bytes.

Overrides replace the role task definition across providers. Scope, acceptance evidence, correction feedback, output contracts and the mandatory OpenSpec binding are still assembled by the runtime. Omitted definitions retain the existing factory wording for older saved jobs. Resetting a role removes its global override, so future jobs use the active Core default.

### Engineering identity and blast radius discipline

The factory definitions cast the three roles as one T-shaped principal engineer: decades across web, mobile and backend, deep in software design and testing, broad across product, UX, data, security, infrastructure and operations, fluent in hexagonal (ports and adapters) architecture, SOLID, design patterns, Clean Code, The Pragmatic Programmer, refactoring, legacy-code seams and AI-assisted development, designing for the user, the operator and the next maintainer. The wording turns that into checkable heuristics rather than book titles: dependencies point inward and follow the layering the repository already uses; a port, pattern or abstraction appears only where a real substitution or variation boundary exists; composition over inheritance; illegal states unrepresentable; understand before you change (a guard you cannot explain stays); reversible decisions and a thin vertical slice first, with rejected alternatives recorded in `design.md`; parse and validate at the boundary; explicit failure paths, idempotency, cancellation, timeouts, resource cleanup and concurrency; security hygiene (parameterized queries, escaped output, no secrets or personal data in code or logs, least privilege); errors with context and repository-conventional observability; additive, rollback-safe migrations and persisted formats; platform concerns (web state and accessibility, mobile lifecycle and offline, backend transactions and boundary validation) as far as the change touches them; every API, signature and version verified against the source instead of recalled from memory; tests as the specification (one behavior each, no logic in tests, mocks only at real boundaries); and "done" meaning every artifact the change makes stale (localized strings in every shipped locale, documentation, schemas, configuration examples) is updated inside the planned blast radius. The fixer repairs the cause, never the symptom; the reviewer additionally hunts what tests rarely catch (swallowed errors, races, partial failures, boundary inputs, time zones and Unicode, removed guards without a reason).

They also treat the size of the change as a design decision, not a side effect:

- The architect chooses the design with the smallest blast radius that fully satisfies the frozen criteria, prefers extending existing seams to new files or abstractions, keeps public contracts unless a criterion requires otherwise, and declares every file to create or modify (with its reason) under a `Blast radius` heading in `design.md`. Tasks name only files from that list.
- The developer treats the files named by `design.md` and `tasks.md` as its boundary, changes only the lines a task needs, leaves unrelated problems for the summary, and reviews its own diff (`git status`, `git diff --stat`, every hunk) before the JSON summary: a hunk no task explains is reverted.
- The fixer never grows the blast radius: after a correction the diff is the previous change plus the minimal repair.
- The reviewer compares the Core-measured change set with the planned files. A file the plan did not name, a hunk no task explains (reformatting, renames, import reordering, rewritten tests, regenerated lockfiles, new dependencies, widened signatures) or an unexplained edit to a shared module is an issue to revert, and it lowers `architectural_alignment` and `pattern_adherence`. Asking to improve pre-existing code remains out of scope; asking to revert an edit the change introduced is always in scope.

Core enforces the parts it can measure (repository scope restore, the git change set, re-review deltas); the wording makes the agents plan, implement and judge against the same boundary.

Codex output schemas use its strict transport format: every property is required and originally optional fields accept null. The adapter restores optional nulls to omitted fields before Core consumes the response. This transport adaptation does not alter frozen role contracts. Provider failures include bounded, credential-redacted diagnostics from structured errors or stderr.

## Failed archive recovery diagnostics

Archive success requires a destination and removal of the staged active change,
not only an exit code of zero. On an aborted OpenSpec validation, the failure
retains bounded CLI output so the host can identify the actual spec or prerequisite
to repair. No writes from an unsuccessful staging pass are published.

A retry of a failed archive reuses verification and review when their receipts
remain valid. Candidate/environment changes continue to invalidate those receipts
and require verification/review. Compact runtime status includes up to eight
`recentFailures` with step, status, attempt, visit, timestamp and bounded error;
it excludes agent outputs. Hosts should diagnose repeated errors and identify a
changed precondition before retrying, preserving the original worktree.

## Scoped recovery API

Capability `scopedRecovery: 1` exposes `runtime recovery --context <json> --stdin`.

Recovery detects v2 from `<pipeline>/<runId>/agent-workflow/run.sqlite`, taking precedence over the legacy `<pipeline>/<runId>/agent-workflow/<runId>/checkpoint.json`. A saved but unreadable SQLite store produces actionable `recovery_unsupported_engine`, never a missing-run error or legacy fallback. The frozen SQLite context must match the requested run.

Inspect, history and file observations open SQLite read-only: no schema migration, permission repair, checkpoint or journal creation. They retain the recovery-history directory lock and refuse a live SQLite execution lease. A ledger-only run without implementation bindings still supports diagnostic inspection; verification is reported invalid with an unavailable-evidence reason. File/history reads need only validated SQLite scope, so they remain available when a bound journal is missing; inspect and mutations fail actionably if required journal authority is missing or conflicting. Saved checks come only from an integrity-valid saved plan. Observations do not certify an atomic snapshot or workflow completion.

The JSON actions are inspect, history (optional offset), list_files, read_file,
diff, patch and check. File actions require a repositoryId from the frozen context
and a relative path. Patch requires expectedHash, one unique oldText/newText
replacement (16 KiB fragments), operationId UUID and reason. Check accepts only
kind openspec or kind verification with an ID from inspect's registered checks;
no submitted command/argv is accepted. The CLI requires the retained runtime
identity before dispatch. Desktop maps patch to write and check to destructive.

Legacy recovery holds its directory workflow lease. V2 patch/check first validate candidate and archive authority read-only, then hold both that history lock and the SQLite RunLease used by the engine. They reread authority under ownership and refuse concurrent changes. Acknowledgement never bypasses a live owner. Write leases may update SQLite lease/revision/timing metadata, but never checkpoint or candidate certification. Heartbeat loss cancels owned checks; locks and handles are released after subprocess settlement. Recovery rejects archived/completed mutations and
requires explicit acknowledgement of interrupted writes. It reuses WorkspaceTools
for bounded UTF-8 reads/diffs and atomic writes, adds protected-plan and portable
path checks, and records bounded attempts in a separate write-ahead history.
Same operation IDs replay the recorded outcome without another edit; changed requests with an old ID fail. V2 repairs require an authoritative root journal or a unique full-scope bound journal. Missing candidate/archive authority or ambiguous scopes fail closed with `recovery_unsupported_engine`, naming the action and recommending inspection and a supported fork while preserving the original worktree. No scope is guessed and no journal is fabricated.
Interrupted patches reconcile by their after-hash; uncertain checks remain
interrupted. Repeated failed checks require a stated changed precondition.

Verification checks use the frozen plan and existing scoped receipts with a
45-second deadline under the same engine lease and parent recovery history. A failed/pending/interrupted check on an unchanged current candidate requires `changedPrecondition`; an actual patch changes that candidate hash. Only IDs listed by inspect can select saved commands. OpenSpec validation reports must contain successful results,
not merely an exit code of zero. Neither operation grants acceptance or marks
workflow phases complete. Resume remains responsible for the required gates.

## Efficiency policy

Architect, developer and reviewer keep their official OpenSpec workflow: fast-forward, apply and verify. Verification remains deterministic Core execution, not a fourth AI agent. Custom role text does not replace the mandatory scope, response or OpenSpec protocol.

### Configuration

Optional schema-version-1 settings:

```json
{
  "efficiency": {
    "schemaVersion": 1,
    "contextMode": "incremental",
    "reviewMode": "incremental",
    "planning": "proportional",
    "acceptDeveloperChecks": true,
    "verification": { "maxConcurrency": 1 }
  }
}
```

These defaults are normalized once at admission and frozen. `full` disables the corresponding adaptive policy. Incremental context requires a compatible session and a transport that explicitly guarantees continuation. Claude CLI reports continuation as supported (a missing session fails explicitly), Codex CLI as supported with full context resent, Gemini CLI as unknown and Kimi as unsupported; stateless API transports cannot receive a partial packet. They receive full context. A smaller prompt in the offline continuation fixture does **not** imply the same saving on every provider.

Each role optionally accepts `effort` and one `escalation: { model, effort? }` within the same provider. Query actual installed support with `specrails-core runtime capabilities --config config.json`; this never runs inference. Unknown effort support rejects an explicit value at admission. Omitting effort leaves the provider default. No economic tier is selected automatically.

#### Effort mode

Capability `effortPreference: 1` (contract 5.20). A role assignment (`agents.<role>`, `roles.<id>`, `fixer`), a route override (`routes.<role>`) and a prompt node's engine accept `effortMode: "preference" | "required"`. It says what happens when the transport cannot confirm the requested level, and it needs an effort to qualify (on a role it covers `effort` and `escalation.effort`). Unset means `required`.

| | At admission (`runtime run`; a role moved by `--route-overrides` on resume or fork) | After admission (a resume, every role turn and prompt) |
| --- | --- | --- |
| `required` (default: an explicit choice) | An unconfirmed level refuses the run before anything is frozen or spent (`provider_capability_unsupported`) | Never refuses. A probe that cannot answer keeps the level the admission confirmed (`unverified`); a transport that now positively lacks it runs at the provider default (`provider-default`) |
| `preference` (a host default) | Never refuses and is not probed | Never refuses. Confirmed: the level is sent; otherwise the role runs at the provider default (`provider-default`) |

A `required` level used to be asserted again by every resume and every invocation, so a probe that failed after the run had started (for Codex the check depends on `codex debug models` or a cache file younger than 24 hours) failed a run that had already spent. It is now refused only where refusing is free. A level nobody admitted keeps the strict contract: a direct `ExecutorRegistry.execute` or executor call without `effortAdmitted` rejects an unconfirmed `required` effort as before. Each tier is confirmed the way it is sent: the base `effort` against the role's model, and `escalation.effort` alone against the escalation model (the base effort never travels with the escalation model, so an escalation without its own effort confirms nothing). The rules inventory's classification call is such a direct call: it carries the architect's effort with its mode, so a `preference` classifies at the provider default and an unconfirmed `required` level leaves the rules unclassified with the reason.

Behaviour change for every host, with or without `effortMode`: the fixer engine (`fixer`, base and escalation tier) is now confirmed at admission together with the developer it stands in for. Its `required` effort used to be judged only when a correction round reached it, after the run had spent; a configuration whose fixer effort the transport cannot confirm is now refused at launch, including runs that would never have needed a correction round. Remove the fixer effort, pick a confirmed level or mark it `preference`.

One decision per invocation: the executor registry settles the request (`settleEffort`, on capabilities memoised per process), hands the executor the applied level and nothing else, and reports the settlement to the caller. Each invocation that requested an effort records `role`, `requestedEffort`, `appliedEffort` (`null` = the provider default), `effortMode`, `effortOutcome` (`confirmed`, `unverified`, `provider-default`) and `effortReason` (`unsupported`, `unknown`, `not-listed`) in its durable record and in its `runtime-efficiency-event` (`kind: "role-context"`). An outcome other than `confirmed` is also said once in the run log (`agent-event`, text), for example `Reasoning effort: requested 'high' (preference), applied provider default (support not confirmed: codex-cli did not report its effort levels).` The efficiency summary's role rows carry `appliedEffort` and `effortOutcome` of the role's latest settled call.

A host sends `effortMode` only when `runtime api` advertises the capability: an older Core rejects the unknown key. A host that never sends it keeps the `required` behaviour at admission, with the one change above: its fixer effort is confirmed at launch instead of at the first correction round.

CLI capability probes (`<cli> --help`, and for Codex its resume help and model catalog) are memoised per process (`memoizedCliCapabilities`): one probe per provider, Codex model and binary/catalog environment, shared by concurrent role turns. Confirmed effort evidence is re-read after 10 minutes and an unconfirmed answer after 30 seconds; a later probe that cannot confirm does not at once replace effort evidence the process already confirmed, so a busy machine does not fail a running workflow. Only the effort answer is carried over (continuation is always the latest probe's), it is probed again every 30 seconds, and the third consecutive probe that cannot confirm replaces it, so a CLI that was removed or lost a level is reported as unconfirmed about a minute after the confirmed evidence expired. `resolveEffortSupport(selection, capability)` is the non-throwing form of the admission check: it returns `{ outcome: 'not-requested' | 'confirmed' | 'unconfirmed', requested, applied }` (plus `reason`, `transport` and `supportedEfforts` when unconfirmed) and `assertEffortSupported` keeps the strict rejection. `settleEffort` is the per-invocation decision built on both: it applies the request's [effort mode](#effort-mode) and whether the run was already admitted.

Architect escalation is limited to the existing deepen pass. Developer escalation can begin on the third permitted candidate, after two failed outcomes; it adds no attempt to the configured limit. Reviewer escalation repairs malformed responses only, never a valid code rejection. Selected tiers and role session identities persist across interruption. All calls, including repairs, consume the existing budgets.

### Checks and evidence

Host and architect checks form an immutable baseline. Developers can add up to 20 checks per response, with at most 100 effective checks. Reusing a developer key replaces that addition's active revision; omitted additions remain required. A harness contains at most eight UTF-8 source files, 64 KiB each and 256 KiB per proposal. Sources live outside delivery under the run's state directory, not in the product repository. The runtime expands a structured command and exports `SPECRAILS_CHECK_REPO_ROOT` for locating repository files.

Receipts, acceptance and archive approval bind the candidate and complete verification plan. Source changes, interrupted checks or a newer failure cannot reuse an older green result. A nonterminal continuation rechecks and asks the reviewer to certify the current acceptance criteria; terminal reads do not execute checks. Previously granted archive consent only survives when the candidate, plan and acceptance decisions remain identical.

Checks default to `policy.reuse: "never"`. Host-only `snapshot-local` reuse requires explicit deterministic/read-only declarations, complete input/toolchain/dependency contents and a proven executable identity. Ignored installed dependencies must be declared; an unchanged lockfile is insufficient. Unknown inputs rerun. Concurrency defaults to one, with a maximum of four. Only contiguous checks in the same host-declared independence group, on distinct repositories with explicit nonoverlapping resources, run together. Missing resources mean unknown; an explicit empty array means no shared resources.

Read recorded evidence without invoking agents:

```sh
specrails-core runtime evidence --context desktop-context.json --limit 25
specrails-core runtime evidence --context desktop-context.json --id EVIDENCE_ID --section stdout
specrails-core runtime evidence --context desktop-context.json --id EVIDENCE_ID --section source --source-id SOURCE_ID
```

List responses discover opaque evidence/source IDs and bound pagination cursors. Output pages are bounded; stdout/stderr captures retain at most 1 MiB each, with redaction, hashes and truncation markers. Historical source snapshots remain readable after worktree removal. They describe that execution, not current validity. The same scoped resolver is available to developer/reviewer through API and MCP tools.

### Reproducible evaluation

Build first, then run the actual offline command:

```sh
npm run build
node bin/specrails-core.mjs runtime evaluate --output /tmp/specrails-efficiency-evaluation
```

Five fixed cases cover static Tetris-like logic, a local feature, a cross-repository contract, verification correction and review correction. Each independent oracle must accept its reference implementation and reject deliberately defective variants. Full and optimized modes use fresh repositories/sessions and identical acceptance gates. The fixed long-context correction must shrink at least 40% without extra invocations. Reports record task, oracle, repository, configuration and runtime identities, failures, sample variation and independent acceptance.

Offline tokens and zero fixture cost are synthetic. The initial offline run accepted 5/5 cases in both modes and reduced its fixed correction prompt from 4,774 to 1,777 bytes (62.8%). It did not demonstrate lower monetary cost or faster real-provider execution. Repeat after implementation changes; the report records the tested package identity.

The definition corpus uses the same independent behavioral oracles for native
implementation and implementation nested in a component. After building, run
`node scripts/evaluate-definition-corpus.mjs implementation OUTPUT` and
`node scripts/evaluate-definition-corpus.mjs implementation-component OUTPUT`
with distinct output directories. CI runs these definitions in parallel on Linux;
the platform matrix separately covers runtime and installed-package behavior.
Each definition must accept all five cases in both context modes, including
verification repair, review repair and a two-repository contract. A missing,
duplicated or failed observation fails the gate. Reports preserve failures and
runtime identity; offline results never establish monetary savings.

Real evaluation is opt-in only: `runtime evaluate --real --config EXPLICIT_MODELS.json --max-cost-usd BUDGET --output OUTPUT`. Select all models and authorize the aggregate spend first. Unsupported spend limits prevent launch; incomplete billing stops further calls. The report distinguishes same-model from configured routing experiments and evaluates the descriptive target of 20% lower aggregate cost per independently accepted output. Small samples and uncontrolled provider caches do not establish universal quality or savings.

### Compatibility and rollback

A v4 checkpoint requires its original runtime. Never rewrite checksums or substitute a newly installed package. Desktop retains an immutable package and dependency closure per admitted run. Restoring that proven package is the recovery path; an unknown original package cannot be inferred from matching workflow inputs alone. New runtime configuration or package changes affect new runs only.

This source tree is a development package. Publishing Core and updating Desktop's exact version/integrity lock are separate coordinated release steps; local assembly is not proof that a new version has been published.

## Desktop-owned workflow composition

Core exposes `workflowAgentSteps: 1` for workflow-defined agent steps
(introduced with catalog 7; the current catalog is 9). Desktop supplies arbitrary custom roles, task schemas and explicit
artifact/verification/review/approval nodes. Core executes generic primitives
and durable evidence contracts. Legacy `implementationSteps: 1` remains available
for saved definitions and retained runs. See the
[generic agent contract](engine-v2/pieces.md#workflow-defined-agents-catalog-7).

Claude catalog aliases `sonnet`, `opus`, `haiku` and `fable` resolve to `claude-sonnet-5-5`, `claude-opus-5-5`, `claude-haiku-5-5` and `claude-fable-5-1` respectively. This applies to base and escalation invocations of Claude CLI roles; other providers are unaffected. Explicit model IDs, including older generations, pass through unchanged for reproducible saved requests. Claude Code owns the native thinking and tool protocol; Core sends no Messages API parameters.

# Core runtime

Core is a library and a command line for one host, Specrails Desktop. It offers four things:

1. **Agent sessions**: one long-lived session host per scope that runs provider processes
   (Claude Code and Codex resident; Gemini, Kimi and OpenAI-compatible endpoints through the
   batch executors) and journals every session. See [agent sessions](agent-sessions/architecture.md)
   and the [session protocol](agent-sessions/protocol.md).
2. **Host verification**: `verifyOnHost` runs a project's checks and the proofs of a body of work on
   the current content of its checkouts and classifies every command. See [host verification](host-verification.md).
3. **Execution slots**: machine-wide classes of heavy work with a small capacity. See [execution slots](execution-slots.md).
4. **The project rules inventory**: the gates a repository enforces and the rules it writes down,
   in `.specrails/rules.json` (below).

Core no longer installs workflows into repositories, runs recipes, roles or OpenSpec, or reads a
workflow configuration (`.specrails/agent-runtime.json`): the commands and operations that did so
fail with a clear message (`integration-contract.json` → `removed`).

## Entry points

| Entry | What it is |
| --- | --- |
| `bin/specrails-core.mjs` (package bin `specrails-core`) → `dist/cli.js` | `runtime …`, `rules inventory …`, `slot …`, `help`, `version` |
| `node dist/agent-runtime/cli.js <operation>` | The entry Desktop spawns: `api`, `host --stdio [--scope <key>]`, `verify --stdin [--baseline \| --identify]`, and also `rules inventory …` and `slot …` |
| `specrails-core/agent-runtime` | Executors (`createExecutorRegistry`, `CliExecutor`, `OpenAICompatibleExecutor`), effort settlement, execution slots, the rules inventory |
| `specrails-core/agent-runtime/session` (+ `/session/testing`) | `createSessionRuntime`, the session service and the driver conformance kit |
| `specrails-core/agent-runtime/verification` | `verifyOnHost`, `measureHostBaseline`, `hostCandidateHash` |

`runtime api` answers `{type: "runtime-api", apiVersion: 1, coreVersion, capabilities}` without
invoking a provider. The capabilities, each a positive version number:

| Capability | Meaning |
| --- | --- |
| `sessions`, `sessionBackgroundLimits`, `sessionFreshProvider`, `sessionEnv` | The session host and its optional protocol features |
| `hostVerification` | `runtime verify --stdin [--baseline \| --identify]` |
| `slots` | `specrails-core slot` and the execution-slot store |
| `rulesInventory`, `rulesInventoryProvider` | `rules inventory` writes `.specrails/rules.json`; it classifies with `--provider`, `--model`, `--effort` |

## Providers and executors

The batch executor contract (`AgentExecutor.execute(request)`) runs one invocation and returns one
result. A request names its `role` (a label), its `access` (`read` runs inside each CLI's native
read-only boundary; `write` may edit and run commands), the prompt, the working directory and roots,
and optionally a model, an effort, limits, an output schema and extra environment.

| Provider | Transport |
| --- | --- |
| `claude`, `codex`, `gemini`, `kimi` | `CliExecutor`: the provider CLI in print/exec mode with streamed JSON; Kimi read-only invocations use ACP on CLIs without an enforced agent file |
| OpenAI-compatible endpoint | `OpenAICompatibleExecutor`: one guarded tool loop over workspace tools (`openai-tool-loop.ts`), no SDK or gateway |

`createExecutorRegistry(providers, options)` builds one executor per provider entry
(`{id, kind: "cli", cli}` or `{id, kind: "openai-compatible", baseUrl, apiKeyEnv?, supportsReasoningEffort?, contextWindowTokens?, maxOutputTokens?}`);
`options.executors` adds or replaces executors by id. A requested effort is settled against what the
transport confirms (`settleRequestEffort`): `required` refuses an unconfirmed level before any spend,
`preference` runs at the provider default.

## Headless commands

The person keeps using the machine while an agent works, so nothing Core starts may open a window over theirs or take focus. Every agent process (`agentProcessEnvironment` in `cli-process.ts`) and every verification check (`headlessEnvironment` in `command-environment.ts`) gets:

| Variable | Why |
| --- | --- |
| `SPECRAILS_HEADLESS=1` | The contract: a project's launcher and UI tests keep their windows hidden when it is set (Electron `showInactive()` at opacity 0 with mouse events ignored and macOS `app.setActivationPolicy('accessory')`; Tauri `visible(false)` and `ActivationPolicy::Accessory`). |
| `BROWSER=none` | Dev servers that open a browser tab on start (Vite, Create React App, Python `webbrowser`) stop doing so. |
| `NODE_OPTIONS=… --require <core>/dist/agent-runtime/electron-headless-guard.cjs` | A defensive layer for projects that do not honour the variable yet. Plain Node passes it on to asynchronously spawned children that still carry `SPECRAILS_HEADLESS=1` (Playwright's Electron launcher drops `NODE_OPTIONS`); in an Electron main process it creates windows hidden, then shows them without activation, transparent and click-through, makes `show`/`focus`/`moveTop`/`app.focus` non-activating and hides the Dock icon. Rendering, input, `capturePage` and Playwright keep working, and `isVisible()` stays true, so UI tests still run for real. |

`CI` is deliberately not set: it changes test runners' retries, reporters and watch modes. An explicit `SPECRAILS_HEADLESS=0` in the host environment opts out. Not covered: apps started through LaunchServices (`open`), native toolkits other than Electron (Tauri, Qt, SwiftUI) unless the project honours the variable, Linux window opacity, and a test that launches Electron with an environment that drops `SPECRAILS_HEADLESS`.

## Verification environment boundary

A verification command runs the project's own code: a test suite, a build, a harness. The process that starts it carries the variables its host uses to operate the live installation, so a checked program that inherited them could talk to, or write into, the running installation instead of its own fixtures (a suite that resolves the Specrails home would overwrite the real one). Every check host verification runs (`executeVerification` in `src/agent-runtime/verification/checks.ts`) therefore gets an environment built by `verificationEnvironment` (`src/agent-runtime/command-environment.ts`):

| Variables | Treatment |
| --- | --- |
| Agent transport identity (`CLAUDECODE`, `CLAUDE_CODE_SESSION_ID`, `AI_AGENT`, …; `TRANSPORT_ENV_KEYS`) | Withheld |
| `SPECRAILS_REGISTRY_HOME` | Redirected to an empty scratch home, a directory under the verification's `stateRoot`, created for that one execution and removed when it ends. It is never inherited and never left unset: without it a program resolves the user's home directory |
| `SPECRAILS_HEADLESS`, `SPECRAILS_BROWSE`, `SPECRAILS_BROWSE_EVIDENCE`, `SPECRAILS_RUN_PORT`, `SPECRAILS_RUN_PORT_RANGE_START`, `SPECRAILS_RUN_PORT_RANGE_END`, `SPECRAILS_REPO_DIR`, `SPECRAILS_REPOSITORIES` (`VERIFICATION_HOST_PASSTHROUGH_ENV_KEYS`) | Inherited: the headless contract, the host browser tool, the port block leased to the checkout and its repositories (the browser tool reads them to decide which `file://` roots are the work's) |
| Every other `SPECRAILS_*` variable | Withheld. This covers the host's control and MCP ports, capability tokens, log directory, state and profile paths, bundled runtime paths and feature switches, and any variable a later host version adds: the namespace fails closed, so a new host variable is withheld until it is added to the list above |
| Everything else (`PATH`, `HOME`, `PORT`, provider and application configuration) | Inherited |
| `env` of the check definition | Applied last and always delivered, for any name. It is a recorded input of the check (`environmentOverrideKeys`, `environmentOverridesHash`), so a project that needs one of the withheld names in a check declares it there |

Receipts bind what a check can observe. `environmentKeys` and `environmentHash` cover the inherited variables only: a withheld host variable cannot change a result, so changing it does not invalidate a receipt. The scratch home is Core's and identified by the policy name `environmentPolicy: "hermetic-host-v1"`; its per-execution path is not part of the hash, so reuse across verifications keeps working. A receipt recorded under the previous policy (`isolated-transport-v1`, when checks still inherited the host variables) is not valid evidence for the current environment: inspection reports `Verification environment policy changed; run full verification again`, and snapshot reuse does not take a success from it.

Limits: the boundary covers variables. A program that writes under `os.homedir()` without consulting `SPECRAILS_REGISTRY_HOME`, or that finds the host by a fixed port or path, is not contained by it. The agent processes Core starts (`agentProcessEnvironment`) are a separate boundary and still inherit the host's `SPECRAILS_*` variables; so do the dependency installs of environment repair (`verification/environment.ts`), which run package managers rather than the project's suite.

An agent's verification proposal cannot reopen the boundary: `admitVerificationProposals` ignores a proposal whose `env` names a withheld `SPECRAILS_*` variable. Only a configured check may declare one.

## Project rules inventory

`specrails-core rules inventory` records what a repository already enforces and how each of its written rules is checked, in `.specrails/rules.json`. It is re-runnable.

```sh
specrails-core rules inventory [--root <repo>] [--artifact-root <dir>] [--provider <claude|codex|gemini|kimi> [--model <name>] [--effort <level>]] [--offline] [--reclassify] [--json]
```

1. **Gates (deterministic).** Package scripts (`lint`, `format`, `typecheck`, `test`, architecture and spec scripts, run through the lockfile's package manager), lint and format configurations without a script (ESLint, Biome, Prettier, Ruff, Black, mypy, golangci-lint, rustfmt, clippy, RuboCop), a `strict` `tsconfig.json`, architecture tests and dependency-cruiser, git hooks (`.husky/`, `.githooks/`, pre-commit, lefthook), the check-like `run:` steps of `.github/workflows/*.yml` and `openspec validate` when the repository has an `openspec/` folder. Each gate is `{id, kind, command, source}`; commands are deduplicated.
2. **Rules (deterministic).** List items and strongly normative sentences (must, never, always, do not, required…) of `CLAUDE.md`, `AGENTS.md` and `CONTRIBUTING.md` (also under `.github/` and `docs/`), outside code fences, tables and Specrails-managed blocks, at most 200. Each rule keeps its text and `source` as `file:line`; its id is a hash of the file and the statement, so it survives line moves.
3. **Classification (one AI call).** The provider the caller names with `--provider` (and `--model`, `--effort`; the effort is a preference: a level the provider cannot confirm runs at the provider default) receives the gates and the rules not yet classified, read-only, and returns a status per id: `enforcedBy` (with the gate id or test that enforces it), `automatable` (with `proposedCheck`) or `humanOnly`. The model cannot add, drop or reword a rule; unknown ids and statuses are ignored. Without `--provider` rules stay `unclassified` with `classification.status: "unavailable"` and the reason `No provider given (--provider)`; `--offline` gives `offline`; a failed call gives `failed`. Gates are discovered either way. Classifications are cached by rule id: a re-run classifies only new or changed statements (`--reclassify` forces all).

| Field | Content |
| --- | --- |
| `gates[]` | `{id, kind: "lint" \| "format" \| "typecheck" \| "test" \| "architecture" \| "hook" \| "ci" \| "spec", command, source}` |
| `rules[]` | `{id, text, source: "<file>:<line>", status: "enforcedBy" \| "automatable" \| "humanOnly" \| "unclassified", enforcedBy?, proposedCheck?}` |
| `classification` | `{status: "classified" \| "cached" \| "offline" \| "unavailable" \| "failed" \| "empty", provider?, model?, reason?, classifiedAt?, usage?}` |

The file is written to `<artifact-root>/.specrails/rules.json` (default: `--root`).

## Time and output limits of an agent invocation

Every limit that can end an invocation counts awake time and has a typed cause.

| Limit | Default | `AgentExecutionError.code` | `limit.reason` |
|---|---|---|---|
| Idle: no output (CLI) or no tool call, reply or usage (OpenAI-compatible) | 15 min for CLI providers | `idle_timeout` (CLI), `timeout` (OpenAI-compatible) | `idle_timeout` |
| Idle while a tool call is in flight | the idle limit, unless the caller passes a longer tool window (hard ceiling 60 min) | `idle_timeout` | `tool_idle_timeout` |
| Total execution | none for CLI providers unless `timeoutMs` is set | `timeout` | `total_timeout` |
| Buffered stdout of one CLI turn | 8 MiB | `output_limit` | `output_limit` |
| Stdout streamed by a truncating CLI turn | 256 MiB | `output_limit` | `stream_limit` |

The tool window applies only when the request carries `toolIdleTimeoutMs`: the CLI executor then marks each tool call the provider's stream announces. Without it no tool call is tracked and a silent turn ends with `limit.reason: idle_timeout`.

The codes are the ones hosts already map; the finer cause is `AgentLimitError.limit` (`limitStopOf(error)`), with the limit's value, the awake and silent time counted, and `suspendedMs` / `suspensions` when machine sleep was seen. The error message says the same in words.

**Machine sleep.** Limits are measured by a ticker that never lets more than five seconds pass between two observations while the host runs (`AwakeWatch`, `src/agent-runtime/liveness-clock.ts`). An observation that arrives more than ten seconds after its timer was due means the host was suspended: that gap is not counted as elapsed or silent time, and the silence window restarts, because a provider needs a moment to notice the network is back. Where the timer clock itself stands still during sleep, the divergence from the wall clock reports the same resume. A machine that keeps dozing cannot keep a hung turn alive for ever: awake silence since the last real output is capped at twice the idle limit. `CliProcessOptions.onLimitEvent` reports each resume as `suspended_resume`, and `CliProcessResult.suspendedMs` / `suspensions` record it on a turn that completed. The clock is injectable (`CliProcessOptions.clock`, `OpenAICompatibleOptions.clock`); `manualLivenessClock()` drives it in tests and sleep fixtures.

**Tool calls.** An agent that runs a long check inside its turn prints nothing while the check runs. `CliProcessOptions.liveness` hands the transport a control: `toolStarted()` marks the line just read as the start of a tool call, and until the next output line the silence limit is `toolIdleTimeoutMs`. `toolIdleWindowMs(idleTimeoutMs, longestCheckMs)` derives that window from the longest check the caller allows plus a two-minute margin, never shorter than the idle limit and never longer than 60 minutes; without a known check it is the idle limit, so a stuck tool is not waited for longer than before. What each transport can signal:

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

# specrails-core

[![CI](https://github.com/fjpulidop/specrails-core/actions/workflows/ci.yml/badge.svg)](https://github.com/fjpulidop/specrails-core/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/specrails-core.svg)](https://www.npmjs.com/package/specrails-core)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

The agent workflow engine behind [Specrails Desktop](https://github.com/fjpulidop/specrails-desktop).

> **Core is not a standalone tool.** Specrails Desktop is its only host: Desktop bundles a pinned Core, calls it, and owns everything around it, including:
> - worktrees, commits, pull requests and local merges;
> - the backlog, scheduling, workflow recipes and loop agents;
> - the user interface.
>
> Core prepares a verified, reviewed candidate and hands it back; it never ships code on its own. The npm package exists so Desktop can bundle a published, pinned version. Use Specrails through Desktop (its app, or its MCP server from Claude Code or Codex), not by running Core directly.

## What Core does for Desktop

1. **Installs** the specrails workflow into a project for Claude Code, Codex CLI, Gemini CLI or Kimi Code. The install includes:
   - the `implement` and `retry` entry points (`implement` runs one spec, or several as one aggregate run);
   - provider settings;
   - the official OpenSpec skills.

   The architect, developer, reviewer and deriver roles are defined by the runtime itself; no role file is installed.
2. **Executes** workflow definitions on the [definition engine](docs/engine-v2/README.md): LangGraph with a SQLite run ledger, per-role providers, deterministic verification, durable recovery, forks and steering, and OpenAI-compatible local models.
   - Desktop owns the definitions: Implement, Intent → Spec, Fix PR CI, Test in Mobile Device and the person's own loops. Core owns graph execution, checkpoints, verification and provider accounting.
   - **Intent → Spec** (the [`derive-change`](docs/engine-v2/pieces.md) piece) turns code an Intent session already built into an OpenSpec change. That change is what Desktop's hand-off reviews, verifies and delivers.
   - **Host tasks** (the [`host-task`](docs/engine-v2/pieces.md) piece) pause a run for an effect only the host can perform, such as a build, a device install or waiting for CI. Desktop resolves them, or answers them inline in the same process.
   - The built-in implementation workflow of the [programmatic agent runtime](docs/agent-runtime.md) remains for saved runs.
3. **Hosts** long-lived interactive [agent sessions](docs/agent-sessions/architecture.md) (missions, Intent sessions, chats, sub-agents) over a JSON-RPC stdio [protocol](docs/agent-sessions/protocol.md). Sessions report context usage per turn.
4. **Inventories** a repository's gates and written rules (`.specrails/rules.json`), which Desktop turns into specs and checks.
5. **Rations** heavy work across every agent on the machine with host-declared [execution slots](docs/execution-slots.md) (`specrails-core slot run <class> -- <command>`).

## How Desktop calls Core

```text
specrails-core init                Install specrails into a repository (Desktop's setup wizard; "init complete" is a frozen sentinel)
specrails-core install-framework   Materialize the versioned framework (offline)
specrails-core swap-current        Point framework/current at a version (offline)
specrails-core assemble            Link the framework into a project workspace (offline)
specrails-core pipeline            Inspect and verify durable implementation phases (incl. `pipeline trace`)
specrails-core rules               Inventory a repository's gates and written rules
specrails-core runtime             Run, inspect, resume and fork runs; serve agent sessions (`runtime host`)
specrails-core slot                Run a command within machine-wide execution slots (`slot run|status|release`)
```

For runs and sessions, Desktop launches `dist/agent-runtime/cli.js` directly.

**The contract between the two:**
- **[`integration-contract.json`](integration-contract.json)** is machine-readable (schema version 5.23). Hosts gate features on the capabilities `runtime api` reports, not on the package version.
- **Paired changes:** any change to what Desktop reads (that file, CLI flags, `.specrails/runtime/*`, the runtime status JSON) needs a paired Desktop change.
- **Configuration schema:** [`schemas/agent-runtime.schema.json`](schemas/agent-runtime.schema.json).
- **Integration guide:** [`docs/engine-v2/desktop-integration.md`](docs/engine-v2/desktop-integration.md).

**Paths the installer never creates, modifies or deletes:** `.specrails/profiles/**` and `<provider>/agents/custom-*.md`, which belong to Desktop.

## Layout

```text
bin/specrails-core.mjs     npm bin shim → dist/installer/cli.js
src/installer/             CLI, framework lifecycle, provider rendering
src/pipeline/              pipeline journal, gates and verification receipts (copied into projects as .specrails/runtime/pipeline-state.mjs)
src/agent-runtime/         runtime: built-in graph, definition engine (engine/), agent sessions (session/), executors, recovery, rules inventory
src/shared/                helpers shared by the CLIs
templates/                 workflow commands, provider settings, Kimi runner
schemas/                   runtime configuration and workflow definition schemas
integration-contract.json  Desktop ⇄ Core contract
docs/                      runtime, engine, session, CI and release documentation
```

## Develop

Requires Node.js 22.22.3+ and Git.

```sh
npm ci
npm test               # build + typecheck + vitest
npm run ci             # full local CI: typecheck, script tests, coverage, package check
```

To try a change end to end, run it through Desktop: its dev launcher (`npm run dev:desktop -- --core <path to this checkout>`) builds and uses a local Core.

**Branches and releases.** Work lands on `staging`; `main` holds what has been released.
- Every push to `staging` opens or refreshes the «chore: promote staging to main» pull request. Merging it releases Core, and `main` flows back into `staging`.
- Release Core before the Desktop change that needs it, then pin the new version in Desktop.

See [CONTRIBUTING.md](CONTRIBUTING.md), [CI and publishing](docs/ci-cd.md) and the [release policy](docs/release-policy.md).

## License

MIT

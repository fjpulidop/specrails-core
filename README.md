# specrails-core

[![CI](https://github.com/fjpulidop/specrails-core/actions/workflows/ci.yml/badge.svg)](https://github.com/fjpulidop/specrails-core/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/specrails-core.svg)](https://www.npmjs.com/package/specrails-core)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

The runtime behind [Specrails Desktop](https://github.com/fjpulidop/specrails-desktop): agent sessions, host verification, execution slots and the project rules inventory.

> **Core is not a standalone tool.** Specrails Desktop is its only host: Desktop bundles a pinned Core, calls it, and owns everything around it, including:
> - worktrees, commits, pull requests and local merges;
> - the backlog, specs, scheduling and the agent harness;
> - the user interface.
>
> The npm package exists so Desktop can bundle a published, pinned version. Use Specrails through Desktop (its app, or its MCP server from Claude Code or Codex), not by running Core directly.

## What Core does for Desktop

1. **Hosts** long-lived interactive [agent sessions](docs/agent-sessions/architecture.md) over a JSON-RPC stdio [protocol](docs/agent-sessions/protocol.md): Claude Code and Codex as resident processes; Gemini, Kimi and OpenAI-compatible endpoints through the batch executors. Sessions report usage and context per turn and survive a host restart.
2. **Verifies** a body of work on the host ([host verification](docs/host-verification.md)): the project's checks, the agent's proposed checks and one proof per acceptance criterion, each classified as passed, new, preexisting, flaky, environment or not run, with environment repair and a baseline of the unchanged code.
3. **Rations** heavy work across every agent on the machine with host-declared [execution slots](docs/execution-slots.md) (`specrails-core slot run <class> -- <command>`).
4. **Inventories** a repository's gates and written rules (`.specrails/rules.json`), classified by the provider the caller names.

Core no longer installs workflows, runs recipes, roles or OpenSpec, or reads a workflow configuration. See [the runtime documentation](docs/agent-runtime.md).

## How Desktop calls Core

```text
node dist/agent-runtime/cli.js api                         What this Core offers (capabilities)
node dist/agent-runtime/cli.js host --stdio --scope <key>  The session host
node dist/agent-runtime/cli.js verify --stdin [--baseline | --identify]
node dist/agent-runtime/cli.js rules inventory --root <repo> [--provider <id> --model <name>]
specrails-core slot run <class> -- <command>               Machine-wide execution slots (also slot status | release)
```

The package bin `specrails-core` takes the same commands (`runtime api|host|verify`, `rules`, `slot`, `help`, `version`). A removed command (`init`, `install-framework`, `swap-current`, `assemble`, `pipeline`, and the run operations of `runtime`) fails with a message that says so.

**The contract between the two:**
- **[`integration-contract.json`](integration-contract.json)** is machine-readable (schema version 6.0). Hosts gate features on the capabilities `runtime api` reports, not on the package version.
- **Paired changes:** any change to what Desktop reads (that file, CLI flags, runtime JSON output, the session protocol) needs a paired Desktop change.

## Layout

```text
bin/specrails-core.mjs     npm bin shim → dist/cli.js
src/cli.ts                 the package bin's dispatcher: runtime, rules, slot
src/agent-runtime/         executors, runtime CLI (cli.ts), execution slots, rules inventory
  session/                 agent session runtime: domain, application, drivers, journal, host
  verification/            host verification: checks, baseline, flakes, environment repair, proposals
src/shared/                helpers shared by both (argument parsing, Specrails home, secret redaction)
integration-contract.json  Desktop ⇄ Core contract
docs/                      runtime, session, verification, slots, CI and release documentation
openspec/                  the change records of Core's own development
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

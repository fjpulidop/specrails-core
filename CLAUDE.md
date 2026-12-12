# specrails-core

Agent workflow engine for specrails-desktop: a deterministic installer that renders the specrails workflow for Claude Code, Codex, Gemini CLI and Kimi Code, plus the programmatic agent runtime that executes implementations. Desktop is the only host; there is no standalone product surface.

## Stack

| Layer | Tech |
|-------|------|
| CLI + installer | TypeScript (ESM, strict), Node ≥ 22.22.3, macOS/Linux/Windows |
| Runtime | @langchain/langgraph state graph, provider CLI executors, OpenAI-compatible chat loop |
| Specs | OpenSpec (pinned in `pinned-versions.json`) |
| Tests | vitest (OS × Node CI matrix) |

## Layout

```
bin/specrails-core.mjs        npm bin shim → dist/installer/cli.js
src/installer/
  cli.ts                      single dispatcher: init, install-framework, swap-current, assemble, pipeline, rules, runtime, slot
  commands/                   init + offline framework lifecycle
  phases/                     prereqs, provider detection, scaffold (provider rendering), manifest, install-config
  util/                       fs, exec, git, registry, install transaction, logger
src/pipeline/pipeline-state.ts  pipeline journal, gates and verification receipts; Node built-ins only because it is copied into projects as .specrails/runtime/pipeline-state.mjs
src/agent-runtime/            runtime: workflow engine, graph nodes/roles, executors, compact loop, recovery, CLI, project rules inventory (.specrails/rules.json)
src/shared/                   helpers shared by the CLIs (argument parsing, Specrails home, secret redaction)
templates/                    implement/retry commands, provider settings, Kimi runner (roles are runtime-defined, never templated)
integration-contract.json     Desktop ⇄ Core contract (schemaVersion 5.23)
```

## Commands

```bash
npm ci
npm run build          # src/ → dist/
npm test               # build + typecheck + vitest
npm run ci             # typecheck, script tests, coverage, package check
```

## Conventions

- Dependency direction is `shared ← pipeline ← agent-runtime ← installer`, enforced by `src/architecture.test.ts`. The installer loads the runtime lazily for the `runtime` command only.
- The agent session runtime (`src/agent-runtime/session/`) is layered `domain ← application ← drivers | journal | host ← index.ts ← cli.ts`; provider vocabulary stays in its driver folder. See [docs/agent-sessions/architecture.md](docs/agent-sessions/architecture.md).
- Conventional commits (`feat:`, `fix:`, `docs:`, `chore:`); kebab-case files; tests next to their subject as `*.test.ts`.
- Spawn processes through `src/installer/util/exec.ts` or `src/agent-runtime/cli-process.ts` (Windows quoting and tree-kill); never assume POSIX paths.
- `templates/commands/specrails/*.md` are the single source for every provider's workflow entry points.
- Any change to the files Desktop reads (`integration-contract.json`, CLI flags, `.specrails/runtime/*`, runtime status JSON) needs a paired Desktop change.

## Contracts with Desktop

- Reserved paths the installer never creates, modifies or deletes: `.specrails/profiles/**` and `<provider>/agents/custom-*.md` (Desktop-owned). The installer no longer creates `<provider>/agents/`; it only prunes stale framework-owned `sr-*` role files an older Core left there. Audited by `src/installer/__tests__/reserved-paths.test.ts`.
- `init complete` is a frozen sentinel line matched by Desktop's setup wizard.
- The runtime requires host-owned delivery (`ownership.git: "host"`).

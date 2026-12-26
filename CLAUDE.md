# specrails-core

The runtime behind specrails-desktop: agent sessions, host verification, execution slots and the project rules inventory. Desktop is the only host; there is no standalone product surface. Core no longer installs workflows, runs recipes, roles or OpenSpec.

## Stack

| Layer | Tech |
|-------|------|
| CLI + runtime | TypeScript (ESM, strict), Node ≥ 22.22.3, macOS/Linux/Windows |
| Sessions | JSON-RPC over stdio, SQLite journal (`node:sqlite`), provider CLI drivers |
| Executors | provider CLIs (Claude, Codex, Gemini, Kimi) and an OpenAI-compatible tool loop |
| Tests | vitest (OS × Node CI matrix) |

## Layout

```
bin/specrails-core.mjs        npm bin shim → dist/cli.js
src/cli.ts                    the bin's dispatcher: runtime, rules, slot, help, version (removed commands fail with a message)
src/agent-runtime/
  cli.ts                      runtime entry Desktop spawns: api, host, verify (+ rules inventory, slot when run directly)
  session/                    agent session runtime
  verification/               host verification (checks, baseline, flakes, environment repair, proposals, slots)
  *executor*.ts, cli-process  provider executors and process handling
  execution-slots.ts, slot-cli.ts   machine-wide execution slots
  project-rules.ts            rules inventory (.specrails/rules.json)
src/shared/                   helpers shared by the CLIs (argument parsing, Specrails home, secret redaction, canonical JSON)
integration-contract.json     Desktop ⇄ Core contract (schemaVersion 6.1)
openspec/                     change records of Core's own development
```

## Commands

```bash
npm ci
npm run build          # src/ → dist/ (dist is cleaned first)
npm test               # build + typecheck + vitest
npm run ci             # typecheck, script tests, coverage, package check
```

## Conventions

- Dependency direction is `shared ← agent-runtime ← src/cli.ts`, enforced by `src/architecture.test.ts`; host verification uses only its own folder, the command environment, the liveness clock, execution slots and `shared/`.
- The agent session runtime (`src/agent-runtime/session/`) is layered `domain ← application ← drivers | journal | host ← index.ts ← cli.ts`; provider vocabulary stays in its driver folder. See [docs/agent-sessions/architecture.md](docs/agent-sessions/architecture.md).
- Conventional commits (`feat:`, `fix:`, `docs:`, `chore:`); kebab-case files; tests next to their subject as `*.test.ts`.
- Spawn processes through `src/agent-runtime/cli-process.ts` or the session drivers' `common/process.ts` (Windows quoting and tree-kill); never assume POSIX paths.
- Any change to what Desktop reads (`integration-contract.json`, CLI flags, runtime JSON output, the session protocol) needs a paired Desktop change.

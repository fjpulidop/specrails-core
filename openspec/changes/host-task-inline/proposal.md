## Why

A definition that runs a few short host tasks in a row (Desktop's Test in Mobile Device: build the app, put it on a simulator) pays a full Core process start and run reopen for each one: the run exits 2 on the host task, the host performs it and starts `runtime resume --host-result`. Measured on Desktop (2026-11-29), that is 1.2–1.7 s per task, about a fifth of a warm run that otherwise takes 8–12 s.

## What Changes

- `runtime run` / `runtime resume` accept `--host-tasks inline`. At each pause with a pending host-task interrupt the process emits a `runtime-host-task` line (the pending host-task items, revision, event cursor) and waits for one JSON line on standard input: `{interruptId, result}` (the `--host-result` body, validated the same way) resumes the run in the same process.
- `{release: true}`, a closed standard input or a stop signal ends the process with the run paused (exit 2), exactly as without the flag; the host resumes it later with `--host-result`. Recovery, idempotency and forks are unchanged.
- One `runtime-result` per process, at its end.
- Capability `hostTaskInline: 1`; contract 5.18 (additive).

## Impact

- `src/agent-runtime/engine/cli.ts`, `src/agent-runtime/cli.ts` (capability), `integration-contract.json`, docs.
- Desktop opts in per task (short tasks only) behind the capability; an older Core or an older Desktop keeps the paused path.

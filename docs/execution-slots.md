# Execution slots

Several agents on one machine can start heavy work at the same moment: builds, full test suites, emulators. Each run works in its own worktree, but they all share the same CPU, memory and devices. Execution slots ration that work. A host declares a **class** of work with a small capacity. Before a process starts that kind of work, it takes one slot of the class. While every slot is held, it waits in line.

Core gives no class a meaning and ships no built-in class. The host decides which classes exist and which commands use them. For example, the host may offer a generic `heavy` preset with capacity 2. Machine-wide [verification turns](agent-runtime.md) are one fixed class built on the same primitive (see [Verification turns](#verification-turns)).

Source: `src/agent-runtime/execution-slots.ts` (the primitive) and `src/agent-runtime/slot-cli.ts` (the `slot` command). Contract: `agentRuntime.slots` in [`integration-contract.json`](../integration-contract.json), capability `slots: 1` in `runtime api`.

## Running a command in a slot

```sh
specrails-core slot run heavy -- ./scripts/test-all
specrails-core slot run heavy,exclusive --max-wait 600 --label "end-to-end suite" -- ./scripts/e2e --all
specrails-core slot status [--json]
specrails-core slot release --stale [--json]
```

`slot run` does the following:

1. It takes one slot of each named class. With several classes, it always takes them in sorted order, so two commands that name the same classes in a different order never deadlock.
2. It runs the command in its own process group and passes its exit code through.
3. It forwards SIGINT, SIGTERM and SIGHUP to the group, and releases the slots when the command ends.

While it waits, it reports its position on stderr:

```text
slot: waiting for heavy: position 2/3, held by ./scripts/test-all since 14:02:11 (3m 5s)
slot: acquired heavy after 212 s
```

| Exit status | Meaning |
|---|---|
| the command's own | It ran (128+n when signal n ended it) |
| 75 | `--max-wait` (or the class's `maxWaitSec`) passed before every slot was free |
| 64 | Bad arguments |
| 126 / 127 | The command could not be started |
| 70 | Core failed before the command ran |

Some details of `slot run`:

- **Labels.** The holder label shown to others is `--label`, else `SPECRAILS_SLOT_LABEL`, else the command line.
- **Scope lookup.** A bare class name is looked up first in the project scope (`--scope`, else `SPECRAILS_SLOT_SCOPE`), then in `machine`. To name one class exactly, write `<scope>/<class>`.
- **Undeclared classes.** An undeclared class, or one whose `class.json` is invalid, runs immediately with a warning. A missing declaration never blocks work.
- **Terminal input.** On POSIX, a terminal stdin is not passed on to the command. The command runs in a background process group, and reading the terminal from there would stop it.

## Declaring classes (host)

Hosts declare classes in this layout:

```text
~/.specrails/execution-slots/            (SPECRAILS_SLOTS_ROOT overrides it)
  <scope>/<class>/class.json             {"name": "heavy", "capacity": 2, "scope": "machine", "maxWaitSec": 1800}
  <scope>/<class>/slot-<n>/owner.json    {pid, host, since, label?, token, childPid?, pgid?}
  <scope>/<class>/queue/<ts>-<pid>-<n>.json
  <scope>/<class>/.bell
```

- `scope` is a project slug or `machine`. Class names use lowercase letters, digits and `-` (at most 64 characters). `capacity` is an integer from 1 to 16. `maxWaitSec` is the default longest wait for an acquisition that names the class.
- The host writes `class.json`, either itself or with `declareSlotClass` from `specrails-core/agent-runtime`. Core never writes it.
- To show live holders and queues, the host reads `slot status --json` or calls `slotStatus()`. Both are read-only.

## How it works

**Slots.** A slot is a directory created atomically (`mkdir`). Its `owner.json` names the holder. A holder is alive while one of these holds:

- Its own process lives.
- Once its command has started, the command's process group lives (POSIX).
- On Windows, which has no process groups: the command lives, or a process it started directly.

So on POSIX a wrapper killed with SIGKILL while its command runs keeps the slot, and the slot is freed only when the command is gone too. On Windows, Node puts the command in a job object that closes with the wrapper, so a killed wrapper takes its command with it and the slot frees at once; either way the slot is held exactly while the command runs. A dead holder, a slot directory left without an owner for 30 s, and a dead waiter's ticket are reclaimed by the next waiter or by `slot release --stale`. A record from another host that shares the home directory is never judged.

**Queue.** Every waiter writes a ticket. Ticket names are fixed-width (time, pid, sequence), so sorting them gives arrival order. A waiter takes a free slot only when its position among the live tickets is below the number of free slots. Slots therefore go out first come, first served, whatever the timing of wake-ups.

**Wake-ups.** Waiters wake through `fs.watch` on the class's `.bell` file and poll every 2 s besides, because a crash changes no file. Every release, reclaim and ticket removal rewrites the bell in place. Core watches that file and not the directory: on macOS, a watched directory goes through FSEvents, whose teardown can block a process for seconds and delay its exit, while a watched file uses kqueue.

**Nesting.** A process inside a holder of a class passes through instead of waiting for its own enclosing work. That is the case when:

- its environment names the held slot: `SPECRAILS_SLOT_HELD=<scope>/<class>@<token>`, which `slot run` sets for its command and which nested commands hand on;
- or it descends from the command a holder runs.

Descending from the holder process alone is not enough. A process that holds a slot in-process (a library caller of `acquireSlots`) also starts unrelated work. It passes `lease.childEnvironment()` to the work that belongs inside the slot.

Nesting cannot prevent every deadlock. Consider a command that holds `b`, whose child asks for `a,b`, while another process holds `a` and waits for `b`: that still deadlocks. Name every class a command needs at the outermost level, or set a maximum wait.

## Library

```ts
import { acquireSlots } from 'specrails-core/agent-runtime'

const lease = await acquireSlots(['heavy'], { signal, maxWaitMs: 600_000, label: 'build', onQueue: event => report(event) })
try { await runWith(lease.childEnvironment()) } finally { lease.release() }
```

`acquireSlots` behaves as follows:

- It rejects with `AbortError` when the signal aborts, and with `SlotWaitTimeoutError` (`code: 'slot_max_wait'`) when the wait passes. Either way it holds nothing afterwards.
- `lease.attachChild(pid, { group })` records the command, so the slot outlives the caller's own process while that command runs.
- Releases also run on process exit.

## Verification turns

`acquireVerificationSlot` (the engine's `verify` piece) keeps its own root, `<home>/.specrails/verification-slots/slot-<n>`, and `SPECRAILS_VERIFY_SLOTS`. It is one anonymous class of this primitive:

- Waiters queue first come, first served under `queue/`.
- Older Cores that share the machine still read and reclaim its `slot-<n>/owner.json`.
- A verification nested in a run that holds a turn still runs within it (the holder process counts as enclosing here).

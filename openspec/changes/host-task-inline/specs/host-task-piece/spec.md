## ADDED Requirements

### Requirement: Hosts can resolve host tasks without the process exiting

`runtime run` and `runtime resume` SHALL accept `--host-tasks inline`. With it, a run that pauses with at least one pending `host-task` interrupt SHALL emit `{type: runtime-host-task, engineVersion: 2, runId, interrupts, revision, eventCursor}` and wait for one JSON line on standard input. A reply `{interruptId, result}` naming a pending host-task interrupt SHALL be validated like a `--host-result` file and resume the run in the same process. A reply `{release: true}`, a closed standard input or a stop signal SHALL end the process with the run paused (exit 2), as without the flag. The process SHALL emit exactly one `runtime-result`, at its end. Any other `--host-tasks` value SHALL be `invalid_arguments`.

#### Scenario: Two host tasks in one process

- **WHEN** a host runs a definition with two host-task visits with `--host-tasks inline` and answers each `runtime-host-task` line
- **THEN** the run finishes in that process with one `runtime-result`

#### Scenario: The host lets the run pause

- **WHEN** the host replies `{release: true}` or closes standard input
- **THEN** the process exits 2 with the run paused on the same interrupt, and `runtime resume --interrupt-id <id> --host-result <file>` resumes it

#### Scenario: An invalid inline result

- **WHEN** the reply's result has an undeclared outcome or names no pending host-task interrupt
- **THEN** the process fails with `invalid_resume` or `interrupt_not_found` and nothing is persisted

## 1. Core

- [x] 1.1 `--host-tasks inline` on run/resume: `runtime-host-task` line, stdin reply, release/close/stop leave the run paused
- [x] 1.2 Shared host result validation (file and inline)
- [x] 1.3 Capability `hostTaskInline: 1`, contract 5.18, docs
- [x] 1.4 CLI tests through dist (two tasks in one process, release, close, invalid results, bad mode)

## 2. Desktop (paired)

- [x] 2.1 Bridge opts in when the run's Core announces the capability; the run timeout stops while the host works
- [x] 2.2 Dispatcher declares the inline tasks (mobile build and delivery); long tasks (CI) keep the paused path

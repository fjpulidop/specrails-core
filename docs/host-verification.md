# Host verification

Verification a host calls directly: no recipe, no engine. Import it from
`specrails-core/agent-runtime/verification`.

```ts
import { verifyOnHost, measureHostBaseline, hostCandidateHash } from 'specrails-core/agent-runtime/verification'
```

## From another process

A host that does not load Core in its own process calls the same function through
the command line:

```
specrails-core runtime verify --stdin [--baseline | --identify]
```

The request is one JSON document on stdin: the `verifyOnHost` request without
`signal`, `onProgress` or the `flakeHistory` port (`flakeHistory` is an object keyed
by command instead). The answer is JSON lines on stdout:

```
{"type":"verification-progress","line":"…"}                          any number of them
{"type":"verification-result","outcome":{…},"flakeHistory":{…}}     the last line
```

With `--baseline` the last line is `{"type":"verification-baseline","outcome":{…}}`.
The exit code is 0 whenever the verification ran, whatever the checks said; a
request that cannot be run exits non-zero. SIGTERM or SIGINT cancels it, and the
outcome says so.

With `--identify` nothing runs: the answer is
`{"type":"verification-candidate","candidateHash":"…"}`, the identity of the content a
verification would run on. A caller uses it to tell whether a result it holds still
describes the checkouts.

## What one call does

`verifyOnHost(request)` runs, on the current content of the checkouts:

1. the **proofs**: one command per acceptance criterion (`key` names the criterion).
   Several criteria may carry the same command (a whole test file, the project's
   test script): it runs once and the result has one entry per criterion;
2. the project's own **checks**; a repository none of them covers falls back to its
   standard check (the test script of its `package.json`, pytest, `go test`, `cargo test`);
3. the checks an agent **proposed** for this change, admitted like any proposal.

Every command gets its own result, even after another one failed, and a class:

| Class | Meaning | Stops a delivery |
|---|---|---|
| `passed` | | no |
| `new` | It fails because of the change | yes |
| `preexisting` | It fails the same way on the unchanged code (needs `baseline`) | no |
| `flaky` | It failed, passed when run again, and is not a test of the change | no |
| `environment` | Something is missing on the machine and the host could not install it | yes |
| `not-run` | It has no result | yes |

`result.deliverable` is true only when the whole plan ran on this content, nothing is
`new`, `environment` or `not-run`, and the content did not move meanwhile.

## What the caller keeps

The call returns `{ result, state }`. Store `state` and pass it back:

- **Content that already passed with the same plan is not verified again.** The call
  returns the earlier result at once, with `reused: true`.
- **A failure that repeats on unchanged content is counted** in `result.repeats`
  (`result.fingerprint` identifies the content and its failing commands).
- A test the change owns that failed and then passes on the very same content is
  reported as `new`: it is intermittent.
- Setup commands run once per workspace for a given list.

## Where it writes

Evidence, receipts and scratch files go under `workspace.stateRoot`, which must be
outside every repository. Nothing is written inside a checkout.

A host that puts things of its own inside a checkout for the work to run (linked
dependencies, copied environment files, an agent's local settings) names them in
that repository's `exclude`: paths relative to the checkout, a directory covering
what is under it. They take no part in the identity of the content, so one of them
changing never makes a result stale.

## The environment

A failure that names a missing tool or dependency is repaired by the host first
(an install where the failing command runs), and the checks run again. What is still
missing afterwards comes back as `environment`, with `result.environment.blocker`
when the failure names what to do.

## The baseline

`measureHostBaseline(request)` states what the project's own checks say on the
content as it is, meant for the unchanged code: every check gets its own fact and a
red one runs twice. Proposed checks and proofs are never part of it. Pass its `facts`
as `request.baseline` so a later failure can be classed `preexisting`.

## Only part of the plan

`request.only` lists the keys to run (a proof's criterion, or a check's key). Such a
result is `scoped` and never deliverable. Asking for one criterion whose command other
criteria share runs that command and answers for the criterion asked for.

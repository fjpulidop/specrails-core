# Release channels and API policy

This policy lets a team upgrade specrails-core without surprises. It covers the npm
channels, how the Desktop ⇄ Core contract is versioned and how features are retired.
The release machinery itself is described in [CI and publishing](ci-cd.md).

## Channels

| npm dist-tag | What it points at | Who should use it |
|---|---|---|
| `latest` | Every release, published automatically by the `Release` workflow after a green CI run on `main`. | Desktop development builds and anyone who wants fixes first. |
| `stable` | A release published at least **7 days** ago, with no follow-up patch of the same minor in that week, and whose tag CI is green. Promoted **monthly**, by hand. | Teams that prefer fewer, settled upgrades. The Desktop `stable` channel pins this tag. |
| `maintenance-4` | The last 4.x release (currently `4.12.1`). | Installs pinned to Core 4 that cannot move to the current major yet. |

```sh
npm install specrails-core@stable
npm view specrails-core dist-tags
```

### Promoting `stable`

Once a month, a maintainer runs **Actions → Promote stable → Run workflow** with the version
to promote. Leave **dry_run** checked first. That run reports the guard results and does not
change npm. Then run it again with **dry_run** unchecked. The workflow
([promote-stable.yml](../.github/workflows/promote-stable.yml), script
[promote-stable.mjs](../scripts/promote-stable.mjs)) never publishes, rebuilds or tags. It
only runs `npm dist-tag add specrails-core@<version> stable`, and only when all of these hold:

- The version is a published `X.Y.Z` release and is not deprecated.
- It is not newer than `latest` and not older than the current `stable`, so `stable` never moves backwards.
- It was published at least 7 days ago.
- No newer patch of the same minor was published within 7 days of it. A quick follow-up
  patch signals an incident. For example, 6.6.4 is not eligible if 6.6.5 followed it within
  that week. A newer minor does not disqualify it.
- The `CI` push run on `main` for its `vX.Y.Z` tag commit completed successfully.

The workflow reads publish times from the npm registry document, the same data as
`npm view specrails-core time --json`.
Pick the newest version that passes. If no version qualifies, skip that month. The job shares the
`core-release` concurrency group with publication, so the two never race on npm dist-tags.
It uses the `NPM_TOKEN` secret. The token needs permission to manage dist-tags for
`specrails-core`, and is not exposed during a dry run.

A security fix can be promoted outside the monthly cadence. The 7-day window still applies.
If a vulnerability needs a faster fix, release a patch and point `stable` users to `latest` in
the advisory instead of bypassing the guard.

### 4.x maintenance

Core 4 is closed to features. `maintenance-4` receives only fixes for security issues and
for defects that break an existing 4.x install (installation, upgrade or platform
failures, such as 4.12.1's Windows path quoting); everything else is fixed on the current
major only. A maintenance fix:

- is cherry-picked from `main` when the code still matches, onto a `release/4.<minor>.<patch>`
  branch cut from the newest `v4.*` tag, and released as the next 4.x patch with its own
  `v4.*` tag and changelog entry;
- never changes the 4.x Desktop ⇄ Core contract, CLI flags or runtime output;
- is published by hand with `npm publish --tag maintenance-4`, so `latest` and `stable`
  never move back to 4.x. The automatic `Release` workflow publishes from `main` only and
  never touches this tag.

```sh
npm install specrails-core@maintenance-4
```

When 4.x maintenance ends, the end is announced in the changelog of the current major and
the tag stays on the final 4.x release. Users should plan the move to the current major
rather than rely on the tag.

## Contract versioning

`integration-contract.json` is the contract Desktop reads to negotiate with Core. Its
`schemaVersion` is `MAJOR.MINOR`:

| Change | Required bump | Commit |
|---|---|---|
| Additive: new key, provider, capability, node kind, event type, CLI operation or optional field | minor (`5.2` → `5.3`) | normal `feat:`/`fix:` |
| Removal of any key or array member (capability, node kind, event type, provider, builtin…) | major (`5.3` → `6.0`) | `!` in the header **or** a `BREAKING CHANGE:` footer |
| Change of a value's type, or a value whose meaning narrows (fewer accepted values, stricter pattern, different default behaviour) | major | `!` or `BREAKING CHANGE:` |
| Editing, adding or removing a free-text annotation: a value under a `description`, `note`, `notes` or `documentation` key | none required | normal |

Every other content change bumps `schemaVersion`. The bump tells Desktop to re-read the
contract. Annotations are documentation for humans. Desktop never parses them, so they are
exempt. Any other string is a contract value, however prose-like it reads. For example,
`agentRuntime.specificationFormat` states how specs are archived. Changing that meaning needs
at least a minor bump, and a major bump when it narrows what Desktop can rely on.

The `contract-policy` CI job runs [check-contract-bump.mjs](../scripts/check-contract-bump.mjs)
on every pull request. It compares the contract at the PR base and head:

- Content changed but `schemaVersion` did not increase: the job **fails**.
- A key or array member was removed, or a value changed type, and the major was not bumped:
  the job **fails**.
- The same breaking change with a major bump, but no `!`/`BREAKING CHANGE:` in any commit of
  the range or in the PR title: the job **fails**. The PR title counts because squash merges
  use it as the commit header.
- Other changed values are listed in the job log for review. The script cannot tell whether
  a new value narrows semantics. The author and the reviewer decide, and choose the major
  rule when in doubt.

To run the same check locally:

```sh
node scripts/check-contract-bump.mjs --base origin/main --head HEAD
```

### What Desktop can rely on

- **Gate on capabilities, not versions.** Before using a feature, Desktop checks that the
  contract advertises it, for example `agentRuntime.sessions.capabilities`,
  `agentRuntime.nodeKinds`, `agentRuntime.sessions.eventTypes` or `agentRuntime.cliOperations`.
  It degrades gracefully when the entry is absent. Unknown additions are ignored, so a
  minor bump never breaks an older Desktop.
- **Treat a higher major as incompatible.** When `schemaVersion` has a higher major than the
  one Desktop was built for, Desktop refuses that Core or falls back to its bundled Core.
- **Pair the change.** Any contract change needs a paired Desktop change (see
  [CONTRIBUTING.md](../CONTRIBUTING.md)). Desktop validates the contract in the PR that
  advances its Core pin.

## Desktop level

Desktop keeps Core up to date on its own. It installs the newest published Core that
the installed Desktop can run, so a Core release reaches users without a Desktop
release. A Core states the lowest Desktop it works with in `package.json`:

```json
"engines": {
  "node": ">=22.22.3",
  "specrails-desktop-level": ">=1"
}
```

The level is a whole number that Desktop raises when it adds something a later Core
may rely on (Desktop's `DESKTOP_LEVEL` in `server/core-package.ts`). It is not the
Desktop version, so a Core can require a Desktop that is not released yet. npm reads
only the `node` and `npm` engines, so the key changes nothing for npm itself.

- **Keep the level** when the release works with every Desktop that runs the current
  level. Capability gating covers most changes: a new capability is additive, and an
  older Desktop ignores it.
- **Raise the level** when the release stops working without something new in Desktop.
  Ship the Desktop change first, with `DESKTOP_LEVEL` raised to the same number. A
  Desktop below the new level keeps its current Core. When that Desktop updates, it
  installs the newer Core by itself.
- A version with a bad defect is withdrawn with `npm deprecate specrails-core@<version>
  "<reason>"`. Desktop never installs a deprecated version on its own.

`validateRelease` checks that the value is `>=N` and that `package-lock.json` carries the
same value. The `release-utils` tests check the same thing on every pull request.

## Deprecations

A capability, CLI flag, contract entry or runtime output that Desktop or users depend on is
not removed without warning:

1. Announce it in a release under a **Deprecations** heading in `CHANGELOG.md`. Use a
   `deprecate(<scope>): …` commit, which release-please lists in that section. Name the
   replacement and the earliest version that may remove it.
2. Keep it working for at least **two minor versions** after the announcement. For example,
   a feature deprecated in 6.7.0 still works in 6.8.x and 6.9.x. The removal is breaking, so
   it ships with `!`/`BREAKING CHANGE:` and release-please makes it a new major. Contract
   entries also need a major `schemaVersion` bump, as described above.
3. Do not promote to `stable` a release that removes something `stable` users were never warned about.

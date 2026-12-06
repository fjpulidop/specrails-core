import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { MAX_LISTED_COMMITS, PROMOTION_MARKER, commitSection, parseCommits, promotionBody } from './staging-promotion.mjs'

// The workflow runs on Linux; the fixtures use a POSIX shell `gh` stand-in.
const posixOnly = { skip: process.platform === 'win32' && 'the promotion workflow runs on Linux' }
const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'staging-promotion.mjs')
const env = { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.test', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.test', GIT_CONFIG_NOSYSTEM: '1' }
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

test('commits are grouped the way release-please reads them', () => {
  assert.equal(commitSection('feat(delivery): push after integrating'), 'feat')
  assert.equal(commitSection('fix: keep the stash'), 'fix')
  assert.equal(commitSection('perf(ci): cache'), 'perf')
  assert.equal(commitSection('feat!: drop the v1 API'), 'breaking')
  assert.equal(commitSection('refactor: rename', 'BREAKING CHANGE: the config moved'), 'breaking')
  assert.equal(commitSection('chore(release): bump pins'), 'other')
  assert.equal(commitSection('Update README'), 'other')
})

test('the body lists every section, the merge-commit rule and, for Desktop, the bundled Core', () => {
  const commits = parseCommits([
    'a'.repeat(40) + '\x1ffeat: one\x1f\x1e',
    '\n' + 'b'.repeat(40) + '\x1ffix(x): two\x1fdetail\x1e',
    '\n' + 'c'.repeat(40) + '\x1fchore: three\x1f\x1e',
  ].join(''))
  assert.deepEqual(commits.map(commit => commit.subject), ['feat: one', 'fix(x): two', 'chore: three'])
  assert.equal(commits[1].body, 'detail')
  const body = promotionBody({ commits, repository: 'owner/repo', bundledCore: true })
  assert.ok(body.startsWith(PROMOTION_MARKER))
  assert.match(body, /3 commits not released yet/)
  assert.match(body, /### Features\n- feat: one \(owner\/repo@aaaaaaaaa\)/)
  assert.match(body, /### Fixes\n- fix\(x\): two/)
  assert.match(body, /### Other changes\n- chore: three/)
  assert.match(body, /merge commit\*\* \(not squash or rebase\)/)
  assert.match(body, /bump-bundled-core\.mjs/)
  assert.doesNotMatch(promotionBody({ commits, repository: 'owner/repo' }), /bump-bundled-core/)
  const many = Array.from({ length: MAX_LISTED_COMMITS + 5 }, (_, i) => ({ sha: String(i).padStart(40, '0'), subject: `fix: ${i}`, body: '' }))
  assert.match(promotionBody({ commits: many, repository: 'r' }), /…and 5 older commits\./)
})

/** A bare origin with main and staging, a clone acting as the Actions checkout, and a fake `gh`. */
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'staging-promotion-'))
  const origin = path.join(root, 'origin.git'), work = path.join(root, 'work'), checkout = path.join(root, 'checkout'), bin = path.join(root, 'bin')
  execFileSync('git', ['init', '--bare', '-q', '-b', 'main', origin], { env })
  execFileSync('git', ['clone', '-q', origin, work], { env })
  fs.writeFileSync(path.join(work, 'a.txt'), 'a\n')
  git(work, 'add', '.'); git(work, 'commit', '-q', '-m', 'chore: base'); git(work, 'push', '-q', 'origin', 'main')
  git(work, 'push', '-q', 'origin', 'main:staging')
  execFileSync('git', ['clone', '-q', origin, checkout], { env })
  fs.mkdirSync(bin)
  // Fake gh: logs its arguments and stdin; `pr list` answers from $GH_OPEN_PR.
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh
echo "$@" >> "${root}/gh.log"
if [ "$2" = "list" ]; then if [ -n "$GH_OPEN_PR" ]; then echo "[{\\"number\\":7,\\"url\\":\\"https://example.test/pull/7\\"}]"; else echo "[]"; fi; exit 0; fi
cat > "${root}/gh-body.md"
echo "https://example.test/pull/8"
`, { mode: 0o755 })
  const run = (command, extra = {}) => spawnSync(process.execPath, [script, command], { cwd: checkout, env: { ...env, PATH: `${bin}:${process.env.PATH}`, GITHUB_REPOSITORY: 'owner/repo', ...extra }, encoding: 'utf8' })
  const commitOn = (branch, file, subject) => {
    git(work, 'fetch', '-q', 'origin'); git(work, 'switch', '-q', '-C', branch, `origin/${branch}`)
    fs.writeFileSync(path.join(work, file), `${subject}\n`); git(work, 'add', '.'); git(work, 'commit', '-q', '-m', subject); git(work, 'push', '-q', 'origin', branch)
  }
  const ghLog = () => (fs.existsSync(path.join(root, 'gh.log')) ? fs.readFileSync(path.join(root, 'gh.log'), 'utf8') : '')
  return { root, origin, work, run, commitOn, ghLog, body: () => fs.readFileSync(path.join(root, 'gh-body.md'), 'utf8'), cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}

test('pr: nothing to promote opens nothing; new work opens the pull request, later pushes refresh it', posixOnly, () => {
  const f = fixture()
  try {
    let result = f.run('pr')
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /nothing main lacks/)
    assert.equal(f.ghLog(), '')

    f.commitOn('staging', 'b.txt', 'feat: staged work')
    result = f.run('pr')
    assert.equal(result.status, 0, result.stderr)
    assert.match(f.ghLog(), /pr create --base main --head staging --title chore: promote staging to main --body-file -/)
    assert.match(f.body(), /### Features\n- feat: staged work/)

    f.commitOn('staging', 'c.txt', 'fix: more')
    result = f.run('pr', { GH_OPEN_PR: '1' })
    assert.equal(result.status, 0, result.stderr)
    assert.match(f.ghLog(), /pr edit 7 --body-file -/)
    assert.match(f.body(), /2 commits not released yet/)
  } finally { f.cleanup() }
})

test('sync: fast-forwards staging after a promotion, merges a release commit in, and is a no-op when current', posixOnly, () => {
  const f = fixture()
  try {
    f.commitOn('staging', 'b.txt', 'feat: staged work')
    // The promotion merges staging into main with a merge commit.
    git(f.work, 'fetch', '-q', 'origin'); git(f.work, 'switch', '-q', '-C', 'main', 'origin/main')
    git(f.work, 'merge', '-q', '--no-ff', '-m', 'Merge pull request #8 from owner/staging', 'origin/staging'); git(f.work, 'push', '-q', 'origin', 'main')
    let result = f.run('sync')
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /Fast-forwarded staging/)
    assert.equal(git(f.origin, 'rev-parse', 'staging'), git(f.origin, 'rev-parse', 'main'))

    // Meanwhile staging moves on, and release-please commits the release on main.
    f.commitOn('staging', 'c.txt', 'fix: after the promotion')
    f.commitOn('main', 'CHANGELOG.md', 'chore(main): release 1.1.0')
    result = f.run('sync')
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /Merged main into staging/)
    assert.equal(git(f.origin, 'merge-base', '--is-ancestor', 'main', 'staging'), '')
    assert.equal(git(f.origin, 'log', '-1', '--format=%s', 'staging'), 'chore: bring main back into staging')

    result = f.run('sync')
    assert.match(result.stdout, /already contains main/)
    // The merge back changed nothing main lacks beyond staging's own work: the
    // promotion lists only that work.
    result = f.run('pr')
    assert.match(f.body(), /1 commit not released yet/)
    assert.match(f.body(), /fix: after the promotion/)
  } finally { f.cleanup() }
})

test('sync: a conflicting main is never forced into staging; it opens a pull request instead', posixOnly, () => {
  const f = fixture()
  try {
    f.commitOn('staging', 'a.txt', 'fix: staging edit')
    f.commitOn('main', 'a.txt', 'fix: hotfix on main')
    const before = git(f.origin, 'rev-parse', 'staging')
    const result = f.run('sync')
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /conflicts with staging; opened/)
    assert.match(f.ghLog(), /pr create --base staging --head main/)
    assert.equal(git(f.origin, 'rev-parse', 'staging'), before)
  } finally { f.cleanup() }
})

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { pipelineStateDirectory, validatePipelineContext, type CommandReceipt } from '../pipeline/pipeline-state.js'
import { changeBases, recordChangeBaseAtStart } from './change-scope.js'
import { FLAKE_DISABLE_THRESHOLD, changeOwnership, commandKey, describeFlaky, failedCommands, failingTestFiles, flakeEligibility, flakeExecution, flakeSignature, recordConfirmation, sameFailingSet, unreliableCheck, type ChangeOwnership } from './verification-flake.js'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function repository(files: Record<string, string> = {}): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'flake-'))); roots.push(root)
  for (const [file, text] of Object.entries(files)) { mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); writeFileSync(path.join(root, file), text) }
  return root
}
const receipt = (output: string, extra: Partial<CommandReceipt> = {}): CommandReceipt => ({ repositoryId: 'repo', command: 'npm', args: ['test'], cwd: '.', environmentHash: '', environmentKeys: [], environmentOverrideKeys: [], environmentOverridesHash: '', exitCode: 1, durationMs: 10, output, ...extra })
const owns = (tests: string[] = [], requirements: string[] = [], known = true): ChangeOwnership => ({ known, tests: { repo: tests }, requirements })

describe('flakeSignature', () => {
  it.each([
    ['Error: listen EADDRINUSE: address already in use :::5173', 'port'],
    ['Port 3000 is already in use', 'port'],
    ['browserType.launch: Timeout 180000ms exceeded.', 'launch'],
    ['Error: connect ECONNREFUSED 127.0.0.1:4173', 'launch'],
    ['Error: Timed out waiting 60000ms from config.webServer.', 'launch'],
    ['Error: Test timed out in 5000ms.', 'timing'],
    ['Test timeout of 30000ms exceeded.', 'timing'],
    ['Error: Timeout of 2000ms exceeded. For async tests and hooks, ensure "done()" is called', 'timing'],
    ['thrown: "Exceeded timeout of 5000 ms for a test.', 'timing'],
    ['panic: test timed out after 10m0s', 'timing'],
  ])('classifies %s as %s', (output, expected) => { expect(flakeSignature(receipt(output))).toBe(expected) })

  it.each([
    'AssertionError: expected 3 to be 4',
    "src/a.ts(3,1): error TS2322: Type 'string' is not assignable to type 'number'.",
    'FAIL src/game.spec.ts\n  expect(received).toBe(expected)',
    'timeout handling works as documented',
  ])('does not call an ordinary failure a flake: %s', output => { expect(flakeSignature(receipt(output))).toBeUndefined() })
})

describe('failingTestFiles', () => {
  it('names test files relative to the repository, resolved against the command directory, and skips passing lines', () => {
    const root = repository({ 'packages/app/src/cart.test.ts': '', 'src/top.spec.ts': '', 'packages/app/src/ok.test.ts': '' })
    const output = [' ✓ src/ok.test.ts (3 tests) 5ms', ' ❯ src/cart.test.ts:12:5 (2 tests | 1 failed)', `FAIL ${path.join(root, 'src/top.spec.ts')}`, 'PASS src/top.spec.ts', 'at Object.<anonymous> (src/helper.ts:3:1)'].join('\n')
    expect(failingTestFiles(receipt(output, { cwd: path.join(root, 'packages/app') }), root).sort()).toEqual(['packages/app/src/cart.test.ts', 'src/top.spec.ts'])
  })
  it('reads a path with a short (8.3) directory name whole, as Windows prints one', () => {
    const root = repository({ 'RUNNER~1/src/top.spec.ts': '' })
    expect(failingTestFiles(receipt('FAIL ' + path.join(root, 'RUNNER~1/src/top.spec.ts')), root)).toEqual(['RUNNER~1/src/top.spec.ts'])
  })
  it('keeps a named test it cannot find on disk as printed, and returns nothing for output without test files', () => {
    const root = repository()
    expect(failingTestFiles(receipt('FAIL tests/gone_test.go'), root)).toEqual(['tests/gone_test.go'])
    expect(failingTestFiles(receipt('Error: listen EADDRINUSE: address already in use :::5173'), root)).toEqual([])
  })
})

describe('changeOwnership', () => {
  /** A checkout with one committed test, one untracked file of the host, and a context with or without a frozen base. */
  function checkout(frozen = false) {
    const root = repository({ 'src/a.test.ts': '// committed', 'src/a.ts': 'export const a = 1' })
    const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' })
    execFileSync('git', ['init', '-q', root]); git('add', '-A'); git('commit', '-q', '-m', 'base')
    writeFileSync(path.join(root, 'src/host.test.ts'), '// an untracked file the host left before the run')
    const context = validatePipelineContext({ schemaVersion: 1, runId: 'ownership', backlogRoot: root, artifactRoot: root, artifactRepositoryId: 'repo', repositories: [{ id: 'repo', name: 'Repo', path: root, ...(frozen ? { baseSha: git('rev-parse', 'HEAD').trim() } : {}) }],
      ownership: { git: 'host', backlog: 'host', worktrees: 'host' }, specs: [{ id: 1, title: 'T', description: 'D' }] })
    const develop = () => { writeFileSync(path.join(root, 'src/a.test.ts'), '// modified by the change'); writeFileSync(path.join(root, 'src/new.test.ts'), '// added by the change, untracked') }
    return { root, context, develop, base: path.join(pipelineStateDirectory(context), 'change-base.json') }
  }
  it('owns the untracked test the change added when the base was recorded at run creation, and not what the host left before', () => {
    const f = checkout()
    recordChangeBaseAtStart(f.context)
    f.develop()
    expect(changeOwnership(f.context)).toEqual({ known: true, requirements: [], tests: { repo: ['src/a.test.ts', 'src/new.test.ts'] } })
    expect(existsSync(f.base)).toBe(true)
    // Recording at start never replaces an existing record.
    recordChangeBaseAtStart(f.context)
    expect(changeOwnership(f.context).tests.repo).toEqual(['src/a.test.ts', 'src/new.test.ts'])
  })
  it('is unknown, and records nothing, when no base predates the run\'s first write', () => {
    const f = checkout()
    f.develop()
    expect(changeOwnership(f.context)).toEqual({ known: false, requirements: [], tests: {} })
    expect(existsSync(f.base)).toBe(false)
    // A base somebody records now lists the new test as pre-existing: still unknown, never "the change owns only a.test.ts".
    changeBases(f.context)
    expect(changeOwnership(f.context)).toEqual({ known: false, requirements: [], tests: {} })
  })
  it('measures against the host\'s frozen base without trusting any list of earlier untracked files', () => {
    const f = checkout(true)
    // Run creation records nothing for a repository whose base the host froze (a hand-off starts with the change already built).
    recordChangeBaseAtStart(f.context)
    expect(existsSync(f.base)).toBe(false)
    f.develop()
    // A late record exists and calls the new test pre-existing; the frozen base still counts every file that differs from it.
    changeBases(f.context)
    expect(changeOwnership(f.context)).toEqual({ known: true, requirements: [], tests: { repo: ['src/a.test.ts', 'src/host.test.ts', 'src/new.test.ts'] } })
  })
})

describe('flakeEligibility', () => {
  const root = () => repository({ 'src/old.test.ts': '// plain', 'src/new.test.ts': '// plain', 'src/tagged.test.ts': "it('[spec: cart/add-item] adds', () => {})" })
  const timeout = (file: string) => receipt(`FAIL ${file}\nError: Test timed out in 5000ms.`)

  it('never confirms a failing test the change added or modified, whatever the signature', () => {
    const verdict = flakeEligibility({ command: timeout('src/new.test.ts'), repositoryRoot: root(), ownership: owns(['src/new.test.ts']), passedEarlier: true, history: { recent: [true] } })
    expect(verdict).toMatchObject({ eligible: false, reason: 'change-owned-test', owned: ['src/new.test.ts'], signature: 'timing' })
  })
  it('never confirms a failing test that carries a requirement tag of this change', () => {
    expect(flakeEligibility({ command: timeout('src/tagged.test.ts'), repositoryRoot: root(), ownership: owns([], ['cart/add-item']) })).toMatchObject({ eligible: false, reason: 'change-owned-test', owned: ['src/tagged.test.ts'] })
    expect(flakeEligibility({ command: timeout('src/tagged.test.ts'), repositoryRoot: root(), ownership: owns([], ['cart/other']) })).toMatchObject({ eligible: true, reason: 'signature' })
  })
  it('confirms a timing, port or launch failure of a test the change does not own', () => {
    expect(flakeEligibility({ command: timeout('src/old.test.ts'), repositoryRoot: root(), ownership: owns(['src/new.test.ts']) })).toMatchObject({ eligible: true, reason: 'signature', signature: 'timing', files: ['src/old.test.ts'], owned: [] })
  })
  it('is conservative when the failure names no test: port and launch count, timing only when the change owns no test', () => {
    const unnamedTimeout = receipt('Error: Test timed out in 5000ms.'), port = receipt('Error: listen EADDRINUSE: address already in use :::5173')
    expect(flakeEligibility({ command: unnamedTimeout, repositoryRoot: root(), ownership: owns(['src/new.test.ts']) })).toMatchObject({ eligible: false, reason: 'no-flake-signal' })
    expect(flakeEligibility({ command: unnamedTimeout, repositoryRoot: root(), ownership: owns() })).toMatchObject({ eligible: true, reason: 'signature' })
    expect(flakeEligibility({ command: port, repositoryRoot: root(), ownership: owns(['src/new.test.ts']) })).toMatchObject({ eligible: true, reason: 'signature', signature: 'port' })
  })
  it('does not confirm an ordinary failure, unless the same command passed earlier on this candidate; a recorded flake of the command changes nothing', () => {
    const assertion = receipt('FAIL src/old.test.ts\nAssertionError: expected 3 to be 4')
    expect(flakeEligibility({ command: assertion, repositoryRoot: root(), ownership: owns() })).toMatchObject({ eligible: false, reason: 'no-flake-signal' })
    expect(flakeEligibility({ command: assertion, repositoryRoot: root(), ownership: owns(), passedEarlier: true })).toMatchObject({ eligible: true, reason: 'passed-earlier' })
    // A flake recorded for this command (which is usually the whole suite) never makes an ordinary failure eligible:
    // the history is per command, so it says nothing about the test that fails now.
    expect(flakeEligibility({ command: assertion, repositoryRoot: root(), ownership: owns(), history: { recent: [false, true] } })).toMatchObject({ eligible: false, reason: 'no-flake-signal' })
    expect(flakeEligibility({ command: assertion, repositoryRoot: root(), ownership: owns(), history: { recent: [true, true] } })).toMatchObject({ eligible: false, reason: 'no-flake-signal' })
    expect(flakeEligibility({ command: receipt('AssertionError: expected 3 to be 4'), repositoryRoot: root(), ownership: owns(), history: { recent: [true] } })).toMatchObject({ eligible: false, reason: 'no-flake-signal' })
  })
  it('refuses when the change cannot be measured, when this candidate already spent its confirmation, and for an unreliable check', () => {
    const port = receipt('EADDRINUSE')
    expect(flakeEligibility({ command: port, repositoryRoot: root(), ownership: owns([], [], false) })).toMatchObject({ eligible: false, reason: 'ownership-unknown' })
    expect(flakeEligibility({ command: port, repositoryRoot: root(), ownership: owns(), confirmed: true })).toMatchObject({ eligible: false, reason: 'already-confirmed' })
    expect(flakeEligibility({ command: port, repositoryRoot: root(), ownership: owns(), history: { recent: Array(FLAKE_DISABLE_THRESHOLD).fill(true) } })).toMatchObject({ eligible: false, reason: 'unreliable-check' })
  })
})

describe('flake history and evidence', () => {
  it('keeps a bounded window and calls a check unreliable at the threshold', () => {
    let history = undefined as ReturnType<typeof recordConfirmation> | undefined
    for (let i = 0; i < 14; i++) history = recordConfirmation(history, i >= 12)
    expect(history!.recent).toHaveLength(10)
    expect(unreliableCheck(history)).toBe(false)
    expect(unreliableCheck(recordConfirmation(history, true))).toBe(true)
    expect(unreliableCheck(undefined)).toBe(false)
  })
  it('identifies commands independently of the checkout location and compares failing sets', () => {
    const context = { repositories: [{ id: 'repo', name: 'Repo', path: path.join(tmpdir(), 'a') }] }
    expect(commandKey(context, { repositoryId: 'repo', command: 'npm', args: ['test'], cwd: path.join(tmpdir(), 'a', 'web') })).toBe(commandKey(context, { repositoryId: 'repo', command: 'npm', args: ['test'], cwd: 'web' }))
    expect(commandKey(context, { repositoryId: 'repo', command: 'npm', args: ['test'], cwd: path.join(tmpdir(), 'a') })).toBe(commandKey(context, { repositoryId: 'repo', command: 'npm', args: ['test'], cwd: '.' }))
    const red = receipt('x'), other = receipt('x', { args: ['run', 'lint'] }), skipped = receipt('', { exitCode: -1, disposition: 'not-run' })
    expect(failedCommands({ commands: [receipt('', { exitCode: 0 }), red, skipped] })).toEqual([red])
    expect(sameFailingSet(context, { commands: [red] }, { commands: [receipt('different text')] })).toBe(true)
    expect(sameFailingSet(context, { commands: [red] }, { commands: [other] })).toBe(false)
  })
  it('records an execution with its digest and first failure facts, and words the pass on re-run', () => {
    const first = flakeExecution('r1', receipt('AssertionError: expected 3 to be 4', { evidenceId: 'e1' })), second = flakeExecution('r2', receipt('ok', { exitCode: 0 }))
    expect(first).toMatchObject({ receiptId: 'r1', exitCode: 1, evidenceId: 'e1', facts: ['AssertionError: expected 3 to be 4'] })
    expect(first.outputDigest).toMatch(/^[a-f0-9]{64}$/)
    expect(second).not.toHaveProperty('facts')
    expect(first.outputDigest).not.toBe(second.outputDigest)
    expect(describeFlaky({ command: 'npm', args: ['test'], scope: 'confirmation', first })).toBe('`npm test` failed once (exit 1: AssertionError: expected 3 to be 4) and passed on an immediate re-run on the same unchanged candidate.')
  })
})

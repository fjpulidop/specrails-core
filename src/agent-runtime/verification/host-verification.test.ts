import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { hostCandidateHash, measureHostBaseline, verifyOnHost, type HostVerificationRequest, type HostWorkspace } from './index.js'
import type { VerificationCommand } from '../../pipeline/pipeline-state.js'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

const SCRIPTS: Record<string, string> = {
  'checks/pass.js': 'process.exit(0)\n',
  'checks/fail.js': "console.log(' FAIL  tests/old.test.js > old thing'); process.exit(1)\n",
  'checks/count.js': "require('node:fs').appendFileSync(process.env.MARK, 'x'); process.exit(0)\n",
  'checks/flaky.js': "const fs = require('node:fs'); if (!fs.existsSync(process.env.MARK)) { fs.writeFileSync(process.env.MARK, '1'); console.log('Error: listen EADDRINUSE: address already in use :::3000'); console.log(' FAIL  tests/old.test.js > old thing'); process.exit(1) } process.exit(0)\n",
  'checks/value.js': "const ok = require('node:fs').readFileSync('src/value.txt', 'utf8').trim() === 'good'; if (!ok) console.log(' FAIL  tests/value.test.js > value is good'); process.exit(ok ? 0 : 1)\n",
  'checks/format.js': "require('node:fs').writeFileSync('generated.txt', 'generated\\n'); process.exit(0)\n",
  'checks/slow-start.js': "const fs = require('node:fs'); fs.appendFileSync(process.env.MARK, 'x'); process.exit(0)\n",
  'tests/old.test.js': '// an old test\n',
  'tests/value.test.js': '// the test of the value\n',
  'src/value.txt': 'good\n',
  'generated.txt': 'stale\n',
}

interface Fixture { root: string; outside: string; workspace: HostWorkspace; git: (...args: string[]) => string; check: (script: string, extra?: Partial<VerificationCommand>) => VerificationCommand }
function fixture(files: Record<string, string> = SCRIPTS): Fixture {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'host-verify-repo-'))), outside = realpathSync(mkdtempSync(path.join(tmpdir(), 'host-verify-state-')))
  roots.push(root, outside)
  for (const [file, content] of Object.entries(files)) { mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); writeFileSync(path.join(root, file), content) }
  const git = (...args: string[]): string => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' })
  execFileSync('git', ['init', '-q', root]); git('add', '-A'); git('commit', '-q', '-m', 'base')
  const workspace: HostWorkspace = { id: 'spec-1', stateRoot: path.join(outside, 'state'), repositories: [{ id: 'repo', name: 'Repo', path: root, baseSha: git('rev-parse', 'HEAD').trim() }] }
  const check = (script: string, extra: Partial<VerificationCommand> = {}): VerificationCommand => ({ repositoryId: 'repo', command: process.execPath, args: [script], ...extra })
  return { root, outside, workspace, git, check }
}
const quiet = (request: HostVerificationRequest): HostVerificationRequest => ({ guardrails: { 'environment-repair': false }, ...request })

describe('verifyOnHost', () => {
  it('passes, is deliverable, and leaves the checkout untouched', async () => {
    const f = fixture()
    const { result, state } = await verifyOnHost(quiet({ workspace: f.workspace, checks: [f.check('checks/pass.js')], proofs: [f.check('checks/value.js', { key: 'C1' })] }))
    expect(result).toMatchObject({ status: 'passed', deliverable: true, reused: false, scoped: false, repeats: 0, counts: { passed: 2, new: 0 } })
    expect(result.checks.map(check => [check.kind, check.key === 'C1' || check.kind === 'check', check.class])).toEqual([['proof', true, 'passed'], ['check', true, 'passed']])
    expect(result.candidateHash).toBe(hostCandidateHash(f.workspace))
    expect(state.lastValid?.candidateHash).toBe(result.candidateHash)
    // Nothing of the verification lives inside the repository.
    expect(f.git('status', '--porcelain')).toBe('')
    expect(existsSync(path.join(f.root, '.specrails'))).toBe(false)
    expect(existsSync(path.join(f.workspace.stateRoot, '.specrails', 'pipeline', 'spec-1', 'receipts'))).toBe(true)
  })

  it('does not verify again content that already passed, and does once it changes', async () => {
    const f = fixture()
    const mark = path.join(f.outside, 'mark')
    const request = quiet({ workspace: f.workspace, checks: [f.check('checks/count.js', { env: { MARK: mark } })] })
    const first = await verifyOnHost(request)
    expect(readFileSync(mark, 'utf8')).toBe('x')
    const second = await verifyOnHost({ ...request, state: first.state })
    expect(second.result).toMatchObject({ status: 'passed', deliverable: true, reused: true, receiptId: first.result.receiptId })
    expect(readFileSync(mark, 'utf8')).toBe('x')
    writeFileSync(path.join(f.root, 'src/value.txt'), 'changed\n')
    const third = await verifyOnHost({ ...request, state: second.state })
    expect(third.result.reused).toBe(false)
    expect(readFileSync(mark, 'utf8')).toBe('xx')
    // Going back to content that passed needs no new run either.
    writeFileSync(path.join(f.root, 'src/value.txt'), 'good\n')
    const fourth = await verifyOnHost({ ...request, state: third.state })
    expect(fourth.result.reused).toBe(false) // the latest pass is the one kept
    expect(readFileSync(mark, 'utf8')).toBe('xxx')
  })

  it('names a failure of the change as new, counts its repeats, and resets them when the content moves', async () => {
    const f = fixture()
    writeFileSync(path.join(f.root, 'src/value.txt'), 'bad\n')
    const request = quiet({ workspace: f.workspace, checks: [f.check('checks/pass.js')], proofs: [f.check('checks/value.js', { key: 'C1' })] })
    const first = await verifyOnHost(request)
    expect(first.result).toMatchObject({ status: 'failed', deliverable: false, repeats: 1 })
    const proof = first.result.checks.find(check => check.key === 'C1')!
    expect(proof).toMatchObject({ kind: 'proof', class: 'new', exitCode: 1 })
    expect(proof.output).toContain('tests/value.test.js')
    // The other check still got its own result in the same call.
    expect(first.result.checks.find(check => check.kind === 'check')).toMatchObject({ class: 'passed' })
    const second = await verifyOnHost({ ...request, state: first.state })
    expect(second.result).toMatchObject({ status: 'failed', repeats: 2, fingerprint: first.result.fingerprint })
    writeFileSync(path.join(f.root, 'src/value.txt'), 'still bad\n')
    const third = await verifyOnHost({ ...request, state: second.state })
    expect(third.result.repeats).toBe(1)
    expect(third.result.fingerprint).not.toBe(first.result.fingerprint)
    writeFileSync(path.join(f.root, 'src/value.txt'), 'good\n')
    const fourth = await verifyOnHost({ ...request, state: third.state })
    expect(fourth.result).toMatchObject({ status: 'passed', deliverable: true, repeats: 0 })
    expect(fourth.state.lastFailure).toBeUndefined()
  })

  it('tells a failure that was already there from one the change caused', async () => {
    const f = fixture()
    const checks = [f.check('checks/fail.js'), f.check('checks/value.js')]
    const baseline = await measureHostBaseline(quiet({ workspace: f.workspace, checks }))
    expect(baseline.facts.status).toBe('red')
    expect(baseline.facts.commands.map(command => command.classification)).toEqual(['preexisting', 'green'])
    // The change breaks the second check; the first one keeps failing as it did.
    writeFileSync(path.join(f.root, 'src/value.txt'), 'bad\n')
    const broken = await verifyOnHost(quiet({ workspace: f.workspace, checks, baseline: baseline.facts }))
    expect(broken.result.status).toBe('failed')
    expect(broken.result.checks.map(check => check.class)).toEqual(['preexisting', 'new'])
    // With the change repaired, only the old failure remains: it is reported and does not stop a delivery.
    writeFileSync(path.join(f.root, 'src/value.txt'), 'good\n')
    writeFileSync(path.join(f.root, 'src/extra.txt'), 'a real change\n')
    const repaired = await verifyOnHost(quiet({ workspace: f.workspace, checks, baseline: baseline.facts, state: broken.state }))
    expect(repaired.result).toMatchObject({ status: 'passed', deliverable: true, counts: { preexisting: 1, passed: 1, new: 0 } })
    // Without a baseline the same failure is the change's.
    const blind = await verifyOnHost(quiet({ workspace: f.workspace, checks }))
    expect(blind.result.checks.map(check => check.class)).toEqual(['new', 'passed'])
  })

  it('records a pass on re-run of a test the change does not own as flaky', async () => {
    const f = fixture()
    const mark = path.join(f.outside, 'flaky-mark')
    writeFileSync(path.join(f.root, 'src/extra.txt'), 'a change that owns no test\n')
    const histories = new Map<string, { recent: boolean[] }>()
    const { result } = await verifyOnHost(quiet({ workspace: f.workspace, checks: [f.check('checks/flaky.js', { env: { MARK: mark } })],
      flakeHistory: { get: key => histories.get(key), put: (key, history) => { histories.set(key, history) } } }))
    expect(result).toMatchObject({ status: 'passed', deliverable: true, counts: { flaky: 1 } })
    expect(result.checks[0]).toMatchObject({ class: 'flaky' })
    expect(result.flaky).toHaveLength(1)
    expect(result.flaky![0]).toMatchObject({ signature: 'port', scope: 'confirmation' })
    expect([...histories.values()]).toEqual([{ recent: [true] }])
  })

  it('never calls a failing test of the change flaky', async () => {
    const f = fixture()
    const mark = path.join(f.outside, 'owned-mark')
    // The change modifies the very test the failure names.
    writeFileSync(path.join(f.root, 'tests/old.test.js'), '// the change rewrote this test\n')
    const { result } = await verifyOnHost(quiet({ workspace: f.workspace, checks: [f.check('checks/flaky.js', { env: { MARK: mark } })] }))
    expect(result.status).toBe('failed')
    expect(result.checks[0]).toMatchObject({ class: 'new' })
  })

  it('reports a missing tool as the environment, not as a defect of the change', async () => {
    const f = fixture()
    const { result } = await verifyOnHost(quiet({ workspace: f.workspace, checks: [{ repositoryId: 'repo', command: 'specrails-no-such-tool-anywhere', args: ['--version'] }] }))
    expect(result).toMatchObject({ status: 'environment', deliverable: false, repeats: 1 })
    expect(result.checks[0]).toMatchObject({ class: 'environment' })
    expect(result.checks[0]!.detail).toBeTruthy()
  })

  it('runs only the commands asked for, and such a result never certifies', async () => {
    const f = fixture()
    const mark = path.join(f.outside, 'scoped-mark')
    const request = quiet({ workspace: f.workspace, checks: [f.check('checks/count.js', { env: { MARK: mark } })], proofs: [f.check('checks/value.js', { key: 'C1' }), f.check('checks/pass.js', { key: 'C2' })] })
    const { result, state } = await verifyOnHost({ ...request, only: ['C1'] })
    expect(result).toMatchObject({ status: 'passed', scoped: true, deliverable: false })
    expect(result.checks.map(check => check.key)).toEqual(['C1'])
    expect(existsSync(mark)).toBe(false)
    expect(state.lastValid).toBeUndefined()
    await expect(verifyOnHost({ ...request, only: ['C9'] })).rejects.toThrow(/requested key/)
  })

  it('lets one command prove several criteria: it runs once and answers for each of them', async () => {
    const f = fixture()
    const mark = path.join(f.outside, 'shared-mark')
    // What an agent does with one test file: the same command line as the proof of two criteria.
    const shared = (key: string): VerificationCommand => f.check('checks/count.js', { key, env: { MARK: mark } })
    const request = quiet({ workspace: f.workspace, checks: [f.check('checks/pass.js')], proofs: [shared('C1'), shared('C2'), f.check('checks/value.js', { key: 'C3' })] })
    const { result } = await verifyOnHost(request)
    expect(result).toMatchObject({ status: 'passed', deliverable: true, scoped: false, counts: { passed: 4 } })
    expect(result.checks.map(check => [check.kind, check.kind === 'proof' ? check.key : 'check', check.class])).toEqual([['proof', 'C1', 'passed'], ['proof', 'C2', 'passed'], ['proof', 'C3', 'passed'], ['check', 'check', 'passed']])
    expect(readFileSync(mark, 'utf8')).toBe('x')
    // Asked for the second criterion alone, the shared command runs and answers for that one only.
    rmSync(mark)
    const scoped = await verifyOnHost({ ...request, only: ['C2'] })
    expect(scoped.result).toMatchObject({ status: 'passed', scoped: true, deliverable: false })
    expect(scoped.result.checks.map(check => check.key)).toEqual(['C2'])
    expect(readFileSync(mark, 'utf8')).toBe('x')
    // A criterion that gets a proof another already has changes the plan: an earlier pass is not taken for it.
    const before = await verifyOnHost(quiet({ workspace: f.workspace, checks: [f.check('checks/pass.js')], proofs: [shared('C1')] }))
    const after = await verifyOnHost(quiet({ workspace: f.workspace, checks: [f.check('checks/pass.js')], proofs: [shared('C1'), shared('C2')], state: before.state }))
    expect(after.result.reused).toBe(false)
    expect(after.result.checks.filter(check => check.kind === 'proof').map(check => check.key)).toEqual(['C1', 'C2'])
    // A failure is said for every criterion the command was to prove.
    const failing = (key: string): VerificationCommand => f.check('checks/fail.js', { key })
    const failed = await verifyOnHost(quiet({ workspace: f.workspace, proofs: [failing('C1'), failing('C2')] }))
    expect(failed.result.checks.map(check => [check.key, check.class])).toEqual([['C1', 'new'], ['C2', 'new']])
  })

  it('keeps files the checks rewrote themselves and verifies once more on them', async () => {
    const f = fixture()
    const { result } = await verifyOnHost(quiet({ workspace: f.workspace, checks: [f.check('checks/format.js')] }))
    expect(result).toMatchObject({ status: 'passed', deliverable: true })
    expect(result.adoptedOutputs).toEqual([{ repositoryId: 'repo', path: 'generated.txt', change: 'modified' }])
    expect(result.candidateHash).toBe(hostCandidateHash(f.workspace))
  })

  it('says so when no check covers the work', async () => {
    const f = fixture({ 'README.md': 'nothing to run here\n' })
    const { result } = await verifyOnHost(quiet({ workspace: f.workspace }))
    expect(result).toMatchObject({ status: 'incomplete', deliverable: false, uncoveredRepositories: ['repo'] })
    expect(result.checks).toEqual([])
  })

  it('prepares the checkout once and reports a broken preparation as the environment', async () => {
    const f = fixture()
    const mark = path.join(f.outside, 'setup-mark')
    const request = quiet({ workspace: f.workspace, checks: [f.check('checks/pass.js')], setup: [f.check('checks/slow-start.js', { env: { MARK: mark } })] })
    const first = await verifyOnHost(request)
    expect(first.result.status).toBe('passed')
    writeFileSync(path.join(f.root, 'src/value.txt'), 'changed\n')
    await verifyOnHost({ ...request, state: first.state })
    expect(readFileSync(mark, 'utf8')).toBe('x')
    const broken = await verifyOnHost(quiet({ workspace: { ...f.workspace, id: 'spec-2' }, checks: [f.check('checks/pass.js')], setup: [f.check('checks/fail.js')] }))
    expect(broken.result).toMatchObject({ status: 'environment', deliverable: false })
    expect(broken.result.environment?.blocker).toMatchObject({ kind: 'setup' })
    expect(broken.result.checks[0]).toMatchObject({ class: 'not-run' })
  })

  it('leaves out of the content what the host says it put in the checkout itself', async () => {
    const f = fixture()
    const plain = hostCandidateHash(f.workspace)
    // What a host lays in a checkout for the work to run: an agent's local settings, a linked directory.
    mkdirSync(path.join(f.root, '.agent', 'skills'), { recursive: true })
    writeFileSync(path.join(f.root, '.agent', 'settings.local.json'), '{}\n')
    writeFileSync(path.join(f.root, '.agent', 'skills', 'one.md'), 'one\n')
    expect(hostCandidateHash(f.workspace)).not.toBe(plain)
    const excluding: HostWorkspace = { ...f.workspace, repositories: [{ ...f.workspace.repositories[0]!, exclude: ['.agent/', './.agent', '../outside', '/etc'] }] }
    expect(hostCandidateHash(excluding)).toBe(plain)
    // One of them changing never makes a result stale; the work changing does.
    const first = await verifyOnHost(quiet({ workspace: excluding, checks: [f.check('checks/pass.js')] }))
    writeFileSync(path.join(f.root, '.agent', 'settings.local.json'), '{"hooks":{}}\n')
    const again = await verifyOnHost(quiet({ workspace: excluding, checks: [f.check('checks/pass.js')], state: first.state }))
    expect(again.result).toMatchObject({ reused: true, candidateHash: first.result.candidateHash })
    writeFileSync(path.join(f.root, 'src', 'value.txt'), 'other\n')
    expect(hostCandidateHash(excluding)).not.toBe(plain)
  })

  it('refuses a proof without its criterion and a state root inside a repository', async () => {
    const f = fixture()
    await expect(verifyOnHost(quiet({ workspace: f.workspace, proofs: [f.check('checks/pass.js')] }))).rejects.toThrow(/criterion/)
    await expect(verifyOnHost(quiet({ workspace: { ...f.workspace, stateRoot: path.join(f.root, '.state') }, checks: [f.check('checks/pass.js')] }))).rejects.toThrow(/outside every repository/)
  })
})

describe('measureHostBaseline', () => {
  it('gives every check its own fact and never runs proofs', async () => {
    const f = fixture()
    const mark = path.join(f.outside, 'baseline-mark')
    const outcome = await measureHostBaseline(quiet({ workspace: f.workspace, checks: [f.check('checks/pass.js'), f.check('checks/fail.js')], proofs: [f.check('checks/count.js', { key: 'C1', env: { MARK: mark } })] }))
    expect(outcome.facts.commands.map(command => command.classification)).toEqual(['green', 'preexisting'])
    expect(outcome.facts.commands[1]!.failureSet).toBeTruthy()
    expect(existsSync(mark)).toBe(false)
    expect(outcome.candidateHash).toBe(hostCandidateHash(f.workspace))
  })
})

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { baselineInputIdentity, candidateContentIdentity, candidateManifest, candidateManifestHash, fingerprintCandidate, pipelineStateDirectory, validatePipelineContext, type CommandReceipt, type VerificationCommand, type VerificationReceipt } from '../../../pipeline/pipeline-state.js'
import type { RuntimeConfig } from '../../executor-types.js'
import { ExecutorRegistry } from '../../executors.js'
import type { WorkflowStepContext } from '../../workflow-types.js'
import { changeBases, recordChangeBaseAtStart } from '../../change-scope.js'
import type { JsonObject, JsonValue, PieceExecutionContext, PieceResult } from '../contracts.js'
import { initialDefinitionState } from '../state.js'
import { createPieceRegistry } from './index.js'
import type { PieceDependencies } from './ports.js'
import { deriveImplementationBinding } from './implementation-binding.js'
import { QUICK_BASELINE_MS, resolveVerificationPlan } from './verify.js'
import { receiptPlanHash } from '../receipt-carry.js'
import { BASELINE_NOT_MEASURED_NOTE } from '../../verification-baseline.js'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

const PORT_IN_USE = 'Error: listen EADDRINUSE: address already in use :::5173'
const ASSERTION = 'FAIL src/cart.test.ts\nAssertionError: expected 3 to be 4'

/** A verify piece over a real checkout and the real command runner; project memory is an in-memory map shared by the fixtures that receive it. */
function fixture(memory = new Map<string, JsonObject>()) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'engine-verify-confirm-'))); roots.push(root)
  // Markers live outside the checkout: a check that passes the second time must not change the candidate.
  const outside = realpathSync(mkdtempSync(path.join(tmpdir(), 'engine-verify-markers-'))); roots.push(outside)
  execFileSync('git', ['init', '-q', root])
  mkdirSync(path.join(root, 'src'))
  writeFileSync(path.join(root, 'src', 'cart.test.ts'), '// existing test')
  const context = validatePipelineContext({ schemaVersion: 1, runId: 'verify', backlogRoot: root, artifactRoot: root, artifactRepositoryId: 'repo', repositories: [{ id: 'repo', name: 'Repo', path: root }],
    ownership: { git: 'host', backlog: 'host', worktrees: 'host' }, specs: [{ id: 1, title: 'Required feature', description: 'Preserve all behavior', acceptanceCriteria: ['Tests must pass'] }] })
  const role = { provider: 'fixture', model: 'base' }
  const config: RuntimeConfig = { schemaVersion: 1, enabled: true, providers: [], agents: { architect: role, developer: role, reviewer: role }, verification: [] }
  const evidence: CommandReceipt[] = [], receipts: VerificationReceipt[] = []
  const state = initialDefinitionState()
  const progress = vi.fn()
  const execution: PieceExecutionContext = { state, frame: { runId: 'verify', nodePath: 'verify', scope: state.$scope, task: { checkpointThreadId: 'verify', checkpointId: 'cp', taskCheckpointNs: '', taskId: 'task' },
    visitId: 'visit', visit: 1, transition: 1, attemptId: 'attempt', attempt: 1, leaseEpoch: 1 }, signal: new AbortController().signal, progress, interrupt: () => { throw new Error('PAUSED') } }
  const scope = { context, scopeHash: 'scope', artifactExclusions: [], runtimeExclusions: [] as string[] }
  const candidate = () => ({ hash: fingerprintCandidate(scope), atTransition: execution.frame.transition, revision: execution.frame.transition })
  const budget: { maxDurationMs?: number } = {}
  const step = { runId: 'verify', stepId: 'verify', attemptId: 'attempt', attempt: 1, input: null, checkpoint: { history: [], events: [], steps: {} }, signal: execution.signal, remainingBudget: () => budget, reportUsage: vi.fn() } as unknown as WorkflowStepContext
  const store = { get: async (namespace: string[], key: string) => { const value = memory.get(namespace.join('/') + ':' + key); return value ? { value: structuredClone(value) } : null },
    put: async (namespace: string[], key: string, value: JsonObject) => { memory.set(namespace.join('/') + ':' + key, structuredClone(value)) }, search: async () => [], delete: async () => {} }
  const deps: PieceDependencies = { context, config, registry: new ExecutorRegistry(), stepContext: () => step,
    roleState: () => ({ read: () => ({ sessions: {}, routes: {} }), write: () => {} }),
    memory: () => store as unknown as ReturnType<PieceDependencies['memory']>,
    memo: () => ({ get: () => undefined, set: () => {} }), settleResult: () => {},
    executionSnapshot: () => ({ candidate: candidate(), verified: execution.state.$verified }),
    candidateContent: () => { const manifest = candidateManifest(scope), contentHash = candidateContentIdentity(scope, manifest); return contentHash ? { candidateHash: candidateManifestHash(manifest), contentHash, inputsHash: baselineInputIdentity(scope, manifest) } : null },
    artifactDirectory: () => path.join(pipelineStateDirectory(context), 'node-artifacts'),
    bindImplementation: (ctx, change) => deriveImplementationBinding(context, ctx, change),
    verification: () => { const hash = candidate().hash; const previous = [...receipts].reverse().find(receipt => receipt.valid && receipt.candidateHash === hash)
      return { candidateHash: hash, candidateManifest: candidateManifest(scope), currentManifest: () => candidateManifest(scope), scopeHash: 'scope', ...(previous ? { previous } : {}), isCurrent: () => candidate().hash === hash,
        persistCheck: value => { evidence.push(structuredClone(value)) }, commitReceipt: value => { receipts.push(structuredClone(value)); return value } } },
  }
  const pieces = createPieceRegistry(deps)
  /** Runs the node and commits its `$vars` and `$outputs`, as the engine does between visits. */
  const run = async (params: Record<string, JsonValue>, node = 'verify'): Promise<PieceResult> => {
    expect(pieces.validateParams('verify', params, '/test')).toEqual([])
    const result = await pieces.get('verify').execute(params, execution)
    Object.assign(execution.state.$vars, result.vars)
    execution.state.$outputs[node] = result.output as JsonValue
    return result
  }
  let scripts = 0
  const write = (source: string): VerificationCommand => { const name = `check-${++scripts}.cjs`; writeFileSync(path.join(root, name), source); return { repositoryId: 'repo', command: process.execPath, args: [name] } }
  /** A check with fixed output and exit code. */
  const check = (text: string, exitCode: number): VerificationCommand => write(`process.stderr.write(${JSON.stringify(text)});process.exitCode=${exitCode}`)
  /** A check that fails with `text` the first `failures` times it runs and passes afterwards. */
  const flaky = (text: string, failures = 1): VerificationCommand => {
    const marker = path.join(outside, `marker-${scripts + 1}`)
    return write(`const fs=require('fs');const m=${JSON.stringify(marker)};const n=fs.existsSync(m)?Number(fs.readFileSync(m,'utf8')):0;fs.writeFileSync(m,String(n+1));if(n<${failures}){process.stderr.write(${JSON.stringify(text)});process.exitCode=1}else console.log('1 passed')`)
  }
  const progressText = () => progress.mock.calls.map(([event]) => (event as { type: string; payload: { text?: string } }).type === 'verification-output' ? (event as { payload: { text: string } }).payload.text : '').filter(Boolean)
  /** Records the change base as run creation does, before any node writes: what is written afterwards is the change. */
  const freezeBase = () => { recordChangeBaseAtStart(context) }
  return { root, outside, context, deps, config, run, check, flaky, write, receipts, evidence, execution, progressText, budget, freezeBase, memory }
}
type Output = Record<string, unknown> & { flaky?: Array<Record<string, unknown>>; flakyConfirmation?: Record<string, unknown>; counts?: Record<string, number> }
const out = (result: PieceResult): Output => result.output as Output

describe('verify flaky confirmation (flakyConfirm: auto)', () => {
  it('passes a check that fails once and passes on the re-run, on a real receipt that carries the flaky record', async () => {
    const f = fixture()
    f.config.verification = [f.flaky(PORT_IN_USE)]
    f.freezeBase()
    const result = await f.run({ commands: 'configured', flakyConfirm: 'auto' })
    expect(result).toMatchObject({ outcome: 'pass', receipt: { valid: true, scope: 'full' }, output: { valid: true, noProgressCount: 0, evidenceFlags: ['flaky_pass'], counts: { commands: 1, passed: 1, failed: 0, notRun: 0 },
      // The red execution is not a ledger receipt: its bounded output travels with the pass, for the reviewer and the person.
      flakyConfirmation: { status: 'passed-on-rerun', firstReceiptId: f.receipts[0]!.id, first: { receiptId: f.receipts[0]!.id, commands: [{ exitCode: 1, output: expect.stringContaining('EADDRINUSE'), failureSummary: expect.any(Array), evidenceId: expect.any(String) }] } } } })
    expect(result.verified).toMatchObject({ receiptId: f.receipts[1]!.id })
    expect(f.receipts.map(receipt => receipt.valid)).toEqual([false, true])
    expect(new Set(f.receipts.map(receipt => receipt.candidateHash)).size).toBe(1)
    const [record] = out(result).flaky!
    expect(record).toMatchObject({ repositoryId: 'repo', scope: 'confirmation', reason: 'signature', signature: 'port', candidateHash: f.receipts[1]!.candidateHash,
      first: { receiptId: f.receipts[0]!.id, exitCode: 1, outputDigest: expect.stringMatching(/^[a-f0-9]{64}$/), evidenceId: expect.any(String), facts: [PORT_IN_USE] },
      second: { receiptId: f.receipts[1]!.id, exitCode: 0, outputDigest: expect.stringMatching(/^[a-f0-9]{64}$/), evidenceId: expect.any(String) } })
    expect((record!.first as { outputDigest: string }).outputDigest).not.toBe((record!.second as { outputDigest: string }).outputDigest)
    // The receipt evidence itself says it is a flaky pass: a host that stores only receipts still sees it.
    expect(result.receipt!.evidence).toMatchObject({ valid: true, evidenceFlags: ['flaky_pass'], flaky: [{ scope: 'confirmation', first: { exitCode: 1 }, second: { exitCode: 0 } }] })
    expect(out(result).flakyNote).toMatch(/failed once \(exit 1: .*EADDRINUSE.*\) and passed on an immediate re-run on the same unchanged candidate/)
    expect(f.progressText().some(line => line.includes('Recorded as a flaky pass'))).toBe(true)
    // The project remembers the pass on re-run for this check.
    expect([...f.memory.entries()].find(([key]) => key.startsWith('verification/known-commands/flaky:'))?.[1]).toMatchObject({ recent: [true] })
  })

  it('is off by default: the same check fails once, exactly as before, with no new output', async () => {
    const f = fixture()
    f.config.verification = [f.flaky(PORT_IN_USE)]
    const result = await f.run({ commands: 'configured' })
    expect(result).toMatchObject({ outcome: 'fail', output: { valid: false, noProgressCount: 1 } })
    expect(f.receipts).toHaveLength(1)
    for (const key of ['counts', 'flaky', 'flakyConfirmation', 'evidenceFlags', 'additionalChecks', 'baselineFacts']) expect(result.output).not.toHaveProperty(key)
    expect(Object.values(result.vars!)[0]).not.toHaveProperty('lastFailure')
    expect(await f.run({ commands: 'configured', flakyConfirm: 'off' })).toMatchObject({ outcome: 'pass' })
    expect(f.receipts).toHaveLength(2)
  })

  it('reports red twice as a real failure with both executions, and never confirms the same command twice on one candidate', async () => {
    const f = fixture()
    f.config.verification = [f.check(PORT_IN_USE, 1)]
    f.freezeBase()
    const result = await f.run({ commands: 'configured', flakyConfirm: 'auto' })
    expect(result).toMatchObject({ outcome: 'fail', verified: null, receipt: { valid: false }, output: { valid: false, noProgressCount: 1, receiptId: f.receipts[1]!.id,
      flakyConfirmation: { status: 'confirmed', sameFailingSet: true, first: { receiptId: f.receipts[0]!.id, commands: [{ exitCode: 1, output: PORT_IN_USE, failureSummary: expect.any(Array), evidenceId: expect.any(String) }] } },
      commands: [{ exitCode: 1, output: expect.stringContaining('EADDRINUSE') }] } })
    expect(f.receipts.map(receipt => receipt.valid)).toEqual([false, false])
    expect(result.output).not.toHaveProperty('flaky')
    expect(result.receipt!.evidence).not.toHaveProperty('flaky')
    // Verified again on the unchanged candidate: one execution, no second confirmation.
    const again = await f.run({ commands: 'configured', flakyConfirm: 'auto' })
    expect(again).toMatchObject({ outcome: 'fail', output: { noProgressCount: 2, flakyConfirmation: { status: 'not-eligible', reason: 'already-confirmed' } } })
    expect(f.receipts).toHaveLength(3)
    // The no-progress stop still bounds the loop.
    expect(await f.run({ commands: 'configured', flakyConfirm: 'auto' })).toMatchObject({ outcome: 'failed', error: { code: 'verification_no_progress' } })
    expect(f.receipts).toHaveLength(4)
    expect([...f.memory.entries()].find(([key]) => key.startsWith('verification/known-commands/flaky:'))?.[1]).toMatchObject({ recent: [false] })
  })

  it('never confirms a failing test the change itself added: red is red, in one execution', async () => {
    const f = fixture()
    f.config.verification = [f.flaky('FAIL src/new.test.ts\nError: Test timed out in 5000ms.')]
    f.freezeBase()
    writeFileSync(path.join(f.root, 'src', 'new.test.ts'), '// added by the change')
    const result = await f.run({ commands: 'configured', flakyConfirm: 'auto' })
    expect(result).toMatchObject({ outcome: 'fail', verified: null, output: { valid: false, flakyConfirmation: { status: 'not-eligible', reason: 'change-owned-test', files: ['src/new.test.ts'] } } })
    expect(f.receipts).toHaveLength(1)
    expect(result.output).not.toHaveProperty('flaky')
  })

  it('never confirms a failing test the change modified, and treats an intermittent one as the change\'s failure when verified again', async () => {
    const f = fixture()
    f.config.verification = [f.flaky('FAIL src/cart.test.ts\nError: Test timed out in 5000ms.')]
    execFileSync('git', ['-C', f.root, 'add', '-A'])
    execFileSync('git', ['-C', f.root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'base'])
    f.freezeBase()
    const committed = f
    writeFileSync(path.join(f.root, 'src', 'cart.test.ts'), '// modified by the change')
    const first = await committed.run({ commands: 'configured', flakyConfirm: 'auto' })
    expect(first).toMatchObject({ outcome: 'fail', output: { flakyConfirmation: { status: 'not-eligible', reason: 'change-owned-test' } } })
    // The correction role changed nothing and the recipe verifies again: the check passes now.
    const again = await committed.run({ commands: 'configured', flakyConfirm: 'auto' })
    expect(again).toMatchObject({ outcome: 'fail', verified: null, output: { valid: false, noProgressCount: 2, reason: expect.stringContaining('intermittent'), intermittent: [{ scope: 're-verify', first: { exitCode: 1 }, second: { exitCode: 0 } }] } })
    expect(again.output).not.toHaveProperty('flaky')
    expect(again.output).not.toHaveProperty('evidenceFlags')
    expect(committed.receipts.map(receipt => receipt.valid)).toEqual([false, true])
    // Verified a third time (and with a var that names another result): still the change's intermittent test, and never a
    // terminal failure, because every check is green. The recipe bounds the loop and asks the person.
    committed.execution.state.$vars.checksReverified = 'another-receipt'
    const third = await committed.run({ commands: 'configured', flakyConfirm: 'auto', reverifyVars: ['checksReverified'] })
    expect(third).toMatchObject({ outcome: 'fail', verified: null, output: { valid: false, noProgressCount: 3, intermittentReason: 'change-owned-test', intermittent: [{ scope: 're-verify', first: { exitCode: 1 }, second: { exitCode: 0 } }] } })
    expect(third).not.toHaveProperty('status')
    expect(third).not.toHaveProperty('error')
    // The recipe sends that red result back by itself (a role said it repaired something) and names the var it set to the
    // result's receipt id. Nobody but the role vouches for the pass, so the test of the change is still intermittent.
    committed.execution.state.$vars.environmentReverified = committed.receipts[0]!.id
    const byRecipe = await committed.run({ commands: 'configured', flakyConfirm: 'auto', reverifyVars: ['environmentReverified', 'checksReverified'], personReverifyVars: ['personAsked'] })
    expect(byRecipe).toMatchObject({ outcome: 'fail', verified: null, output: { valid: false, intermittentReason: 'change-owned-test',
      intermittent: [{ scope: 're-verify', reason: 'requested', requestedBy: 'recipe', requestVar: 'environmentReverified', first: { exitCode: 1 }, second: { exitCode: 0 } }] } })
    expect(byRecipe.output).not.toHaveProperty('flaky')
    expect(committed.progressText().join('\n')).toContain('requested by the recipe, not by a person')
    // A person asked for the checks again: the recipe names that var as a person's (`personReverifyVars`). The pass answers
    // the person's request. It is still recorded with both executions, and it says who asked.
    committed.execution.state.$vars.personAsked = committed.receipts[0]!.id
    const requested = await committed.run({ commands: 'configured', flakyConfirm: 'auto', reverifyVars: ['environmentReverified', 'checksReverified'], personReverifyVars: ['personAsked'] })
    expect(requested).toMatchObject({ outcome: 'pass', receipt: { valid: true, evidence: { evidenceFlags: ['flaky_pass'] } }, output: { valid: true, noProgressCount: 0, evidenceFlags: ['flaky_pass'],
      flakyConfirmation: { status: 'passed-on-reverify', requested: true, requestedBy: 'person', requestVar: 'personAsked', ownedTest: true, firstReceiptId: committed.receipts[0]!.id },
      flaky: [{ scope: 're-verify', reason: 'requested', requestedBy: 'person', requestVar: 'personAsked', signature: 'timing', first: { exitCode: 1 }, second: { exitCode: 0 } }] } })
    expect(requested.verified).not.toBeNull()
    expect(requested.output).not.toHaveProperty('intermittent')
    // Neither the intermittent results nor the requested pass count against the check in the project's record.
    expect([...committed.memory.keys()].filter(key => key.startsWith('verification/known-commands/flaky:'))).toEqual([])
  })

  /** One command whose result changes per execution: each entry is the text it fails with, and it passes once they are spent. */
  const sequence = (f: ReturnType<typeof fixture>, failures: string[]): VerificationCommand => {
    const marker = path.join(f.outside, 'sequence')
    return f.write(`const fs=require('fs');const m=${JSON.stringify(marker)};const n=fs.existsSync(m)?Number(fs.readFileSync(m,'utf8')):0;fs.writeFileSync(m,String(n+1));const t=${JSON.stringify(failures)}[n];if(t!==undefined){process.stderr.write(t);process.exitCode=1}else console.log('1 passed')`)
  }
  /** A committed checkout with an old test, a base recorded as run creation does, and a test the change adds afterwards. */
  const ownedTestFixture = (failures: string[]) => {
    const f = fixture()
    writeFileSync(path.join(f.root, 'src', 'other.test.ts'), '// existing test')
    f.config.verification = [sequence(f, failures)]
    execFileSync('git', ['-C', f.root, 'add', '-A'])
    execFileSync('git', ['-C', f.root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'base'])
    f.freezeBase()
    writeFileSync(path.join(f.root, 'src', 'new.test.ts'), '// added by the change')
    return f
  }
  const OWNED_ASSERTION = 'FAIL src/new.test.ts\nAssertionError: expected 3 to be 4'

  it('keeps the earlier failure of a test the change owns when this visit confirmed another failure on an immediate re-run', async () => {
    // Visit 1: the test the change added fails. Visit 2: it passes, an old test times out, and the immediate re-run is green.
    const f = ownedTestFixture([OWNED_ASSERTION, 'FAIL src/other.test.ts\nError: Test timed out in 5000ms.'])
    const first = await f.run({ commands: 'configured', flakyConfirm: 'auto' })
    expect(first).toMatchObject({ outcome: 'fail', output: { noProgressCount: 1, flakyConfirmation: { status: 'not-eligible', reason: 'change-owned-test' } } })
    const second = await f.run({ commands: 'configured', flakyConfirm: 'auto' })
    // The timing failure of the old test was eligible and passed on the re-run: that confirmation is kept and shown...
    expect(f.receipts.map(receipt => receipt.valid)).toEqual([false, false, true])
    expect(out(second).flakyConfirmation).toMatchObject({ status: 'passed-on-rerun', firstReceiptId: f.receipts[1]!.id })
    expect(out(second).flaky).toMatchObject([{ scope: 'confirmation', signature: 'timing', first: { receiptId: f.receipts[1]!.id, exitCode: 1 }, second: { receiptId: f.receipts[2]!.id, exitCode: 0 } }])
    // ...and the test of the change that failed on visit 1 and passes now is still intermittent: nothing is certified.
    expect(second).toMatchObject({ outcome: 'fail', verified: null, output: { valid: false, noProgressCount: 2, intermittentReason: 'change-owned-test', reason: expect.stringContaining('intermittent'),
      intermittent: [{ scope: 're-verify', reason: 'unreproduced', first: { receiptId: f.receipts[0]!.id, exitCode: 1, facts: expect.arrayContaining(['AssertionError: expected 3 to be 4']) }, second: { receiptId: f.receipts[2]!.id, exitCode: 0 } }] } })
    expect(second).not.toHaveProperty('error')
    // The stored red result survives the visit: a third green visit answers for it again.
    const third = await f.run({ commands: 'configured', flakyConfirm: 'auto' })
    expect(third).toMatchObject({ outcome: 'fail', verified: null, output: { intermittentReason: 'change-owned-test', intermittent: [{ first: { receiptId: f.receipts[0]!.id } }] } })
    expect(third.output).not.toHaveProperty('flaky')
  })

  it('records both passes when the earlier failure was an old test and this visit confirmed another one on a re-run', async () => {
    const f = ownedTestFixture(['FAIL src/cart.test.ts\nAssertionError: expected 3 to be 4', 'FAIL src/other.test.ts\nError: Test timed out in 5000ms.'])
    expect(await f.run({ commands: 'configured', flakyConfirm: 'auto' })).toMatchObject({ outcome: 'fail', output: { flakyConfirmation: { status: 'not-eligible', reason: 'no-flake-signal' } } })
    const second = await f.run({ commands: 'configured', flakyConfirm: 'auto' })
    expect(second).toMatchObject({ outcome: 'pass', receipt: { valid: true, evidence: { evidenceFlags: ['flaky_pass'] } }, output: { valid: true, evidenceFlags: ['flaky_pass'],
      flakyConfirmation: { status: 'passed-on-rerun', firstReceiptId: f.receipts[1]!.id, reverify: { status: 'passed-on-reverify', firstReceiptId: f.receipts[0]!.id } },
      flaky: [{ scope: 'confirmation', signature: 'timing', first: { receiptId: f.receipts[1]!.id } }, { scope: 're-verify', reason: 'unreproduced', first: { receiptId: f.receipts[0]!.id }, second: { receiptId: f.receipts[2]!.id } }] } })
    expect(second.verified).not.toBeNull()
    expect((second.receipt!.evidence as unknown as { flaky: unknown[] }).flaky).toHaveLength(2)
  })

  it('keeps the failure of a test the change owns across a later, different failure of the same unchanged candidate', async () => {
    // Visit 1: the test the change added fails. Visit 2: an old test fails with an ordinary assertion. Visit 3: green.
    const f = ownedTestFixture([OWNED_ASSERTION, 'FAIL src/other.test.ts\nAssertionError: expected 1 to be 2'])
    expect(await f.run({ commands: 'configured', flakyConfirm: 'auto' })).toMatchObject({ outcome: 'fail', output: { flakyConfirmation: { status: 'not-eligible', reason: 'change-owned-test' } } })
    expect(await f.run({ commands: 'configured', flakyConfirm: 'auto' })).toMatchObject({ outcome: 'fail', output: { flakyConfirmation: { status: 'not-eligible', reason: 'no-flake-signal' } } })
    const third = await f.run({ commands: 'configured', flakyConfirm: 'auto' })
    expect(f.receipts.map(receipt => receipt.valid)).toEqual([false, false, true])
    expect(third).toMatchObject({ outcome: 'fail', verified: null, output: { valid: false, intermittentReason: 'change-owned-test', intermittent: [{ scope: 're-verify', second: { exitCode: 0 } }] } })
    expect(third.output).not.toHaveProperty('flaky')
    // A changed candidate starts over: what failed on the earlier candidate says nothing about this one.
    writeFileSync(path.join(f.root, 'src', 'new.test.ts'), '// made deterministic')
    const changed = await f.run({ commands: 'configured', flakyConfirm: 'auto' })
    expect(changed).toMatchObject({ outcome: 'pass', output: { valid: true } })
    expect(changed.output).not.toHaveProperty('intermittent')
    expect(changed.output).not.toHaveProperty('flaky')
  })

  it('does not take the run\'s own new test for an old one when no base was recorded before it was written', async () => {
    // Nothing recorded the change base before the developer wrote (a fork, a host without a frozen base).
    const f = fixture()
    f.config.verification = [f.flaky('FAIL src/new.test.ts\nError: Test timed out in 5000ms.')]
    writeFileSync(path.join(f.root, 'src', 'new.test.ts'), '// added by the change')
    const base = path.join(pipelineStateDirectory(f.context), 'change-base.json')
    const result = await f.run({ commands: 'configured', flakyConfirm: 'auto' })
    expect(result).toMatchObject({ outcome: 'fail', verified: null, output: { valid: false, flakyConfirmation: { status: 'not-eligible', reason: 'ownership-unknown' } } })
    expect(f.receipts).toHaveLength(1)
    // Measuring the ownership records nothing: what a requirement trace measures afterwards is unchanged.
    expect(existsSync(base)).toBe(false)
    // A base recorded only now lists the new test as present before the run: it proves nothing either.
    changeBases(f.context)
    expect(JSON.parse(readFileSync(base, 'utf8')).repositories.repo.preexisting).toContain('src/new.test.ts')
    const again = await f.run({ commands: 'configured', flakyConfirm: 'auto' })
    // The pass on the unchanged candidate is not accepted on its own, and the reason given is the true one.
    expect(again).toMatchObject({ outcome: 'fail', verified: null, output: { valid: false, intermittentReason: 'ownership-unknown', reason: expect.stringContaining('could not measure which tests this change owns'), intermittent: [{ scope: 're-verify' }] } })
    expect(String(out(again).reason)).not.toContain('added, modified or tagged')
    expect(again.output).not.toHaveProperty('flaky')
    const third = await f.run({ commands: 'configured', flakyConfirm: 'auto' })
    expect(third).toMatchObject({ outcome: 'fail', verified: null })
    expect(third).not.toHaveProperty('error')
  })

  it('does not re-run an ordinary failure, and records the pass when the recipe verifies the unchanged candidate again', async () => {
    const f = fixture()
    f.config.verification = [f.flaky(ASSERTION)]
    f.freezeBase()
    const first = await f.run({ commands: 'configured', flakyConfirm: 'auto' })
    expect(first).toMatchObject({ outcome: 'fail', output: { noProgressCount: 1, flakyConfirmation: { status: 'not-eligible', reason: 'no-flake-signal' } } })
    expect(f.receipts).toHaveLength(1)
    const again = await f.run({ commands: 'configured', flakyConfirm: 'auto' })
    expect(again).toMatchObject({ outcome: 'pass', receipt: { valid: true, evidence: { evidenceFlags: ['flaky_pass'] } }, output: { valid: true, noProgressCount: 0, evidenceFlags: ['flaky_pass'], flakyConfirmation: { status: 'passed-on-reverify', firstReceiptId: f.receipts[0]!.id },
      flaky: [{ scope: 're-verify', reason: 'unreproduced', first: { receiptId: f.receipts[0]!.id, exitCode: 1, facts: expect.arrayContaining(['AssertionError: expected 3 to be 4']) }, second: { receiptId: f.receipts[1]!.id, exitCode: 0 } }] } })
    expect(again.verified).not.toBeNull()
    // A later pass is an ordinary pass: the record does not repeat.
    const third = await f.run({ commands: 'configured', flakyConfirm: 'auto' })
    expect(third).toMatchObject({ outcome: 'pass' })
    expect(third.output).not.toHaveProperty('flaky')
    // An ordinary failure that did not reproduce says nothing about the check: the project's record is not touched.
    expect([...f.memory.keys()].filter(key => key.startsWith('verification/known-commands/flaky:'))).toEqual([])
  })

  it('does not re-run an ordinary failure of a command that flaked before: the record is per command, not per test', async () => {
    // An earlier run: the suite failed once on a taken port and passed on the re-run, so the project remembers a flake for it.
    const memory = new Map<string, JsonObject>()
    const earlier = fixture(memory)
    earlier.config.verification = [earlier.flaky(PORT_IN_USE)]
    earlier.freezeBase()
    expect(await earlier.run({ commands: 'configured', flakyConfirm: 'auto' })).toMatchObject({ outcome: 'pass', output: { evidenceFlags: ['flaky_pass'] } })
    expect([...memory.entries()].find(([key]) => key.startsWith('verification/known-commands/flaky:'))?.[1]).toMatchObject({ recent: [true] })
    // A new run, the same command: the change breaks an existing, unmodified test with a plain assertion.
    const f = fixture(memory)
    f.config.verification = [f.check(ASSERTION, 1)]
    f.freezeBase()
    const result = await f.run({ commands: 'configured', flakyConfirm: 'auto' })
    expect(result).toMatchObject({ outcome: 'fail', verified: null, output: { valid: false, flakyConfirmation: { status: 'not-eligible', reason: 'no-flake-signal' } } })
    expect(f.receipts).toHaveLength(1)
  })

  it('does not call a pass flaky when the candidate changed since the failure', async () => {
    const f = fixture()
    f.config.verification = [f.flaky(ASSERTION)]
    f.freezeBase()
    expect(await f.run({ commands: 'configured', flakyConfirm: 'auto' })).toMatchObject({ outcome: 'fail' })
    writeFileSync(path.join(f.root, 'src', 'cart.ts'), 'export const fixed = true')
    const fixed = await f.run({ commands: 'configured', flakyConfirm: 'auto' })
    expect(fixed).toMatchObject({ outcome: 'pass' })
    expect(fixed.output).not.toHaveProperty('flaky')
    expect(fixed.receipt!.evidence).not.toHaveProperty('evidenceFlags')
  })

  it('confirms a command that passed earlier on this same candidate, whatever it printed', async () => {
    const f = fixture()
    // Fails once, with an ordinary assertion, whenever the marker outside the checkout exists.
    const marker = path.join(f.outside, 'fail-once')
    f.config.verification = [f.write(`const fs=require('fs');const m=${JSON.stringify(marker)};if(fs.existsSync(m)){fs.rmSync(m);process.stderr.write(${JSON.stringify(ASSERTION)});process.exitCode=1}`)]
    f.freezeBase()
    expect(await f.run({ commands: 'configured', flakyConfirm: 'auto' })).toMatchObject({ outcome: 'pass' })
    writeFileSync(marker, '1')
    const result = await f.run({ commands: 'configured', flakyConfirm: 'auto' })
    expect(result).toMatchObject({ outcome: 'pass', output: { evidenceFlags: ['flaky_pass'], flaky: [{ scope: 'confirmation', reason: 'passed-earlier', first: { exitCode: 1 }, second: { exitCode: 0 } }] } })
    expect(f.receipts.map(receipt => receipt.valid)).toEqual([true, false, true])
  })

  it('skips a confirmation the node deadline would cut, and keeps the failure', async () => {
    const f = fixture()
    f.config.verification = [f.flaky(PORT_IN_USE)]
    f.freezeBase()
    f.budget.maxDurationMs = 4_000
    const result = await f.run({ commands: 'configured', flakyConfirm: 'auto' })
    expect(result).toMatchObject({ outcome: 'fail', output: { valid: false, flakyConfirmation: { status: 'skipped', reason: 'deadline' } } })
    expect(f.receipts).toHaveLength(1)
  })

  it('keeps the first failure when the confirmation run is stopped by a time limit', async () => {
    const f = fixture()
    // Fails fast with a port conflict the first time; hangs past its limit the second time.
    const marker = path.join(pipelineStateDirectory(f.context), 'ran-once')
    mkdirSync(path.dirname(marker), { recursive: true })
    const script = `const fs=require('fs');const m=${JSON.stringify(marker)};if(!fs.existsSync(m)){fs.writeFileSync(m,'1');process.stderr.write(${JSON.stringify(PORT_IN_USE)});process.exitCode=1}else setInterval(()=>process.stdout.write('.'),20)`
    f.config.verification = [{ repositoryId: 'repo', command: process.execPath, args: ['-e', script], timeoutMs: 400 }]
    f.freezeBase()
    const result = await f.run({ commands: 'configured', flakyConfirm: 'auto' })
    expect(result).toMatchObject({ outcome: 'fail', receipt: { id: f.receipts[0]!.id, valid: false }, output: { receiptId: f.receipts[0]!.id, valid: false, flakyConfirmation: { status: 'inconclusive', receiptId: f.receipts[1]!.id } } })
    expect(result).not.toHaveProperty('status')
    expect(result.output).not.toHaveProperty('flaky')
  })

  it('confirms a multi-command plan as a whole: the commands the first failure left out run in the second receipt', async () => {
    const f = fixture()
    f.config.verification = [f.check('lint ok', 0), f.flaky(PORT_IN_USE), f.check('build ok', 0)]
    f.freezeBase()
    const result = await f.run({ commands: 'configured', flakyConfirm: 'auto' })
    expect(result).toMatchObject({ outcome: 'pass', output: { counts: { commands: 3, passed: 3, failed: 0, notRun: 0 } } })
    expect(f.receipts.map(receipt => receipt.commands.length)).toEqual([2, 3])
    expect(out(result).flaky).toHaveLength(1)
    expect(out(result).flaky![0]).toMatchObject({ args: ['check-2.cjs'], first: { exitCode: 1 }, second: { exitCode: 0 } })
  })

  it('does not confirm when one of several failures is not eligible, and reports an unstable failing set', async () => {
    const f = fixture()
    // First plan: the flaky command passes on the re-run but another command then fails: red twice, different set.
    f.config.verification = [f.flaky(PORT_IN_USE), f.check(PORT_IN_USE.replace('5173', '5174'), 1)]
    f.freezeBase()
    const result = await f.run({ commands: 'configured', flakyConfirm: 'auto' })
    expect(result).toMatchObject({ outcome: 'fail', output: { valid: false, flakyConfirmation: { status: 'confirmed', sameFailingSet: false, unstable: true }, counts: { commands: 2, passed: 1, failed: 1, notRun: 0 } } })
    expect(f.receipts).toHaveLength(2)
  })

  it('leaves an environment failure and a host blocker to their own branches', async () => {
    const f = fixture()
    f.config.verification = [f.check('sh: taplo: command not found\nEADDRINUSE', 127)]
    f.freezeBase()
    const environment = await f.run({ commands: 'configured', flakyConfirm: 'auto', hostBlockers: true })
    expect(environment).toMatchObject({ outcome: 'fail', output: { environmentFailure: true } })
    expect(environment.output).not.toHaveProperty('flakyConfirmation')
    expect(f.receipts).toHaveLength(1)
    // The recipe verifies again after an environment repair: a pass then is not a flaky pass.
    f.config.verification = [{ ...f.config.verification[0]!, args: ['-e', ''] }]
  })

  it('marks a pass after an environment failure only when a person asked for that verification', async () => {
    /** A missing tool the first time, a pass afterwards: the environment was repaired outside the candidate. */
    const repaired = (f: ReturnType<typeof fixture>): VerificationCommand => {
      const marker = path.join(f.outside, 'tool')
      return f.write(`const fs=require('fs');const m=${JSON.stringify(marker)};if(!fs.existsSync(m)){fs.writeFileSync(m,'1');process.stderr.write('sh: taplo: command not found');process.exitCode=127}else console.log('1 passed')`)
    }
    const params = { commands: 'configured', flakyConfirm: 'auto', hostBlockers: true, reverifyVars: ['environmentRepaired'], personReverifyVars: ['personAsked'] }
    // The recipe verifies again by itself: the pass is an ordinary one, as without the request.
    const recipe = fixture()
    recipe.config.verification = [repaired(recipe)]
    recipe.freezeBase()
    expect(await recipe.run(params)).toMatchObject({ outcome: 'fail', output: { environmentFailure: true } })
    recipe.execution.state.$vars.environmentRepaired = recipe.receipts[0]!.id
    const plain = await recipe.run(params)
    expect(plain).toMatchObject({ outcome: 'pass', output: { valid: true } })
    expect(plain.verified).not.toBeNull()
    for (const key of ['flaky', 'evidenceFlags', 'flakyConfirmation', 'intermittent']) expect(plain.output).not.toHaveProperty(key)
    // A person asked for the checks again and was told a pass would say so: it does, and it names the environment failure.
    const person = fixture()
    person.config.verification = [repaired(person)]
    person.freezeBase()
    expect(await person.run(params)).toMatchObject({ outcome: 'fail', output: { environmentFailure: true } })
    person.execution.state.$vars.personAsked = person.receipts[0]!.id
    const marked = await person.run(params)
    expect(marked).toMatchObject({ outcome: 'pass', receipt: { valid: true, evidence: { evidenceFlags: ['flaky_pass'] } }, output: { valid: true, evidenceFlags: ['flaky_pass'],
      flakyConfirmation: { status: 'passed-on-reverify', requested: true, requestedBy: 'person', requestVar: 'personAsked', environmentFailure: true, firstReceiptId: person.receipts[0]!.id },
      flaky: [{ scope: 're-verify', reason: 'requested', requestedBy: 'person', first: { exitCode: 127 }, second: { exitCode: 0 } }] } })
    expect(marked.verified).not.toBeNull()
    expect([...person.memory.keys()].filter(key => key.startsWith('verification/known-commands/flaky:'))).toEqual([])
  })
})

describe('verify requested re-verification (reverifyVars) and the no-progress stop', () => {
  const params = { commands: 'configured', reverifyVars: ['checksReverified', 'environmentReverified'] }
  /** What a recipe does when a person asks for the checks again: it stores the receipt id of the red result it sends back. */
  const ask = (f: ReturnType<typeof fixture>, name = 'checksReverified') => { f.execution.state.$vars[name] = (f.execution.state.$outputs.verify as { receiptId: string }).receiptId }

  it('does not count an identical failure on a requested visit, and consumes the request', async () => {
    const f = fixture()
    f.config.verification = [f.check(ASSERTION, 1)]
    expect(await f.run(params)).toMatchObject({ outcome: 'fail', output: { noProgressCount: 1 } })
    ask(f)
    const requested = await f.run(params)
    expect(requested).toMatchObject({ outcome: 'fail', verified: null, output: { valid: false, noProgressCount: 1, reverify: { requested: true, counted: false, requests: 1, limit: 3 } } })
    expect(requested).not.toHaveProperty('error')
    expect(f.receipts.map(receipt => receipt.valid)).toEqual([false, false])
    expect(f.receipts[1]!.id).not.toBe(f.receipts[0]!.id)
    expect(f.progressText().join('\n')).toContain('does not count toward the no-progress stop (request 1 of 3)')
    // The var still holds the value that was honoured: the next identical failure is an ordinary repeat.
    const repeat = await f.run(params)
    expect(repeat).toMatchObject({ outcome: 'fail', output: { noProgressCount: 2 } })
    expect(repeat.output).not.toHaveProperty('reverify')
    const stalled = await f.run(params)
    expect(stalled).toMatchObject({ outcome: 'failed', status: 'failed', error: { code: 'verification_no_progress' }, output: { noProgressCount: 3 } })
    expect(stalled.output).not.toHaveProperty('reverify')
  })

  it('keeps the hard stop for repeats nobody asked for, with the param present and with a var that names another result', async () => {
    const f = fixture()
    f.config.verification = [f.check(ASSERTION, 1)]
    f.execution.state.$vars.checksReverified = 'another-receipt'
    expect(await f.run(params)).toMatchObject({ outcome: 'fail', output: { noProgressCount: 1 } })
    expect(await f.run(params)).toMatchObject({ outcome: 'fail', output: { noProgressCount: 2 } })
    const third = await f.run(params)
    expect(third).toMatchObject({ outcome: 'failed', status: 'failed', error: { code: 'verification_no_progress' }, output: { noProgressCount: 3 } })
    expect(third.output).not.toHaveProperty('reverify')
    // Without the param the stored value means nothing: exactly the behaviour of a Core without it.
    const plain = fixture()
    plain.config.verification = [plain.check(ASSERTION, 1)]
    expect(await plain.run({ commands: 'configured' })).toMatchObject({ outcome: 'fail', output: { noProgressCount: 1 } })
    ask(plain)
    const second = await plain.run({ commands: 'configured' })
    expect(second).toMatchObject({ outcome: 'fail', output: { noProgressCount: 2 } })
    expect(second.output).not.toHaveProperty('reverify')
    expect(JSON.stringify(plain.execution.state.$vars)).not.toContain('lastRed')
    expect(await plain.run({ commands: 'configured' })).toMatchObject({ outcome: 'failed', error: { code: 'verification_no_progress' } })
  })

  it('is bounded: a recipe that asks again after every failure is cut off', async () => {
    const f = fixture()
    f.config.verification = [f.check(ASSERTION, 1)]
    const auto = { ...params, flakyConfirm: 'auto' }
    f.freezeBase()
    expect(await f.run(auto)).toMatchObject({ outcome: 'fail', output: { noProgressCount: 1 } })
    for (const requests of [1, 2, 3]) {
      ask(f)
      const result = await f.run(auto)
      expect(result, String(requests)).toMatchObject({ outcome: 'fail', output: { noProgressCount: 1, reverify: { requested: true, counted: false, requests } } })
      expect(result).not.toHaveProperty('error')
    }
    ask(f)
    expect(await f.run(auto)).toMatchObject({ outcome: 'fail', output: { noProgressCount: 2, reverify: { requested: true, counted: true, requests: 3, limit: 3 } } })
    ask(f)
    expect(await f.run(auto)).toMatchObject({ outcome: 'failed', status: 'failed', error: { code: 'verification_no_progress' }, output: { noProgressCount: 3, reverify: { requested: true, counted: true } } })
    // Six executions in all: the first, three honoured requests, and the ordinary count from there.
    expect(f.receipts).toHaveLength(6)
  })

  it('honours a request only for the same failure on the same candidate, through either named var', async () => {
    const f = fixture()
    f.config.verification = [f.check(ASSERTION, 1)]
    await f.run(params)
    await f.run(params)
    ask(f, 'environmentReverified')
    // The second named var works like the first, and an earlier ordinary repeat keeps its place in the count.
    expect(await f.run(params)).toMatchObject({ outcome: 'fail', output: { noProgressCount: 2, reverify: { requested: true, counted: false, requests: 1 } } })
    // The candidate changed: a new failure identity starts its own count, and the old request means nothing.
    ask(f)
    writeFileSync(path.join(f.root, 'src', 'cart.ts'), '// a correction')
    const changed = await f.run(params)
    expect(changed).toMatchObject({ outcome: 'fail', output: { noProgressCount: 1 } })
    expect(changed.output).not.toHaveProperty('reverify')
    // A request for that new failure is honoured again from one.
    ask(f)
    expect(await f.run(params)).toMatchObject({ outcome: 'fail', output: { noProgressCount: 1, reverify: { requested: true, counted: false, requests: 1 } } })
  })

  it('answers a request with a pass when the checks pass, and a later failure starts over', async () => {
    const f = fixture()
    f.config.verification = [f.flaky(ASSERTION, 2)]
    f.freezeBase()
    const auto = { ...params, flakyConfirm: 'auto' }
    expect(await f.run(auto)).toMatchObject({ outcome: 'fail', output: { noProgressCount: 1 } })
    ask(f)
    expect(await f.run(auto)).toMatchObject({ outcome: 'fail', output: { noProgressCount: 1, reverify: { requested: true, counted: false, requests: 1 } } })
    ask(f)
    const passed = await f.run(auto)
    expect(passed).toMatchObject({ outcome: 'pass', output: { valid: true, noProgressCount: 0, evidenceFlags: ['flaky_pass'], flakyConfirmation: { status: 'passed-on-reverify', requested: true }, flaky: [{ scope: 're-verify', reason: 'requested' }] } })
    expect(passed.verified).not.toBeNull()
    expect(passed.output).not.toHaveProperty('reverify')
    expect(JSON.stringify(f.execution.state.$vars)).not.toContain('lastRed')
  })
})

describe('verify complete failure set (failureSet: complete)', () => {
  it('runs the checks an earlier failure left out, as scoped evidence that changes neither the outcome nor the receipt', async () => {
    const f = fixture()
    f.config.verification = [f.check("src/a.ts(3,1): error TS2322: Type 'string' is not assignable to type 'number'.", 2), f.check(ASSERTION, 1), f.check('lint ok', 0)]
    const plain = await f.run({ commands: 'configured' })
    expect(plain.output).not.toHaveProperty('additionalChecks')
    expect(f.receipts).toHaveLength(1)
    const result = await f.run({ commands: 'configured', failureSet: 'complete' })
    expect(result).toMatchObject({ outcome: 'fail', verified: null, receipt: { id: f.receipts[1]!.id, valid: false, scope: 'full' }, output: { valid: false, receiptId: f.receipts[1]!.id, counts: { commands: 3, passed: 0, failed: 1, notRun: 2 },
      additionalChecks: { passed: 1, failed: 1, notRun: [], commands: [{ exitCode: 1, args: ['check-2.cjs'], failureSummary: expect.arrayContaining(['AssertionError: expected 3 to be 4']) }, { exitCode: 0, args: ['check-3.cjs'] }] } } })
    expect(f.receipts.slice(2).map(receipt => receipt.kind)).toEqual(['scoped', 'scoped'])
    // Same candidate, same first failure: the fingerprint is the plan's, not the extra evidence's.
    expect((result.output as { noProgressCount: number }).noProgressCount).toBe(2)
  })

  it('lists a remaining check that does not finish in time as not run, never as passed or failed', async () => {
    const f = fixture()
    f.config.verification = [f.check(ASSERTION, 1), { repositoryId: 'repo', command: process.execPath, args: ['-e', 'setInterval(() => process.stdout.write("."), 20)'], timeoutMs: 300 }]
    const result = await f.run({ commands: 'configured', failureSet: 'complete' })
    expect(result).toMatchObject({ outcome: 'fail', output: { additionalChecks: { passed: 0, failed: 0, commands: [], notRun: [{ repositoryId: 'repo', reason: 'did not finish in the time kept for the remaining checks' }] } } })
    expect(result).not.toHaveProperty('status')
  })

  it('does not run a remaining check the baseline knows to be slow', async () => {
    const f = fixture()
    const slow = f.check('suite ok', 0)
    f.config.verification = [f.check(ASSERTION, 1), slow]
    const { commandKey } = await import('../../verification-flake.js')
    f.execution.state.$outputs.baseline = { baselineFacts: { schemaVersion: 1, status: 'green', source: 'executed', candidateHash: 'h', recordedAt: new Date().toISOString(),
      commands: [{ key: commandKey(f.context, { ...slow, cwd: '.' }), repositoryId: 'repo', command: 'suite', cwd: '.', classification: 'green', exitCode: 0, durationMs: 240_000 }] } } as unknown as JsonValue
    const result = await f.run({ commands: 'configured', failureSet: 'complete', baselineFrom: 'baseline' })
    expect(result).toMatchObject({ outcome: 'fail', output: { additionalChecks: { commands: [], notRun: [{ reason: 'usually takes about 240 s, so it was not run after an earlier check failed' }] } } })
    expect(f.receipts).toHaveLength(1)
  })
})

describe('verify baseline mode (baseline: true)', () => {
  it('skips cleanly when no check is configured, instead of the no-command blocker', async () => {
    const f = fixture()
    expect(await f.run({ commands: 'configured', hostBlockers: true })).toMatchObject({ outcome: 'blocked', output: { blocker: { kind: 'setup' } } })
    const result = await f.run({ commands: 'configured', hostBlockers: true, baseline: true })
    expect(result).toMatchObject({ outcome: 'pass', verified: null, output: { valid: false, skipped: true, baseline: true, baselineFacts: { status: 'skipped', commands: [] }, baselineNote: expect.stringContaining('nothing ran on the unchanged code'), summary: expect.stringContaining('nothing ran') } })
    expect(result).not.toHaveProperty('receipt')
    expect(f.receipts).toHaveLength(0)
  })

  it('runs configured checks only: a role\'s proposals are not part of the baseline plan', async () => {
    const f = fixture()
    f.execution.state.$outputs.architect = { structured: { verification: [{ repositoryId: 'repo', command: process.execPath, args: ['-e', 'process.exit(1)'] }] } }
    // Only a proposal covers the repository: the verify plan has it, the baseline plan is empty and is skipped.
    expect(resolveVerificationPlan(f.deps, f.execution, { commands: 'configured', additionalCommandsFrom: 'architect' })).toHaveLength(1)
    expect(resolveVerificationPlan(f.deps, f.execution, { commands: 'configured', additionalCommandsFrom: 'architect', baseline: true })).toHaveLength(0)
    expect(await f.run({ commands: 'configured', additionalCommandsFrom: 'architect', baseline: true, hostBlockers: true })).toMatchObject({ outcome: 'pass', output: { skipped: true } })
    expect(f.receipts).toHaveLength(0)
    f.config.verification = [f.check('ok', 0)]
    const result = await f.run({ commands: 'configured', additionalCommandsFrom: 'architect', baseline: true })
    expect(result).toMatchObject({ outcome: 'pass', verified: null, output: { valid: true, baselineFacts: { status: 'green', source: 'executed', commands: [{ classification: 'green', exitCode: 0 }] }, baselineNote: 'The configured check passes on the unchanged code.' } })
    expect(f.receipts).toHaveLength(1)
  })

  it('names the project\'s own plan on every receipt, whatever a role proposed for the change', async () => {
    const configured = (f: ReturnType<typeof fixture>) => { writeFileSync(path.join(f.root, 'suite.cjs'), 'console.log("1 passed")'); return { repositoryId: 'repo', command: process.execPath, args: ['suite.cjs'] } }
    // A proposal the host admits next to a configured check: a script file the repository holds.
    const proposal = (name: string) => ({ structured: { verification: [{ repositoryId: 'repo', command: 'sh', args: [`${name}.sh`] }] } })
    const hashes = async (proposed: string | undefined, valid = true) => {
      const f = fixture()
      f.config.verification = [configured(f)]
      if (proposed) { writeFileSync(path.join(f.root, `${proposed}.sh`), 'echo ok\n'); f.execution.state.$outputs.architect = proposal(proposed) }
      if (!valid) writeFileSync(path.join(f.root, 'suite.cjs'), 'process.stderr.write("AssertionError: expected 1 to be 2");process.exitCode=1')
      const result = await f.run({ commands: 'configured', ...(proposed ? { additionalCommandsFrom: 'architect' } : {}) })
      expect(result.outcome).toBe(valid ? 'pass' : 'fail')
      const evidence = result.receipt!.evidence as unknown as { configuredPlanHash: string; commands: CommandReceipt[] }
      return { configured: evidence.configuredPlanHash, plan: receiptPlanHash(f.context, evidence), commands: evidence.commands.length }
    }
    const [none, first, second, red] = [await hashes(undefined), await hashes('ticket-a'), await hashes('ticket-b'), await hashes('ticket-c', false)]
    expect(none.configured).toMatch(/^[0-9a-f]{16,}$/)
    // Without a proposal the project's plan is the whole plan, in another checkout too.
    expect(none.configured).toBe(none.plan)
    // Two changes with different proposals ran different plans, and the project's own plan is the same one.
    expect([first.commands, second.commands]).toEqual([2, 2])
    expect(first.plan).not.toBe(second.plan)
    expect([first.configured, second.configured]).toEqual([none.configured, none.configured])
    // A red receipt (which does not list the whole plan) names it too.
    expect(red.configured).toBe(none.configured)
    // A changed configured check is another plan.
    const other = fixture()
    other.config.verification = [{ ...configured(other), args: ['suite.cjs', '--coverage'] }]
    expect(((await other.run({ commands: 'configured' })).receipt!.evidence as unknown as { configuredPlanHash: string }).configuredPlanHash).not.toBe(none.configured)
    // A plan made of proposals only has nothing that outlives the change: no identity is recorded, so a host falls back to the whole plan.
    const only = fixture()
    writeFileSync(path.join(only.root, 'ticket-d.sh'), 'echo ok\n')
    only.execution.state.$outputs.architect = proposal('ticket-d')
    const proposedOnly = await only.run({ commands: 'configured', additionalCommandsFrom: 'architect' })
    expect(proposedOnly).toMatchObject({ outcome: 'pass', receipt: { valid: true } })
    expect(proposedOnly.receipt!.evidence).not.toHaveProperty('configuredPlanHash')
  })

  it('gives every command its own fact and confirms each red one by one re-run: pre-existing, flaky and green', async () => {
    const f = fixture()
    f.config.verification = [f.check(ASSERTION, 1), f.flaky(PORT_IN_USE), f.check('lint ok', 0)]
    const result = await f.run({ commands: 'configured', baseline: true, hostBlockers: true }, 'baseline')
    expect(result).toMatchObject({ outcome: 'fail', verified: null, receipt: { valid: false }, output: { valid: false, baseline: true, baselineFacts: { status: 'red', commands: [
      { classification: 'preexisting', exitCode: 1, failureSet: expect.stringMatching(/^[a-f0-9]{64}$/), facts: expect.arrayContaining(['AssertionError: expected 3 to be 4']) },
      { classification: 'flaky', exitCode: 1 }, { classification: 'green', exitCode: 0 }] } } })
    const note = (result.output as { baselineNote: string }).baselineNote
    expect(note).toContain('1 of 3 pass')
    expect(note).toMatch(/check-1\.cjs` \(repo\) fails on the unchanged code, twice in a row \(pre-existing, exit 1\)/)
    expect(note).toMatch(/check-2\.cjs` \(repo\) failed once and passed on the re-run on the unchanged code \(an unreliable check/)
    expect(note).toContain('every check must pass on the changed code')
    expect((result.output as { summary: string }).summary).toBe(note)
    // 1 plan run (stopped at the first failure) + the 2 commands left out + the 2 red ones again.
    expect(f.receipts.map(receipt => receipt.kind)).toEqual(['full', 'scoped', 'scoped', 'scoped', 'scoped'])
    // A baseline is not a correction round: no no-progress state is written.
    expect(result).not.toHaveProperty('vars')
    expect(result).not.toHaveProperty('status')

    // The same failure after the change is context, never an exemption: the verify still fails.
    const same = await f.run({ commands: 'configured', baselineFrom: 'baseline' })
    expect(same).toMatchObject({ outcome: 'fail', verified: null, output: { valid: false, baselineComparison: [{ classification: 'preexisting', detail: 'Fails in exactly the same tests on the unchanged code.' }] } })
    // The change makes the red command fail in another test too: that is the change's failure.
    f.config.verification = [{ ...f.config.verification[0]!, args: ['-e', `process.stderr.write(${JSON.stringify(ASSERTION + '\nFAIL src/other.test.ts')});process.exitCode=1`] }]
    const worse = await f.run({ commands: 'configured', baselineFrom: 'baseline' })
    expect(worse).toMatchObject({ outcome: 'fail', output: { baselineComparison: [{ classification: 'not-in-baseline' }] } })
  })

  it('passes a baseline whose only red check passed on the re-run, and says the check is unreliable', async () => {
    const f = fixture()
    f.config.verification = [f.flaky(ASSERTION)]
    const result = await f.run({ commands: 'configured', baseline: true })
    expect(result).toMatchObject({ outcome: 'pass', verified: null, output: { valid: false, baselineFacts: { status: 'flaky', commands: [{ classification: 'flaky' }] } } })
  })

  it('keeps host blockers and execution errors as they are, before any model spend', async () => {
    const f = fixture()
    f.config.verification = [f.check('npm error code E401\nnpm error 401 Unauthorized - GET https://npm.pkg.github.com/@acme%2fui', 1)]
    expect(await f.run({ commands: 'configured', baseline: true, hostBlockers: true })).toMatchObject({ outcome: 'blocked', status: 'blocked', verified: null, output: { baseline: true, blocker: { kind: 'credential' } } })
    f.config.verification = [{ repositoryId: 'repo', command: path.join(tmpdir(), 'specrails-no-such-binary'), args: [] }]
    expect(await f.run({ commands: 'configured', baseline: true, hostBlockers: true })).toMatchObject({ outcome: 'failed', status: 'failed', error: { code: 'verification_execution_error' } })
    // Repeated baseline stops never become a no-progress failure.
    f.config.verification = [f.check('npm error code E401\nnpm error 401 Unauthorized - GET https://npm.pkg.github.com/@acme%2fui', 1)]
    for (let i = 0; i < 4; i++) expect(await f.run({ commands: 'configured', baseline: true })).toMatchObject({ outcome: 'fail', output: { blocker: { kind: 'credential' } } })
  })

  it('never certifies the candidate, even when every check is green', async () => {
    const f = fixture()
    f.config.verification = [f.check('ok', 0)]
    const baseline = await f.run({ commands: 'configured', baseline: true })
    expect(baseline).toMatchObject({ outcome: 'pass', verified: null, receipt: { valid: true } })
    expect((await f.run({ commands: 'configured' })).verified).not.toBeNull()
  })

  it('with baselineRun cached states only what is already known: setup runs, no check does, nothing is certified', async () => {
    const memory = new Map<string, JsonObject>()
    const f = fixture(memory)
    f.config.verification = [f.check(ASSERTION, 1)]
    f.config.setup = [f.check('setup ok', 0)]
    const cached = { commands: 'configured', setup: 'configured', baseline: true, baselineRun: 'cached', hostBlockers: true }
    const unknown = await f.run(cached, 'baseline')
    expect(unknown).toMatchObject({ outcome: 'pass', verified: null, output: { valid: false, skipped: true, notMeasured: true, baselineCache: 'miss', baselineFacts: { status: 'skipped', commands: [] }, baselineNote: BASELINE_NOT_MEASURED_NOTE, summary: BASELINE_NOT_MEASURED_NOTE } })
    expect(unknown).not.toHaveProperty('receipt')
    expect(f.receipts.map(receipt => receipt.kind)).toEqual(['scoped'])
    // Nothing it did not measure is said about a later failure, and the certifying verification is the same.
    expect(await f.run({ commands: 'configured', baselineFrom: 'baseline' })).toMatchObject({ outcome: 'fail', verified: null, output: { baselineComparison: [{ classification: 'not-in-baseline' }] } })
    // A measured baseline is restated, a failing one included.
    expect(await f.run({ ...cached, baselineRun: 'always' })).toMatchObject({ outcome: 'fail', output: { baselineCache: 'stored' } })
    const executed = f.receipts.length
    expect(await f.run(cached)).toMatchObject({ outcome: 'fail', output: { baselineCache: 'hit', baselineFacts: { status: 'red', source: 'cache' } } })
    expect(f.receipts.length).toBe(executed + 1)
    // A setup that fails still blocks before any model spend.
    f.config.setup = [f.check('setup broken', 1)]
    expect(await f.run(cached)).toMatchObject({ outcome: 'blocked', status: 'blocked' })
  })

  it('with baselineRun cached measures checks a passing verification of the project showed to be quick, and only those', async () => {
    for (const [durationMs, measured] of [[QUICK_BASELINE_MS, true], [QUICK_BASELINE_MS + 1, false]] as const) {
      const memory = new Map<string, JsonObject>()
      const f = fixture(memory)
      f.config.verification = [f.check('ok', 0)]
      expect((await f.run({ commands: 'configured' })).verified).not.toBeNull()
      const recorded = [...memory.entries()].find(([, value]) => Object.keys(value).join() === 'durationMs')
      expect(recorded, 'the passing verification left how long the checks took').toBeDefined()
      memory.set(recorded![0], { durationMs })
      const baseline = await f.run({ commands: 'configured', baseline: true, baselineRun: 'cached' })
      expect(baseline).toMatchObject(measured ? { outcome: 'pass', output: { baselineFacts: { status: 'green', source: 'executed' } } } : { outcome: 'pass', output: { notMeasured: true } })
      expect(baseline.verified).toBeNull()
    }
  })

  it('restates a stored baseline for the same code, plan and environment, and still runs setup', async () => {
    const memory = new Map<string, JsonObject>()
    const f = fixture(memory)
    f.config.verification = [f.check(ASSERTION, 1), f.check('lint ok', 0)]
    f.config.setup = [f.check('setup ok', 0)]
    const first = await f.run({ commands: 'configured', setup: 'configured', baseline: true })
    expect(first).toMatchObject({ outcome: 'fail', output: { baselineCache: 'stored', baselineFacts: { status: 'red', source: 'executed' } } })
    const executed = f.receipts.length
    const second = await f.run({ commands: 'configured', setup: 'configured', baseline: true })
    expect(second).toMatchObject({ outcome: 'fail', verified: null, output: { valid: false, baselineCache: 'hit', baselineFacts: { status: 'red', source: 'cache', commands: [{ classification: 'preexisting' }, { classification: 'green' }] }, setup: { commands: [{ exitCode: 0 }] }, commands: [] } })
    expect(second).not.toHaveProperty('receipt')
    expect((second.output as { baselineNote: string }).baselineNote).toBe((first.output as { baselineNote: string }).baselineNote)
    // Only the setup receipt is new.
    expect(f.receipts.slice(executed).map(receipt => receipt.commands.map(command => command.args[0]))).toEqual([['check-3.cjs']])
    expect(f.progressText().some(line => line.startsWith('[baseline] Reusing the baseline recorded'))).toBe(true)
  })

  it('misses the cache when the code or the plan differs, and never stores an incomplete baseline', async () => {
    const memory = new Map<string, JsonObject>()
    const f = fixture(memory)
    f.config.verification = [f.check('ok', 0)]
    expect(await f.run({ commands: 'configured', baseline: true })).toMatchObject({ output: { baselineCache: 'stored' } })
    writeFileSync(path.join(f.root, 'src', 'cart.ts'), 'export const changed = true')
    expect(await f.run({ commands: 'configured', baseline: true })).toMatchObject({ output: { baselineCache: 'stored', baselineFacts: { source: 'executed' } } })
    expect(await f.run({ commands: 'configured', baseline: true })).toMatchObject({ output: { baselineCache: 'hit' } })
    f.config.verification = [{ ...f.config.verification[0]!, timeoutMs: 60_000 }]
    expect(await f.run({ commands: 'configured', baseline: true })).toMatchObject({ output: { baselineCache: 'stored', baselineFacts: { source: 'executed' } } })
    // A command that could not complete leaves the baseline incomplete: reported, not stored.
    const stores = memory.size
    f.config.verification = [f.check(ASSERTION, 1), { repositoryId: 'repo', command: process.execPath, args: ['-e', 'setInterval(() => process.stdout.write("."), 20)'], timeoutMs: 300 }]
    const incomplete = await f.run({ commands: 'configured', baseline: true })
    expect(incomplete).toMatchObject({ outcome: 'fail', output: { baselineCache: 'miss', baselineFacts: { status: 'red', commands: [{ classification: 'preexisting' }, { classification: 'not-run' }] } } })
    expect(memory.size).toBe(stores)
  })

  it('keeps no cache without a content identity: a host that provides none, one that cannot compute it, one that fails, or one read for another candidate', async () => {
    const blind: Array<PieceDependencies['candidateContent']> = [
      undefined,
      () => null,
      () => { throw new Error('git is not available') },
      () => ({ candidateHash: 'f'.repeat(64), contentHash: 'a'.repeat(64), inputsHash: 'b'.repeat(64) }),
    ]
    for (const candidateContent of blind) {
      const memory = new Map<string, JsonObject>()
      const f = fixture(memory)
      f.deps.candidateContent = candidateContent
      f.config.verification = [f.check('ok', 0)]
      for (let visit = 0; visit < 2; visit += 1) {
        const before = f.receipts.length
        const result = await f.run({ commands: 'configured', baseline: true })
        expect(result).toMatchObject({ outcome: 'pass', output: { baselineFacts: { status: 'green', source: 'executed' } } })
        expect(result.output).not.toHaveProperty('baselineCache')
        expect(f.receipts.length).toBeGreaterThan(before)
      }
      expect(memory.size).toBe(0)
    }
  })

  it('keeps no cache when the local inputs of the checkout have no identity, and keys on them when they do', async () => {
    for (const inputsHash of [undefined, null, '']) {
      const memory = new Map<string, JsonObject>()
      const f = fixture(memory)
      const real = f.deps.candidateContent!
      f.deps.candidateContent = context => { const content = real(context); return content ? { candidateHash: content.candidateHash, contentHash: content.contentHash, ...(inputsHash === undefined ? {} : { inputsHash }) } : content }
      f.config.verification = [f.check('ok', 0)]
      for (let visit = 0; visit < 2; visit += 1) {
        const result = await f.run({ commands: 'configured', baseline: true })
        expect(result).toMatchObject({ outcome: 'pass', output: { baselineFacts: { status: 'green', source: 'executed' } } })
        expect(result.output).not.toHaveProperty('baselineCache')
      }
      expect(memory.size).toBe(0)
    }
    // The same candidate content with other local inputs is never served the stored baseline.
    const memory = new Map<string, JsonObject>()
    const f = fixture(memory)
    const real = f.deps.candidateContent!
    let inputs = 'a'.repeat(64)
    f.deps.candidateContent = context => { const content = real(context); return content ? { ...content, inputsHash: inputs } : content }
    f.config.verification = [f.check('ok', 0)]
    expect(await f.run({ commands: 'configured', baseline: true })).toMatchObject({ output: { baselineCache: 'stored' } })
    expect(await f.run({ commands: 'configured', baseline: true })).toMatchObject({ output: { baselineCache: 'hit' } })
    inputs = 'b'.repeat(64)
    expect(await f.run({ commands: 'configured', baseline: true })).toMatchObject({ output: { baselineCache: 'stored', baselineFacts: { source: 'executed' } } })
    expect([...memory.values()].map(entry => entry.contentHash).sort()).toEqual(['a'.repeat(64), 'b'.repeat(64)])
  })

  it('does not read an entry stored under the same key for another content, and does not store when the content moved during the run', async () => {
    const memory = new Map<string, JsonObject>()
    const f = fixture(memory)
    f.config.verification = [f.check('ok', 0)]
    expect(await f.run({ commands: 'configured', baseline: true })).toMatchObject({ output: { baselineCache: 'stored' } })
    // The entry is compared on its own content identity as well as found by key.
    const [key, entry] = [...memory.entries()][0]!
    expect(entry).toMatchObject({ schemaVersion: 3, contentHash: expect.stringMatching(/^[a-f0-9]{64}$/) })
    for (const tampered of [{ ...entry, contentHash: 'b'.repeat(64) }, (({ contentHash: _dropped, ...rest }) => rest)(entry as JsonObject & { contentHash: string }), { ...entry, schemaVersion: 1 }, { ...entry, schemaVersion: 2 }]) {
      memory.set(key, tampered as JsonObject)
      expect(await f.run({ commands: 'configured', baseline: true })).toMatchObject({ output: { baselineCache: 'stored', baselineFacts: { source: 'executed' } } })
      expect(memory.get(key)).toEqual({ ...entry, runId: 'verify', facts: expect.anything() })
    }
    // The identity read after the checks ran is not the one the key was made from: nothing is stored.
    const moved = fixture(new Map<string, JsonObject>())
    moved.config.verification = [moved.check('ok', 0)]
    const real = moved.deps.candidateContent!
    let reads = 0
    moved.deps.candidateContent = context => { const content = real(context); return content && ++reads > 1 ? { ...content, contentHash: 'c'.repeat(64) } : content }
    expect(await moved.run({ commands: 'configured', baseline: true })).toMatchObject({ outcome: 'pass', output: { baselineCache: 'miss', baselineFacts: { status: 'green', source: 'executed' } } })
    expect(moved.memory.size).toBe(0)
  })

  it('works without project memory: the baseline runs and nothing is stored', async () => {
    const f = fixture()
    f.deps.memory = () => { throw new Error('Project memory is not bound') }
    f.config.verification = [f.check('ok', 0)]
    expect(await f.run({ commands: 'configured', baseline: true })).toMatchObject({ outcome: 'pass', output: { baselineFacts: { status: 'green' } } })
    f.config.verification = [f.flaky(PORT_IN_USE)]
    f.freezeBase()
    expect(await f.run({ commands: 'configured', flakyConfirm: 'auto' })).toMatchObject({ outcome: 'pass', output: { evidenceFlags: ['flaky_pass'] } })
  })
})

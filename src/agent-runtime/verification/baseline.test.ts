import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { validatePipelineContext, type CommandReceipt, type PipelineContext, type VerificationCommand } from './checks.js'
import { baselineCommandFact, baselineFacts, compareWithBaseline, failureSetDigest } from './baseline.js'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function project(name = 'baseline-'): { root: string; context: PipelineContext } {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), name))); roots.push(root)
  mkdirSync(path.join(root, 'src'), { recursive: true })
  for (const file of ['src/a.test.ts', 'src/b.test.ts']) writeFileSync(path.join(root, file), '')
  const context = validatePipelineContext({ schemaVersion: 1, runId: 'run-0123456789abcdef', backlogRoot: root, artifactRoot: root, artifactRepositoryId: 'repo', repositories: [{ id: 'repo', name: 'Repo', path: root }],
    ownership: { git: 'host', backlog: 'host', worktrees: 'host' }, specs: [{ id: 1, title: 'T', description: 'D', acceptanceCriteria: ['A'] }] })
  return { root, context }
}
const planned: VerificationCommand = { repositoryId: 'repo', command: 'npm', args: ['test'] }
const receipt = (output: string, exitCode = 1, extra: Partial<CommandReceipt> = {}): CommandReceipt => ({ repositoryId: 'repo', command: 'npm', args: ['test'], cwd: '.', environmentHash: '', environmentKeys: [], environmentOverrideKeys: [], environmentOverridesHash: '', exitCode, durationMs: 1200, output, ...extra })

describe('baseline command facts', () => {
  it('classifies green, pre-existing (red twice), flaky (red then green), unconfirmed and not run', () => {
    const { context } = project()
    expect(baselineCommandFact(context, planned, receipt('ok', 0), undefined)).toMatchObject({ classification: 'green', exitCode: 0, durationMs: 1200, command: 'npm test', cwd: '.' })
    expect(baselineCommandFact(context, planned, receipt('FAIL src/a.test.ts (12 ms)'), receipt('FAIL src/a.test.ts (48 ms)'))).toMatchObject({ classification: 'preexisting', exitCode: 1, failureSet: expect.stringMatching(/^[a-f0-9]{64}$/), facts: ['FAIL src/a.test.ts (12 ms)'] })
    expect(baselineCommandFact(context, planned, receipt('FAIL src/a.test.ts'), receipt('ok', 0))).toMatchObject({ classification: 'flaky', exitCode: 1 })
    expect(baselineCommandFact(context, planned, receipt('FAIL src/a.test.ts'), undefined)).toMatchObject({ classification: 'unconfirmed' })
    expect(baselineCommandFact(context, planned, receipt('FAIL src/a.test.ts'), receipt('', -1))).toMatchObject({ classification: 'unconfirmed' })
    expect(baselineCommandFact(context, planned, undefined, undefined)).toMatchObject({ classification: 'not-run', exitCode: null })
    expect(baselineCommandFact(context, planned, receipt('', -1, { disposition: 'not-run' }), undefined)).toMatchObject({ classification: 'not-run' })
  })
  it('records no failing set when the two red runs name different tests, or none', () => {
    const { context } = project()
    expect(baselineCommandFact(context, planned, receipt('FAIL src/a.test.ts'), receipt('FAIL src/b.test.ts'))).not.toHaveProperty('failureSet')
    expect(baselineCommandFact(context, planned, receipt('Segmentation fault'), receipt('Segmentation fault'))).toMatchObject({ classification: 'preexisting' })
    expect(baselineCommandFact(context, planned, receipt('Segmentation fault'), receipt('Segmentation fault'))).not.toHaveProperty('failureSet')
  })
  it('derives the failing set from named test files and failed-test lines, without durations', () => {
    const { root } = project()
    expect(failureSetDigest(receipt('not ok 3 - adds an item (12ms)\nFAIL src/a.test.ts'), root)).toBe(failureSetDigest(receipt('FAIL src/a.test.ts\nnot ok 3 - adds an item (431ms)'), root))
    expect(failureSetDigest(receipt('not ok 3 - adds an item'), root)).not.toBe(failureSetDigest(receipt('not ok 4 - removes an item'), root))
    expect(failureSetDigest(receipt('error: something broke'), root)).toBeUndefined()
  })
})

describe('baseline facts, note and comparison', () => {
  it('calls a failure pre-existing only when it fails in exactly the same tests', () => {
    const { context } = project()
    const lint: VerificationCommand = { repositoryId: 'repo', command: 'npm', args: ['run', 'lint'] }, e2e: VerificationCommand = { repositoryId: 'repo', command: 'npm', args: ['run', 'e2e'] }
    const facts = baselineFacts('h', [
      baselineCommandFact(context, planned, receipt('FAIL src/a.test.ts'), receipt('FAIL src/a.test.ts')),
      baselineCommandFact(context, lint, receipt('ok', 0, { args: ['run', 'lint'] }), undefined),
      baselineCommandFact(context, e2e, receipt('FAIL src/b.test.ts', 1, { args: ['run', 'e2e'] }), receipt('ok', 0, { args: ['run', 'e2e'] })),
    ])
    const compare = (commands: CommandReceipt[]) => compareWithBaseline(context, facts, { commands }).map(item => item.classification)
    expect(compare([receipt('FAIL src/a.test.ts (7 ms)')])).toEqual(['preexisting'])
    // The change made an already red command worse: that is the change's failure.
    expect(compare([receipt('FAIL src/a.test.ts\nFAIL src/b.test.ts')])).toEqual(['new'])
    expect(compare([receipt('Segmentation fault')])).toEqual(['new'])
    expect(compare([receipt('error', 1, { args: ['run', 'lint'] })])).toEqual(['new'])
    expect(compare([receipt('FAIL src/b.test.ts', 1, { args: ['run', 'e2e'] })])).toEqual(['unreliable-on-base'])
    expect(compare([receipt('x', 1, { args: ['run', 'proposed'] })])).toEqual(['not-in-baseline'])
    expect(compare([receipt('ok', 0)])).toEqual([])
  })
})


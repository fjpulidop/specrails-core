import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { validatePipelineContext, type CommandReceipt, type PipelineContext, type VerificationCommand } from '../pipeline/pipeline-state.js'
import { BASELINE_CACHE_MAX_AGE_MS, BASELINE_CACHE_SCHEMA_VERSION, baselineCacheEntry, baselineCacheKey, baselineCacheable, baselineCommandFact, baselineFacts, baselineNote, cachedBaseline, compareWithBaseline, failureSetDigest, readBaselineFacts } from './verification-baseline.js'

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
  it('summarises the status and writes a note that waives nothing', () => {
    const { context } = project()
    const lint: VerificationCommand = { repositoryId: 'repo', command: 'npm', args: ['run', 'lint'] }
    const green = baselineFacts('h', [baselineCommandFact(context, planned, receipt('ok', 0), undefined)])
    expect(green.status).toBe('green')
    expect(baselineNote(green)).toBe('The configured check passes on the unchanged code.')
    expect(baselineFacts('h', []).status).toBe('skipped')
    expect(baselineNote(baselineFacts('h', []))).toContain('nothing ran on the unchanged code')
    const red = baselineFacts('h', [baselineCommandFact(context, planned, receipt('FAIL src/a.test.ts'), receipt('FAIL src/a.test.ts')), baselineCommandFact(context, lint, receipt('ok', 0, { args: ['run', 'lint'] }), undefined)])
    expect(red.status).toBe('red')
    const flaky = baselineFacts('h', [baselineCommandFact(context, planned, receipt('FAIL src/a.test.ts'), receipt('ok', 0))])
    expect(flaky.status).toBe('flaky')
    expect(baselineFacts('h', [baselineCommandFact(context, planned, receipt('FAIL src/a.test.ts'), undefined)]).status).toBe('incomplete')
    const note = baselineNote(red)
    expect(note).toContain('1 of 2 pass')
    expect(note).toContain('`npm test` (repo) fails on the unchanged code, twice in a row (pre-existing, exit 1): FAIL src/a.test.ts')
    expect(note).toContain('every check must pass on the changed code')
    expect(baselineNote(flaky)).toContain('an unreliable check, not a pre-existing failure')
    expect(note.length).toBeLessThanOrEqual(2000)
    expect([green, red, flaky].map(baselineCacheable)).toEqual([true, true, true])
    expect(baselineCacheable(baselineFacts('h', []))).toBe(false)
    expect(baselineCacheable(baselineFacts('h', [baselineCommandFact(context, planned, undefined, undefined)]))).toBe(false)
    // A red baseline with a command that has no result is not complete either.
    expect(baselineCacheable(baselineFacts('h', [red.commands[0]!, baselineCommandFact(context, lint, undefined, undefined)]))).toBe(false)
  })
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
  it('reads facts back from a committed output and rejects anything else', () => {
    const facts = baselineFacts('h', [])
    expect(readBaselineFacts({ baselineFacts: facts })).toEqual(facts)
    expect(readBaselineFacts({ baselineFacts: { schemaVersion: 2, status: 'green', commands: [] } })).toBeUndefined()
    expect(readBaselineFacts({ summary: 'x' })).toBeUndefined()
    expect(readBaselineFacts(undefined)).toBeUndefined()
  })
})

describe('baseline cache', () => {
  const env = { PATH: '/usr/bin', HOME: '/home/dev' }
  const H = 'a'.repeat(64), OTHER = 'b'.repeat(64)
  it('gives the same key to the same code and plan in another checkout, and another key when anything it depends on differs', () => {
    const a = project('baseline-a-'), b = project('baseline-b-')
    const key = (context: PipelineContext, overrides: Partial<Parameters<typeof baselineCacheKey>[1]> = {}, root = '') => baselineCacheKey(context, { contentHash: H, commands: [{ ...planned, args: ['test', '--root', root] }], env: { ...env, PWD: root }, platform: 'linux', ...overrides })
    expect(key(a.context, {}, a.root)).toBe(key(b.context, {}, b.root))
    const base = key(a.context, {}, a.root)
    expect(key(a.context, { contentHash: OTHER }, a.root)).not.toBe(base)
    expect(key(a.context, { commands: [{ ...planned, args: ['run', 'lint'] }] }, a.root)).not.toBe(base)
    expect(key(a.context, { commands: [{ ...planned, args: ['test', '--root', a.root], env: { CI: '1' } }] }, a.root)).not.toBe(base)
    expect(key(a.context, { commands: [{ ...planned, args: ['test', '--root', a.root], timeoutMs: 5 }] }, a.root)).not.toBe(base)
    expect(key(a.context, { setup: [{ repositoryId: 'repo', command: 'npm', args: ['ci'] }] }, a.root)).not.toBe(base)
    expect(key(a.context, { env: { ...env, PWD: a.root, NODE_OPTIONS: '--max-old-space-size=512' } }, a.root)).not.toBe(base)
    expect(key(a.context, { env: { ...env, PWD: a.root, PATH: '/opt/node/bin' } }, a.root)).not.toBe(base)
  })
  it('ignores what the host leases per run: two worktrees of the same commit with different port blocks share the key', () => {
    const a = project('baseline-lease-a-'), b = project('baseline-lease-b-')
    const leased = (root: string, port: number, extra: Record<string, string> = {}) => ({ ...env, PWD: root, PORT: String(port), SPECRAILS_RUN_PORT: String(port), SPECRAILS_RUN_PORT_RANGE_START: String(port), SPECRAILS_RUN_PORT_RANGE_END: String(port + 9),
      SPECRAILS_BROWSE_EVIDENCE: path.join(root, 'evidence'), SPECRAILS_REPO_DIR: root, SPECRAILS_REPOSITORIES: JSON.stringify([{ id: 'repo', path: root }]), ...extra })
    const key = (context: PipelineContext, environment: Record<string, string>, command = planned) => baselineCacheKey(context, { contentHash: H, commands: [command], env: environment, platform: 'linux' })
    const base = key(a.context, leased(a.root, 30140))
    expect(key(b.context, leased(b.root, 31370))).toBe(base)
    // A `PORT` that is not the lease is the machine's own setting, and what the checks inherit still counts.
    expect(key(b.context, leased(b.root, 31370, { PORT: '8080' }))).not.toBe(base)
    expect(key(b.context, leased(b.root, 31370, { SPECRAILS_HEADLESS: '1' }))).not.toBe(base)
    // A port the check definition sets itself is part of the plan.
    expect(key(a.context, leased(a.root, 30140), { ...planned, env: { SPECRAILS_RUN_PORT: '4000' } })).not.toBe(key(a.context, leased(a.root, 30140), { ...planned, env: { SPECRAILS_RUN_PORT: '5000' } }))
  })
  it('binds the resolved executable: another binary under the same name is another key', () => {
    const { root, context } = project()
    writeFileSync(path.join(root, 'tool'), 'one')
    const key = () => baselineCacheKey(context, { contentHash: H, commands: [{ repositoryId: 'repo', command: './tool', args: [] }], env, platform: 'linux' })
    const before = key()
    writeFileSync(path.join(root, 'tool'), 'another build')
    expect(key()).not.toBe(before)
  })
  it('names an executable inside the repository by its content, not by when this checkout wrote it', () => {
    const a = project('baseline-tool-a-'), b = project('baseline-tool-b-')
    const key = (context: PipelineContext, command = './tool') => baselineCacheKey(context, { contentHash: H, commands: [{ repositoryId: 'repo', command, args: [] }], env, platform: 'linux' })
    writeFileSync(path.join(a.root, 'tool'), 'same build')
    writeFileSync(path.join(b.root, 'tool'), 'same build')
    // The same file written at two different moments in two checkouts: one key.
    utimesSync(path.join(a.root, 'tool'), new Date('2020-01-01T00:00:00Z'), new Date('2020-01-01T00:00:00Z'))
    utimesSync(path.join(b.root, 'tool'), new Date('2024-06-01T00:00:00Z'), new Date('2024-06-01T00:00:00Z'))
    expect(key(a.context)).toBe(key(b.context))
    // An ignored dependency's launcher is named the same way.
    for (const { root } of [a, b]) { mkdirSync(path.join(root, 'node_modules', '.bin'), { recursive: true }); writeFileSync(path.join(root, 'node_modules', '.bin', 'runner'), 'launcher 1.0') }
    utimesSync(path.join(a.root, 'node_modules', '.bin', 'runner'), new Date('2021-01-01T00:00:00Z'), new Date('2021-01-01T00:00:00Z'))
    expect(key(a.context, './node_modules/.bin/runner')).toBe(key(b.context, './node_modules/.bin/runner'))
    // Other content of the same size and the same modification time is another key.
    writeFileSync(path.join(b.root, 'tool'), 'SAME BUILD')
    utimesSync(path.join(b.root, 'tool'), new Date('2020-01-01T00:00:00Z'), new Date('2020-01-01T00:00:00Z'))
    expect(key(a.context)).not.toBe(key(b.context))
    // An executable outside the repositories keeps its path, size and modification time.
    const outside = mkdtempSync(path.join(tmpdir(), 'baseline-outside-')); roots.push(outside)
    const tool = path.join(outside, 'tool')
    writeFileSync(tool, 'same build')
    utimesSync(tool, new Date('2020-01-01T00:00:00Z'), new Date('2020-01-01T00:00:00Z'))
    const before = key(a.context, tool)
    utimesSync(tool, new Date('2024-06-01T00:00:00Z'), new Date('2024-06-01T00:00:00Z'))
    expect(key(a.context, tool)).not.toBe(before)
  })
  it('refuses to make a key without a content identity', () => {
    const { context } = project()
    for (const contentHash of ['', 'h', 'not-a-digest', H.toUpperCase()]) expect(() => baselineCacheKey(context, { contentHash, commands: [planned], env, platform: 'linux' })).toThrow('content identity')
  })
  it('restates a stored baseline only for the same content, complete and recent, under the reader\'s own candidate hash', () => {
    const { context } = project()
    const now = Date.parse('2026-01-02T00:00:00.000Z')
    const facts = baselineFacts('candidate-of-the-first-checkout', [baselineCommandFact(context, planned, receipt('ok', 0), undefined)], 'executed', '2026-01-01T12:00:00.000Z')
    const entry = baselineCacheEntry('run', H, facts), here = { contentHash: H, candidateHash: 'candidate-of-this-checkout' }
    expect(entry).toEqual({ schemaVersion: BASELINE_CACHE_SCHEMA_VERSION, runId: 'run', contentHash: H, facts })
    expect(cachedBaseline(entry, here, now)).toMatchObject({ source: 'cache', status: 'green', candidateHash: 'candidate-of-this-checkout' })
    // Another content never reads it, whatever the candidate hash says, the recorded one included.
    expect(cachedBaseline(entry, { ...here, contentHash: OTHER }, now)).toBeUndefined()
    expect(cachedBaseline(entry, { contentHash: OTHER, candidateHash: 'candidate-of-the-first-checkout' }, now)).toBeUndefined()
    expect(cachedBaseline(entry, { contentHash: '', candidateHash: here.candidateHash }, now)).toBeUndefined()
    expect(cachedBaseline(entry, { contentHash: H, candidateHash: '' }, now)).toBeUndefined()
    // An entry that does not say what content it measured is not a baseline for any: the earlier entry shape, a missing or foreign identity.
    expect(cachedBaseline({ facts }, here, now)).toBeUndefined()
    expect(cachedBaseline({ schemaVersion: 1, runId: 'run', facts: { ...facts, candidateHash: here.candidateHash } }, here, now)).toBeUndefined()
    expect(cachedBaseline({ ...entry, contentHash: undefined }, here, now)).toBeUndefined()
    expect(cachedBaseline({ ...entry, contentHash: OTHER }, here, now)).toBeUndefined()
    expect(cachedBaseline({ ...entry, schemaVersion: 1 }, here, now)).toBeUndefined()
    expect(cachedBaseline(entry, here, Date.parse(facts.recordedAt) + BASELINE_CACHE_MAX_AGE_MS + 1)).toBeUndefined()
    expect(cachedBaseline(entry, here, Date.parse(facts.recordedAt) - 1)).toBeUndefined()
    expect(cachedBaseline(baselineCacheEntry('run', H, baselineFacts('c', [baselineCommandFact(context, planned, undefined, undefined)], 'executed', facts.recordedAt)), here, now)).toBeUndefined()
    expect(cachedBaseline({ ...entry, facts: { ...facts, schemaVersion: 9 } }, here, now)).toBeUndefined()
    expect(cachedBaseline({ ...entry, facts: { ...facts, candidateHash: null } }, here, now)).toBeUndefined()
    expect(cachedBaseline(null, here, now)).toBeUndefined()
    expect(cachedBaseline([entry], here, now)).toBeUndefined()
  })
})

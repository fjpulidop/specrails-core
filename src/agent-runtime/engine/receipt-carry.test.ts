import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { candidateManifest, candidateManifestHash, validatePipelineContext, type CandidateScope, type CommandReceipt, type PipelineContext } from '../../pipeline/pipeline-state.js'
import { artifactTree, carriedEvidence, carriedReceipt, commandReadingArtifactTree, compareWithVerification, confinedToArtifactTree, evaluateCarry, scanForArtifactReferences,
  withdrawCarriedOutput, type CarriedReceiptEvidence } from './receipt-carry.js'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

const write = (root: string, file: string, content: string): void => {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
  writeFileSync(path.join(root, file), content)
}
/** One or two git repositories; the artifact root is the first one, or a sub-path of it. */
function fixture(options: { nested?: string; second?: boolean } = {}) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'receipt carry '))); roots.push(root)
  const first = path.join(root, 'app'), second = path.join(root, 'lib')
  for (const repository of options.second ? [first, second] : [first]) { mkdirSync(repository); execFileSync('git', ['init', '-q', repository]) }
  const artifactRoot = options.nested ? path.join(first, options.nested) : first
  mkdirSync(artifactRoot, { recursive: true })
  // A run's own context roots its artifacts at the repository; a bound implementation's context may root them in a sub-path.
  const context: PipelineContext = { ...validatePipelineContext({ schemaVersion: 1, runId: 'carry', backlogRoot: root, artifactRoot: first, artifactRepositoryId: 'app',
    repositories: [{ id: 'app', name: 'App', path: first }, ...(options.second ? [{ id: 'lib', name: 'Lib', path: second }] : [])],
    ownership: { git: 'host', backlog: 'host', worktrees: 'host' }, specs: [{ id: 1, title: 'Value', description: 'Return two' }] }), artifactRoot }
  const scope: CandidateScope = { context, scopeHash: 'scope', artifactExclusions: ['openspec/changes/change'] }
  const prefix = options.nested ? options.nested + '/' : ''
  write(first, 'src/value.cjs', 'module.exports = 2\n')
  write(first, 'test/value.test.cjs', 'if (require("../src/value.cjs") !== 2) process.exit(1)\n')
  write(first, prefix + 'openspec/specs/base/spec.md', '# Base\n')
  if (options.second) write(second, 'index.cjs', 'module.exports = 1\n')
  const manifest = () => candidateManifest(scope)
  /** What the archive does: a dated copy of the change and a rebuilt main specification. */
  const archive = (): void => {
    write(first, prefix + 'openspec/changes/archive/2026-12-09-change/proposal.md', '## Why\n')
    write(first, prefix + 'openspec/specs/value/spec.md', '# Value\n')
  }
  return { root, first, second, context, manifest, archive, prefix }
}
const command = (overrides: Partial<CommandReceipt> = {}): CommandReceipt => ({ repositoryId: 'app', command: process.execPath, args: ['test/value.test.cjs'], cwd: '', environmentHash: 'e', environmentKeys: [],
  environmentOverrideKeys: [], environmentOverridesHash: 'o', exitCode: 0, durationMs: 1, output: '', ...overrides })
const receiptOf = (hash: string, commands: CommandReceipt[] = [command()]) => ({ kind: 'full' as const, valid: true, candidateHash: hash, commands })
function decide(f: ReturnType<typeof fixture>, mutate: () => void = f.archive, commands?: CommandReceipt[], extra: Partial<Parameters<typeof evaluateCarry>[0]> = {}) {
  const before = f.manifest()
  mutate()
  return evaluateCarry({ context: f.context, before, after: f.manifest(), receipt: receiptOf(candidateManifestHash(before), commands), ...extra })
}

describe('artifact tree', () => {
  it('is the openspec directory under the real artifact root, never a literal prefix', () => {
    expect(artifactTree(fixture().context)).toMatchObject({ repositoryId: 'app', prefix: 'openspec' })
    expect(artifactTree(fixture({ nested: 'packages/app' }).context)).toMatchObject({ repositoryId: 'app', prefix: 'packages/app/openspec' })
  })
  it('does not exist for an artifact root outside its repository', () => {
    const f = fixture()
    expect(artifactTree({ ...f.context, artifactRoot: f.root } as PipelineContext)).toBeUndefined()
    expect(artifactTree({ ...f.context, artifactRepositoryId: 'missing' } as PipelineContext)).toBeUndefined()
  })
})

describe('carry eligibility', () => {
  it('carries when the archive changed only the artifact tree and nothing reads it', () => {
    const decision = decide(fixture())
    expect(decision).toMatchObject({ eligible: true, reason: 'artifact_tree_only', tree: { repositoryId: 'app', prefix: 'openspec' }, changeCount: 2 })
    expect(decision.changes.map(change => change.path)).toEqual(['openspec/changes/archive/2026-12-09-change/proposal.md', 'openspec/specs/value/spec.md'])
    expect(decision.scan).toMatchObject({ files: 2 })
  })
  it('carries an archive that changed no candidate file without scanning', () => {
    const f = fixture()
    write(f.first, 'test/reader.test.cjs', 'require("fs").readdirSync("openspec/specs")\n')
    expect(decide(f, () => {})).toMatchObject({ eligible: true, reason: 'unchanged', changeCount: 0 })
  })
  it('refuses any changed path outside the artifact tree', () => {
    const f = fixture()
    expect(decide(f, () => { f.archive(); write(f.first, 'src/value.cjs', 'module.exports = 3\n') })).toMatchObject({ eligible: false, reason: 'changed_outside_artifact_tree', offending: { repositoryId: 'app', path: 'src/value.cjs' } })
    // A sibling whose name merely starts with the prefix is not the tree.
    const sibling = fixture()
    expect(decide(sibling, () => write(sibling.first, 'openspec-notes/plan.cfg', 'x'))).toMatchObject({ eligible: false, reason: 'changed_outside_artifact_tree' })
  })
  it('uses the nested artifact root: the repository-level openspec directory is outside the tree', () => {
    const nested = fixture({ nested: 'packages/app' })
    expect(decide(nested)).toMatchObject({ eligible: true, reason: 'artifact_tree_only', tree: { prefix: 'packages/app/openspec' } })
    const literal = fixture({ nested: 'packages/app' })
    expect(decide(literal, () => write(literal.first, 'openspec/specs/value/spec.md', '# Value\n'))).toMatchObject({ eligible: false, reason: 'changed_outside_artifact_tree', offending: { path: 'openspec/specs/value/spec.md' } })
  })
  it('is multi-repository aware: only the artifact repository owns the tree', () => {
    expect(decide(fixture({ second: true }))).toMatchObject({ eligible: true, reason: 'artifact_tree_only' })
    const other = fixture({ second: true })
    expect(decide(other, () => { other.archive(); write(other.second, 'openspec/specs/value/spec.md', '# Value\n') }))
      .toMatchObject({ eligible: false, reason: 'changed_outside_artifact_tree', offending: { repositoryId: 'lib', path: 'openspec/specs/value/spec.md' } })
    const reader = fixture({ second: true })
    write(reader.second, 'check.cjs', 'require("fs").existsSync("../app/openspec/specs")\n')
    expect(decide(reader)).toMatchObject({ eligible: false, reason: 'source_references_artifact_tree', offending: { repositoryId: 'lib', path: 'check.cjs' } })
  })
  it('refuses a plan whose command names or declares the artifact tree', () => {
    expect(decide(fixture(), undefined, [command({ args: ['scripts/check.cjs', '--specs', 'openspec/specs'] })])).toMatchObject({ eligible: false, reason: 'command_reads_artifact_tree' })
    expect(decide(fixture(), undefined, [command(), command({ command: 'npx', args: ['OpenSpec', 'validate'], label: 'specs' })])).toMatchObject({ eligible: false, reason: 'command_reads_artifact_tree', offending: { command: 'specs' } })
    const declared = (inputs: string[]) => [command({ checkDefinition: { repositoryId: 'app', command: process.execPath, args: [], policy: { reuse: 'snapshot-local', inputs } } })]
    expect(decide(fixture(), undefined, declared(['src', 'test']))).toMatchObject({ eligible: true })
    // The whole repository, or any directory containing the tree, is a declared read of the tree.
    expect(decide(fixture(), undefined, declared(['.']))).toMatchObject({ eligible: false, reason: 'command_reads_artifact_tree' })
    expect(decide(fixture({ nested: 'packages/app' }), undefined, declared(['packages']))).toMatchObject({ eligible: false, reason: 'command_reads_artifact_tree' })
  })
  it('does not mistake a checkout that lives under an openspec-named directory for a reader', () => {
    const f = fixture(), tree = artifactTree(f.context)!
    const inside = path.join(f.first, 'test/value.test.cjs')
    expect(commandReadingArtifactTree({ repositories: [{ ...f.context.repositories[0], path: '/work/openspec-demo/app' }] }, { ...tree, absolute: '/work/openspec-demo/app/openspec' },
      { commands: [command({ args: ['/work/openspec-demo/app/test/value.test.cjs'], cwd: '/work/openspec-demo/app' })] })).toBeUndefined()
    expect(commandReadingArtifactTree(f.context, tree, { commands: [command({ args: [inside], cwd: f.first })] })).toBeUndefined()
    expect(commandReadingArtifactTree(f.context, tree, { commands: [command({ args: [path.join(f.first, 'openspec/specs')] })] })).toBeDefined()
  })
  it('refuses when a source, script, configuration or file name references the artifact tree', () => {
    for (const [file, content] of [['test/specs.test.cjs', 'const dir = require("path").join(root, "OpenSpec", "specs")\n'], ['package.json', '{"scripts":{"test":"node check && openspec validate"}}\n'],
      ['scripts/openspec-lint.sh', 'echo ok\n'], ['big.bin', 'x'.repeat(1024 * 1024 - 3) + 'openspec' + 'y'.repeat(64)]]) {
      const f = fixture()
      write(f.first, file, content)
      expect(decide(f), file).toMatchObject({ eligible: false, reason: 'source_references_artifact_tree', offending: { repositoryId: 'app', path: file } })
    }
  })
  it('does not count prose or agent instruction roots as readers', () => {
    const f = fixture()
    write(f.first, 'AGENTS.md', 'Run openspec validate before archiving.\n')
    write(f.first, '.claude/skills/openspec-apply-change/SKILL.md', 'openspec\n')
    write(f.first, '.gemini/commands/opsx/apply.toml', 'prompt = "openspec apply"\n')
    expect(decide(f)).toMatchObject({ eligible: true, scan: { skipped: 3 } })
  })
  it('fails closed on every scan cap, on a link into the tree and on an unreadable candidate', () => {
    expect(decide(fixture(), undefined, undefined, { limits: { maxFiles: 1, maxBytes: 1024, maxMs: 1000 } })).toMatchObject({ eligible: false, reason: 'scan_limit' })
    expect(decide(fixture(), undefined, undefined, { limits: { maxFiles: 10, maxBytes: 8, maxMs: 1000 } })).toMatchObject({ eligible: false, reason: 'scan_limit' })
    let clock = 0
    expect(decide(fixture(), undefined, undefined, { limits: { maxFiles: 10, maxBytes: 1024, maxMs: 5 }, now: () => (clock += 10) })).toMatchObject({ eligible: false, reason: 'scan_limit' })
    const linked = fixture()
    symlinkSync(path.join(linked.first, 'openspec'), path.join(linked.first, 'docs-link'), 'junction')
    expect(decide(linked)).toMatchObject({ eligible: false })
    const f = fixture(), before = f.manifest()
    f.archive()
    const after = f.manifest()
    rmSync(path.join(f.first, 'test/value.test.cjs'))
    expect(evaluateCarry({ context: f.context, before, after, receipt: receiptOf(candidateManifestHash(before)) })).toMatchObject({ eligible: false, reason: 'scan_error' })
    const tree = artifactTree(f.context)!
    mkdirSync(path.join(f.first, 'vendor/module'), { recursive: true })
    expect(scanForArtifactReferences({ ...after, repositories: [{ ...after.repositories[0], files: [['vendor/module', 'gitlink']] }] }, tree)).toMatchObject({ status: 'unscannable', path: 'vendor/module' })
  })
  it('refuses a receipt that is not a valid full verification of the baseline', () => {
    const f = fixture(), before = f.manifest(), hash = candidateManifestHash(before)
    f.archive()
    const after = f.manifest(), base = { context: f.context, before, after }
    expect(evaluateCarry({ ...base, receipt: { ...receiptOf(hash), valid: false } })).toMatchObject({ eligible: false, reason: 'receipt_not_full' })
    expect(evaluateCarry({ ...base, receipt: { ...receiptOf(hash), kind: 'scoped' } })).toMatchObject({ eligible: false, reason: 'receipt_not_full' })
    expect(evaluateCarry({ ...base, receipt: receiptOf(hash, []) })).toMatchObject({ eligible: false, reason: 'receipt_not_full' })
    expect(evaluateCarry({ ...base, receipt: { ...receiptOf(hash), unverifiedRepositories: ['lib'] } })).toMatchObject({ eligible: false, reason: 'receipt_not_full' })
    expect(evaluateCarry({ ...base, receipt: receiptOf('0'.repeat(64)) })).toMatchObject({ eligible: false, reason: 'baseline_mismatch' })
    expect(evaluateCarry({ ...base, after: { ...after, scopeHash: 'other' }, receipt: receiptOf(hash) })).toMatchObject({ eligible: false, reason: 'scope_changed' })
    expect(evaluateCarry({ ...base, context: { ...f.context, artifactRoot: f.root }, receipt: receiptOf(hash) })).toMatchObject({ eligible: false, reason: 'artifact_root_outside_repository' })
  })
  it('reports confinement to the artifact tree independently of readers', () => {
    const f = fixture(), before = f.manifest()
    write(f.first, 'test/specs.test.cjs', '"openspec"\n')
    const withReader = f.manifest()
    f.archive()
    expect(confinedToArtifactTree(f.context, withReader, f.manifest())).toBe(true)
    expect(confinedToArtifactTree(f.context, before, f.manifest())).toBe(false)
  })
})

describe('carried receipt evidence', () => {
  const evidence: CarriedReceiptEvidence = { kind: 'carried', schemaVersion: 1, mode: 'compare', carriedFrom: 'receipt-1', fromCandidateHash: 'a', candidateHash: 'b', planHash: 'plan', reason: 'artifact_tree_only',
    tree: { repositoryId: 'app', prefix: 'openspec' }, changes: [], changeCount: 0, completedAt: '2026-12-09T00:00:00.000Z' }
  it('is a distinct kind that no certification reader accepts by scope', () => {
    const receipt = carriedReceipt('carried-1', evidence)
    expect(receipt).toMatchObject({ id: 'carried-1', valid: true, scope: 'scoped', candidateHash: 'b' })
    expect(carriedEvidence(receipt)).toMatchObject({ carriedFrom: 'receipt-1', fromCandidateHash: 'a' })
    expect(carriedEvidence({ evidence: { kind: 'full', commands: [] } })).toBeUndefined()
    expect(carriedEvidence(undefined)).toBeUndefined()
  })
  it('compares a carry with a full verification of the same candidate', () => {
    const full = (commands: CommandReceipt[], valid = true) => ({ id: 'full-1', valid, scope: 'full', evidence: { commands, planHash: 'plan' } })
    const carried = { id: 'carried-1', evidence }
    expect(compareWithVerification(carried, full([command()]))).toMatchObject({ result: 'agreed', mode: 'compare', carriedReceiptId: 'carried-1', receiptId: 'full-1', executedCommands: 1, reusedCommands: 0, planHash: 'plan' })
    expect(compareWithVerification(carried, full([command(), command({ exitCode: 1 })], false))).toMatchObject({ result: 'disagreed', executedCommands: 2 })
    // Nothing independent was learnt: every command was reused, or the receipt is invalid without a failing command.
    expect(compareWithVerification(carried, full([command({ disposition: 'reused' })]))).toMatchObject({ result: 'inconclusive', executedCommands: 0, reusedCommands: 1 })
    expect(compareWithVerification(carried, full([command()], false))).toMatchObject({ result: 'inconclusive' })
    // The project's own plan (without a role's proposals) is absent unless a receipt recorded it...
    expect(compareWithVerification(carried, full([command()]))).not.toHaveProperty('configuredPlanHash')
    // ...comes from the verification that was compared, and falls back to the one the carry was computed for.
    const own = { id: 'carried-1', evidence: { ...evidence, configuredPlanHash: 'own-plan' } }
    expect(compareWithVerification(own, full([command()]))).toMatchObject({ result: 'agreed', planHash: 'plan', configuredPlanHash: 'own-plan' })
    expect(compareWithVerification(own, { id: 'full-1', valid: true, scope: 'full', evidence: { commands: [command()], planHash: 'plan-2', configuredPlanHash: 'own-plan-2' } })).toMatchObject({ planHash: 'plan-2', configuredPlanHash: 'own-plan-2' })
    expect(compareWithVerification(own, { id: 'full-1', valid: true, scope: 'full', evidence: { commands: [command()], configuredPlanHash: 7 } })).toMatchObject({ configuredPlanHash: 'own-plan' })
  })
  it('withdraws the carry claim and the bound candidate from an archive output', () => {
    expect(withdrawCarriedOutput({ change: 'c', archived: true, carried: true, candidateHash: 'b', carry: { mode: 'trusted', eligible: true, reason: 'artifact_tree_only' } }))
      .toEqual({ change: 'c', archived: true, carried: false, carry: { mode: 'trusted', eligible: false, reason: 'candidate_changed' } })
    expect(withdrawCarriedOutput(undefined)).toBeUndefined()
  })
})

import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { pipelineStateDirectory, validatePipelineContext, type PipelineContext, type VerificationReceipt } from '../../../pipeline/pipeline-state.js'
import type { HistoryEntry, PieceExecutionContext } from '../contracts.js'
import { validationPieceRegistry } from './index.js'
import type { PieceDependencies } from './ports.js'
import { humanOnlyRequirements, isRequirementTrace, isTestPath, requirementTracePiece, type RequirementTrace } from './requirement-trace.js'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

const change = 'paging'
function git(repository: string, ...args: string[]): string {
  return execFileSync('git', ['-C', repository, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim()
}
function write(file: string, content: string): void { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, content) }
const requirement = (name: string): string => `### Requirement: ${name}\nThe system SHALL ${name.toLowerCase()}.\n#### Scenario: ok\n- **WHEN** used\n- **THEN** it holds\n\n`

interface Workspace { root: string; repositories: Record<string, string>; context: PipelineContext; put(file: string, content: string, repository?: string): void; remove(file: string, repository?: string): void }
/** Committed repositories (`app` holds openspec/) with a change that adds `Page size` and modifies `Sort order`. */
function workspace(base: Record<string, Record<string, string>> = { app: {} }, options: { git?: boolean } = {}): Workspace {
  const root = mkdtempSync(path.join(tmpdir(), 'requirement trace ')); roots.push(root)
  const backlog = path.join(root, 'backlog'); mkdirSync(backlog)
  const repositories: Record<string, string> = {}
  const records = Object.entries(base).map(([id, files]) => {
    const repository = path.join(root, id); mkdirSync(repository); repositories[id] = repository
    for (const [file, content] of Object.entries({ 'README.md': '# ' + id + '\n', ...files })) write(path.join(repository, file), content)
    if (options.git === false) return { id, name: id, path: repository }
    git(repository, 'init', '-q'); git(repository, 'add', '-A'); git(repository, 'commit', '-qm', 'base')
    return { id, name: id, path: repository, baseSha: git(repository, 'rev-parse', 'HEAD') }
  })
  const context = validatePipelineContext({ schemaVersion: 1, runId: 'trace-run', backlogRoot: backlog, artifactRoot: repositories.app, artifactRepositoryId: 'app',
    repositories: records, ownership: { git: 'host', backlog: 'host', worktrees: 'host' }, specs: [{ id: 1, title: 'Paging', description: 'Page the search results' }] })
  const workspace: Workspace = { root, repositories, context,
    put: (file, content, repository = 'app') => write(path.join(repositories[repository]!, file), content),
    remove: (file, repository = 'app') => rmSync(path.join(repositories[repository]!, file)) }
  workspace.put(`openspec/changes/${change}/specs/search/spec.md`, '## ADDED Requirements\n' + requirement('Page size') + '## MODIFIED Requirements\n' + requirement('Sort order'))
  workspace.put(`openspec/changes/${change}/tasks.md`, '- [x] 1. Page the results\n- [x] 2. Sort them\n')
  workspace.put(`openspec/changes/${change}/design.md`, '# Design\nPaging.\n')
  return workspace
}
const TAGGED = "it('[spec:search/page-size] pages by 25', () => { expect(page()).toHaveLength(25) })\n// spec: search/sort-order\nit('sorts', () => { expect(sort()).toEqual([1, 2]) })\n"

async function trace(workspace: Workspace, params: Record<string, unknown> = {}, receipt?: Partial<VerificationReceipt> | null, outputs: Record<string, unknown> = {}): Promise<{ outcome: string; output: RequirementTrace; history?: HistoryEntry[] }> {
  const deps = { context: workspace.context, change,
    executionSnapshot: () => ({ candidate: { hash: 'candidate-1', atTransition: 1, revision: 1 }, verified: null }),
    verification: () => ({ candidateHash: 'candidate-1', scopeHash: 'scope', ...(receipt ? { previous: { id: 'receipt-1', kind: 'full', scopeHash: 'scope', candidateHash: 'candidate-1', commands: [], completedAt: '2026-01-01T00:00:00Z', valid: true, ...receipt } } : {}) }),
  } as unknown as PieceDependencies
  const context = { frame: { attemptId: 'attempt', transition: 1, attempt: 1, nodePath: 'root/trace', scope: { id: 'root' } }, signal: new AbortController().signal, state: { $outputs: outputs } } as unknown as PieceExecutionContext
  const result = await requirementTracePiece(() => deps).execute({ change, ...params }, context)
  return { outcome: result.outcome, output: result.output as unknown as RequirementTrace, history: result.history }
}
const command = (workspace: Workspace, args: string[], exitCode = 0, repositoryId = 'app') => ({ repositoryId, command: 'npx', args: ['vitest', 'run', ...args], cwd: workspace.repositories[repositoryId]!, exitCode, durationMs: 1, output: '',
  environmentHash: '', environmentKeys: [], environmentOverrideKeys: [], environmentOverridesHash: '' })

describe('requirement-trace piece', () => {
  it('is a registered read piece without AI whose outcomes a recipe can route', () => {
    const registry = validationPieceRegistry()
    expect(registry.kinds()).toContain('requirement-trace')
    const descriptor = registry.catalog().find(item => item.kind === 'requirement-trace')!
    expect(descriptor).toMatchObject({ effect: 'read', requiresAI: false, outcomes: ['clean', 'attention', 'gaps', 'incomplete', 'failed'] })
    expect(registry.validateParams('requirement-trace', { change }, '/nodes/trace')).toEqual([])
    expect(registry.validateParams('requirement-trace', { change, mode: 'receipt', maxTestFiles: 100, untestableFrom: 'developer' }, '/nodes/trace')).toEqual([])
    expect(registry.validateParams('requirement-trace', { change, mode: 'approve' }, '/nodes/trace')).toHaveLength(1)
    expect(registry.validateParams('requirement-trace', {}, '/nodes/trace')).toHaveLength(1)
    expect(registry.validateParams('requirement-trace', { change, approve: true }, '/nodes/trace')).toHaveLength(1)
  })

  it('is clean when every added or modified requirement has an asserting tagged test', async () => {
    const w = workspace()
    w.put('src/search.test.ts', TAGGED)
    const result = await trace(w)
    expect(result.outcome).toBe('clean')
    expect(result.output).toMatchObject({ schemaVersion: 1, change, mode: 'static', status: 'clean', clean: true, candidateHash: 'candidate-1', truncated: false, incomplete: [],
      requirements: { touched: 2, tagged: 2, untested: [], hollow: [], humanOnly: [], testsNotAnalysed: 0 }, unknownTags: [], tests: { deleted: [], renamed: [], weakened: [], notAnalysed: [] },
      scope: { declared: false, outside: [] }, receipt: null, demonstrated: [], undemonstrated: [] })
    expect(result.output.summary).toContain('A tag proves that a test claims a requirement, not that the test demonstrates it')
    expect(result.history).toBeUndefined()
    expect(isRequirementTrace(JSON.parse(JSON.stringify(result.output)))).toBe(true)
  })

  it('lists requirements with no tagged test as gaps and tells the author exactly what to tag', async () => {
    const w = workspace()
    w.put('src/search.test.ts', "it('pages by 25', () => { expect(page()).toHaveLength(25) })\n")
    const result = await trace(w)
    expect(result.outcome).toBe('gaps')
    expect(result.output.requirements.untested).toEqual([{ id: 'search/page-size', name: 'Page size' }, { id: 'search/sort-order', name: 'Sort order' }])
    expect(result.output.counts).toMatchObject({ untested: 2, hollow: 0 })
    expect(result.output.clean).toBe(false)
    expect(result.history?.[0]?.text).toContain('- search/page-size (Page size)')
    expect(result.history?.[0]?.text).toContain('[spec:<id>]')
  })

  it('does not accept an empty, skipped or todo tagged test: the requirement is hollow, not covered', async () => {
    const w = workspace()
    w.put('src/search.test.ts', "it('[spec:search/page-size] pages by 25', () => {})\nit.skip('[spec:search/sort-order] sorts', () => { expect(sort()).toEqual([1, 2]) })\n")
    const result = await trace(w)
    expect(result.outcome).toBe('gaps')
    expect(result.output.requirements.hollow).toEqual([
      { id: 'search/page-size', name: 'Page size', tests: [{ file: 'src/search.test.ts', line: 1, strength: 'hollow' }] },
      { id: 'search/sort-order', name: 'Sort order', tests: [{ file: 'src/search.test.ts', line: 2, strength: 'skipped' }] },
    ])
    expect(result.output.requirements.tagged).toBe(0)
    // One real test beside a hollow one is enough for presence; the hollow one is not a gap then.
    w.put('src/extra.test.ts', "it('[spec:search/page-size] really pages', () => { expect(page()).toHaveLength(25) })\n// spec: search/sort-order\nit('sorts', () => { expect(sort()).toEqual([1]) })\n")
    expect((await trace(w)).outcome).toBe('clean')
  })

  it('counts a tagged test it cannot decide as present and says it was not analysed', async () => {
    const w = workspace()
    w.put('src/search.test.ts', "it('[spec:search/page-size] pages by 25', () => { checkPaging(25) })\n")
    w.put('spec/sort_spec.rb', "# spec: search/sort-order\nit 'sorts' do\nend\n")
    const result = await trace(w)
    expect(result.outcome).toBe('clean')
    expect(result.output.requirements).toMatchObject({ tagged: 2, testsNotAnalysed: 2 })
  })

  it('finds the tags of a suite in a language it has no name shape for: no gap, and it says it could not analyse them', async () => {
    const w = workspace()
    w.put('app/tests/suite.lua', '-- spec: search/page-size\nfunction test_page_size()\n  assert(#page() == 25)\nend\n\n-- spec: search/sort-order\nfunction test_sort_order()\n  assert(sorted())\nend\n')
    const result = await trace(w)
    expect(result.outcome).toBe('clean')
    expect(result.output.requirements).toMatchObject({ touched: 2, tagged: 2, untested: [], testsNotAnalysed: 2 })
    expect(result.output.summary).toContain('2/2 requirements')
    // The script that runs the suite names no test file, so its passing run reaches the suite.
    const receipt = await trace(w, { mode: 'receipt' }, { commands: [{ ...command(w, []), command: 'tools/test.sh', args: [] }] })
    expect(receipt.output.demonstrated).toEqual([{ id: 'search/page-size', tests: 1 }, { id: 'search/sort-order', tests: 1 }])
    expect(receipt.outcome).toBe('clean')
  })

  it('reports a requirement a [human] task names separately and never as a gap', async () => {
    const w = workspace()
    w.put('src/search.test.ts', "// spec: search/sort-order\nit('sorts', () => { expect(sort()).toEqual([1, 2]) })\n")
    w.put(`openspec/changes/${change}/tasks.md`, '- [x] 1. Page the results\n- [ ] 2. [human] Check `search/page-size` on a real phone: the list scrolls in pages\n- [ ] 3. Mention search/sort-order in the notes\n')
    const result = await trace(w)
    expect(result.outcome).toBe('clean')
    expect(result.output.requirements.humanOnly).toEqual([{ id: 'search/page-size', name: 'Page size', task: '2. Check `search/page-size` on a real phone: the list scrolls in pages' }])
    expect(result.output.requirements.untested).toEqual([])
    expect(result.output.summary).toContain('leaves to a person')
    // An untagged task that merely mentions an id is not an escape.
    w.remove('src/search.test.ts')
    expect((await trace(w)).output.requirements.untested).toEqual([{ id: 'search/sort-order', name: 'Sort order' }])
  })

  it('lists a requirement the author declared untestable for the reviewer: never a gap, never clean, and never for a hollow test', async () => {
    const w = workspace()
    w.put('src/search.test.ts', "// spec: search/sort-order\nit('sorts', () => { expect(sort()).toEqual([1, 2]) })\n")
    const reason = 'It only governs the wording of the README; no behaviour changes.'
    // One real declaration, one for a requirement the change does not touch, one without a reason.
    const developer = { structured: { untestable: [{ requirement: 'search/page-size', reason }, { requirement: 'search/unknown', reason: 'x' }, { requirement: 'search/sort-order', reason: '  ' }] } }
    // Without the param nothing is read from the author: the gap stays, with the plain hint.
    const plain = await trace(w, {}, undefined, { developer })
    expect(plain.outcome).toBe('gaps')
    expect(plain.output.requirements.declaredUntestable).toEqual([])
    expect(plain.output.summary).toContain('say so, naming its id, in your summary')
    const result = await trace(w, { untestableFrom: 'developer' }, undefined, { developer })
    expect(result.outcome).toBe('attention')
    expect(result.output.clean).toBe(false)
    expect(result.output.requirements.declaredUntestable).toEqual([{ id: 'search/page-size', name: 'Page size', reason }])
    expect(result.output.requirements.untested).toEqual([])
    expect(result.output.counts).toMatchObject({ declaredUntestable: 1, untested: 0 })
    expect(result.output.summary).toContain('declared untestable')
    expect(result.output.summary).toContain('each needs a verdict on whether the reason holds')
    expect(result.output.summary).toContain(`- search/page-size (Page size): ${reason}`)
    // A tagged test that cannot assert is not excused by a declaration: it stays a gap.
    w.put('src/page.test.ts', "it('[spec:search/page-size] pages', () => {})\n")
    const hollow = await trace(w, { untestableFrom: 'developer' }, undefined, { developer })
    expect(hollow.outcome).toBe('gaps')
    expect(hollow.output.requirements.hollow.map(item => item.id)).toEqual(['search/page-size'])
    expect(hollow.output.requirements.declaredUntestable).toEqual([])
    // Nothing declared: the gap tells the author how to declare it.
    w.remove('src/page.test.ts')
    const none = await trace(w, { untestableFrom: 'developer' }, undefined, { developer: { structured: {} } })
    expect(none.outcome).toBe('gaps')
    expect(none.output.summary).toContain('`untestable` list of your structured reply')
  })

  it('matches human-only requirements by whole id only', () => {
    const ids = ['search/page-size', 'search/page']
    expect([...humanOnlyRequirements('- [ ] 1. [human] Check [spec:search/page-size] by eye\n', ids).keys()]).toEqual(['search/page-size'])
    expect([...humanOnlyRequirements('- [ ] [human] Check search/page.\n', ids).keys()]).toEqual(['search/page'])
    expect(humanOnlyRequirements('- [ ] 1. Check search/page-size by eye\n- [ ] 2. [human] Look at the page size\n', ids).size).toBe(0)
  })

  it('counts a stale tag against the change only when the change wrote it: one the base already carried is older, even in a file the change modified', async () => {
    // A project that keeps its tests in one large file: two stale tags were there before this change.
    const LEGACY = "it('[spec:search/gone] old', () => { expect(1).toBe(1) })\n// spec: search/also-gone\nit('older', () => { expect(1).toBe(1) })\n"
    const w = workspace({ app: { 'src/search.test.ts': LEGACY } })
    // The change adds its tagged test to that file and nothing else: the trace is clean, the old tags only reported.
    w.put('src/search.test.ts', LEGACY + TAGGED)
    const clean = await trace(w)
    expect(clean.outcome).toBe('clean')
    expect(clean.output.counts).toMatchObject({ unknownTags: 2, unknownTagsChanged: 0 })
    expect(clean.output.unknownTags.map((tag: { changed: boolean }) => tag.changed)).toEqual([false, false])
    // A typo the change itself writes is the change's, and so is one more copy of an old stale tag.
    w.put('src/search.test.ts', LEGACY + TAGGED + "it('[spec:search/page-sise] typo', () => { expect(1).toBe(1) })\nit('[spec:search/gone] again', () => { expect(1).toBe(1) })\n")
    const gaps = await trace(w)
    expect(gaps.outcome).toBe('gaps')
    expect(gaps.output.counts).toMatchObject({ unknownTags: 4, unknownTagsChanged: 2 })
    expect(gaps.output.unknownTags.filter((tag: { changed: boolean }) => tag.changed).map((tag: { tag: string }) => tag.tag).sort()).toEqual(['search/gone', 'search/page-sise'])
  })

  it('flags a tag in a changed test that cites a requirement that does not exist, and only reports old ones', async () => {
    const w = workspace({ app: { 'src/old.test.ts': "it('[spec:search/gone] old', () => { expect(1).toBe(1) })\n" } })
    w.put('src/search.test.ts', TAGGED + "it('[spec:search/page-sise] typo', () => { expect(1).toBe(1) })\n")
    const result = await trace(w)
    expect(result.outcome).toBe('gaps')
    expect(result.output.unknownTags).toEqual([{ tag: 'search/page-sise', file: 'src/search.test.ts', line: 4, changed: true }, { tag: 'search/gone', file: 'src/old.test.ts', line: 1, changed: false }])
    expect(result.output.counts).toMatchObject({ unknownTags: 2, unknownTagsChanged: 1 })
    w.put('src/search.test.ts', TAGGED)
    const old = await trace(w)
    expect(old.outcome).toBe('clean')
    expect(old.output.counts).toMatchObject({ unknownTags: 1, unknownTagsChanged: 0 })
  })

  it('lists deleted test files for the reviewer and never mistakes a rename for a deletion', async () => {
    const existing = "import { rank } from './rank'\nit('ranks first', () => { expect(rank()[0]).toBe(1) })\nit('ranks last', () => { expect(rank().at(-1)).toBe(9) })\nit('ranks ties', () => { expect(rank(1, 1)).toEqual([1, 1]) })\n"
    const w = workspace({ app: { 'src/rank.test.ts': existing, 'src/legacy.test.ts': "it('legacy', () => { expect(old()).toBe(1) })\n", 'tests/fixtures/data.json': '{}\n' } })
    w.put('src/search.test.ts', TAGGED)
    w.remove('src/legacy.test.ts'); w.remove('tests/fixtures/data.json')
    // Moved to another directory with one line edited: a rename.
    mkdirSync(path.join(w.repositories.app!, 'test')); renameSync(path.join(w.repositories.app!, 'src/rank.test.ts'), path.join(w.repositories.app!, 'test/rank.test.ts'))
    w.put('test/rank.test.ts', existing.replace("'./rank'", "'../src/rank'"))
    const result = await trace(w)
    expect(result.outcome).toBe('attention')
    expect(result.output.tests).toEqual({ deleted: ['src/legacy.test.ts'], renamed: [{ from: 'src/rank.test.ts', to: 'test/rank.test.ts' }], weakened: [], notAnalysed: [] })
    expect(result.history?.[0]?.text).toContain('Test files this change deleted')
    expect(result.history?.[0]?.text).toContain('src/rank.test.ts → test/rank.test.ts')
  })

  it('reports a test weakened in place or across a rename, per ecosystem, and leaves unknown languages not analysed', async () => {
    const w = workspace({ app: {
      'src/a.test.ts': "it('a', () => { expect(a()).toBe(1) })\nit('b', () => { expect(b()).toBe(2) })\n",
      'tests/test_b.py': 'def test_b():\n    assert b() == 2\n',
      'src/c_test.go': 'package c\nfunc TestC(t *testing.T) {\n\tif c() != 3 {\n\t\tt.Fatal("c")\n\t}\n}\n',
      'tests/d_test.rs': '#[test]\nfn d() { assert_eq!(d(), 4); }\n',
      'spec/e_spec.rb': "it 'e' do\n  expect(e).to eq(5)\nend\n",
      'src/moved.test.ts': "it('one', () => { expect(one()).toBe(1) })\nit('two', () => { expect(two()).toBe(2) })\nit('three', () => { expect(three()).toBe(3) })\n",
      'src/fine.test.ts': "it('fine', () => { expect(fine()).toBe(1) })\n",
    } })
    w.put('src/search.test.ts', TAGGED)
    w.put('src/a.test.ts', "it('a', () => { a() })\nit.skip('b', () => { b() })\n")
    w.put('tests/test_b.py', '@pytest.mark.skip(reason="later")\ndef test_b():\n    assert b() == 2\n')
    w.put('src/c_test.go', 'package c\nfunc TestC(t *testing.T) {\n\tc()\n}\n')
    w.put('tests/d_test.rs', '#[test]\n#[ignore]\nfn d() { assert_eq!(d(), 4); }\n')
    w.put('spec/e_spec.rb', "it 'e' do\nend\n")
    w.put('src/fine.test.ts', "it('fine', () => { expect(fine()).toBe(1) })\nit('finer', () => { expect(fine()).toBe(1) })\n")
    w.remove('src/moved.test.ts')
    w.put('src/renamed.test.ts', "it('one', () => { expect(one()).toBe(1) })\nit('two', () => { expect(two()).toBe(2) })\n")
    const result = await trace(w)
    expect(result.outcome).toBe('attention')
    expect(result.output.tests.weakened).toEqual([
      { file: 'src/a.test.ts', findings: [{ kind: 'assertions-removed', before: 2, after: 0 }, { kind: 'skip-added', before: 0, after: 1 }] },
      { file: 'src/c_test.go', findings: [{ kind: 'assertions-removed', before: 1, after: 0 }] },
      { file: 'src/renamed.test.ts', findings: [{ kind: 'tests-removed', before: 3, after: 2 }] },
      { file: 'tests/d_test.rs', findings: [{ kind: 'skip-added', before: 0, after: 1 }] },
      { file: 'tests/test_b.py', findings: [{ kind: 'skip-added', before: 0, after: 1 }] },
    ])
    expect(result.output.tests.notAnalysed).toEqual(['spec/e_spec.rb'])
    expect(result.output.tests.renamed).toEqual([{ from: 'src/moved.test.ts', to: 'src/renamed.test.ts' }])
    expect(result.output.tests.deleted).toEqual([])
    expect(result.output.summary).toContain('src/a.test.ts: every recognised assertion removed (2 → 0); skip or todo marker added (0 → 1)')
  })

  it('reports changed files the declared Blast radius does not name, and nothing when the plan declares none', async () => {
    const w = workspace()
    w.put('src/search.test.ts', TAGGED)
    w.put('src/search.ts', 'export const page = () => []\n')
    w.put('src/unrelated.ts', 'export const other = 1\n')
    expect((await trace(w)).output.scope).toEqual({ declared: false, outside: [] })
    w.put(`openspec/changes/${change}/design.md`, '# Design\n## Blast radius\n- `src/search.ts`: paging\n- `src/search.test.ts`: its tests\n## Non-Goals\n- Ranking\n')
    const result = await trace(w)
    expect(result.outcome).toBe('attention')
    expect(result.output.scope).toEqual({ declared: true, outside: ['src/unrelated.ts'] })
    expect(result.output.counts.outsideScope).toBe(1)
  })

  it('measures against the base the run recorded and ignores files that were already untracked then', async () => {
    const w = workspace()
    w.put('src/search.test.ts', TAGGED)
    w.put('notes/local.test.ts', "it('[spec:search/unknown] mine', () => { expect(1).toBe(1) })\n")
    w.put(`openspec/changes/${change}/design.md`, '# Design\n## Blast radius\n- `src/search.test.ts`\n')
    expect((await trace(w)).output.scope.outside).toEqual(['notes/local.test.ts'])
    write(path.join(pipelineStateDirectory(w.context), 'change-base.json'), JSON.stringify({ schemaVersion: 1, repositories: { app: { base: w.context.repositories[0]!.baseSha, preexisting: ['notes/local.test.ts'] } } }))
    const result = await trace(w)
    expect(result.outcome).toBe('clean')
    expect(result.output.scope.outside).toEqual([])
    expect(result.output.unknownTags).toEqual([{ tag: 'search/unknown', file: 'notes/local.test.ts', line: 1, changed: false }])
  })

  it('traces a change across several repositories with repository-prefixed paths', async () => {
    const w = workspace({ app: {}, api: { 'tests/test_old.py': 'def test_old():\n    assert old() == 1\n' } })
    w.put('src/search.test.ts', "it('[spec:search/page-size] pages by 25', () => { expect(page()).toHaveLength(25) })\n")
    w.put('tests/test_sort.py', '# spec: search/sort-order\ndef test_sort():\n    pass\n', 'api')
    w.remove('tests/test_old.py', 'api')
    w.put(`openspec/changes/${change}/design.md`, '# Design\n## Blast radius\n- `app:src/search.test.ts`\n- `api/tests/test_old.py`\n')
    const result = await trace(w)
    expect(result.outcome).toBe('gaps')
    expect(result.output.requirements.hollow).toEqual([{ id: 'search/sort-order', name: 'Sort order', tests: [{ file: 'api:tests/test_sort.py', line: 1, strength: 'hollow' }] }])
    expect(result.output.tests.deleted).toEqual(['api:tests/test_old.py'])
    expect(result.output.scope).toEqual({ declared: true, outside: ['api:tests/test_sort.py'] })
  })

  it('returns incomplete, never clean, when the scan of a large tree is truncated', async () => {
    const w = workspace()
    w.put('src/a.test.ts', "it('a', () => { expect(1).toBe(1) })\n")
    w.put('src/b.test.ts', "it('b', () => { expect(1).toBe(1) })\n")
    w.put('src/z.test.ts', TAGGED)
    const result = await trace(w, { maxTestFiles: 2 })
    expect(result.outcome).toBe('incomplete')
    expect(result.output).toMatchObject({ truncated: true, clean: false, incomplete: ['scan-truncated'] })
    // The requirements look untested only because their file was not read: listed, but not routed as gaps.
    expect(result.output.requirements.untested).toHaveLength(2)
    expect(result.output.summary).toContain('Incomplete: the test scan was truncated')
    expect((await trace(w, { maxTestFiles: 3 })).outcome).toBe('clean')
  })

  it('returns incomplete when the change set cannot be measured, and still reports requirement gaps', async () => {
    const w = workspace({ app: {} }, { git: false })
    w.put('src/search.test.ts', TAGGED)
    const measured = await trace(w)
    expect(measured.outcome).toBe('incomplete')
    expect(measured.output).toMatchObject({ incomplete: ['changes-unavailable'], requirements: { tagged: 2 }, clean: false })
    expect(measured.output.unknownTags).toEqual([])
    w.put('src/search.test.ts', "it('[spec:search/page-size] pages by 25', () => { expect(page()).toHaveLength(25) })\nit('[spec:search/nope] x', () => { expect(1).toBe(1) })\n")
    const gaps = await trace(w)
    expect(gaps.outcome).toBe('gaps')
    expect(gaps.output.requirements.untested).toEqual([{ id: 'search/sort-order', name: 'Sort order' }])
    // Without a change set nobody knows whether this change wrote the unknown tag: reported, not a gap.
    expect(gaps.output.unknownTags).toEqual([{ tag: 'search/nope', file: 'src/search.test.ts', line: 2, changed: null }])
  })

  it('returns incomplete when the change does not exist and rejects an invalid change id', async () => {
    const w = workspace()
    rmSync(path.join(w.repositories.app!, 'openspec/changes', change), { recursive: true })
    const result = await trace(w)
    expect(result.outcome).toBe('incomplete')
    expect(result.output.incomplete).toEqual(['change-not-found'])
    await expect(requirementTracePiece(() => ({ context: w.context }) as unknown as PieceDependencies).execute({ change: '../other' }, {} as PieceExecutionContext)).rejects.toThrow('Invalid change identifier')
  })

  describe('receipt mode', () => {
    it('reports demonstrated only when the tagged test was reached by a passing command of the current receipt', async () => {
      const w = workspace()
      w.put('src/page.test.ts', "it('[spec:search/page-size] pages by 25', () => { expect(page()).toHaveLength(25) })\n")
      w.put('src/sort.test.ts', "// spec: search/sort-order\nit('sorts', () => { expect(sort()).toEqual([1, 2]) })\n")
      const partial = await trace(w, { mode: 'receipt' }, { commands: [command(w, ['src/page.test.ts'])] })
      expect(partial.outcome).toBe('gaps')
      expect(partial.output).toMatchObject({ mode: 'receipt', receipt: { id: 'receipt-1', kind: 'full' }, demonstrated: [{ id: 'search/page-size', tests: 1 }], undemonstrated: [{ id: 'search/sort-order', reason: 'not-executed' }] })
      expect(partial.output.summary).toContain('no verification command runs its tagged test')
      const full = await trace(w, { mode: 'receipt' }, { commands: [command(w, [])] })
      expect(full.outcome).toBe('clean')
      expect(full.output.demonstrated.map(item => item.id)).toEqual(['search/page-size', 'search/sort-order'])
      const failed = await trace(w, { mode: 'receipt' }, { commands: [command(w, ['src/page.test.ts']), command(w, ['src/sort.test.ts'], 1)] })
      expect(failed.output.undemonstrated).toEqual([{ id: 'search/sort-order', reason: 'failed' }])
    })

    it('still refuses a hollow test that passed, and never lets the human escape hide a failed test', async () => {
      const w = workspace()
      w.put('src/page.test.ts', "it('[spec:search/page-size] pages by 25', () => {})\n")
      w.put('src/sort.test.ts', "// spec: search/sort-order\nit('sorts', () => { expect(sort()).toEqual([1, 2]) })\n")
      w.put(`openspec/changes/${change}/tasks.md`, '- [ ] 1. [human] Confirm search/sort-order with the customer\n')
      const result = await trace(w, { mode: 'receipt' }, { commands: [command(w, ['src/page.test.ts']), command(w, ['src/sort.test.ts'], 1)] })
      expect(result.outcome).toBe('gaps')
      expect(result.output.requirements.hollow.map(item => item.id)).toEqual(['search/page-size'])
      expect(result.output.undemonstrated).toEqual([{ id: 'search/sort-order', reason: 'failed' }])
      expect(result.output.requirements.humanOnly).toEqual([])
    })

    it('is incomplete without a valid receipt for the current candidate', async () => {
      const w = workspace()
      w.put('src/search.test.ts', TAGGED)
      for (const receipt of [null, { candidateHash: 'older-candidate', commands: [command(w, [])] }, { valid: false, commands: [command(w, [])] }]) {
        const result = await trace(w, { mode: 'receipt' }, receipt)
        expect(result.outcome).toBe('incomplete')
        expect(result.output).toMatchObject({ receipt: null, incomplete: ['no-current-receipt'], demonstrated: [], undemonstrated: [] })
      }
    })
  })

  it('is deterministic: the same tree gives the same report', async () => {
    const w = workspace({ app: { 'src/legacy.test.ts': "it('legacy', () => { expect(old()).toBe(1) })\n" } })
    w.put('src/search.test.ts', "it('[spec:search/page-size] pages by 25', () => {})\n")
    w.remove('src/legacy.test.ts')
    expect((await trace(w)).output).toEqual((await trace(w)).output)
  })
})

describe('isTestPath', () => {
  it('accepts test sources and rejects specs, fixtures and documents under test-like directories', () => {
    for (const file of ['src/a.test.ts', 'tests/test_a.py', 'pkg/a_test.go', 'tests/paging.rs', 'src/__tests__/a.js', 'spec/a_spec.rb', 'app/tests/suite.lua', 'test/all.nim', 'tests/run.zig']) expect(isTestPath(file), file).toBe(true)
    for (const file of ['openspec/specs/search/spec.md', 'tests/fixtures/data.json', 'docs/test.md', 'src/search.ts', 'openspec/specs/tests/helper.py', 'tests/expected.snap', 'tests/shot.png', 'tests/Makefile', 'tests/level.tscn']) expect(isTestPath(file), file).toBe(false)
  })
})

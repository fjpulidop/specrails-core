import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { pipelineStateDirectory, validatePipelineContext, type PipelineContext } from '../../../pipeline/pipeline-state.js'
import { resolveRoleDescriptor, validateRuntimeConfig } from '../../config.js'
import type { AgentRequest, AgentResult, RuntimeConfig } from '../../executor-types.js'
import { ExecutorRegistry } from '../../executors.js'
import { OpenSpecTools } from '../../openspec.js'
import { roleInstructions } from '../../prompts.js'
import { definitionVersion } from '../canonical-json.js'
import { RunDatabase } from '../checkpoint/database.js'
import { validateWorkflowDefinition } from '../definition-validator.js'
import { configuredRoles } from '../preflight.js'
import { createRun, definitionRunDirectory } from '../runs.js'
import { DERIVATION_FILE, DERIVE_FEEDBACK_LIMIT, DERIVE_SUMMARY_LIMIT, deriverTask, readDeriveSummary } from './derive-change.js'
import { validationPieceRegistry } from './index.js'

// The reference definition starts the real pinned OpenSpec CLI several times.
const integrationTimeout = process.platform === 'win32' ? 180_000 : 60_000
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

const change = 'flow-change'
const usage = { inputTokens: 10, outputTokens: 5, costUsd: null }
const CHANGED = ['src/value.cjs', 'src/value.test.cjs', 'docs/flow guide.md', 'src/añadido.cjs', 'README.md']
const VALID_SPEC = '## ADDED Requirements\n### Requirement: Return two\nThe module SHALL export two.\n#### Scenario: Load the module\n- **WHEN** src/value.cjs is loaded\n- **THEN** its value is two\n'

function git(repository: string, ...args: string[]): string {
  return execFileSync('git', ['-C', repository, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim()
}
function write(file: string, content: string): void { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, content) }

/** A worktree reserved at `base`, with Flow's work committed on top (five changed files) unless `empty`; `broken` work fails its own test. */
function workspace(options: { empty?: boolean; summary?: string; broken?: boolean } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'derive change ')); roots.push(root)
  const repository = path.join(root, 'repository'), backlog = path.join(root, 'backlog')
  mkdirSync(repository); mkdirSync(backlog)
  git(repository, 'init', '-q')
  write(path.join(repository, 'src/value.cjs'), 'module.exports = 1\n')
  write(path.join(repository, 'README.md'), '# Value\n')
  git(repository, 'add', '-A'); git(repository, 'commit', '-qm', 'base')
  const base = git(repository, 'rev-parse', 'HEAD')
  if (!options.empty) {
    write(path.join(repository, 'src/value.cjs'), options.broken ? 'module.exports = 3\n' : 'module.exports = 2\n')
    write(path.join(repository, 'src/value.test.cjs'), 'if (require("./value.cjs") !== 2) process.exit(1)\n')
    write(path.join(repository, 'docs/flow guide.md'), '# Flow\n')
    write(path.join(repository, 'src/añadido.cjs'), 'module.exports = "nuevo"\n')
    write(path.join(repository, 'README.md'), '# Value\nNow two.\n')
    git(repository, 'add', '-A'); git(repository, 'commit', '-qm', 'flow work')
  }
  const context = validatePipelineContext({ schemaVersion: 1, runId: 'flow-run', backlogRoot: backlog, artifactRoot: repository, artifactRepositoryId: 'repo',
    repositories: [{ id: 'repo', name: 'Repo', path: repository, baseSha: base }], ownership: { git: 'host', backlog: 'host', worktrees: 'host' },
    specs: [{ id: 7, title: 'Return two', description: 'value.cjs exports two (Flow placeholder spec)' }] })
  if (options.summary !== undefined) write(path.join(pipelineStateDirectory(context), 'flow-summary.md'), options.summary)
  return { repository, context, base, head: git(repository, 'rev-parse', 'HEAD') }
}

const role = { provider: 'fixture' }
const config: RuntimeConfig = { schemaVersion: 1, enabled: true, providers: [], agents: { architect: role, developer: role, reviewer: role }, verification: [] }
const proposal = { repositoryId: 'repo', command: process.execPath, args: ['src/value.test.cjs'] }

interface DeriverScript { radius?: string[]; spec?: string; tasks?: string; confidence?: string; /** Bullets of design.md's `## Decisions` section. */ decisions?: string }
interface Review { approved: boolean; issues: string[]; unrequested?: string[] }
interface FixtureOptions {
  /** The reviewer's verdict on its nth turn (0-based); by default it rejects exactly while a changed file is unexplained. */
  review?: (prompt: string, turn: number) => Review
  /** What the developer does on its fixer turn; by default it extends the existing test file. */
  fix?: (repository: string, turn: number) => void
  /** The developer's report on its nth tag turn; by default every requirement is already tagged. */
  tag?: (turn: number) => { summary: string; incomplete: string[] }
}
const extendTest = (repository: string, turn: number): void => {
  const file = path.join(repository, 'src/value.test.cjs')
  writeFileSync(file, readFileSync(file, 'utf8') + `// [spec:value/return-two] extended by correction round ${turn + 1}\n`)
}
/** A provider that performs the deriver's OpenSpec workflow through the scoped tools, a reviewer that rejects unexplained files and a fixer that edits code. */
function fixture(scripts: DeriverScript[], options: FixtureOptions = {}) {
  const requests: AgentRequest[] = []
  /** The developer's tag turns after each derivation, kept apart: the role sequences below stay deriver → reviewer → fixer. */
  const tags: AgentRequest[] = []
  let derivations = 0, reviews = 0, fixes = 0, tagTurns = 0
  const registry = new ExecutorRegistry().register('fixture', { async execute(request): Promise<AgentResult> {
    if (request.role === 'developer' && request.prompt.includes('Tag the existing tests of change')) {
      tags.push(request)
      expect(request).toMatchObject({ access: 'write', stance: 'fixer' })
      return { text: JSON.stringify(options.tag?.(tagTurns++) ?? { summary: 'Every requirement is already tagged', incomplete: [] }), usage }
    }
    requests.push(request)
    const tools = new OpenSpecTools(request.openspec!)
    if (request.role === 'reviewer') {
      const unexplained = /## Derivation coverage[\s\S]*?Rule: every unexplained file/.test(request.prompt)
      const verdict = options.review?.(request.prompt, reviews++) ?? { approved: !unexplained, issues: unexplained ? ['Explain the unexplained file'] : [] }
      return { text: JSON.stringify({ ...verdict, unrequested: verdict.unrequested ?? [] }), usage }
    }
    if (request.role === 'developer') {
      expect(request).toMatchObject({ access: 'write', stance: 'fixer' })
      ;(options.fix ?? extendTest)(request.openspec!.root, fixes++)
      return { text: JSON.stringify({ summary: 'Corrected the findings', incomplete: [] }), usage }
    }
    expect(request).toMatchObject({ role: 'deriver', access: 'read', artifacts: 'all' })
    const script = scripts[Math.min(derivations++, scripts.length - 1)]!
    await tools.execute({ action: 'load_skill' })
    await tools.execute({ action: 'new' })
    const artifacts: Array<[string, string, string]> = [
      ['proposal', 'proposal.md', '## Why\nFlow produced this code.\n## What Changes\nThe module exports two.\n## Capabilities\n### New Capabilities\n- value: Return two.\n## Impact\nOne module.\n'],
      ['design', 'design.md', '## Context\nDerived from the diff.\n## Blast radius\n' + (script.radius ?? CHANGED).map(file => `- \`${file}\`: changed by Flow`).join('\n') + '\n## Rejected alternatives\nNone recorded.\n## Non-Goals\n- None.\n## Assumptions\n- None.\n' + (script.decisions ? '## Decisions\n' + script.decisions : '')],
      ['specs', 'specs/value/spec.md', script.spec ?? VALID_SPEC],
      ['tasks', 'tasks.md', script.tasks ?? '- [x] 1. Export two\n  - Evidence: src/value.cjs, src/value.test.cjs\n- [x] 2. Document the flow\n  - Evidence: docs/flow guide.md, README.md (no test)\n'],
    ]
    for (const [artifact, file, content] of artifacts) {
      await tools.execute({ action: 'instructions', artifact })
      await tools.execute({ action: 'write_artifact', path: file, content })
    }
    return { text: JSON.stringify({ confidence: script.confidence ?? 'high', verification: [proposal] }), usage }
  } })
  return { registry, requests, tags }
}

function definition() { return JSON.parse(readFileSync(new URL('../__fixtures__/flow-spec.json', import.meta.url), 'utf8')) }
async function attempts(context: PipelineContext): Promise<Array<{ node: string; status: string; output: unknown }>> {
  const database = await RunDatabase.open(path.join(definitionRunDirectory(context), 'run.sqlite'))
  try {
    return database.sqlite.prepare('SELECT node_path, status, output_json FROM attempts ORDER BY started_at, rowid').all()
      .map(row => ({ node: String(row.node_path), status: String(row.status), output: row.output_json ? (JSON.parse(String(row.output_json)) as { output?: unknown }).output : undefined }))
  } finally { database.close() }
}
function derivationOf(output: unknown) { return (output as { derivation: Record<string, unknown>; derivationPath: string }) }

describe('derive-change through the flow-spec reference definition', () => {
  it('tags the existing tests with the derived requirement ids after every derivation, before the check', async () => {
    const { context } = workspace({})
    let rejected = false
    const { registry, requests, tags } = fixture([{}], { review: () => rejected ? { approved: true, issues: [] } : (rejected = true, { approved: false, issues: ['Name the module in the README'] }) })
    const result = await createRun({ context, config, definition: definition(), registry, change })
    expect(result, JSON.stringify(result)).toMatchObject({ state: { status: 'succeeded' } })
    // One tag turn per derivation (the first and the re-derivation after the correction round).
    expect(requests.filter(request => request.role === 'deriver')).toHaveLength(2)
    expect(tags).toHaveLength(2)
    expect(tags[0]!.prompt).toContain('[spec:<capability>/<requirement-slug>]')
    expect(tags[0]!.prompt).toContain("Then update the change's tasks.md and design.md")
    expect(tags[0]!.prompt).toContain('Change nothing else under openspec/, no production code, no existing assertion')
    expect(tags[0]!.prompt).toContain('add one focused test of its observable behaviour')
    // The tag turn may record that evidence through the scoped OpenSpec tools (Codex writes through them);
    // the fixer keeps the developer's checkbox-only access.
    expect(tags[0]).toMatchObject({ artifacts: 'test-evidence', openspec: { artifacts: 'test-evidence' } })
    expect(requests.find(request => request.role === 'developer')).toMatchObject({ artifacts: 'tasks-checkboxes' })
    expect(requests.find(request => request.role === 'developer')!.openspec).not.toHaveProperty('artifacts')
    const order = (await attempts(context)).map(attempt => attempt.node)
    expect(order.slice(order.indexOf('derive'), order.indexOf('derive') + 4)).toEqual(['derive', 'tag', 'tag-report', 'check'])
  })

  it('hands the failing tests the tag step saw to the reviewer, reset every round', async () => {
    const { context } = workspace({})
    const failing = 'smoke.spec.ts starts a run fails: npm run test:e2e, the Play button is not found'
    const { registry, requests, tags } = fixture([{}], {
      tag: turn => turn === 0 ? { summary: 'Tagged the tests', incomplete: [failing] } : { summary: 'Tagged the tests', incomplete: [] },
      review: (prompt, turn) => turn === 0 ? { approved: false, issues: [prompt.includes(failing) ? 'Fix the failing smoke test' : 'missing report'] } : { approved: true, issues: [] },
    })
    const result = await createRun({ context, config, definition: definition(), registry, change })
    expect(result, JSON.stringify(result)).toMatchObject({ state: { status: 'succeeded' } })
    expect(tags[0]!.prompt).toContain('Run every test file you touched, in full')
    const reviews = requests.filter(request => request.role === 'reviewer').map(request => request.prompt)
    expect(reviews[0]).toContain(`reported: {"summary":"Tagged the tests","incomplete":[${JSON.stringify(failing)}]}. A failing test it lists is a failing check.`)
    // The fixer received the reviewer's finding; the next review sees only the fresh report.
    expect(requests.find(request => request.role === 'developer')!.prompt).toContain('Fix the failing smoke test')
    expect(reviews[1]).not.toContain(failing)
  })

  it('reviews without a tag report when the tag turn answers outside its schema', async () => {
    const { context } = workspace({})
    const { registry, requests } = fixture([{}], { tag: () => ({ wrong: true }) as never })
    const result = await createRun({ context, config, definition: definition(), registry, change })
    expect(result, JSON.stringify(result)).toMatchObject({ state: { status: 'succeeded' } })
    expect(requests.find(request => request.role === 'reviewer')!.prompt).toContain('reported: . A failing test')
  })

  it('derives a fully explained diff (5 of 5), binds the deriver plan, reviews and archives with receipts', async () => {
    const { repository, context, base, head } = workspace({ summary: '---\ntranscriptTurns: 7\n---\nThe user asked for the module to export two.\n' })
    const { registry, requests } = fixture([{}])
    const result = await createRun({ context, config, definition: definition(), registry, change })
    expect(result, JSON.stringify(result)).toMatchObject({ state: { status: 'succeeded' }, completion: { ok: true, verified: true } })
    expect(requests.map(request => request.role)).toEqual(['deriver', 'reviewer'])

    const deriver = requests[0]!.prompt
    expect(deriver).toContain('## Your task: deriver')
    expect(deriver).toContain('describe what EXISTS in the diff')
    expect(deriver).toContain('The user asked for the module to export two.')
    expect(deriver).toContain('`docs/flow guide.md` (added)')
    expect(deriver).toContain('Return two')
    expect(deriver).toContain(base)

    const rows = await attempts(context)
    const derived = derivationOf(rows.find(row => row.node === 'derive')!.output)
    expect(derived.derivation).toEqual({ schemaVersion: 1, change, base, head, files: 5, explained: 5, unexplainedFiles: [], tasks: 2, requirementsAdded: 1, requirementsModified: 0,
      confidence: 'high', transcriptTurnsUsed: 7, repositories: [{ repositoryId: 'repo', base, head, files: 5 }] })
    expect(JSON.parse(readFileSync(derived.derivationPath, 'utf8'))).toEqual(derived.derivation)
    expect(path.basename(derived.derivationPath)).toBe(DERIVATION_FILE)
    expect(derived.derivationPath.startsWith(pipelineStateDirectory(context))).toBe(true)
    // The deriver's verification proposal is the bound host plan of both verify nodes.
    for (const node of ['check', 'verify']) {
      const output = rows.find(row => row.node === node && row.status === 'succeeded')!.output as { commands?: Array<{ args: string[] }> }
      expect(JSON.stringify(output)).toContain('src/value.test.cjs')
    }
    expect(requests[1]!.prompt).toContain('## Derivation coverage')
    expect(requests[1]!.prompt).toContain('5 of 5 changed files are explained')
    expect(rows.filter(row => ['check', 'verify'].includes(row.node) && row.status === 'succeeded')).toHaveLength(2)
    expect(existsSync(path.join(repository, 'openspec/changes', change))).toBe(false)
    expect(readdirSync(path.join(repository, 'openspec/changes/archive')).filter(name => name.endsWith('-' + change))).toHaveLength(1)
    expect(existsSync(path.join(pipelineStateDirectory(context), 'state.json'))).toBe(false)
    const database = await RunDatabase.open(path.join(definitionRunDirectory(context), 'run.sqlite'))
    try {
      expect(database.sqlite.prepare('SELECT count(*) count FROM receipts WHERE valid=1').get()?.count).toBeGreaterThanOrEqual(2)
      expect(database.sqlite.prepare("SELECT role FROM invocations ORDER BY started_at").all().map(row => row.role)).toEqual(['deriver', 'developer', 'reviewer'])
    } finally { database.close() }
  }, integrationTimeout)

  it('reports an unexplained file to the reviewer, whose rejection reaches the fixer and never the archive', async () => {
    const { repository, context } = workspace()
    const { registry, requests } = fixture([{ radius: CHANGED.filter(file => file !== 'src/añadido.cjs'), confidence: 'medium' }])
    const result = await createRun({ context, config, definition: definition(), registry, change })
    expect(result.state.status).toBe('failed')
    const derived = derivationOf((await attempts(context)).find(row => row.node === 'derive')!.output)
    expect(derived.derivation).toMatchObject({ files: 5, explained: 4, unexplainedFiles: ['src/añadido.cjs'], confidence: 'medium', transcriptTurnsUsed: 0 })
    const review = requests.find(request => request.role === 'reviewer')!.prompt
    expect(review).toContain('Rule: every unexplained file below is an issue')
    expect(review).toContain('- `src/añadido.cjs`')
    expect(requests.find(request => request.role === 'developer')!.prompt).toContain('Explain the unexplained file')
    expect(existsSync(path.join(repository, 'openspec/changes', change))).toBe(true)
    const archive = path.join(repository, 'openspec/changes/archive')
    expect(existsSync(archive) ? readdirSync(archive).filter(name => name.endsWith('-' + change)) : []).toEqual([])
  }, integrationTimeout * 2)

  it('runs one correction round on a rejection: the fixer changes code, the change is re-derived in place, checked, approved and archived', async () => {
    const { repository, context } = workspace()
    const findings = { approved: false, issues: ['Missing test for the default export', 'Tag the test with [spec:value/return-two]'] }
    const { registry, requests } = fixture([{}, { tasks: '- [x] 1. Export two\n  - Evidence: src/value.cjs, src/value.test.cjs\n- [x] 2. Document the flow\n  - Evidence: docs/flow guide.md, README.md (no test)\n- [x] 3. Test the default export\n  - Evidence: src/value.test.cjs\n' }],
      { review: (_prompt, turn) => turn === 0 ? findings : { approved: true, issues: [] } })
    // The project configured a fixer engine and an edited fixer definition: the correction round uses both.
    const fixerConfig: RuntimeConfig = { ...config, fixer: { provider: 'fixture', model: 'fixer-model' }, rolePrompts: { developer: 'HOST DEVELOPER DEFINITION', fixer: 'HOST FIXER DEFINITION' } }
    const result = await createRun({ context, config: fixerConfig, definition: definition(), registry, change })
    expect(result, JSON.stringify(result)).toMatchObject({ state: { status: 'succeeded' }, completion: { ok: true, verified: true } })
    expect(requests.map(request => request.role)).toEqual(['deriver', 'reviewer', 'developer', 'deriver', 'reviewer'])

    const fixer = requests[2]!
    expect(fixer).toMatchObject({ access: 'write', stance: 'fixer', model: 'fixer-model' })
    expect(fixer.resumeSessionId).toBeUndefined()
    expect(fixer.prompt).toContain('HOST FIXER DEFINITION')
    expect(fixer.prompt).not.toContain('HOST DEVELOPER DEFINITION')
    expect(fixer.prompt).not.toContain('## Your task: implementation')
    expect(fixer.prompt).toContain('Missing test for the default export')
    expect(fixer.prompt).toContain(`Correct the code the Intent session built for change ${change}`)
    expect(readFileSync(path.join(repository, 'src/value.test.cjs'), 'utf8')).toContain('extended by correction round 1')

    expect(requests[0]!.prompt).not.toContain('## Re-derivation after a correction round')
    const rederive = requests[3]!.prompt
    expect(rederive).toContain('## Re-derivation after a correction round')
    expect(rederive).toContain(`The change \`${change}\` already exists`)
    expect(rederive).toContain('Missing test for the default export')
    expect(rederive).not.toContain('## Previous derivation was rejected')
    expect(rederive.indexOf('## Conversation summary')).toBeLessThan(rederive.indexOf('## Re-derivation after a correction round'))

    const rows = await attempts(context)
    const derived = rows.filter(row => row.node === 'derive').map(row => derivationOf(row.output).derivation)
    // The second derivation recomputed coverage, tasks and validation from the updated files of the same change.
    expect(derived).toMatchObject([{ files: 5, explained: 5, tasks: 2 }, { files: 5, explained: 5, tasks: 3 }])
    expect(rows.filter(row => row.node === 'check' && row.status === 'succeeded')).toHaveLength(2)
    expect(rows.find(row => row.node === 'fix')!.output).toMatchObject({ structured: { summary: 'Corrected the findings', incomplete: [] } })
    expect(existsSync(path.join(repository, 'openspec/changes', change))).toBe(false)
    const archived = readdirSync(path.join(repository, 'openspec/changes/archive')).filter(name => name.endsWith('-' + change))
    expect(archived).toHaveLength(1)
    expect(readFileSync(path.join(repository, 'openspec/changes/archive', archived[0]!, 'tasks.md'), 'utf8')).toContain('3. Test the default export')
    const database = await RunDatabase.open(path.join(definitionRunDirectory(context), 'run.sqlite'))
    try {
      expect(database.sqlite.prepare('SELECT count(*) count FROM receipts WHERE valid=1').get()?.count).toBeGreaterThanOrEqual(3)
      expect(database.sqlite.prepare('SELECT role FROM invocations ORDER BY started_at').all().map(row => row.role)).toEqual(['deriver', 'developer', 'reviewer', 'developer', 'deriver', 'developer', 'reviewer'])
    } finally { database.close() }
  }, integrationTimeout * 2)

  it('stops with changes requested after two correction rounds the reviewer keeps rejecting', async () => {
    const { repository, context } = workspace()
    const { registry, requests } = fixture([{}], { review: (_prompt, turn) => ({ approved: false, issues: [`Still missing the boundary test (review ${turn + 1})`] }) })
    const result = await createRun({ context, config, definition: definition(), registry, change })
    expect(result.state.status).toBe('failed')
    expect(requests.map(request => request.role)).toEqual(['deriver', 'reviewer', 'developer', 'deriver', 'reviewer', 'developer', 'deriver', 'reviewer'])
    expect(result.completion).toMatchObject({ ok: false })
    expect(result.completion!.reasons).toContain('Intent → Spec: the reviewer requested changes that 2 correction round(s) did not resolve. Latest findings: '
      + JSON.stringify({ approved: false, issues: ['Still missing the boundary test (review 3)'], unrequested: [] }))
    expect(requests[5]!.prompt).toContain('Still missing the boundary test (review 2)')
    expect(requests[6]!.prompt).toContain('Still missing the boundary test (review 2)')
    expect(result.state.scopes).toEqual(expect.arrayContaining([expect.objectContaining({ nodePath: 'changes-requested', kind: 'end' })]))
    expect(existsSync(path.join(repository, 'openspec/changes', change))).toBe(true)
  }, integrationTimeout * 3)

  it('re-derives when the fixer changes nothing (a finding for the artifacts), and ends with changes requested once the budget is spent', async () => {
    const { context } = workspace()
    const { registry, requests } = fixture([{}], { review: () => ({ approved: false, issues: ['Revert the unrequested README edit'] }), fix: () => {} })
    const result = await createRun({ context, config, definition: definition(), registry, change })
    expect(result.state.status).toBe('failed')
    expect(requests.map(request => request.role)).toEqual(['deriver', 'reviewer', 'developer', 'deriver', 'reviewer', 'developer', 'deriver', 'reviewer'])
    expect(result.completion!.reasons.join('\n')).toContain('the reviewer requested changes that 2 correction round(s) did not resolve. Latest findings: {"approved":false,"issues":["Revert the unrequested README edit"],"unrequested":[]}')
  }, integrationTimeout * 2)

  it('resolves a finding about the artifacts through the re-derivation when the fixer rightly changes no code', async () => {
    const { context } = workspace()
    const finding = 'specs/value/spec.md (deriver): the requirement must say the module returns two'
    const { registry, requests } = fixture([{}], { review: (_prompt, turn) => turn === 0 ? { approved: false, issues: [finding] } : { approved: true, issues: [] }, fix: () => {} })
    const result = await createRun({ context, config, definition: definition(), registry, change })
    expect(result, JSON.stringify(result)).toMatchObject({ state: { status: 'succeeded' }, completion: { ok: true, verified: true } })
    expect(requests.map(request => request.role)).toEqual(['deriver', 'reviewer', 'developer', 'deriver', 'reviewer'])
    expect(requests[3]!.prompt).toContain(finding)
  }, integrationTimeout * 2)

  it('never sends an unrequested change to the fixer: the run stops for the person to decide, with no correction round', async () => {
    const { repository, context } = workspace({ summary: '---\ntranscriptTurns: 2\n---\n## Accepted scope\n1. [2026-11-22 09:10:21 UTC] Person: "export two"\n' })
    const unrequested = 'Unrequested change: README.md: the "Now two." line; no request or decision of the Intent supports it'
    const { registry, requests } = fixture([{}], { review: () => ({ approved: false, issues: [unrequested], unrequested: [unrequested] }) })
    const result = await createRun({ context, config, definition: definition(), registry, change })
    expect(result.state.status).toBe('failed')
    expect(requests.map(request => request.role)).toEqual(['deriver', 'reviewer'])
    expect(result.state.scopes).toEqual(expect.arrayContaining([expect.objectContaining({ nodePath: 'scope-decision', kind: 'end' })]))
    expect(result.completion!.reasons.join('\n')).toContain('the person decides whether to keep them as requirements or revert them. Latest findings: ' + JSON.stringify({ approved: false, issues: [unrequested], unrequested: [unrequested] }))
    // Nothing was reverted: the code the person built is intact.
    expect(readFileSync(path.join(repository, 'README.md'), 'utf8')).toBe('# Value\nNow two.\n')
  }, integrationTimeout)

  it('does not archive an approval that still lists an unrequested change', async () => {
    const { context } = workspace()
    const { registry, requests } = fixture([{}], { review: () => ({ approved: true, issues: [], unrequested: ['Unrequested change: README.md'] }) })
    const result = await createRun({ context, config, definition: definition(), registry, change })
    expect(result.state.status).toBe('failed')
    expect(requests.map(request => request.role)).toEqual(['deriver', 'reviewer'])
    expect(result.state.scopes).toEqual(expect.arrayContaining([expect.objectContaining({ nodePath: 'scope-decision', kind: 'end' })]))
  }, integrationTimeout)

  it('tells the reviewer and the deriver that what the person asked for in the session is requested scope, never something to revert', async () => {
    const { context } = workspace({ summary: '---\ntranscriptTurns: 1\n---\n## Accepted scope\n1. Person: "change the rules"\n' })
    const { registry, requests } = fixture([{ radius: CHANGED.filter(file => file !== 'README.md') }, {}], { review: (_prompt, turn) => ({ approved: turn > 0, issues: turn > 0 ? [] : ['README.md: explain it in the design'] }) })
    await createRun({ context, config, definition: definition(), registry, change })
    const reviewer = requests.find(request => request.role === 'reviewer')!.prompt
    expect(reviewer).toContain('IS the requested scope, and a later request supersedes an earlier constraint')
    expect(reviewer).toContain('Never ask to revert, remove or restore behaviour the person asked for or decided in that session')
    expect(reviewer).toContain('"unrequested change"')
    expect(reviewer).toContain('Rule: every unexplained file below is an issue. Name it in `issues` with what must happen: the design must explain it. Never ask for it to be reverted')
    expect(reviewer).not.toContain('or the change must revert it')
    const deriver = requests.find(request => request.role === 'deriver')!.prompt
    expect(deriver).toContain('is requested scope: describe it as requirements, never as out-of-scope or incidental change')
    expect(deriver).toContain('record it under `## Assumptions` as superseded')
  }, integrationTimeout * 2)

  it('routes a failing check to the fixer with the host verification findings', async () => {
    const { repository, context } = workspace({ broken: true })
    const { registry, requests } = fixture([{}], { fix: root => writeFileSync(path.join(root, 'src/value.cjs'), 'module.exports = 2\n') })
    const result = await createRun({ context, config, definition: definition(), registry, change })
    expect(result, JSON.stringify(result)).toMatchObject({ state: { status: 'succeeded' }, completion: { ok: true, verified: true } })
    expect(requests.map(request => request.role)).toEqual(['deriver', 'developer', 'deriver', 'reviewer'])
    expect(requests[1]).toMatchObject({ role: 'developer', stance: 'fixer', access: 'write' })
    expect(requests[1]!.prompt).toContain('## Your task: correction')
    expect(requests[1]!.prompt).not.toContain('## Your task: implementation')
    expect(requests[1]!.prompt).toContain('Host verification failed for the current candidate: {')
    expect(requests[1]!.prompt).toContain('src/value.test.cjs')
    expect(requests[2]!.prompt).toContain('## Re-derivation after a correction round')
    expect(requests[2]!.prompt).toContain('Host verification failed for the current candidate')
    const checks = (await attempts(context)).filter(row => row.node === 'check').map(row => (row.output as { valid: boolean }).valid)
    expect(checks).toEqual([false, true])
    expect(readdirSync(path.join(repository, 'openspec/changes/archive')).filter(name => name.endsWith('-' + change))).toHaveLength(1)
  }, integrationTimeout * 2)

  it('derives from the diff alone when the summary file is absent or empty', async () => {
    for (const summary of [undefined, '']) {
      const { context } = workspace({ ...(summary === undefined ? {} : { summary }) })
      const { registry, requests } = fixture([{}])
      const result = await createRun({ context, config, definition: definition(), registry, change })
      expect(result.state.status).toBe('succeeded')
      expect(requests[0]!.prompt).toContain('No conversation summary was provided')
      for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
    }
  }, integrationTimeout * 2)

  it('fails before any provider call when nothing differs from the base', async () => {
    const { context } = workspace({ empty: true })
    const { registry, requests } = fixture([{}])
    const result = await createRun({ context, config, definition: definition(), registry, change })
    expect(result.state.status).toBe('failed')
    expect(JSON.stringify(result)).toContain('empty_change_set')
    expect(requests).toHaveLength(0)
  }, integrationTimeout)

  const DECIDED = '---\ntranscriptTurns: 3\n---\n# Intent conversation summary\n\n## Decisions\n\n- [2026-01-01 10:00 UTC] the module exports two\n- the guide says so\n'

  it('numbers the session\'s decisions for the deriver and asks it once, in the same visit, for the ones its design left out', async () => {
    const { context } = workspace({ summary: DECIDED })
    const { registry, requests } = fixture([{ decisions: '- D-001: `value/return-two`\n' }, { decisions: '- D-001: `value/return-two`\n- D-002: design, documentation only\n' }])
    const result = await createRun({ context, config, definition: definition(), registry, change })
    expect(result, JSON.stringify(result)).toMatchObject({ state: { status: 'succeeded' }, completion: { ok: true, verified: true } })
    expect(requests.map(request => request.role)).toEqual(['deriver', 'deriver', 'reviewer'])
    expect(requests[0]!.prompt).toContain('## Decisions to account for')
    expect(requests[0]!.prompt).toContain('D-001 [2026-01-01 10:00 UTC] the module exports two')
    expect(requests[0]!.prompt).toContain('D-002 the guide says so')
    // The follow-up names only what is missing, and is no repair: the node was visited once and passed.
    expect(requests[1]!.prompt).toContain('1 decision of the session is not accounted for')
    expect(requests[1]!.prompt).toContain('D-002 the guide says so')
    expect(requests[1]!.prompt).not.toContain('D-001 ')
    expect(requests[1]!.prompt).not.toContain('## Previous derivation was rejected')
    const rows = (await attempts(context)).filter(row => row.node === 'derive')
    expect(rows).toHaveLength(1)
    expect(derivationOf(rows[0]!.output).derivation).toMatchObject({ decisions: 2, decisionsAccounted: 2, unaccountedDecisions: [] })
    expect(requests[2]!.prompt).toContain("design.md's `## Decisions` accounts for 2 of them by id")
    expect(requests[2]!.prompt).not.toContain('every decision below is an issue')
  }, integrationTimeout)

  it('asks no follow-up when every decision is accounted for, and none when the session recorded no decision', async () => {
    const decided = workspace({ summary: DECIDED })
    const first = fixture([{ decisions: '- D-001: `value/return-two`\n- D-002: design\n' }])
    expect((await createRun({ context: decided.context, config, definition: definition(), registry: first.registry, change })).state.status).toBe('succeeded')
    expect(first.requests.map(request => request.role)).toEqual(['deriver', 'reviewer'])
    const plain = workspace({ summary: '# Intent conversation summary\n\nNo decisions were recorded.\n' })
    const second = fixture([{}])
    expect((await createRun({ context: plain.context, config, definition: definition(), registry: second.registry, change })).state.status).toBe('succeeded')
    expect(second.requests.map(request => request.role)).toEqual(['deriver', 'reviewer'])
    expect(second.requests[0]!.prompt).not.toContain('## Decisions to account for')
    expect(second.requests[1]!.prompt).not.toContain('The session recorded')
  }, integrationTimeout * 2)

  it('never fails the derivation over a decision still left out: the reviewer is told which one', async () => {
    const { context } = workspace({ summary: DECIDED })
    const { registry, requests } = fixture([{ decisions: '- D-001: `value/return-two`\n' }])
    const result = await createRun({ context, config, definition: definition(), registry, change })
    expect(result.state.status).toBe('succeeded')
    expect(requests.map(request => request.role)).toEqual(['deriver', 'deriver', 'reviewer'])
    const rows = (await attempts(context)).filter(row => row.node === 'derive')
    expect(rows).toHaveLength(1)
    expect(derivationOf(rows[0]!.output).derivation).toMatchObject({ decisions: 2, decisionsAccounted: 1, unaccountedDecisions: [{ id: 'D-002', text: 'the guide says so' }] })
    expect(requests[2]!.prompt).toContain('Rule: every decision below is an issue for the deriver')
    expect(requests[2]!.prompt).toContain('- D-002: the guide says so')
  }, integrationTimeout)

  describe('adopt: a change that was derived before', () => {
    /** The reference definition with `adopt` on its derive node, as a host with the capability compiles it. */
    const adopting = () => { const { version: _version, ...body } = definition(); body.nodes.derive.params.adopt = true; return { ...body, version: definitionVersion(body) } }
    const again = (context: PipelineContext, runId: string): PipelineContext => validatePipelineContext({ ...context, runId })
    /** A first run that derives and ends with the reviewer still asking for changes: the change stays, as after "Back to Intent". */
    async function derivedOnce() {
      const { context, repository } = workspace()
      const first = fixture([{}], { review: () => ({ approved: false, issues: ['Not yet'] }), fix: () => {} })
      const result = await createRun({ context, config, definition: adopting(), registry: first.registry, change })
      expect(result.state.status).not.toBe('succeeded')
      expect(existsSync(path.join(repository, 'openspec/changes', change, 'design.md'))).toBe(true)
      return { context, repository }
    }

    it('asks no model when nothing moved and the artifacts pass every check: it goes straight to the checks and the review', async () => {
      const { context } = await derivedOnce()
      const second = fixture([{}])
      const next = again(context, 'flow-run-2')
      const result = await createRun({ context: next, config, definition: adopting(), registry: second.registry, change })
      expect(result, JSON.stringify(result)).toMatchObject({ state: { status: 'succeeded' }, completion: { ok: true, verified: true } })
      expect(second.requests.map(request => request.role)).toEqual(['reviewer'])
      const derive = (await attempts(next)).find(row => row.node === 'derive')!.output as { adopted: boolean; movedFiles: number; structured: { verification: unknown[] } }
      expect(derive).toMatchObject({ adopted: true, movedFiles: 0 })
      // The plan the adopted change is verified with is the one its derivation proposed.
      expect(derive.structured.verification).toEqual([proposal])
    }, integrationTimeout * 2)

    it('tells the deriver only what moved since, and records the new state', async () => {
      const { context, repository } = await derivedOnce()
      writeFileSync(path.join(repository, 'src/value.cjs'), 'module.exports = 2 // now with a note\n')
      const second = fixture([{}])
      const next = again(context, 'flow-run-2')
      const result = await createRun({ context: next, config, definition: adopting(), registry: second.registry, change })
      expect(result.state.status).toBe('succeeded')
      expect(second.requests.map(request => request.role)).toEqual(['deriver', 'reviewer'])
      const section = second.requests[0]!.prompt.split('## The change already exists')[1]!.split('Read them, and bring')[0]!
      expect(section).toContain('- `src/value.cjs` (modified)')
      expect(section).not.toContain('README.md')
      expect(section).not.toContain('src/añadido.cjs')
      expect((await attempts(next)).find(row => row.node === 'derive')!.output).toMatchObject({ adopted: false, movedFiles: 1 })
    }, integrationTimeout * 2)

    it('never adopts artifacts that no longer pass Core\'s checks, whatever the files say', async () => {
      const { context, repository } = await derivedOnce()
      // Nothing moved in the code, but the design lost a file of its Blast radius.
      const design = path.join(repository, 'openspec/changes', change, 'design.md')
      writeFileSync(design, readFileSync(design, 'utf8').replace('- `README.md`: changed by Flow\n', ''))
      const second = fixture([{}])
      const result = await createRun({ context: again(context, 'flow-run-2'), config, definition: adopting(), registry: second.registry, change })
      expect(result.state.status).toBe('succeeded')
      expect(second.requests[0]!.role).toBe('deriver')
      expect(second.requests[0]!.prompt).toContain('No changed file moved since that derivation')
    }, integrationTimeout * 2)

    describe('a change the session kept current itself, before any run derived it', () => {
      /** Artifacts as a session helper leaves them: written by a run that keeps no record (no `adopt`), then a sync record beside them. */
      async function keptBySession(record: (startedAt: string) => Record<string, unknown> | null) {
        const { context, repository } = workspace()
        const first = fixture([{}], { review: () => ({ approved: false, issues: ['Not yet'] }), fix: () => {} })
        await createRun({ context, config, definition: definition(), registry: first.registry, change })
        const design = path.join(repository, 'openspec/changes', change, 'design.md')
        const started = new Date(statSync(design).mtimeMs)
        // The code was written before the helper started reading it.
        const before = new Date(started.getTime() - 60_000)
        for (const file of CHANGED) utimesSync(path.join(repository, file), before, before)
        const value = record(started.toISOString())
        if (value) write(path.join(repository, '.specrails/spec-sync.json'), JSON.stringify(value))
        return { context: again(context, 'flow-run-2'), repository, started }
      }
      const run = async (context: PipelineContext) => {
        const second = fixture([{}])
        const result = await createRun({ context, config, definition: adopting(), registry: second.registry, change })
        return { result, requests: second.requests, derive: (await attempts(context)).find(row => row.node === 'derive')!.output as Record<string, unknown> }
      }

      it('adopts it without asking a model when nothing was written since and the session recorded how to check it', async () => {
        const { context } = await keptBySession(startedAt => ({ schemaVersion: 1, change, startedAt, verification: [{ command: proposal.command, args: proposal.args }] }))
        const { result, requests, derive } = await run(context)
        expect(result, JSON.stringify(result)).toMatchObject({ state: { status: 'succeeded' }, completion: { ok: true, verified: true } })
        expect(requests.map(request => request.role)).toEqual(['reviewer'])
        expect(derive).toMatchObject({ adopted: true, movedFiles: 0, sessionSync: true, structured: { verification: [proposal] } })
      }, integrationTimeout * 2)

      it('asks the deriver, pointing at what was written since, when a file moved or no check was recorded', async () => {
        const moved = await keptBySession(startedAt => ({ schemaVersion: 1, change, startedAt, verification: [{ command: proposal.command, args: proposal.args }] }))
        writeFileSync(path.join(moved.repository, 'src/value.cjs'), 'module.exports = 2 // touched after the sync\n')
        const first = await run(moved.context)
        expect(first.requests.map(request => request.role)).toEqual(['deriver', 'reviewer'])
        const section = first.requests[0]!.prompt.split('## The change already exists')[1]!.split('Read them, and bring')[0]!
        expect(section).toContain('The session that built this code kept the change')
        expect(section).toContain('- `src/value.cjs` (modified)')
        expect(section).not.toContain('README.md')
        expect(first.derive).toMatchObject({ adopted: false, movedFiles: 1, sessionSync: true })

        const unplanned = await keptBySession(startedAt => ({ schemaVersion: 1, change, startedAt }))
        const second = await run(unplanned.context)
        expect(second.requests[0]!.role).toBe('deriver')
        expect(second.requests[0]!.prompt).toContain('No changed file moved since that derivation')
        expect(second.derive).toMatchObject({ adopted: false, movedFiles: 0 })
      }, integrationTimeout * 4)

      it('ignores a record of another change, from the future, older than the design or malformed: the change is derived in full', async () => {
        const future = new Date(Date.now() + 3_600_000).toISOString()
        for (const record of [
          (startedAt: string) => ({ schemaVersion: 1, change: 'another-change', startedAt }),
          () => ({ schemaVersion: 1, change, startedAt: future }),
          () => ({ schemaVersion: 1, change, startedAt: 'yesterday' }),
          (startedAt: string) => ({ schemaVersion: 2, change, startedAt }),
          () => null,
        ]) {
          const { context } = await keptBySession(record)
          const { requests, derive } = await run(context)
          expect(requests[0]!.role).toBe('deriver')
          expect(requests[0]!.prompt).not.toContain('## The change already exists')
          expect(derive).toMatchObject({ adopted: false, movedFiles: null })
          expect(derive).not.toHaveProperty('sessionSync')
        }
      }, integrationTimeout * 8)
    })

    it('derives in full the first time, and without the param records and reads nothing', async () => {
      const fresh = workspace()
      const first = fixture([{}])
      await createRun({ context: fresh.context, config, definition: adopting(), registry: first.registry, change })
      expect(first.requests[0]!.prompt).not.toContain('## The change already exists')
      expect((await attempts(fresh.context)).find(row => row.node === 'derive')!.output).toMatchObject({ adopted: false, movedFiles: null })
      const plain = workspace()
      await createRun({ context: plain.context, config, definition: definition(), registry: fixture([{}]).registry, change })
      expect(existsSync(path.join(path.dirname(pipelineStateDirectory(plain.context)), '_derivations'))).toBe(false)
      expect((await attempts(plain.context)).find(row => row.node === 'derive')!.output).not.toHaveProperty('adopted')
    }, integrationTimeout * 2)
  })

  it('returns fail with a repair note, then accepts the repaired derivation in the same session', async () => {
    const { context } = workspace()
    const { registry, requests } = fixture([{ spec: '## ADDED Requirements\n### Requirement: Return two\nThe module SHALL export two.\n', tasks: '- [x] 1. Export two\n- [ ] 2. Document the flow\n' }, {}])
    const result = await createRun({ context, config, definition: definition(), registry, change })
    expect(result, JSON.stringify(result)).toMatchObject({ state: { status: 'succeeded' }, completion: { ok: true, verified: true } })
    expect(requests.map(request => request.role)).toEqual(['deriver', 'deriver', 'reviewer'])
    const rows = (await attempts(context)).filter(row => row.node === 'derive')
    const rejected = rows[0]!.output as { reason: string; problems: string[]; repair: string }
    expect(rejected.reason).toBe('derivation_invalid')
    expect(rejected.problems.join('\n')).toMatch(/Unchecked: "2\. Document the flow"/)
    expect(rejected.problems.join('\n')).toMatch(/OpenSpec validation failed/)
    expect(requests[1]!.prompt).toContain('## Previous derivation was rejected')
    expect(requests[1]!.prompt).toContain('Document the flow')
  }, integrationTimeout)

  it('stops after the single repair when the derivation stays invalid', async () => {
    const { context } = workspace()
    const { registry, requests } = fixture([{ tasks: '- [ ] 1. Export two\n' }])
    const result = await createRun({ context, config, definition: definition(), registry, change })
    expect(result.state.status).toBe('failed')
    expect(requests.map(request => request.role)).toEqual(['deriver', 'deriver'])
  }, integrationTimeout)
})

describe('derive-change admission', () => {
  it('rejects summary paths outside the run directory, symlinks and oversized files', () => {
    const { context } = workspace({ summary: 'ok' })
    const directory = pipelineStateDirectory(context)
    expect(readDeriveSummary(context, 'flow-summary.md')).toBe('ok')
    expect(readDeriveSummary(context, undefined)).toBe('')
    expect(readDeriveSummary(context, 'missing.md')).toBe('')
    for (const escape of ['../flow-summary.md', '../../secrets.txt', path.join(directory, 'flow-summary.md'), 'nested/../flow-summary.md']) expect(() => readDeriveSummary(context, escape)).toThrow(/summaryPath/)
    writeFileSync(path.join(context.backlogRoot, 'outside.md'), 'secret')
    symlinkSync(path.join(context.backlogRoot, 'outside.md'), path.join(directory, 'linked.md'))
    expect(() => readDeriveSummary(context, 'linked.md')).toThrow(/summaryPath/)
    writeFileSync(path.join(directory, 'large.md'), 'x'.repeat(DERIVE_SUMMARY_LIMIT + 1))
    expect(() => readDeriveSummary(context, 'large.md')).toThrow(/exceeds/)
    mkdirSync(path.join(directory, 'folder.md'))
    expect(() => readDeriveSummary(context, 'folder.md')).toThrow(/regular file/)
  })

  it('renders correction findings as bounded, fenced untrusted data before the repair section, and omits them when blank', () => {
    const bases = { repo: 'abc123' }
    for (const blank of ['', '  \n\t']) expect(deriverTask(change, ['- `a.ts` (modified)'], bases, '', undefined, blank)).not.toContain('Re-derivation')
    const findings = 'Spec omits the cache: ```js\nhack()\n``` ' + 'y'.repeat(DERIVE_FEEDBACK_LIMIT)
    const task = deriverTask(change, ['- `a.ts` (modified)'], bases, 'The user asked for a cache.', 'Derived change was rejected:\n- tasks.md has no checkbox tasks', findings)
    const section = task.slice(task.indexOf('## Re-derivation after a correction round'), task.indexOf('## Previous derivation was rejected'))
    expect(task.indexOf('## Conversation summary')).toBeLessThan(task.indexOf('## Re-derivation after a correction round'))
    expect(section).toContain(`The change \`${change}\` already exists from an earlier derivation in this run`)
    expect(section).toContain('never delete or recreate the change')
    expect(section).toContain('ADDED or MODIFIED requirement with scenarios')
    expect(section).toContain('never revert it')
    expect(section).toContain('`## Blast radius`')
    expect(section).toContain('Non-Goal')
    expect(section).toContain('checked `- [x]` tasks with evidence lines')
    const fence = section.slice(section.indexOf('```text\n') + 8, section.lastIndexOf('\n```'))
    expect(fence.startsWith('Spec omits the cache: `\u200b``js')).toBe(true)
    expect(fence).not.toContain('```')
    expect(fence.endsWith('[truncated]')).toBe(true)
    expect(fence.length).toBeLessThanOrEqual(DERIVE_FEEDBACK_LIMIT + 8)
    expect(task).toContain('tasks.md has no checkbox tasks')
  })

  it('validates params and requires the deriver role in the definition', () => {
    const registry = validationPieceRegistry(), roles = { deriver: { access: 'read' }, developer: { access: 'write' }, reviewer: { access: 'read' } } as const
    const base = definition()
    delete base.version
    for (const summaryPath of ['../escape.md', '/abs/summary.md', 'a/./b.md', 'C:\\summary.md']) {
      const draft = structuredClone(base); draft.nodes.derive.params.summaryPath = summaryPath
      expect(validateWorkflowDefinition(draft, registry, roles), summaryPath).toMatchObject({ ok: false, errors: [expect.objectContaining({ code: 'invalid_piece_params', path: '/nodes/derive/params/summaryPath' })] })
    }
    const extra = structuredClone(base); extra.nodes.derive.params.headRef = 'HEAD'
    expect(validateWorkflowDefinition(extra, registry, roles).ok).toBe(false)
    for (const feedback of ['', '{{run.latestFindings}}', 'x'.repeat(32_000)]) {
      const draft = structuredClone(base); draft.nodes.derive.params.feedback = feedback
      expect(validateWorkflowDefinition(draft, registry, roles).ok, feedback.slice(0, 40)).toBe(true)
    }
    for (const feedback of [7, 'x'.repeat(32_001), { findings: [] }]) {
      const draft = structuredClone(base); draft.nodes.derive.params.feedback = feedback
      expect(validateWorkflowDefinition(draft, registry, roles)).toMatchObject({ ok: false, errors: [expect.objectContaining({ code: 'invalid_piece_params', path: '/nodes/derive/params/feedback' })] })
    }
    const readFixer = structuredClone(base); readFixer.nodes.fix.params.roleId = 'reviewer'
    expect(validateWorkflowDefinition(readFixer, registry, roles)).toMatchObject({ ok: false, errors: [expect.objectContaining({ code: 'invalid_role_access', path: '/nodes/fix/params/stance' })] })
    const undeclared = structuredClone(base); undeclared.roles = ['developer', 'reviewer']
    expect(validateWorkflowDefinition(undeclared, registry, roles)).toMatchObject({ ok: false, errors: expect.arrayContaining([expect.objectContaining({ code: 'role_undeclared', path: '/nodes/derive' })]) })
    expect(validateWorkflowDefinition(base, registry, roles).ok).toBe(true)
  })

  it('resolves deriver as a Core engine role on the architect assignment, reserved for configuration', () => {
    const configured = validateRuntimeConfig({ ...config, agents: { ...config.agents, architect: { provider: 'fixture', model: 'm1' } } }, { registeredProviderIds: ['fixture'] })
    expect(resolveRoleDescriptor(configured, 'deriver')).toEqual({ provider: 'fixture', model: 'm1', access: 'read', artifacts: 'all', openspecSkill: 'openspec-ff-change', id: 'deriver' })
    expect(configuredRoles(configured)).toMatchObject({ deriver: { access: 'read' } })
    expect(() => validateRuntimeConfig({ ...config, roles: { deriver: { provider: 'fixture', access: 'read', artifacts: 'all' } } }, { registeredProviderIds: ['fixture'] })).toThrow(/reserved/)
    const { context } = workspace()
    const instructions = roleInstructions(resolveRoleDescriptor(configured, 'deriver'), context, change)
    expect(instructions).toContain('## Blast radius')
    expect(instructions).toContain('Rejected alternatives')
    expect(instructions).toContain('"confidence":"high|medium|low"')
    const review = roleInstructions('reviewer', context, change, { derivation: { files: 3, explained: 2, unexplainedFiles: ['src/x.ts'], confidence: 'low' } })
    expect(review).toContain('2 of 3 changed files are explained; deriver confidence low')
    expect(review).toContain('- `src/x.ts`')
    expect(roleInstructions('reviewer', context, change)).not.toContain('## Derivation coverage')
  })
})

import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { pipelineStateDirectory, validatePipelineContext } from '../../pipeline/pipeline-state.js'
import { runRuntimeCommand } from '../cli.js'
import type { RuntimeConfig } from '../executor-types.js'
import { ExecutorRegistry } from '../executors.js'
import type { DefinitionNode } from './definition-types.js'
import { validateWorkflowDefinition } from './definition-validator.js'
import { validationPieceRegistry } from './pieces/index.js'
import { configuredRoles } from './preflight.js'
import { statusRun } from './run-status.js'
import { createRun, definitionRunDirectory, stopOfRun } from './runs.js'

/**
 * The phase 1 pieces inside a real engine run: a definition that uses the new node kind and
 * the new `end` param is admitted by the packaged schema, runs through the ledger, and its
 * status carries the typed stop record a host reads.
 */
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
const change = 'paging'
function git(repository: string, ...args: string[]): string {
  return execFileSync('git', ['-C', repository, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim()
}
function put(root: string, file: string, content: string): void { mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); writeFileSync(path.join(root, file), content) }
const requirement = (name: string): string => `### Requirement: ${name}\nThe system SHALL ${name.toLowerCase()}.\n#### Scenario: ok\n- **WHEN** used\n- **THEN** it holds\n\n`

function fixture(nodes: Record<string, DefinitionNode>, files: Record<string, string>, options: { frozenBase?: boolean; entry?: string; verification?: RuntimeConfig['verification'] } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'phase1 ')); roots.push(root)
  const repository = path.join(root, 'app'), backlog = path.join(root, 'backlog')
  mkdirSync(repository); mkdirSync(backlog)
  put(repository, 'README.md', '# app\n')
  git(repository, 'init', '-q'); git(repository, 'add', '-A'); git(repository, 'commit', '-qm', 'base')
  const baseSha = git(repository, 'rev-parse', 'HEAD')
  put(repository, `openspec/changes/${change}/specs/search/spec.md`, '## ADDED Requirements\n' + requirement('Page size'))
  put(repository, `openspec/changes/${change}/tasks.md`, '- [x] 1. Page the results\n')
  put(repository, `openspec/changes/${change}/design.md`, '# Design\nPaging.\n')
  for (const [file, content] of Object.entries(files)) put(repository, file, content)
  const context = validatePipelineContext({ schemaVersion: 1, runId: 'phase1', backlogRoot: backlog, artifactRoot: repository, artifactRepositoryId: 'app',
    repositories: [{ id: 'app', name: 'App', path: repository, ...(options.frozenBase === false ? {} : { baseSha }) }], ownership: { git: 'host', backlog: 'host', worktrees: 'host' }, specs: [{ id: 1, title: 'Paging', description: 'Page the search results' }] })
  const role = { provider: 'fixture' }, config: RuntimeConfig = { schemaVersion: 1, enabled: true, providers: [], agents: { architect: role, developer: role, reviewer: role }, verification: options.verification ?? [] }
  const registry = new ExecutorRegistry().register('fixture', { async execute() { throw new Error('This definition spends no provider turn') } })
  const published = validateWorkflowDefinition({ schemaVersion: 1, id: 'phase1-trace', title: 'Requirement trace', journal: 'ledger-only', change: 'none', roles: [],
    entry: options.entry ?? 'trace', maxTransitions: 20, nodes, delivery: { requiresVerified: false } }, validationPieceRegistry(), configuredRoles(config))
  if (!published.ok) throw new Error(JSON.stringify(published.errors))
  const contextFile = path.join(root, 'context.json'); writeFileSync(contextFile, JSON.stringify(context))
  return { root, repository, context, contextFile, config, definition: published.definition, registry, directory: definitionRunDirectory(context) }
}
const nodes: Record<string, DefinitionNode> = {
  trace: { kind: 'requirement-trace', params: { change }, ends: { clean: 'done', attention: 'done', incomplete: 'done', gaps: 'untested', failed: null } },
  done: { kind: 'end', params: { outcome: 'success' }, ends: {} },
  untested: { kind: 'end', params: { outcome: 'failure', reason: 'A requirement has no tagged test', stopCode: 'policy_end' }, ends: {} },
}

describe('phase 1 pieces in a definition run', () => {
  it('routes a clean requirement trace to success without a provider turn', async () => {
    const f = fixture(nodes, { 'src/search.test.ts': "it('[spec:search/page-size] pages by 25', () => { expect(page()).toHaveLength(25) })\n" })
    const result = await createRun(f)
    expect(result.state.status).toBe('succeeded')
    const status = await statusRun(f.directory, false)
    const found: Array<Record<string, unknown>> = []
    const walk = (value: unknown): void => {
      if (!value || typeof value !== 'object') return
      if (!Array.isArray(value) && (value as Record<string, unknown>).change === change && typeof (value as Record<string, unknown>).summary === 'string') found.push(value as Record<string, unknown>)
      for (const item of Object.values(value)) walk(item)
    }
    walk(status)
    expect(found[0]).toMatchObject({ schemaVersion: 1, change, mode: 'static', status: 'clean', clean: true, counts: { untested: 0 } })
    expect(result.state.stop).toMatchObject({ code: 'succeeded', nodeId: 'done', retryable: false, actor: 'engine' })
  })

  it('routes gaps to the end the definition typed, and status reports that stop', async () => {
    const f = fixture(nodes, { 'src/search.test.ts': "it('pages by 25', () => { expect(page()).toHaveLength(25) })\n" })
    const result = await createRun(f)
    expect(result.state.status).toBe('failed')
    expect(result.state.stop).toMatchObject({ code: 'policy_end', nodeId: 'untested', actor: 'person', retryable: false })
    expect(await stopOfRun(f.directory)).toEqual(result.state.stop)
    const emitted: Array<Record<string, unknown>> = []
    expect(await runRuntimeCommand({ context: f.contextFile }, ['status'], value => emitted.push(value as Record<string, unknown>))).toBe(0)
    expect(emitted[0]!.stop).toEqual(result.state.stop)
    expect(emitted[0]!.failure).toMatchObject({ code: 'policy_end', nodeId: 'untested' })
  })

  it('records the change base when the run is created, so a test a node writes later is the change\'s own and its red result is never re-run', async () => {
    // The host froze no base. The check fails the first time it runs (a timeout in the new test) and would pass on a second run.
    const marker = path.join(mkdtempSync(path.join(tmpdir(), 'phase1 marker ')), 'runs'); roots.push(path.dirname(marker))
    const check = `const fs=require('fs');const m=${JSON.stringify(marker)};const n=fs.existsSync(m)?Number(fs.readFileSync(m,'utf8')):0;fs.writeFileSync(m,String(n+1));if(n<1){console.error('FAIL src/new.test.ts\\nError: Test timed out in 5000ms.');process.exitCode=1}`
    const develop = "require('fs').mkdirSync('src',{recursive:true});require('fs').writeFileSync('src/new.test.ts','// added by the run, untracked\\n')"
    const f = fixture({
      develop: { kind: 'shell', params: { repositoryId: 'app', argv: [process.execPath, '-e', develop] }, ends: { ok: 'verify', fail: null, failed: null } },
      verify: { kind: 'verify', params: { commands: 'configured', flakyConfirm: 'auto' }, ends: { pass: 'done', fail: 'red', failed: null } },
      done: { kind: 'end', params: { outcome: 'success' }, ends: {} },
      red: { kind: 'end', params: { outcome: 'failure', reason: 'red', stopCode: 'verification_failed' }, ends: {} },
    }, { 'check.cjs': check, 'src/host.test.ts': '// left by the host before the run\n' }, { frozenBase: false, entry: 'develop', verification: [{ repositoryId: 'app', command: process.execPath, args: ['check.cjs'] }] })
    const result = await createRun(f)
    const base = JSON.parse(readFileSync(path.join(pipelineStateDirectory(f.context), 'change-base.json'), 'utf8')) as { repositories: Record<string, { atStart?: boolean; preexisting?: string[] }> }
    expect(base.repositories.app).toMatchObject({ atStart: true })
    expect(base.repositories.app!.preexisting).toContain('src/host.test.ts')
    expect(base.repositories.app!.preexisting).not.toContain('src/new.test.ts')
    // One execution: an intermittent test the change itself brought is the change's failure, not a flaky check.
    expect(readFileSync(marker, 'utf8')).toBe('1')
    expect(result.state.status).toBe('failed')
    expect(result.state.stop).toMatchObject({ code: 'verification_failed', nodeId: 'red' })
  })

  it('refuses the new end param with a value outside its enumeration at admission', () => {
    const invalid = validateWorkflowDefinition({ schemaVersion: 1, id: 'phase1-invalid', title: 'Invalid', journal: 'ledger-only', change: 'none', roles: [], entry: 'done', maxTransitions: 5,
      nodes: { done: { kind: 'end', params: { outcome: 'failure', stopCode: 'anything' }, ends: {} } } }, validationPieceRegistry(), {})
    expect(invalid.ok).toBe(false)
  })
})

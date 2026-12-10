import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { validatePipelineContext } from '../../pipeline/pipeline-state.js'
import { AgentExecutionError, type AgentRequest, type AgentResult, type RuntimeConfig } from '../executor-types.js'
import { ExecutorRegistry } from '../executors.js'
import { outageRetriesSpentNote } from '../failure-classification.js'
import { AgentLimitError } from '../limit-stop.js'
import { OpenSpecTools, resolveOpenSpecCli, runOpenSpec } from '../openspec.js'
import { RunDatabase } from './checkpoint/database.js'
import { EngineError, type JsonObject } from './contracts.js'
import type { DefinitionNode, WorkflowDefinitionDraft } from './definition-types.js'
import { validateWorkflowDefinition } from './definition-validator.js'
import { validationPieceRegistry } from './pieces/index.js'
import { forkRun } from './fork.js'
import { configuredRoles } from './preflight.js'
import { cancelRun, createRun, definitionRunDirectory, pauseRun, resumeRun, signalRun } from './runs.js'
import { artifactDigest, continuationNote, WRITE_CONTINUE_CODES, writeContinueAllowed } from './write-turn.js'

/* Write-turn recovery through the real engine and ledger; the provider is scripted. */
const integrationTimeout = process.platform === 'win32' ? 180_000 : 60_000
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

const usage = { inputTokens: 3, outputTokens: 2, costUsd: 0.01 }
const NOTE = '## This turn was interrupted: continue it'
const change = 'recover-change'
const done: DefinitionNode = { kind: 'end', params: { outcome: 'success' }, ends: {} }
const CONTINUE = { writes: 'continue' as const, backoffMs: 0 }
const writer = (retry?: DefinitionNode['retry'], params: JsonObject = {}, next = 'done'): DefinitionNode =>
  ({ kind: 'role-turn', params: { roleId: 'writer', prompt: 'Change the project', ...params }, ends: { next, failed: null, ...(params.structuredOutput ? { invalid: null } : {}) }, ...(retry ? { retry } : {}) })
interface Attempt { attempt: number; status: string; error_code: string | null }

function fixture(nodes: Record<string, DefinitionNode>, execute: (request: AgentRequest, call: number, repository: string) => Promise<AgentResult | void> | AgentResult | void,
  options: { extra?: Partial<WorkflowDefinitionDraft>; change?: string } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'write recovery ')); roots.push(root)
  const repository = path.join(root, 'repository'), backlog = path.join(root, 'backlog')
  mkdirSync(repository); mkdirSync(backlog); execFileSync('git', ['init', '-q', repository])
  writeFileSync(path.join(repository, 'source.txt'), 'original')
  const context = validatePipelineContext({ schemaVersion: 1, runId: 'recovery', backlogRoot: backlog, artifactRoot: repository, artifactRepositoryId: 'repo',
    repositories: [{ id: 'repo', name: 'Repo', path: repository }], ownership: { git: 'host', backlog: 'host', worktrees: 'host' }, specs: [{ id: 'goal', title: 'Change', description: 'Change it' }] })
  const role = { provider: 'fixture' }
  const config: RuntimeConfig = { schemaVersion: 1, enabled: true, providers: [], agents: { architect: role, developer: role, reviewer: role },
    roles: { writer: { ...role, access: 'write', artifacts: 'none' }, reader: { ...role, access: 'read', artifacts: 'none' } },
    verification: [{ repositoryId: 'repo', command: process.execPath, args: ['-e', 'process.exit(0)'] }] }
  const requests: AgentRequest[] = [], events: JsonObject[] = []
  const registry = new ExecutorRegistry().register('fixture', { async execute(request) { requests.push(request); return await execute(request, requests.length, repository) ?? { text: 'Done', usage } } })
  const published = validateWorkflowDefinition({ schemaVersion: 1, id: 'write-recovery', title: 'Write recovery', journal: 'ledger-only', change: options.change ? 'existing' : 'none',
    roles: ['writer', 'reader', 'developer'].filter(id => Object.values(nodes).some(node => node.params.roleId === id)), entry: Object.keys(nodes)[0]!, maxTransitions: 30,
    delivery: { requiresVerified: false }, nodes, ...options.extra }, validationPieceRegistry(), configuredRoles(config))
  if (!published.ok) throw new Error(JSON.stringify(published.errors))
  const directory = definitionRunDirectory(context)
  const ledger = async <T>(read: (database: RunDatabase) => T): Promise<T> => {
    const database = await RunDatabase.open(path.join(directory, 'run.sqlite'))
    try { return read(database) } finally { database.close() }
  }
  const rows = <T>(sql: string): Promise<T[]> => ledger(database => database.sqlite.prepare(sql).all() as T[])
  return { root, repository, context, config, directory, definition: published.definition, registry, requests, events, ledger, rows,
    onEvent: (value: JsonObject) => { events.push(value) }, ...(options.change ? { change: options.change } : {}),
    attempts: (node = 'change') => rows<Attempt>(`SELECT attempt, status, error_code FROM attempts WHERE node_path='${node}' ORDER BY rowid`),
    durable: async () => (await rows<{ payload_json: string }>('SELECT payload_json FROM events ORDER BY sequence')).map(row => JSON.parse(row.payload_json) as { type: string; attempt?: number; payload: JsonObject }) }
}
const edit = (repository: string, content: string): void => writeFileSync(path.join(repository, 'source.txt'), content)
const cut = (code = 'provider_unavailable', message = 'codex execution failed (exit 1). stream disconnected before completion'): never => { throw new AgentExecutionError(message, code, usage) }

describe('writeContinueAllowed', () => {
  const ask = (code: string, message = 'fixture', extra: Partial<Parameters<typeof writeContinueAllowed>[0]> = {}) => writeContinueAllowed({ error: undefined, code, message, attempt: 1, maxAttempts: 2, ...extra })
  it('continues after exactly the transient codes, within the cap and the node\'s own list', () => {
    for (const code of WRITE_CONTINUE_CODES) {
      expect(ask(code), code).toBe(true)
      expect(ask(code, 'fixture', { attempt: 2 }), code).toBe(false)
      expect(ask(code, 'fixture', { retryOn: [] }), code).toBe(false)
    }
    expect(ask('idle_timeout', 'x', { retryOn: ['provider_unavailable'] })).toBe(false)
    // A listed code this policy does not know is still refused (the validator refuses the definition first).
    expect(ask('timeout', 'x', { retryOn: ['timeout'] })).toBe(false)
  })
  it('reads the typed limit, whatever its code: idle continues, every other limit does not', () => {
    const limit = (reason: 'idle_timeout' | 'tool_idle_timeout' | 'total_timeout' | 'output_limit' | 'stream_limit', code: string) => ask(code, 'x', { error: new AgentLimitError('x', code, { reason, suspendedMs: 0, suspensions: 0 }) })
    expect(limit('idle_timeout', 'timeout')).toBe(true)
    expect(limit('tool_idle_timeout', 'idle_timeout')).toBe(true)
    expect(limit('total_timeout', 'timeout')).toBe(false)
    expect(limit('total_timeout', 'idle_timeout')).toBe(false)
    expect(limit('output_limit', 'output_limit')).toBe(false)
    expect(limit('stream_limit', 'provider_execution_error')).toBe(false)
  })
})

describe('retry.writes in a definition', () => {
  const issues = (node: DefinitionNode, roles: Record<string, { access: 'read' | 'write' }> = { writer: { access: 'write' } }, structural = false) => {
    const result = validateWorkflowDefinition({ schemaVersion: 1, id: 'x', title: 'X', journal: 'ledger-only', change: 'none', roles: ['writer'], entry: 'change', maxTransitions: 5, delivery: { requiresVerified: false }, nodes: { change: node, done } }, validationPieceRegistry(), roles, { structural })
    return result.ok ? [] : result.errors.map(error => [error.code, error.path])
  }
  it('is accepted on a write role-turn, also where the role is not bound yet', () => {
    expect(issues(writer(CONTINUE))).toEqual([])
    expect(issues(writer({ ...CONTINUE, maxAttempts: 3, retryOn: [...WRITE_CONTINUE_CODES] }))).toEqual([])
    expect(issues(writer(CONTINUE), {}, true)).toEqual([])
  })
  it('refuses another value, another kind, a read role and a code a write is never continued after', () => {
    expect(issues(writer({ writes: 'rerun' as never }))).toContainEqual(['invalid_definition', '/nodes/change/retry/writes'])
    expect(issues(writer(CONTINUE), { writer: { access: 'read' } })).toEqual([['invalid_role_access', '/nodes/change/retry/writes']])
    expect(issues(writer({ ...CONTINUE, retryOn: ['timeout'] }))).toEqual([['invalid_retry', '/nodes/change/retry/retryOn']])
    const prompt: DefinitionNode = { kind: 'prompt', params: { engine: { provider: 'fixture' }, text: 'x', access: 'write' }, ends: { next: 'done', failed: null }, retry: CONTINUE }
    expect(issues(prompt)).toContainEqual(['invalid_retry', '/nodes/change/retry/writes'])
  })
})

describe('a write turn cut off by a transient failure', () => {
  it.each(WRITE_CONTINUE_CODES)('continues on the changed tree after %s, visibly and with its usage kept', async code => {
    const f = fixture({ change: writer(CONTINUE), done }, (_request, call, repository) => {
      if (call === 1) { edit(repository, 'half'); cut(code, 'fixture transient failure') }
      expect(readFileSync(path.join(repository, 'source.txt'), 'utf8')).toBe('half')
      edit(repository, 'finished')
    })
    const result = await createRun(f)
    expect(result.state.status, JSON.stringify(result)).toBe('succeeded')
    expect(f.requests).toHaveLength(2)
    expect(f.requests[0]!.prompt).not.toContain(NOTE)
    const prompt = f.requests[1]!.prompt
    expect(prompt).toContain('Change the project')
    expect(prompt).toContain(`${NOTE}\nAn earlier attempt of this same turn (attempt 1) was interrupted before it finished (${code}).`)
    for (const said of ['partial edits are in the worktree', '`git status` and `git diff`', 'Never assume any of it is complete']) expect(prompt).toContain(said)
    expect(await f.attempts()).toEqual([{ attempt: 1, status: 'failed', error_code: code }, { attempt: 2, status: 'succeeded', error_code: null }])
    const durable = await f.durable()
    expect(durable.filter(event => event.type === 'step_retrying')).toEqual([expect.objectContaining({ attempt: 1, payload: { code, message: 'fixture transient failure' } })])
    expect(durable.filter(event => event.type === 'step_continued')).toEqual([expect.objectContaining({ attempt: 2, payload: { previousAttempt: 1, code, treeChanged: true } })])
    // The live stream says it before the continued turn ends.
    const live = f.events.map(event => (event.event as JsonObject | undefined)?.type)
    expect(live.indexOf('step_continued')).toBeGreaterThan(live.indexOf('step_retrying'))
    expect(live.indexOf('step_continued')).toBeLessThan(live.indexOf('step_succeeded'))
    expect(result.state).toMatchObject({ continuations: [{ nodePath: 'change', visit: 1, attempt: 2, previousAttempt: 1, code, treeChanged: true }], nextStep: null })
    expect(result.state.recentFailures).toEqual([expect.objectContaining({ nodePath: 'change', attempt: 1, continued: true })])
    expect(result.state.usage).toMatchObject({ inputTokens: 6, outputTokens: 4 })
  })

  it('simply runs the turn again when nothing changed', async () => {
    const f = fixture({ change: writer(CONTINUE), done }, (_request, call) => { if (call === 1) cut() })
    const result = await createRun(f)
    expect(result.state.status).toBe('succeeded')
    expect(f.requests).toHaveLength(2)
    expect(f.requests[1]!.prompt).toBe(f.requests[0]!.prompt)
    expect(result.state).toMatchObject({ continuations: [{ treeChanged: false }] })
  })

  it('compares every later attempt with the start of the turn, not with the attempt before it', async () => {
    const f = fixture({ change: writer({ ...CONTINUE, maxAttempts: 3 }), done }, (_request, call, repository) => { if (call === 1) edit(repository, 'half'); if (call < 3) cut() })
    expect((await createRun(f)).state.status).toBe('succeeded')
    expect(f.requests[2]!.prompt).toContain('(attempt 2) was interrupted')
  })

  it('stops at the cap exactly as without recovery: a typed failure, or an interrupted write that needs recovery', async () => {
    const failed = fixture({ change: writer(CONTINUE), done }, (_request, _call, repository) => { edit(repository, 'half'); cut() })
    const result = await createRun(failed)
    expect(failed.requests).toHaveLength(2)
    expect(result.state.status).toBe('failed')
    expect(result.state.stop).toMatchObject({ code: 'provider_unavailable', nodeId: 'change', attempt: 2 })
    const idle = fixture({ change: writer(CONTINUE), done }, (_request, _call, repository) => { edit(repository, 'half'); cut('idle_timeout', 'Agent produced no output') })
    expect((await createRun(idle)).state.status).toBe('interrupted')
    expect(await idle.attempts()).toEqual([{ attempt: 1, status: 'failed', error_code: 'idle_timeout' }, { attempt: 2, status: 'interrupted', error_code: 'idle_timeout' }])
    const refused = await resumeRun(idle.directory, { registry: idle.registry })
    expect(refused.state.stop).toMatchObject({ code: 'recover_required' })
    expect(idle.requests).toHaveLength(2)
  })

  it('does not spend the cap on an attempt a usage limit refused', async () => {
    const f = fixture({ change: writer(CONTINUE), done }, (_request, call, repository) => {
      edit(repository, 'v' + call)
      if (call === 1) cut('provider_limit', 'claude usage limit reached')
      if (call <= 3) cut()
    })
    expect((await createRun(f)).state.status).toBe('interrupted')
    const result = await resumeRun(f.directory, { registry: f.registry })
    // Attempt 1 was refused; attempts 2 and 3 are the two the cap allows.
    expect(result.state.status).toBe('failed')
    expect(f.requests).toHaveLength(3)
    const passes = fixture({ change: writer(CONTINUE), done }, (_request, call) => { if (call === 1) cut('provider_limit', 'claude usage limit reached'); if (call === 2) cut() })
    await createRun(passes)
    expect((await resumeRun(passes.directory, { registry: passes.registry })).state.status).toBe('succeeded')
    expect((await passes.attempts()).map(row => row.attempt)).toEqual([1, 2, 3])
  })

  it('a fork does not blame the inherited attempt its source continued', async () => {
    const f = fixture({ change: writer(CONTINUE, {}, 'ask'), ask: { kind: 'question', params: { text: 'Deliver?' }, ends: { next: 'end' } }, end: { ...done, params: { outcome: 'success', requiresVerified: true } } },
      (_request, call, repository) => { edit(repository, 'v' + call); if (call === 1) cut() })
    expect((await createRun(f)).state).toMatchObject({ status: 'paused', continuations: [{ nodePath: 'change' }] })
    const fork = await forkRun(f.directory, { fromNodePath: 'ask', runId: 'child', registry: f.registry })
    const paused = await resumeRun(fork.directory, { registry: f.registry })
    const result = await resumeRun(fork.directory, { registry: f.registry, answers: { [paused.state.pendingInterrupts[0]!.id]: { answer: 'Yes' } } })
    expect(result.state.status).toBe('failed')
    expect(result.state.recentFailures).toEqual([expect.objectContaining({ nodePath: 'change', attempt: 1, continued: true })])
    expect(result.state.stop).toMatchObject({ code: 'verification_failed', cause: 'unverified' })
    expect(result.state).not.toHaveProperty('continuations')
  })

  it('honours the codes and the cap the node declares', async () => {
    const narrowed = fixture({ change: writer({ ...CONTINUE, retryOn: ['idle_timeout'] }), done }, () => cut())
    await createRun(narrowed)
    expect(narrowed.requests).toHaveLength(1)
    const single = fixture({ change: writer({ ...CONTINUE, maxAttempts: 1 }), done }, () => cut())
    await createRun(single)
    expect(single.requests).toHaveLength(1)
  })

  it('does not count a continued attempt as the cause of a later stop', async () => {
    const f = fixture({ change: writer(CONTINUE), done: { ...done, params: { outcome: 'success', requiresVerified: true } } }, (_request, call, repository) => { edit(repository, 'v' + call); if (call === 1) cut() })
    const result = await createRun(f)
    expect(result.state.status).toBe('failed')
    expect(result.state.stop).toMatchObject({ code: 'verification_failed', cause: 'unverified' })
  })

  it('continues inside a component, at the same node path', async () => {
    const f = fixture({ part: { kind: 'component', params: { ref: 'body' }, ends: { next: 'done', failed: null } }, done }, (_request, call, repository) => { edit(repository, 'v' + call); if (call === 1) cut() },
      { extra: { roles: ['writer'], components: { body: { entry: 'change', nodes: { change: writer(CONTINUE, {}, 'out'), out: { kind: 'end', params: { outcome: 'success', exit: 'next' }, ends: {} } }, outputs: ['next', 'failed'] } } } })
    const result = await createRun(f)
    expect(result.state.status, JSON.stringify(result)).toBe('succeeded')
    expect(result.state).toMatchObject({ continuations: [{ nodePath: 'part/change' }] })
    expect(f.requests[1]!.prompt).toContain(NOTE)
  })
})

describe('never continued', () => {
  it.each([
    ['cancellation', 'aborted', 'Agent cancelled'],
    ['total time limit', 'timeout', 'Agent reached the total execution limit (5 ms)'],
    ['lost lease', 'lease_lost', 'Execution lease was lost'],
    ['typed usage limit', 'provider_limit', 'claude usage limit reached'],
    ['worded usage limit', 'provider_execution_error', "claude execution failed (exit 1). You've hit your usage limit"],
    ['worded usage limit under another code', 'incomplete_response', "You've hit your session limit"],
    ['typed sign-in failure', 'provider_auth', 'Not logged in'],
    ['worded sign-in failure', 'provider_execution_error', 'claude execution failed (exit 1). Not logged in · Please run /login'],
    ['typed configuration failure', 'provider_configuration', 'unknown model'],
    ['worded configuration failure', 'provider_execution_error', 'kimi execution failed (exit 1). MOONSHOT_API_KEY is not set'],
    ['missing credential', 'missing_credential', 'Credential environment variable KEY is not set'],
    ['unsupported capability', 'provider_capability_unsupported', 'unsupported'],
    ['spent turn limit', 'max_turns', 'claude reached the configured limit of 5 turns'],
    ['spent cost budget', 'cost_budget', 'claude reached its configured cost budget.'],
    ['output limit', 'output_limit', 'Agent output exceeded its limit'],
    ['exhausted launch retry', 'launch_failed', 'claude execution failed (exit 1).'],
    ['outage the executor waited for', 'provider_unavailable', 'codex execution failed (exit 1). 503 Service Unavailable' + outageRetriesSpentNote(2)],
    ['exhausted structured output', 'structured_output_retries', 'claude exhausted structured output retries.'],
    ['an unknown failure', 'compact_step_failed', 'Compact pipeline step failed'],
  ])('%s (%s)', async (_name, code, message) => {
    const f = fixture({ change: writer({ ...CONTINUE, maxAttempts: 5 }), done }, (_request, _call, repository) => { edit(repository, 'half'); cut(code, message) })
    const result = await createRun(f)
    expect(f.requests).toHaveLength(1)
    expect(await f.attempts()).toHaveLength(1)
    expect(result.state).not.toHaveProperty('continuations')
    expect(result.state.status).not.toBe('succeeded')
  })

  it('an invalid structured reply', async () => {
    const f = fixture({ change: writer(CONTINUE, { structuredOutput: { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } } }), done }, () => ({ text: 'prose', usage }))
    await createRun(f)
    // The first reply and its one repair turn, in one attempt.
    expect(f.requests).toHaveLength(2)
    expect(await f.attempts()).toHaveLength(1)
  })

  it('a person\'s cancellation or a host signal, whatever error the dying provider reports', async () => {
    const person = fixture({ change: writer(CONTINUE), done }, async (_request, _call, repository) => { edit(repository, 'half'); await cancelRun(person.directory, 'stop'); cut('provider_execution_error', 'killed') })
    expect((await createRun(person)).state.status).not.toBe('succeeded')
    expect(person.requests).toHaveLength(1)
    const controller = new AbortController()
    const signalled = fixture({ change: writer(CONTINUE), done }, () => { controller.abort(new EngineError('aborted', 'SIGTERM')); cut('provider_execution_error', 'killed') })
    expect((await createRun({ ...signalled, signal: controller.signal })).state.status).toBe('cancelled')
    expect(signalled.requests).toHaveLength(1)
  })

  it('a run that would not admit another attempt keeps its ordinary failure', async () => {
    const failFast = fixture({ change: writer(CONTINUE), done }, () => cut(), { extra: { policies: { failFast: 1 } } })
    expect((await createRun(failFast)).state.stop).toMatchObject({ code: 'provider_unavailable', nodeId: 'change' })
    expect(failFast.requests).toHaveLength(1)
    const spent = fixture({ change: writer(CONTINUE), done }, () => cut(), { extra: { budget: { maxTokens: 5 } } })
    await createRun(spent)
    expect(spent.requests).toHaveLength(1)
  })

  it.each([['tokens', { maxTokens: 1000 }], ['cost', { maxCostUsd: 1 }]])('a run whose %s budget is held by a call of unknown usage keeps the real cause', async (_name, budget) => {
    const run = async (retry: DefinitionNode['retry']) => {
      const f = fixture({ change: writer(retry), done }, () => { throw new AgentExecutionError('codex exited without a successful final result', 'incomplete_response') }, { extra: { budget } })
      const result = await createRun(f)
      expect(f.requests).toHaveLength(1)
      expect(await f.attempts()).toEqual([{ attempt: 1, status: 'failed', error_code: 'incomplete_response' }])
      return result.state
    }
    const state = await run(CONTINUE), without = await run(undefined)
    expect(state.stop).toMatchObject({ code: 'incomplete_response', nodeId: 'change', attempt: 1 })
    expect(state.stop).toEqual(without.stop)
    expect(state).not.toHaveProperty('continuations')
    // With the call's usage known, the same budget leaves room for the next attempt.
    const known = fixture({ change: writer(CONTINUE), done }, (_request, call) => { if (call === 1) cut() }, { extra: { budget } })
    expect((await createRun(known)).state.status).toBe('succeeded')
  })

  it.each([...WRITE_CONTINUE_CODES])('without the field a write stops after %s as before, and leaves no trace of recovery', async code => {
    const f = fixture({ change: writer({ maxAttempts: 3, backoffMs: 0, retryOn: [...WRITE_CONTINUE_CODES] }), done }, (_request, _call, repository) => { edit(repository, 'half'); cut(code, 'fixture') })
    const result = await createRun(f)
    expect(f.requests).toHaveLength(1)
    expect(result.state.status).toBe(code === 'idle_timeout' ? 'interrupted' : 'failed')
    expect(result.state).not.toHaveProperty('continuations')
    expect(JSON.stringify(result.state.recentFailures)).not.toContain('continued')
    expect(await f.rows("SELECT key FROM piece_state WHERE key LIKE '%write-turn%'")).toEqual([])
    expect((await f.durable()).map(event => event.type)).not.toContain('step_continued')
  })

  it('a process that died mid-attempt: the write still needs an authorized recovery, and is then told what it continues', async () => {
    let finish = false
    const f = fixture({ change: writer(CONTINUE), done }, (_request, _call, repository) => {
      if (finish) return
      edit(repository, 'half')
      // What a killed process leaves behind: the ledger as it stands now, under a lease nobody holds.
      cpSync(f.directory, path.join(f.root, 'crashed'), { recursive: true })
      cut('provider_auth', 'Not logged in')
    })
    await createRun(f)
    rmSync(f.directory, { recursive: true }); cpSync(path.join(f.root, 'crashed'), f.directory, { recursive: true })
    await f.ledger(database => database.sqlite.prepare("UPDATE lease SET owner='gone', expires_at='2020-01-01T00:00:00.000Z'").run())
    finish = true
    const refused = await resumeRun(f.directory, { registry: f.registry })
    expect(refused.state.status, JSON.stringify(refused)).toBe('interrupted')
    expect(refused.state.stop).toMatchObject({ code: 'recover_required' })
    expect(f.requests).toHaveLength(1)
    const recovered = await resumeRun(f.directory, { registry: f.registry, recover: ['change'] })
    expect(recovered.state.status, JSON.stringify(recovered)).toBe('succeeded')
    expect(f.requests[1]!.prompt).toContain('was interrupted before it finished (owner_lost)')
  })
})

describe('what a continued write keeps', () => {
  const verify = (next: string): DefinitionNode => ({ kind: 'verify', params: { commands: 'configured' }, ends: { pass: next, fail: null, failed: null } })
  const verifiedEnd: DefinitionNode = { ...done, params: { outcome: 'success', requiresVerified: true } }

  it.each([['changed', true], ['unchanged', false]])('drops the verified state at every attempt (tree %s)', async (_name, changes) => {
    const seen: unknown[] = []
    const f = fixture({ verify: verify('change'), change: writer(CONTINUE, {}, 'end'), end: verifiedEnd }, async (_request, call, repository) => {
      seen.push((await f.rows<{ verified_json: unknown }>('SELECT verified_json FROM runs'))[0]!.verified_json)
      if (changes) edit(repository, 'v' + call)
      if (call === 1) cut()
    })
    const result = await createRun(f)
    expect(seen).toEqual([null, null])
    expect(result).toMatchObject({ state: { status: 'failed' }, completion: { ok: false, verified: false } })
  }, integrationTimeout)

  it('lets only a verification of the finished tree certify it', async () => {
    const f = fixture({ change: writer(CONTINUE, {}, 'verify'), verify: verify('end'), end: verifiedEnd }, (_request, call, repository) => { edit(repository, 'v' + call); if (call === 1) cut() })
    expect(await createRun(f)).toMatchObject({ state: { status: 'succeeded' }, completion: { ok: true, verified: true } })
    expect(await f.rows("SELECT 1 one FROM receipts WHERE node_path='change'")).toEqual([])
    expect(await f.rows("SELECT 1 one FROM attempts WHERE node_path='change' AND status='failed' AND output_json IS NOT NULL")).toEqual([])
  }, integrationTimeout)

  it('holds a pause between the attempts and continues on resume', async () => {
    const f = fixture({ change: writer(CONTINUE), done }, async (_request, call, repository) => { if (call === 1) { edit(repository, 'half'); await pauseRun(f.directory); cut() } })
    const paused = await createRun(f)
    expect(paused.state.status, JSON.stringify(paused)).toBe('paused')
    expect(f.requests).toHaveLength(1)
    const resumed = await resumeRun(f.directory, { registry: f.registry })
    expect(resumed.state.status, JSON.stringify(resumed)).toBe('succeeded')
    expect(f.requests[1]!.prompt).toContain(NOTE)
    expect(await f.attempts()).toEqual([{ attempt: 1, status: 'failed', error_code: 'provider_unavailable' }, { attempt: 2, status: 'succeeded', error_code: null }])
  })

  it('gives the operator messages of the interrupted attempt again', async () => {
    const f = fixture({ ask: { kind: 'question', params: { text: 'Start?' }, ends: { next: 'change' } }, change: writer(CONTINUE), done }, (_request, call) => { if (call === 1) cut() })
    const paused = await createRun(f)
    await signalRun(f.directory, 'Prefer small functions')
    await resumeRun(f.directory, { registry: f.registry, answers: { [paused.state.pendingInterrupts[0]!.id]: { answer: 'Yes' } } })
    expect(f.requests.map(request => request.prompt.includes('Prefer small functions'))).toEqual([true, true])
  })

  it('never asks an answered question again', async () => {
    const structuredOutput = { type: 'object', required: ['summary'], properties: { summary: { type: 'string' } } }
    const f = fixture({ change: writer(CONTINUE, { structuredOutput, decisions: 'ask' }), done }, (_request, call, repository) => {
      if (call === 1) return { text: JSON.stringify({ summary: 'x', decisionNeeded: 'A or B?' }), usage }
      if (call === 2) { edit(repository, 'half'); cut() }
      return { text: JSON.stringify({ summary: 'done', decisionNeeded: '' }), usage }
    })
    const paused = await createRun(f)
    expect(paused.state.status).toBe('paused')
    const result = await resumeRun(f.directory, { registry: f.registry, answers: { [paused.state.pendingInterrupts[0]!.id]: { answer: 'A' } } })
    expect(result.state.status, JSON.stringify(result)).toBe('succeeded')
    expect(f.requests).toHaveLength(3)
    expect(f.requests[2]!.prompt).toContain('The person answered: "A"')
    expect(f.requests[2]!.prompt).toContain(NOTE)
    expect(await f.rows('SELECT interrupt_id FROM interrupts')).toHaveLength(1)
    expect((await f.durable()).filter(event => event.type === 'step_continued')).toHaveLength(1)
  })
})

describe('questions around a cut', () => {
  const structuredOutput = { type: 'object', required: ['summary'], properties: { summary: { type: 'string' } } }
  const ask = (decisionNeeded: string): AgentResult => ({ text: JSON.stringify({ summary: 'x', decisionNeeded }), usage })
  it.each([
    ['question, cut, question', ['FIRST', 'cut', 'SECOND', ''], false],
    ['question, cut, process restart, question', ['FIRST', 'cut', 'SECOND', ''], true],
    ['cut, question, question', ['cut', 'FIRST', 'SECOND', ''], false],
    ['question, question, cut', ['FIRST', 'SECOND', 'cut', ''], false],
    ['question, question, cut, process restart', ['FIRST', 'SECOND', 'cut', ''], true],
    ['question, cut, question, cut', ['FIRST', 'cut', 'SECOND', 'cut', ''], false],
  ])('%s: each answer reaches exactly its own question', async (_name, script, restart) => {
    const f = fixture({ change: writer({ ...CONTINUE, maxAttempts: 3 }, { structuredOutput, decisions: 'ask' }), done }, async (_request, call, repository) => {
      const act = script[call - 1]!
      if (act !== 'cut') return ask(act)
      edit(repository, 'half ' + call)
      // A pause between the attempts ends this execution: the next attempt runs in a fresh one that has only the ledger.
      if (restart) await pauseRun(f.directory)
      return cut()
    })
    let result: { state: { status: string; pendingInterrupts: Array<{ id: string; value: unknown }> } } = await createRun(f)
    const asked: string[] = []
    for (let turn = 0; turn < 6 && result.state.status === 'paused'; turn += 1) {
      const pending = result.state.pendingInterrupts[0], calls = f.requests.length
      const question = pending ? String((pending.value as { prompt: string }).prompt) : ''
      if (pending) asked.push(question)
      result = await resumeRun(f.directory, { registry: f.registry, ...(pending ? { answers: { [pending.id]: { answer: 'ANSWER-' + question } } } : {}) })
      // Every resume does the work it was waiting for.
      expect(f.requests.length).toBeGreaterThan(calls)
    }
    expect(result.state.status, JSON.stringify(result)).toBe('succeeded')
    expect(asked).toEqual(['FIRST', 'SECOND'])
    expect(f.requests).toHaveLength(script.length)
    const last = f.requests.at(-1)!.prompt
    for (const question of ['FIRST', 'SECOND']) {
      expect(last).toContain(`You asked: "${question}"\nThe person answered: "ANSWER-${question}"`)
      expect(last.split(`You asked: "${question}"`)).toHaveLength(2)
    }
  })
})

describe('the OpenSpec change of a continued turn', () => {
  async function planned(retry: DefinitionNode['retry'], params: JsonObject, execute: (request: AgentRequest, call: number) => Promise<void>) {
    const f = fixture({ change: { kind: 'role-turn', params: { roleId: 'developer', prompt: 'Implement', ...params }, ends: { next: 'done', failed: null }, retry }, done }, (request, call) => execute(request, call), { change })
    await runOpenSpec(resolveOpenSpecCli(), f.repository, ['new', 'change', change, '--json'])
    const active = path.join(f.repository, 'openspec/changes', change)
    mkdirSync(path.join(active, 'specs/value'), { recursive: true })
    for (const [file, content] of Object.entries({
      'proposal.md': '## Why\nReturn two.\n## What Changes\nOne function.\n## Capabilities\n### New Capabilities\n- value: Return two.\n## Impact\nOne function.\n',
      'design.md': '## Design\nReturn two.\n', 'tasks.md': '- [ ] 1. Implement\n- [ ] 2. Test\n',
      'specs/value/spec.md': '## ADDED Requirements\n### Requirement: Return two\nThe function SHALL return two.\n#### Scenario: Load\n- **WHEN** it is loaded\n- **THEN** its value is two\n',
    })) writeFileSync(path.join(active, file), content)
    return { ...f, active }
  }

  it('counts as a changed tree although the candidate hash leaves it out, and keeps the role\'s artifact access', async () => {
    const refused: string[] = []
    const f = await planned(CONTINUE, {}, async (request, call) => {
      const tools = new OpenSpecTools(request.openspec!)
      await tools.execute({ action: 'load_skill' }); await tools.execute({ action: 'instructions', artifact: 'apply' })
      for (const file of [{ path: 'design.md', content: '## Design\nRewritten.\n' }, { path: 'tasks.md', content: '- [x] 1. Something else\n' }])
        await tools.execute({ action: 'write_artifact', ...file }).catch(error => refused.push(`${call}: ${(error as Error).message}`))
      if (call === 1) { await tools.execute({ action: 'write_artifact', path: 'tasks.md', content: '- [x] 1. Implement\n- [ ] 2. Test\n' }); cut() }
    })
    const result = await createRun(f)
    expect(result.state.status, JSON.stringify(result)).toBe('succeeded')
    expect(result.state).toMatchObject({ continuations: [{ treeChanged: true }] })
    expect(f.requests[1]!.prompt).toContain(NOTE)
    expect(f.requests[1]).toMatchObject({ access: 'write', artifacts: f.requests[0]!.artifacts })
    expect(refused).toEqual([1, 2].flatMap(call => [`${call}: Developer may update only OpenSpec tasks`, `${call}: Developer may change only task checkboxes`]))
    expect(readFileSync(path.join(f.active, 'design.md'), 'utf8')).toBe('## Design\nReturn two.\n')
  }, integrationTimeout)

  it('keeps a tag turn on test-evidence access', async () => {
    const refused: string[] = []
    const f = await planned(CONTINUE, { artifacts: 'test-evidence', stance: 'fixer' }, async (request, call) => {
      const tools = new OpenSpecTools(request.openspec!)
      await tools.execute({ action: 'load_skill' }); await tools.execute({ action: 'instructions', artifact: 'apply' })
      await tools.execute({ action: 'write_artifact', path: 'proposal.md', content: 'x' }).catch(error => refused.push((error as Error).message))
      if (call === 1) cut()
    })
    expect((await createRun(f)).state.status).toBe('succeeded')
    expect(f.requests.map(request => [request.artifacts, request.stance])).toEqual([['test-evidence', 'fixer'], ['test-evidence', 'fixer']])
    expect(refused).toHaveLength(2)
  }, integrationTimeout)
})

describe('artifactDigest and continuationNote', () => {
  it('sees content, additions, removals and link texts, and never follows a link', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'artifact digest ')); roots.push(root)
    const target = path.join(root, 'change'), seen = [artifactDigest([target])]
    const next = (act: () => void): void => { act(); const digest = artifactDigest([target]); expect(artifactDigest([target])).toBe(digest); expect(seen).not.toContain(digest); seen.push(digest) }
    next(() => mkdirSync(target))
    next(() => writeFileSync(path.join(target, 'tasks.md'), 'a'))
    next(() => writeFileSync(path.join(target, 'tasks.md'), 'b'))
    next(() => writeFileSync(path.join(target, 'other.md'), 'b'))
    if (process.platform !== 'win32') next(() => symlinkSync(root, path.join(target, 'loop')))
  })
  it('says nothing for a first attempt or an unchanged tree', () => {
    expect(continuationNote(null)).toBe('')
    expect(continuationNote(undefined)).toBe('')
    expect(continuationNote({ previousAttempt: 1, code: 'x', treeChanged: false })).toBe('')
  })
})

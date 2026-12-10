import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { validatePipelineContext } from '../../pipeline/pipeline-state.js'
import { AgentExecutionError, type AgentRequest, type AgentResult, type RuntimeConfig } from '../executor-types.js'
import { ExecutorRegistry } from '../executors.js'
import { STOP_CODES } from '../failure-classification.js'
import { RunDatabase } from './checkpoint/database.js'
import { EngineError } from './contracts.js'
import { DEFAULT_RETRY_CODES, nodeRetryAllowed } from './compiler.js'
import type { DefinitionNode, WorkflowDefinitionDraft } from './definition-types.js'
import { validateWorkflowDefinition } from './definition-validator.js'
import { validationPieceRegistry } from './pieces/index.js'
import { configuredRoles } from './preflight.js'
import { cancelRun, createRun, definitionRunDirectory, resumeRun, stopOfRun } from './runs.js'

const directories: string[] = []
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })
const done: DefinitionNode = { kind: 'end', params: { outcome: 'success' }, ends: {} }
const read: DefinitionNode = { kind: 'prompt', params: { engine: { provider: 'fixture' }, text: 'Read the project', access: 'read' }, ends: { next: 'done', failed: null } }
const write: DefinitionNode = { kind: 'prompt', params: { engine: { provider: 'fixture' }, text: 'Change the project', access: 'write' }, ends: { next: 'done', failed: null } }
const usage = { inputTokens: 3, outputTokens: 2, costUsd: 0.01 }
/** The codes a CLI provider really throws for a transient failure (cli-executor.ts), plus the idle limit. */
const CLI_TRANSIENT_CODES = ['provider_unavailable', 'provider_execution_error', 'incomplete_response', 'idle_timeout'] as const
const optIn = { maxAttempts: 3, backoffMs: 0, retryOn: [...CLI_TRANSIENT_CODES] }
/** The fixtures' write node has no verify step; the subject here is the stop, not delivery. */
const unverifiedDelivery = { delivery: { requiresVerified: false } }

function fixture(nodes: Record<string, DefinitionNode>, execute: (request: AgentRequest, call: number) => Promise<AgentResult> | AgentResult = () => ({ text: 'Inspected', usage }), extra: Partial<WorkflowDefinitionDraft> = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'retry stop ')); directories.push(root)
  const repository = path.join(root, 'repository'), backlog = path.join(root, 'backlog')
  mkdirSync(repository); mkdirSync(backlog); execFileSync('git', ['init', '-q', repository])
  writeFileSync(path.join(repository, 'source.txt'), 'frozen fixture')
  const context = validatePipelineContext({ schemaVersion: 1, runId: 'definition', backlogRoot: backlog, artifactRoot: repository, artifactRepositoryId: 'repo',
    repositories: [{ id: 'repo', name: 'Repo', path: repository }], ownership: { git: 'host', backlog: 'host', worktrees: 'host' }, specs: [{ id: 'goal', title: 'Inspect project', description: 'Execute the selected workflow' }] })
  const role = { provider: 'fixture' }, config: RuntimeConfig = { schemaVersion: 1, enabled: true, providers: [], agents: { architect: role, developer: role, reviewer: role }, verification: [] }
  const requests: AgentRequest[] = []
  const registry = new ExecutorRegistry().register('fixture', { async execute(request) { requests.push(request); return execute(request, requests.length) } })
  const published = validateWorkflowDefinition({ schemaVersion: 1, id: 'retry-stop', title: 'Retry and stop', journal: 'ledger-only', change: 'none', roles: [],
    entry: Object.keys(nodes)[0], maxTransitions: 20, nodes, ...extra }, validationPieceRegistry(), configuredRoles(config))
  if (!published.ok) throw new Error(JSON.stringify(published.errors))
  return { root, context, config, definition: published.definition, registry, requests, directory: definitionRunDirectory(context) }
}
async function attempts(directory: string, nodePath: string): Promise<Array<{ status: string; error_code: string | null }>> {
  const database = await RunDatabase.open(path.join(directory, 'run.sqlite'), { readOnly: true })
  try { return database.sqlite.prepare('SELECT status, error_code FROM attempts WHERE node_path=? ORDER BY rowid').all(nodePath) as Array<{ status: string; error_code: string | null }> }
  finally { database.close() }
}
const failOnce = (code: string, message = 'fixture failure') => (_request: AgentRequest, call: number): AgentResult => {
  if (call === 1) throw new AgentExecutionError(message, code)
  return { text: 'Inspected', usage }
}

describe('node retry policy (capability nodeRetryCodes)', () => {
  it('keeps the default codes of contract 5.0, so a definition that says nothing behaves as before', () => {
    expect(DEFAULT_RETRY_CODES).toEqual(['idle_timeout', 'provider_request_error'])
    for (const code of ['provider_unavailable', 'provider_execution_error', 'incomplete_response']) expect(nodeRetryAllowed({ code, message: '', attempt: 1, maxAttempts: 2 })).toBe(false)
    expect(nodeRetryAllowed({ code: 'idle_timeout', message: '', attempt: 1, maxAttempts: 2 })).toBe(true)
  })

  it.each([
    // provider, the code its executor throws, the sentence, retried when the node opts in
    ['claude', 'provider_unavailable', 'claude execution failed (exit 1). API Error: 529 overloaded_error', true],
    ['claude', 'provider_execution_error', 'claude execution failed (exit 1). Internal error', true],
    ['claude', 'incomplete_response', 'claude exited without a successful final result', true],
    ['claude', 'idle_timeout', 'Agent produced no output for 900000 ms (idle timeout)', true],
    ['codex', 'provider_unavailable', 'codex execution failed (exit 1). stream disconnected before completion', true],
    ['codex', 'provider_execution_error', 'codex execution failed (exit 1). unexpected status 400', true],
    ['codex', 'incomplete_response', 'codex exited without a successful final result', true],
    ['gemini', 'provider_execution_error', 'gemini execution failed (exit 1). Error when talking to Gemini API', true],
    ['gemini', 'incomplete_response', 'gemini exited without a successful final result', true],
    ['kimi', 'incomplete_response', 'Kimi ACP exited before completing the role', true],
    ['kimi', 'provider_execution_error', 'Kimi ACP session/prompt failed. Check CLI capabilities, authentication and the configured model.', true],
    ['api', 'provider_request_error', 'Provider request failed', false],
    // Deterministic: listed or not, a retry would only fail the same way later.
    ['claude', 'provider_execution_error', 'claude execution failed (exit 1). Not logged in · Please run /login', false],
    ['claude', 'provider_auth', 'claude execution failed (exit 1). Not logged in · Please run /login', false],
    ['codex', 'provider_configuration', 'codex execution failed (exit 1). Untrusted project-local configuration is disabled.', false],
    ['kimi', 'provider_execution_error', 'kimi execution failed (exit 1). MOONSHOT_API_KEY is not set', false],
    ['gemini', 'provider_capability_unsupported', 'Gemini architect/reviewer roles require --admin-policy support', false],
    ['api', 'missing_credential', 'Credential environment variable LOCAL_KEY is not set', false],
    ['claude', 'max_turns', 'claude reached the configured limit of 5 turns', false],
    // An outage the executor already waited for (its retries are spent) is not waited for again by the node.
    ['codex', 'provider_unavailable', 'codex execution failed (exit 1). workspace routing discovery failed The provider stayed unavailable through 2 retries.', false],
    // A usage limit the provider only words is deterministic too.
    ['claude', 'provider_execution_error', "claude execution failed (exit 1). You've hit your usage limit", false],
    // Owned by the executor's launch retry: the node never retries it a second time.
    ['claude', 'launch_failed', 'claude execution failed (exit 1). The provider did not report a diagnostic.', false],
    // Never retried by a node: cancellation, a lost lease, an invalid reply (it has its own repair turns).
    ['any', 'aborted', 'Execution cancelled', false],
    ['any', 'lease_lost', 'Execution lease was lost', false],
    ['any', 'invalid_role_output', 'Invalid structured role response', false],
  ] as const)('%s %s → retried by an opted-in node: %s', (_provider, code, message, retried) => {
    expect(nodeRetryAllowed({ code, message, attempt: 1, maxAttempts: 3, retryOn: [...optIn.retryOn, 'provider_auth', 'provider_configuration', 'launch_failed', 'max_turns', 'missing_credential', 'provider_capability_unsupported'] })).toBe(retried)
    // The bound holds whatever the code.
    expect(nodeRetryAllowed({ code, message, attempt: 3, maxAttempts: 3, retryOn: [code] })).toBe(false)
  })

  it('accepts the provider CLI codes in a definition and refuses codes no node may retry', () => {
    expect(() => fixture({ inspect: { ...read, retry: optIn }, done })).not.toThrow()
    for (const code of ['launch_failed', 'provider_auth', 'aborted']) expect(() => fixture({ inspect: { ...read, retry: { retryOn: [code] } }, done })).toThrow(/retry/)
  })

  it.each(CLI_TRANSIENT_CODES)('re-runs a read node that failed with %s as a fresh attempt with the same request', async code => {
    const f = fixture({ inspect: { ...read, retry: optIn }, done }, failOnce(code))
    const result = await createRun(f)
    expect(result.state.status, JSON.stringify(result.state)).toBe('succeeded')
    expect(f.requests).toHaveLength(2)
    // A retried read role is a full turn again, never a shortened re-ask.
    expect(f.requests[1]!.prompt).toBe(f.requests[0]!.prompt)
    expect(await attempts(f.directory, 'inspect')).toEqual([{ status: 'failed', error_code: code }, { status: 'succeeded', error_code: null }])
    expect(result.state.stop).toEqual({ code: 'succeeded', nodeId: 'done', retryable: false, actor: 'engine' })
  })

  it('does not retry those codes for a definition that did not opt in, and reports the typed cause', async () => {
    const f = fixture({ inspect: read, done }, failOnce('provider_unavailable', 'codex execution failed (exit 1). 503 Service Unavailable'))
    const result = await createRun(f)
    expect(result.state.status).toBe('failed')
    expect(f.requests).toHaveLength(1)
    expect(result.state.stop).toMatchObject({ code: 'provider_unavailable', nodeId: 'inspect', attempt: 1, retryable: true, actor: 'provider' })
  })

  it('stops after the declared attempts and names the last one', async () => {
    const f = fixture({ inspect: { ...read, retry: optIn }, done }, () => { throw new AgentExecutionError('gemini exited without a successful final result', 'incomplete_response') })
    const result = await createRun(f)
    expect(result.state.status).toBe('failed')
    expect(f.requests).toHaveLength(3)
    expect((await attempts(f.directory, 'inspect')).map(attempt => attempt.status)).toEqual(['failed', 'failed', 'failed'])
    expect(result.state.stop).toMatchObject({ code: 'incomplete_response', nodeId: 'inspect', attempt: 3, retryable: true, actor: 'provider' })
    expect(await stopOfRun(f.directory)).toEqual(result.state.stop)
  })

  it('never re-runs a deterministic failure, even when the definition lists its code', async () => {
    const f = fixture({ inspect: { ...read, retry: optIn }, done }, () => { throw new AgentExecutionError('claude execution failed (exit 1). Not logged in · Please run /login', 'provider_execution_error') })
    const result = await createRun(f)
    expect(f.requests).toHaveLength(1)
    expect(result.state.stop).toMatchObject({ code: 'provider_auth', cause: 'provider_execution_error', nodeId: 'inspect', retryable: false, actor: 'person' })
  })

  it('never re-runs a write node that failed mid-work, whatever its retry lists', async () => {
    const f = fixture({ change: { ...write, retry: optIn }, done }, () => { throw new AgentExecutionError('codex execution failed (exit 1). stream disconnected before completion', 'provider_unavailable') }, unverifiedDelivery)
    const result = await createRun(f)
    expect(f.requests).toHaveLength(1)
    expect(result.state.status).toBe('failed')
    expect(result.state.stop).toMatchObject({ code: 'provider_unavailable', nodeId: 'change', attempt: 1 })
  })
})

describe('ledger replay of a retried node', () => {
  it('replays the retried node from the ledger on resume: no third provider call, the same attempts, the same stop', async () => {
    const f = fixture({
      inspect: { ...read, retry: optIn, ends: { next: 'ask', failed: null } },
      ask: { kind: 'question', params: { text: 'Continue?' }, ends: { next: 'review' } },
      review: read, done,
    }, failOnce('provider_unavailable', 'codex execution failed (exit 1). 503 Service Unavailable'))
    const paused = await createRun(f)
    expect(paused.state.status).toBe('paused')
    expect(paused.state.stop).toEqual({ code: 'question', nodeId: 'ask', retryable: false, actor: 'person' })
    expect(f.requests).toHaveLength(2)
    const before = await attempts(f.directory, 'inspect')
    expect(before).toEqual([{ status: 'failed', error_code: 'provider_unavailable' }, { status: 'succeeded', error_code: null }])
    // A resume with nothing to answer is a pure replay: nothing runs, nothing changes.
    const idle = await resumeRun(f.directory, { registry: f.registry })
    expect(idle.state.status).toBe('paused')
    expect(idle.state.stop).toEqual(paused.state.stop)
    expect(f.requests).toHaveLength(2)
    const resumed = await resumeRun(f.directory, { registry: f.registry, answers: { [paused.state.pendingInterrupts[0]!.id]: { answer: 'Yes' } } })
    expect(resumed.state.status, JSON.stringify(resumed.state)).toBe('succeeded')
    // Only the node after the question ran; the retried node's committed result was reused.
    expect(f.requests).toHaveLength(3)
    expect(f.requests[2]!.prompt).toContain('Read the project')
    expect(await attempts(f.directory, 'inspect')).toEqual(before)
    expect(resumed.state.steps.inspect).toMatchObject({ status: 'succeeded', visits: 1 })
    // Replaying a finished run is deterministic too.
    const again = await resumeRun(f.directory, { registry: f.registry })
    expect(again.state.stop).toEqual(resumed.state.stop)
    expect(again.state.stop).toEqual({ code: 'succeeded', nodeId: 'done', retryable: false, actor: 'engine' })
    expect(f.requests).toHaveLength(3)
  })

  it('counts the attempts of a retried node across a resume: the bound is per visit, not per process', async () => {
    let fail = true
    const f = fixture({ inspect: { ...read, retry: { ...optIn, maxAttempts: 2 } }, done }, () => { if (fail) throw new AgentExecutionError('codex exited without a successful final result', 'incomplete_response'); return { text: 'Inspected', usage } })
    const failed = await createRun(f)
    expect(failed.state.status).toBe('failed')
    expect(f.requests).toHaveLength(2)
    fail = false
    // The run ended: a resume reports the same terminal record and never spends another attempt.
    const again = await resumeRun(f.directory, { registry: f.registry })
    expect(again.state.status).toBe('failed')
    expect(f.requests).toHaveLength(2)
    expect(again.state.stop).toMatchObject({ code: 'incomplete_response', nodeId: 'inspect', attempt: 2 })
  })
})

describe('typed stop record on run results and in the ledger (capability stopRecord)', () => {
  it('keeps an interrupted write interrupted, typed and continuable by the host', async () => {
    const f = fixture({ change: write, done }, () => { throw new AgentExecutionError('Agent produced no output for 900000 ms (idle timeout)', 'idle_timeout') }, unverifiedDelivery)
    const result = await createRun(f)
    expect(result.state.status).toBe('interrupted')
    expect(f.requests).toHaveLength(1)
    expect(result.state.stop).toMatchObject({ code: 'idle_timeout', nodeId: 'change', attempt: 1, retryable: true, actor: 'host' })
    expect(result.state.recoverableSteps).toHaveLength(1)
    // A later reader gets the record the stopping process wrote.
    expect(await stopOfRun(f.directory)).toEqual(result.state.stop)
    // Resuming without an authorized recovery still refuses, now with a typed, host-actionable cause.
    const refused = await resumeRun(f.directory, { registry: f.registry })
    expect(refused.state.status).toBe('interrupted')
    expect(refused.state.stop).toMatchObject({ code: 'recover_required', nodeId: 'change', retryable: true, actor: 'host' })
    expect(f.requests).toHaveLength(1)
  })

  it('writes the record on the terminal event, so the ledger alone answers why', async () => {
    const f = fixture({ inspect: read, done }, () => { throw new AgentExecutionError('claude execution failed (exit 1). The provider did not report a diagnostic.', 'launch_failed') })
    const result = await createRun(f)
    expect(result.state.stop).toMatchObject({ code: 'launch_failed', nodeId: 'inspect', retryable: true, actor: 'provider' })
    expect(STOP_CODES).toContain(result.state.stop!.code)
    expect(await stopOfRun(f.directory)).toEqual(result.state.stop)
  })

  it('tells a cancellation someone requested from a process that was told to stop', async () => {
    const asked = fixture({ ask: { kind: 'question', params: { text: 'Start?' }, ends: { next: 'done' } }, done })
    await createRun(asked)
    await cancelRun(asked.directory, 'stop-1')
    expect(await stopOfRun(asked.directory)).toMatchObject({ code: 'cancelled_by_person', actor: 'person', retryable: false })
    expect((await resumeRun(asked.directory, { registry: asked.registry })).state.stop).toMatchObject({ code: 'cancelled_by_person' })

    const controller = new AbortController()
    // The host process forwards a termination signal as a typed abort (engine/cli.ts).
    const signalled = fixture({ inspect: read, done }, async () => { controller.abort(new EngineError('aborted', 'Process termination requested (SIGTERM)')); throw new AgentExecutionError('Agent cancelled', 'aborted') })
    const result = await createRun({ ...signalled, signal: controller.signal })
    expect(result.state.status).toBe('cancelled')
    expect(result.state.stop).toMatchObject({ code: 'cancelled_by_signal', actor: 'host', retryable: false })
    expect(await stopOfRun(signalled.directory)).toEqual(result.state.stop)

    // Requested through the inbox while the run was executing: a person's cancellation.
    const live = fixture({ inspect: read, done })
    live.registry = new ExecutorRegistry().register('fixture', { async execute(request) {
      await cancelRun(live.directory, 'stop-2')
      await new Promise<void>((resolve, reject) => { request.signal?.addEventListener('abort', () => reject(new AgentExecutionError('Agent cancelled', 'aborted')), { once: true }); setTimeout(resolve, 5000).unref() })
      return { text: 'late', usage }
    } })
    const cancelled = await createRun(live)
    expect(cancelled.state.status).toBe('cancelled')
    expect(cancelled.state.stop).toMatchObject({ code: 'cancelled_by_person', actor: 'person' })
    expect(await stopOfRun(live.directory)).toEqual(cancelled.state.stop)
  })

  it('passes a recipe end through with its node and reason, and types a scope decision', async () => {
    const reason = 'The review found changes nobody asked for; the person decides.'
    const f = fixture({ gate: { kind: 'condition', params: { expr: '1 == 1' }, ends: { true: 'scope-decision', false: 'done' } },
      'scope-decision': { kind: 'end', params: { outcome: 'failure', reason }, ends: {} }, done })
    const result = await createRun(f)
    expect(result.state.status).toBe('failed')
    expect(result.state.stop).toEqual({ code: 'scope_decision', nodeId: 'scope-decision', retryable: false, actor: 'person', reason, detail: reason })
    expect(await stopOfRun(f.directory)).toEqual(result.state.stop)
  })

  it('reports no stop while nothing has stopped, and none is invented for a fresh status', async () => {
    const f = fixture({ inspect: read, done })
    const result = await createRun(f)
    expect(result.state.stop).toMatchObject({ code: 'succeeded' })
  })
})

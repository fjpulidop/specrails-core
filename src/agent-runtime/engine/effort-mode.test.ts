import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { validatePipelineContext } from '../../pipeline/pipeline-state.js'
import { normalizeRuntimeConfig } from '../config.js'
import { preflightCoreWorkflow } from '../core-host.js'
import { AgentExecutionError, type AgentRequest, type ExecutorCapabilities, type RuntimeAgentConfig, type RuntimeConfig } from '../executor-types.js'
import { ExecutorRegistry } from '../executors.js'
import { RunDatabase } from './checkpoint/database.js'
import { validateWorkflowDefinition } from './definition-validator.js'
import { forkRun } from './fork.js'
import { validationPieceRegistry } from './pieces/index.js'
import { configuredRoles, preflightDefinition } from './preflight.js'
import { applyRouteOverrides, parseRouteOverrideRequest } from './route-overrides.js'
import { createRun, definitionRunDirectory, resumeRun } from './runs.js'

/**
 * Effort mode (capability `effortPreference`) on every path that used to refuse an
 * unconfirmed effort: admission (new run, resume, fork, route override) and each
 * invocation (role turn, prompt node). A preference never fails a run; a required
 * level fails only before the run is admitted.
 */
const directories: string[] = []
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })
const usage = { inputTokens: 3, outputTokens: 2, costUsd: 0.01 }
type Evidence = Pick<ExecutorCapabilities, 'effortSupport' | 'supportedEfforts'>
const LISTS_HIGH: Evidence = { effortSupport: 'supported', supportedEfforts: ['low', 'high'] }
const NO_ANSWER: Evidence = { effortSupport: 'unknown', supportedEfforts: null }
const NO_EFFORT: Evidence = { effortSupport: 'unsupported', supportedEfforts: [] }

/** plan (read) then build (write), both on `alpha`, whose effort evidence the test changes while the run exists. */
function fixture(roleEffort: Pick<RuntimeAgentConfig, 'effort' | 'effortMode' | 'escalation'>, options: { promptEngine?: Record<string, unknown>; fixer?: RuntimeAgentConfig } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'effort mode ')); directories.push(root)
  const repository = path.join(root, 'repository'), backlog = path.join(root, 'backlog')
  mkdirSync(repository); mkdirSync(backlog); execFileSync('git', ['init', '-q', repository])
  writeFileSync(path.join(repository, 'source.txt'), 'fixture')
  const context = validatePipelineContext({ schemaVersion: 1, runId: 'effort-mode', backlogRoot: backlog, artifactRoot: repository, artifactRepositoryId: 'repo',
    repositories: [{ id: 'repo', name: 'Repo', path: repository }], ownership: { git: 'host', backlog: 'host', worktrees: 'host' }, specs: [{ id: 'goal', title: 'Build', description: 'Build it' }] })
  const plain = { provider: 'gamma' }
  const config: RuntimeConfig = { schemaVersion: 1, enabled: true, providers: [], agents: { architect: plain, developer: plain, reviewer: plain }, verification: [],
    ...(options.fixer ? { fixer: options.fixer } : {}),
    roles: { planner: { provider: 'alpha', model: 'a-large', ...roleEffort, access: 'read', artifacts: 'none' }, builder: { provider: 'alpha', model: 'a-large', ...roleEffort, access: 'write', artifacts: 'none' } } }
  const state = { evidence: LISTS_HIGH as Evidence, probes: 0, limited: false }
  const calls: Array<{ provider: string; request: AgentRequest }> = []
  const executor = (provider: string) => ({
    capabilities: () => { if (provider === 'alpha') state.probes += 1; return { transport: `${provider}-cli`, continuation: 'unsupported' as const, observedModel: false, observedEffort: false, ...(provider === 'alpha' ? state.evidence : NO_ANSWER) } },
    async execute(request: AgentRequest) {
      calls.push({ provider, request })
      if (state.limited && request.role === 'builder') throw new AgentExecutionError('alpha usage limit reached.', 'provider_limit', { inputTokens: 0, outputTokens: 0, costUsd: 0 })
      return { text: `${request.role} on ${provider}`, usage }
    },
  })
  const registry = () => new ExecutorRegistry().register('alpha', executor('alpha')).register('beta', executor('beta')).register('gamma', executor('gamma'))
  const published = validateWorkflowDefinition({ schemaVersion: 1, id: 'effort-mode', title: 'Effort mode', journal: 'ledger-only', change: 'none', roles: ['planner', 'builder'], entry: 'plan', maxTransitions: 20,
    delivery: { requiresVerified: false },
    nodes: {
      plan: { kind: 'role-turn', params: { roleId: 'planner', prompt: 'Plan' }, ends: { next: 'build', failed: null } },
      build: { kind: 'role-turn', params: { roleId: 'builder', prompt: 'Build', sessionContinuity: 'none' }, ends: { next: options.promptEngine ? 'ask' : 'done', failed: null } },
      ...(options.promptEngine ? { ask: { kind: 'prompt', params: { engine: options.promptEngine, text: 'Summarize', access: 'read', sentinel: 'none' }, ends: { next: 'done', failed: null } } } : {}),
      done: { kind: 'end', params: { outcome: 'success' }, ends: {} },
    } }, validationPieceRegistry(), configuredRoles(config))
  if (!published.ok) throw new Error(JSON.stringify(published.errors))
  const invocations = async () => {
    const database = await RunDatabase.open(path.join(definitionRunDirectory(context), 'run.sqlite'), { readOnly: true })
    try { return database.sqlite.prepare('SELECT role, result_json FROM invocations ORDER BY started_at, ordinal').all().map(row => ({ ledgerRole: row.role, ...JSON.parse(String(row.result_json)) as Record<string, unknown> })) }
    finally { database.close() }
  }
  return { context, config, definition: published.definition, registry, calls, state, directory: definitionRunDirectory(context), invocations }
}
const sent = (calls: Array<{ request: AgentRequest }>) => calls.map(call => [call.request.role, call.request.effort ?? null])

it('a preference the provider cannot confirm never refuses admission or a role turn: the role runs at the provider default and says so', async () => {
  const f = fixture({ effort: 'high', effortMode: 'preference' })
  f.state.evidence = NO_ANSWER
  const events: Array<Record<string, unknown>> = []
  const result = await createRun({ ...f, registry: f.registry(), onEvent: value => events.push(value) })
  expect(result.state.status).toBe('succeeded')
  expect(sent(f.calls)).toEqual([['planner', null], ['builder', null]])
  // The executor is not handed the controls either: it has nothing left to judge.
  expect(f.calls[0].request).not.toHaveProperty('effortMode')
  // Admission asked nothing for a preference: only the invocations read the (memoised) evidence, for the session and for the effort.
  expect(f.state.probes).toBe(f.calls.length * 2)
  // Recorded per role invocation: requested, applied (null = provider default) and why.
  expect(await f.invocations()).toEqual([
    expect.objectContaining({ ledgerRole: 'planner', role: 'planner', requestedEffort: 'high', appliedEffort: null, effortMode: 'preference', effortOutcome: 'provider-default', effortReason: 'unknown', status: 'succeeded' }),
    expect.objectContaining({ ledgerRole: 'builder', role: 'builder', requestedEffort: 'high', appliedEffort: null, effortMode: 'preference', effortOutcome: 'provider-default', effortReason: 'unknown', status: 'succeeded' }),
  ])
  // Visible to the host: the efficiency event of each call and one run-log sentence.
  const measured = events.filter(event => event.type === 'runtime-efficiency-event' && event.kind === 'role-context').map(event => event.payload as Record<string, unknown>)
  expect(measured).toEqual([expect.objectContaining({ role: 'planner', requestedEffort: 'high', appliedEffort: null, effortOutcome: 'provider-default' }), expect.objectContaining({ role: 'builder', appliedEffort: null, effortOutcome: 'provider-default' })])
  const said = events.filter(event => event.type === 'agent-event').map(event => ((event as { event?: { text?: string } }).event?.text) ?? '')
  expect(said.filter(text => text.startsWith('Reasoning effort:'))).toEqual(Array(2).fill("Reasoning effort: requested 'high' (preference), applied provider default (support not confirmed: alpha-cli did not report its effort levels)."))
})

it('a confirmed preference is sent and recorded as applied', async () => {
  const f = fixture({ effort: 'high', effortMode: 'preference' })
  expect((await createRun({ ...f, registry: f.registry() })).state.status).toBe('succeeded')
  expect(sent(f.calls)).toEqual([['planner', 'high'], ['builder', 'high']])
  expect(await f.invocations()).toEqual([
    expect.objectContaining({ requestedEffort: 'high', appliedEffort: 'high', effortMode: 'preference', effortOutcome: 'confirmed' }),
    expect.objectContaining({ requestedEffort: 'high', appliedEffort: 'high', effortMode: 'preference', effortOutcome: 'confirmed' }),
  ])
})

it('a preference survives a probe that stops confirming mid-run, on the escalation tier and for a level the transport does not list', async () => {
  const f = fixture({ effort: 'max', effortMode: 'preference', escalation: { model: 'a-huge', effort: 'ultra' } })
  // Neither level is listed: the transport answers, and the answer is "no".
  expect((await createRun({ ...f, registry: f.registry() })).state.status).toBe('succeeded')
  expect(sent(f.calls)).toEqual([['planner', null], ['builder', null]])
  expect(await f.invocations()).toEqual([expect.objectContaining({ appliedEffort: null, effortReason: 'not-listed' }), expect.objectContaining({ appliedEffort: null, effortReason: 'not-listed' })])
  // The escalation tier carries the same mode (preflight and role routing).
  const admitted = await preflightDefinition({ ...f, registry: f.registry() })
  expect(admitted.request.config.roles!.builder).toMatchObject({ effortMode: 'preference', escalation: { model: 'a-huge', effort: 'ultra' } })
})

it('a required effort is refused at launch, before the run exists or anything is spent', async () => {
  for (const evidence of [NO_ANSWER, NO_EFFORT]) {
    const f = fixture({ effort: 'high' })
    f.state.evidence = evidence
    await expect(createRun({ ...f, registry: f.registry() })).rejects.toMatchObject({ code: 'provider_capability_unsupported', message: expect.stringContaining("effort 'high' is not confirmed for alpha-cli") })
    expect(f.calls).toHaveLength(0)
    expect(existsSync(path.join(f.directory, 'run.sqlite'))).toBe(false)
  }
  // `effortMode: required` is the same contract spelled out.
  const explicit = fixture({ effort: 'high', effortMode: 'required' })
  explicit.state.evidence = NO_ANSWER
  await expect(createRun({ ...explicit, registry: explicit.registry() })).rejects.toMatchObject({ code: 'provider_capability_unsupported' })
})

it('a required effort confirmed at launch does not fail the run later: neither a resume nor an invocation refuses it', async () => {
  const f = fixture({ effort: 'high' })
  f.state.limited = true
  // Launch: confirmed, the planner runs at the level, the builder stops on its usage limit (spend already happened).
  expect((await createRun({ ...f, registry: f.registry() })).state.status).toBe('interrupted')
  expect(sent(f.calls)).toEqual([['planner', 'high'], ['builder', 'high']])
  // The probe cannot answer any more (Codex: `codex debug models` fails and the cache is stale).
  f.state.evidence = NO_ANSWER
  f.state.limited = false
  f.calls.length = 0
  const events: Array<Record<string, unknown>> = []
  const resumed = await resumeRun(f.directory, { registry: f.registry(), onEvent: value => events.push(value) })
  expect(resumed.state.status).toBe('succeeded')
  // The level the launch confirmed is still sent, and the call records that it could not be re-confirmed.
  expect(sent(f.calls)).toEqual([['builder', 'high']])
  expect((await f.invocations()).at(-1)).toMatchObject({ role: 'builder', requestedEffort: 'high', appliedEffort: 'high', effortMode: 'required', effortOutcome: 'unverified', effortReason: 'unknown', status: 'succeeded' })
  expect(events.some(event => event.type === 'agent-event' && String((event as { event?: { text?: string } }).event?.text).includes("'high' applied as confirmed when the run was admitted"))).toBe(true)
})

it('a required effort the transport positively lost after launch runs at the provider default instead of failing the run', async () => {
  const f = fixture({ effort: 'high' })
  f.state.limited = true
  expect((await createRun({ ...f, registry: f.registry() })).state.status).toBe('interrupted')
  f.state.evidence = NO_EFFORT
  f.state.limited = false
  f.calls.length = 0
  expect((await resumeRun(f.directory, { registry: f.registry() })).state.status).toBe('succeeded')
  expect(sent(f.calls)).toEqual([['builder', null]])
  expect((await f.invocations()).at(-1)).toMatchObject({ requestedEffort: 'high', appliedEffort: null, effortMode: 'required', effortOutcome: 'provider-default', effortReason: 'unsupported' })
})

it('preflight: strict for a new run, silent for an admitted one, strict again only for the roles a new override moves', async () => {
  const f = fixture({ effort: 'high' })
  f.state.evidence = NO_ANSWER
  const input = { context: f.context, config: f.config, definition: f.definition }
  await expect(preflightDefinition({ ...input, registry: f.registry() })).rejects.toMatchObject({ code: 'provider_capability_unsupported' })
  f.state.probes = 0
  await expect(preflightDefinition({ ...input, registry: f.registry(), admittedEfforts: {} })).resolves.toMatchObject({ definition: { id: 'effort-mode' } })
  // An admitted run is not probed at all at preflight: its invocations decide.
  expect(f.state.probes).toBe(0)
  await expect(preflightDefinition({ ...input, registry: f.registry(), admittedEfforts: { exceptRoles: ['builder'] } })).rejects.toThrow(/effort 'high' is not confirmed/)
  // A preference is never probed at preflight either.
  const preferred = fixture({ effort: 'high', effortMode: 'preference' })
  preferred.state.evidence = NO_EFFORT
  await expect(preflightDefinition({ context: preferred.context, config: preferred.config, definition: preferred.definition, registry: preferred.registry() })).resolves.toBeTruthy()
  expect(preferred.state.probes).toBe(0)
})

it('preflight confirms the fixer engine with the developer it stands in for, so its effort cannot first fail on a correction round', async () => {
  const roles = fixture({})
  const root = roles.context
  const config: RuntimeConfig = { ...roles.config, agents: { architect: { provider: 'gamma' }, developer: { provider: 'gamma' }, reviewer: { provider: 'gamma' } }, roles: undefined }
  const definition = validateWorkflowDefinition({ schemaVersion: 1, id: 'fixer-effort', title: 'Fixer effort', journal: 'ledger-only', change: 'none', roles: ['developer'], entry: 'build', maxTransitions: 5, delivery: { requiresVerified: false },
    nodes: { build: { kind: 'role-turn', params: { roleId: 'developer', prompt: 'Build' }, ends: { next: 'done', failed: null } }, done: { kind: 'end', params: { outcome: 'success' }, ends: {} } } }, validationPieceRegistry(), configuredRoles(config))
  if (!definition.ok) throw new Error(JSON.stringify(definition.errors))
  roles.state.evidence = NO_ANSWER
  const input = { context: root, definition: definition.definition, registry: roles.registry(), change: 'fixer-effort' }
  await expect(preflightDefinition({ ...input, config: { ...config, fixer: { provider: 'alpha', model: 'a-large', effort: 'high' } } })).rejects.toThrow(/effort 'high' is not confirmed for alpha-cli/)
  await expect(preflightDefinition({ ...input, config: { ...config, fixer: { provider: 'alpha', model: 'a-large', effort: 'high', effortMode: 'preference' } } })).resolves.toBeTruthy()
  await expect(preflightDefinition({ ...input, config: { ...config, fixer: { provider: 'alpha', model: 'a-large' } } })).resolves.toBeTruthy()
})

it('preflight confirms each tier as it is sent: the base effort on the base model, only the escalation effort on the escalation model', async () => {
  const f = fixture({})
  // alpha confirms `high` on its base model only; the escalation model reports nothing.
  const registry = () => {
    const built = f.registry(), alpha = built.get('alpha')
    return built.register('alpha', { execute: alpha.execute, capabilities: model => ({ transport: 'alpha-cli', continuation: 'unsupported', observedModel: false, observedEffort: false, ...(model === 'a-huge' ? NO_ANSWER : LISTS_HIGH) }) })
  }
  const withRoles = (role: Pick<RuntimeAgentConfig, 'effort' | 'effortMode' | 'escalation'>): RuntimeConfig => ({ ...f.config, roles: Object.fromEntries(Object.entries(f.config.roles!).map(([id, value]) => [id, { ...value, ...role }])) })
  const admit = (config: RuntimeConfig, definition = f.definition) => preflightDefinition({ context: f.context, config, definition, registry: registry(), change: 'effort-tiers' })
  // The escalation tier sends no effort (selectRoleRoute): the base level is not judged against its model.
  await expect(admit(withRoles({ effort: 'high', escalation: { model: 'a-huge' } }))).resolves.toBeTruthy()
  // An escalation effort is judged against the escalation model, and a preference is not judged at all.
  await expect(admit(withRoles({ effort: 'high', escalation: { model: 'a-huge', effort: 'high' } }))).rejects.toThrow(/effort 'high' is not confirmed for alpha-cli/)
  await expect(admit(withRoles({ effort: 'high', effortMode: 'preference', escalation: { model: 'a-huge', effort: 'high' } }))).resolves.toBeTruthy()
  // The base tier is still strict on its own model.
  await expect(admit(withRoles({ effort: 'max', escalation: { model: 'a-huge' } }))).rejects.toThrow(/effort 'max' is not confirmed/)
  // The fixer follows the same rule.
  const config: RuntimeConfig = { ...f.config, roles: undefined }
  const published = validateWorkflowDefinition({ schemaVersion: 1, id: 'fixer-tiers', title: 'Fixer tiers', journal: 'ledger-only', change: 'none', roles: ['developer'], entry: 'build', maxTransitions: 5, delivery: { requiresVerified: false },
    nodes: { build: { kind: 'role-turn', params: { roleId: 'developer', prompt: 'Build' }, ends: { next: 'done', failed: null } }, done: { kind: 'end', params: { outcome: 'success' }, ends: {} } } }, validationPieceRegistry(), configuredRoles(config))
  if (!published.ok) throw new Error(JSON.stringify(published.errors))
  await expect(admit({ ...config, fixer: { provider: 'alpha', model: 'a-large', effort: 'high', escalation: { model: 'a-huge' } } }, published.definition)).resolves.toBeTruthy()
  await expect(admit({ ...config, fixer: { provider: 'alpha', model: 'a-large', effort: 'high', escalation: { model: 'a-huge', effort: 'high' } } }, published.definition)).rejects.toThrow(/effort 'high' is not confirmed for alpha-cli/)
})

it('a route override carries the mode: a preferred effort moves the role even when the new transport cannot confirm it', async () => {
  const f = fixture({})
  f.state.limited = true
  expect((await createRun({ ...f, registry: f.registry() })).state.status).toBe('interrupted')
  f.state.limited = false
  f.calls.length = 0
  // beta answers nothing about effort: a required level is refused (nothing recorded), a preference is accepted.
  const move = (requestId: string, route: Record<string, unknown>) => ({ schemaVersion: 1 as const, requestId, routes: { builder: { provider: 'beta', model: 'b-small', ...route } } })
  await expect(resumeRun(f.directory, { registry: f.registry(), routeOverride: parseRouteOverrideRequest(move('strict', { effort: 'high' })) })).rejects.toThrow(/effort 'high' is not confirmed for beta-cli/)
  expect(f.calls).toHaveLength(0)
  const resumed = await resumeRun(f.directory, { registry: f.registry(), routeOverride: parseRouteOverrideRequest(move('preferred', { effort: 'high', effortMode: 'preference' })) })
  expect(resumed.state.status).toBe('succeeded')
  expect(f.calls.map(call => [call.provider, call.request.role, call.request.model, call.request.effort ?? null])).toEqual([['beta', 'builder', 'b-small', null]])
  expect((await f.invocations()).at(-1)).toMatchObject({ provider: 'beta', requestedEffort: 'high', appliedEffort: null, effortMode: 'preference', effortOutcome: 'provider-default' })
  // Every later admission replays the recorded override, mode included.
  const database = await RunDatabase.open(path.join(f.directory, 'run.sqlite'), { readOnly: true })
  try { expect(JSON.parse(String(database.sqlite.prepare("SELECT payload_json FROM events WHERE type='routes_overridden'").get()!.payload_json)).payload.routes.builder).toEqual({ provider: 'beta', model: 'b-small', effort: 'high', effortMode: 'preference' }) }
  finally { database.close() }
})

it('a fork that moves roles confirms only the moved roles; the efforts its source run was admitted with are not judged again', async () => {
  const f = fixture({ effort: 'high' })
  f.state.limited = true
  expect((await createRun({ ...f, registry: f.registry() })).state.status).toBe('interrupted')
  f.state.evidence = NO_ANSWER
  const forked = (runId: string, route: Record<string, unknown>) => forkRun(f.directory, { runId, fromNodePath: 'build', registry: f.registry(),
    routeOverride: parseRouteOverrideRequest({ schemaVersion: 1, requestId: runId, routes: { builder: { provider: 'beta', model: 'b-small', ...route } } }) })
  // The planner keeps `high` on alpha, which no longer answers: that was admitted with the source run.
  await expect(forked('fork-strict', { effort: 'high' })).rejects.toThrow(/effort 'high' is not confirmed for beta-cli/)
  await expect(forked('fork-preferred', { effort: 'high', effortMode: 'preference' })).resolves.toMatchObject({ type: 'runtime-forked', runId: 'fork-preferred' })
})

it('validates the mode on a route override and applies it to built-in roles, custom roles and the fixer', () => {
  const request = (route: Record<string, unknown>) => ({ schemaVersion: 1, requestId: 'x', routes: { developer: { provider: 'claude', ...route } } })
  expect(() => parseRouteOverrideRequest(request({ effort: 'high', effortMode: 'sometimes' }))).toThrow(/effortMode must be preference or required/)
  expect(() => parseRouteOverrideRequest(request({ effortMode: 'preference' }))).toThrow(/needs an effort/)
  expect(parseRouteOverrideRequest(request({ effort: 'high' })).routes.developer).toEqual({ provider: 'claude', effort: 'high' })
  const frozen: RuntimeConfig = { schemaVersion: 1, enabled: true, providers: [{ id: 'claude', kind: 'cli', cli: 'claude' }], verification: [],
    agents: { architect: { provider: 'claude' }, developer: { provider: 'claude', effort: 'low', effortMode: 'preference' }, reviewer: { provider: 'claude' } },
    roles: { auditor: { provider: 'claude', access: 'read', artifacts: 'none' } }, fixer: { provider: 'claude' } }
  const route = { provider: 'claude', model: 'opus', effort: 'high', effortMode: 'preference' }
  const moved = applyRouteOverrides(frozen, [parseRouteOverrideRequest({ schemaVersion: 1, requestId: 'x', routes: { developer: route, auditor: route, fixer: route } })])
  expect(moved.agents.developer).toEqual(route)
  expect(moved.roles!.auditor).toEqual({ ...route, access: 'read', artifacts: 'none' })
  expect(moved.fixer).toEqual(route)
  // A moved role does not inherit the mode of the effort it left behind.
  expect(applyRouteOverrides(frozen, [parseRouteOverrideRequest(request({ effort: 'high' }))]).agents.developer).toEqual({ provider: 'claude', effort: 'high' })
})

it('a prompt node engine carries the mode: preferred runs at the provider default, required is refused at launch', async () => {
  const preferred = fixture({}, { promptEngine: { provider: 'alpha', model: 'a-large', effort: 'high', effortMode: 'preference' } })
  preferred.state.evidence = NO_ANSWER
  const events: Array<Record<string, unknown>> = []
  expect((await createRun({ ...preferred, registry: preferred.registry(), onEvent: value => events.push(value) })).state.status).toBe('succeeded')
  expect(preferred.calls.at(-1)!.request).toMatchObject({ role: 'prompt', model: 'a-large' })
  expect(preferred.calls.at(-1)!.request.effort).toBeUndefined()
  expect((await preferred.invocations()).at(-1)).toMatchObject({ role: 'prompt', requestedEffort: 'high', appliedEffort: null, effortMode: 'preference', effortOutcome: 'provider-default', effortReason: 'unknown' })
  expect(events.some(event => event.type === 'agent-event' && JSON.stringify(event).includes("requested 'high' (preference), applied provider default"))).toBe(true)
  const required = fixture({}, { promptEngine: { provider: 'alpha', model: 'a-large', effort: 'high' } })
  required.state.evidence = NO_ANSWER
  await expect(createRun({ ...required, registry: required.registry() })).rejects.toMatchObject({ code: 'provider_capability_unsupported' })
  expect(required.calls).toHaveLength(0)
  // Confirmed at launch, unanswered at the prompt: still sent, recorded as unverified.
  const kept = fixture({}, { promptEngine: { provider: 'alpha', model: 'a-large', effort: 'high' } })
  const registry = kept.registry()
  const original = registry.get('alpha').execute.bind(registry.get('alpha'))
  registry.register('alpha', { capabilities: registry.get('alpha').capabilities, execute: async request => { const result = await original(request); if (request.role === 'builder') kept.state.evidence = NO_ANSWER; return result } })
  expect((await createRun({ ...kept, registry })).state.status).toBe('succeeded')
  expect(kept.calls.at(-1)!.request.effort).toBe('high')
  expect((await kept.invocations()).at(-1)).toMatchObject({ role: 'prompt', appliedEffort: 'high', effortOutcome: 'unverified' })
  // The definition schema knows the two modes and nothing else.
  const { version: _version, ...draft } = preferred.definition
  const invalid = validateWorkflowDefinition({ ...draft, nodes: { ...draft.nodes, ask: { ...draft.nodes.ask, params: { ...draft.nodes.ask.params, engine: { provider: 'alpha', effort: 'high', effortMode: 'maybe' } } } } }, validationPieceRegistry(), configuredRoles(preferred.config))
  expect(invalid.ok).toBe(false)
})

it('the configuration accepts the mode only where it qualifies an effort', () => {
  const config = (developer: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ schemaVersion: 1, enabled: true, providers: [{ id: 'claude', kind: 'cli', cli: 'claude' }], verification: [],
    agents: { architect: { provider: 'claude' }, developer: { provider: 'claude', ...developer }, reviewer: { provider: 'claude' } }, ...extra })
  expect(normalizeRuntimeConfig(config({ effort: 'high', effortMode: 'preference' })).agents.developer).toEqual({ provider: 'claude', effort: 'high', effortMode: 'preference' })
  expect(normalizeRuntimeConfig(config({ effort: 'high', effortMode: 'required' })).agents.developer.effortMode).toBe('required')
  expect(normalizeRuntimeConfig(config({ model: 'sonnet', effortMode: 'preference', escalation: { model: 'opus', effort: 'high' } })).agents.developer.effortMode).toBe('preference')
  expect(normalizeRuntimeConfig(config({}, { fixer: { provider: 'claude', effort: 'high', effortMode: 'preference' } })).fixer).toEqual({ provider: 'claude', effort: 'high', effortMode: 'preference' })
  expect(() => normalizeRuntimeConfig(config({ effort: 'high', effortMode: 'sometimes' }))).toThrow(/effortMode/)
  expect(() => normalizeRuntimeConfig(config({ effortMode: 'preference' }))).toThrow(/requires an effort/)
  // A configuration without the field is unchanged: an older host keeps working as before.
  expect(normalizeRuntimeConfig(config({ effort: 'high' })).agents.developer).toEqual({ provider: 'claude', effort: 'high' })
})

it('the legacy workflow admission follows the same rule, fixer included', async () => {
  const f = fixture({})
  f.state.evidence = NO_ANSWER
  const config = (developer: RuntimeAgentConfig, fixer?: RuntimeAgentConfig): RuntimeConfig => ({ schemaVersion: 1, enabled: true, providers: [], verification: [],
    agents: { architect: { provider: 'gamma' }, developer, reviewer: { provider: 'gamma' } }, ...(fixer ? { fixer } : {}) })
  const admit = (value: RuntimeConfig, admittedEfforts?: boolean) => preflightCoreWorkflow({ context: f.context, change: 'effort-mode', config: value, registry: f.registry(), ...(admittedEfforts ? { admittedEfforts } : {}) })
  await expect(admit(config({ provider: 'alpha', model: 'a-large', effort: 'high' }))).rejects.toThrow(/effort 'high' is not confirmed/)
  await expect(admit(config({ provider: 'alpha', model: 'a-large', effort: 'high', effortMode: 'preference' }))).resolves.toBeTruthy()
  await expect(admit(config({ provider: 'alpha', model: 'a-large', effortMode: 'preference', escalation: { model: 'a-huge', effort: 'high' } }))).resolves.toBeTruthy()
  // A resume (the run was admitted when it started) does not judge the level again.
  await expect(admit(config({ provider: 'alpha', model: 'a-large', effort: 'high' }), true)).resolves.toBeTruthy()
  await expect(admit(config({ provider: 'gamma' }, { provider: 'alpha', model: 'a-large', effort: 'high' }))).rejects.toThrow(/effort 'high' is not confirmed/)
  await expect(admit(config({ provider: 'gamma' }, { provider: 'alpha', model: 'a-large', effort: 'high', effortMode: 'preference' }))).resolves.toBeTruthy()
})

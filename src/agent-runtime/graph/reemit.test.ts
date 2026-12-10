import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { PipelineContext } from '../../pipeline/pipeline-state.js'
import { AgentExecutionError, type AgentEvent, type AgentRequest, type AgentResult, type RuntimeConfig } from '../executor-types.js'
import { ExecutorRegistry } from '../executors.js'
import type { ProviderInvocation } from '../efficiency-types.js'
import type { WorkflowStepContext } from '../workflow-types.js'
import { REVIEW_ASPECTS } from './review-policy.js'
import { REVIEW_OUTPUT_SCHEMA } from '../prompts.js'
import { reemitPrompt, reemitSchema, REEMIT_IDLE_TIMEOUT_MS, REEMIT_ROUTE_REASON, REEMIT_TIMEOUT_MS, ungroundedFields } from './reemit.js'
import { createRoleInvoker } from './roles.js'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

const REVIEW_SCHEMA = { type: 'object', additionalProperties: false, required: ['approved', 'verdict', 'score', 'issues'],
  properties: { approved: { type: 'boolean' }, verdict: { enum: ['approve', 'request-changes'] }, score: { type: 'integer' }, issues: { type: 'array', items: { type: 'string' } }, summary: { type: 'string' } } }
/** The role's own acceptance, standing in for role-turn's ajv validation: strict on properties, enum and types. */
function accept(output: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!output) throw new Error('Invalid structured role response: missing object')
  for (const key of Object.keys(output)) if (!(key in REVIEW_SCHEMA.properties)) throw new Error('Invalid structured role response: data must NOT have additional properties')
  for (const key of REVIEW_SCHEMA.required) if (!(key in output)) throw new Error(`Invalid structured role response: data must have required property '${key}'`)
  if (typeof output.approved !== 'boolean') throw new Error('Invalid structured role response: data/approved must be boolean')
  if (!REVIEW_SCHEMA.properties.verdict.enum.includes(String(output.verdict))) throw new Error('Invalid structured role response: data/verdict must be equal to one of the allowed values')
  return output
}
const wrapped = (result: Record<string, unknown>, impossible: string[] = []): string => JSON.stringify({ impossible, result })
const EXTRA = '{"approved":false,"verdict":"request-changes","score":40,"issues":["Missing test for the empty list"],"confidence":"high"}'

function fixture(run: (request: AgentRequest, call: number) => string | AgentResult, options: { budget?: { maxTokens?: number }; signal?: AbortSignal; resilience?: RuntimeConfig['resilience']; verification?: RuntimeConfig['verification'] } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'reemit-')); roots.push(root)
  const context: PipelineContext = { schemaVersion: 1, runId: 'run', backlogRoot: root, artifactRoot: root, artifactRepositoryId: 'repo', repositories: [{ id: 'repo', name: 'Repo', path: root }], specs: [{ id: 1, title: 'Feature', description: 'Preserve behavior', acceptanceCriteria: ['Required behavior'] }], ownership: { git: 'host', backlog: 'host', worktrees: 'host' } }
  const role = { provider: 'fixture', model: 'base' }
  const config: RuntimeConfig = { schemaVersion: 1, enabled: true, providers: [], agents: { architect: role, developer: role, reviewer: role }, verification: options.verification ?? [], resilience: 'resilience' in options ? options.resilience : { structuredReemit: true } }
  const calls: AgentRequest[] = [], invocations: ProviderInvocation[] = [], usage: unknown[] = [], events: Array<{ role: string; event: AgentEvent }> = []
  const registry = new ExecutorRegistry().register('fixture', {
    capabilities: () => ({ transport: 'fixture', continuation: 'supported', effortSupport: 'unsupported', supportedEfforts: [], observedModel: false, observedEffort: false }),
    execute: async request => {
      calls.push(request)
      const value = run(request, calls.length)
      return typeof value === 'string' ? { text: value, sessionId: `session-${calls.length}`, usage: { inputTokens: 5, outputTokens: 3, costUsd: 0 } } : value
    },
  })
  const step = { attemptId: 'attempt-1', checkpoint: { history: [] }, signal: options.signal ?? new AbortController().signal, remainingBudget: () => options.budget ?? {},
    reportUsage: (value: unknown) => { usage.push(value) }, reportInvocation: async (invocation: ProviderInvocation) => { invocations.push(invocation) } } as unknown as WorkflowStepContext
  const invoke = createRoleInvoker({ context, config, registry, onAgentEvent: (eventRole, event) => events.push({ role: eventRole, event }) })
  const review = (role: 'reviewer' | 'developer' = 'reviewer') => invoke(role, step, { prompt: 'FULL REVIEW', structured: true, outputSchema: REVIEW_SCHEMA }, accept)
  return { root, calls, invocations, usage, events, step, invoke, review }
}

describe('fail-closed grounding of a re-emitted reply', () => {
  const reply = 'The change is not ready. approved: false. Verdict: request-changes. Score 40 out of 100.'
  it('accepts verdicts the reply states', () => {
    expect(ungroundedFields({ approved: false, verdict: 'request-changes', score: 40 }, REVIEW_SCHEMA, reply)).toEqual([])
    // A false boolean is a verdict too (`blocking: false`): it needs the reply to state it.
    expect(ungroundedFields({ approved: false }, REVIEW_SCHEMA, 'no verdict here')).toEqual(['approved'])
    expect(ungroundedFields({ approved: false }, REVIEW_SCHEMA, 'approved: false, although approved: true was close')).toEqual(['approved'])
  })
  it('refuses an approval, a decision or a score the reply never wrote', () => {
    expect(ungroundedFields({ approved: true }, REVIEW_SCHEMA, 'Looks fine to me overall.')).toEqual(['approved'])
    expect(ungroundedFields({ verdict: 'approve' }, REVIEW_SCHEMA, 'I would approve-with-nits this.')).toEqual(['verdict'])
    expect(ungroundedFields({ verdict: 'approve' }, REVIEW_SCHEMA, 'Verdict: APPROVE.')).toEqual([])
    expect(ungroundedFields({ score: 85 }, REVIEW_SCHEMA, 'Quality is around 185 or 85.5 points')).toEqual(['score'])
    expect(ungroundedFields({ score: 85 }, REVIEW_SCHEMA, 'score: 85.')).toEqual([])
  })
  it('does not take the property name for an approval, nor a reply that says both', () => {
    // The reply names the field but states it false (or states nothing): an approval nobody wrote.
    expect(ungroundedFields({ approved: true }, REVIEW_SCHEMA, '{"approved":false,"verdict":"request-changes","confidence":"high"}')).toEqual(['approved'])
    expect(ungroundedFields({ approved: true }, REVIEW_SCHEMA, '{"approved":"wrong"}')).toEqual(['approved'])
    expect(ungroundedFields({ approved: true }, REVIEW_SCHEMA, 'Whether this is approved depends on the tests.')).toEqual(['approved'])
    expect(ungroundedFields({ approved: true }, REVIEW_SCHEMA, 'approved: true at first, but then approved: false')).toEqual(['approved'])
    for (const stated of ['{"approved":true,"extra":1}', "approved = 'yes'", '**approved**: true', 'Approved is true.']) expect(ungroundedFields({ approved: true }, REVIEW_SCHEMA, stated), stated).toEqual([])
  })
  it('refuses an enumerated decision when the reply names more than one', () => {
    expect(ungroundedFields({ verdict: 'approve' }, REVIEW_SCHEMA, 'Verdict: request-changes. I would approve once the test exists.')).toEqual(['verdict'])
    expect(ungroundedFields({ verdict: 'request-changes' }, REVIEW_SCHEMA, 'Verdict: request-changes. I would approve once the test exists.')).toEqual(['verdict'])
  })
  it('leaves free text to the role schema, and nothing else', () => {
    expect(ungroundedFields({ summary: 'anything' }, REVIEW_SCHEMA, '')).toEqual([])
    // A boolean the schema does not describe is still a verdict nobody wrote.
    expect(ungroundedFields({ summary: 'anything', unknown: true }, REVIEW_SCHEMA, '')).toEqual(['unknown'])
  })
  it('grounds a list by the list the reply holds: none dropped, none added, none invented from prose', () => {
    const source = '{"approved":true,"score":82,"issues":["missing test for X","no error path"],"note":1}'
    expect(ungroundedFields({ approved: true, score: 82, issues: ['missing test for X', 'no error path'] }, REVIEW_SCHEMA, source)).toEqual([])
    // The findings were dropped: an empty list is a verdict the reply never gave.
    expect(ungroundedFields({ approved: true, score: 82, issues: [] }, REVIEW_SCHEMA, source)).toEqual(['issues'])
    expect(ungroundedFields({ approved: true, score: 82, issues: ['missing test for X'] }, REVIEW_SCHEMA, source)).toEqual(['issues'])
    expect(ungroundedFields({ approved: true, score: 82, issues: ['a', 'b', 'c'] }, REVIEW_SCHEMA, source)).toEqual(['issues'])
    // A list the reply does not hold at all, or a reply in prose (nothing to count): never grounded.
    expect(ungroundedFields({ issues: [] }, REVIEW_SCHEMA, '{"approved":true}')).toEqual(['issues'])
    expect(ungroundedFields({ issues: [] }, REVIEW_SCHEMA, 'approved: true. There are no issues.')).toEqual(['issues'])
    expect(ungroundedFields({ issues: [] }, REVIEW_SCHEMA, '{"approved":true,"issues":[]}')).toEqual([])
  })
  it('grounds nested verdicts with the real reviewer schema: invented aspect scores, statuses and flags are refused', () => {
    const aspects = Object.fromEntries(REVIEW_ASPECTS.map(name => [name, 90]))
    const criterion = { specId: '1', criterionIndex: 0, status: 'met', evidence: ['src/cart.test.ts'] }
    const acceptance = { criteria: [criterion], checks: [], findings: [] }
    const full = { approved: true, summary: 'ok', issues: [], score: 82, aspects, acceptance }
    // The reply held everything, with one property the schema does not have.
    expect(ungroundedFields(full, REVIEW_OUTPUT_SCHEMA, JSON.stringify({ ...full, confidence: 'high' }))).toEqual([])
    // The reply had no aspects: the scores the policy thresholds read were made up.
    const { aspects: _dropped, ...withoutAspects } = full
    expect(ungroundedFields(full, REVIEW_OUTPUT_SCHEMA, JSON.stringify(withoutAspects))).toEqual(REVIEW_ASPECTS.map(name => 'aspects.' + name))
    // One aspect score raised, one criterion status changed, one criterion dropped.
    expect(ungroundedFields({ ...full, aspects: { ...aspects, [REVIEW_ASPECTS[0]!]: 95 } }, REVIEW_OUTPUT_SCHEMA, JSON.stringify(full))).toEqual(['aspects.' + REVIEW_ASPECTS[0]])
    expect(ungroundedFields(full, REVIEW_OUTPUT_SCHEMA, JSON.stringify({ ...full, acceptance: { ...acceptance, criteria: [{ ...criterion, status: 'pending' }] } }))).toEqual(['acceptance.criteria[0].status'])
    expect(ungroundedFields({ ...full, acceptance: { ...acceptance, criteria: [] } }, REVIEW_OUTPUT_SCHEMA, JSON.stringify(full))).toEqual(['acceptance.criteria'])
    // A nested value inside a JSON reply is never grounded by a word elsewhere in it.
    expect(ungroundedFields(full, REVIEW_OUTPUT_SCHEMA, JSON.stringify({ ...full, acceptance: { ...acceptance, criteria: [{ ...criterion, status: 'pending', evidence: ['status: met'] }] } }))).toEqual(['acceptance.criteria[0].status'])
    // A reply in prose grounds a nested number only next to its name.
    expect(ungroundedFields({ aspects: { [REVIEW_ASPECTS[0]!]: 90 } }, REVIEW_OUTPUT_SCHEMA, `Scores: ${REVIEW_ASPECTS[0]}: 90.`)).toEqual([])
    expect(ungroundedFields({ aspects: { [REVIEW_ASPECTS[0]!]: 90 } }, REVIEW_OUTPUT_SCHEMA, 'Overall about 90.')).toEqual(['aspects.' + REVIEW_ASPECTS[0]])
  })
  it('wraps the role schema so the turn can say what it cannot fill, and says so in its prompt', () => {
    expect(reemitSchema(REVIEW_SCHEMA)).toEqual({ type: 'object', additionalProperties: false, required: ['impossible'], properties: { impossible: { type: 'array', items: { type: 'string' } }, result: REVIEW_SCHEMA } })
    const prompt = reemitPrompt('reviewer', REVIEW_SCHEMA, reply, 'data must NOT have additional properties')
    expect(prompt).toContain('You do not do the reviewer task')
    expect(prompt).toContain('must NOT be guessed')
    expect(prompt).toContain('must NOT be mapped to another value')
    expect(prompt).toContain('Every element of a list in the reply stays in the result')
    expect(prompt).toContain(reply)
    // A huge reply is bounded, keeping its head and its tail.
    const long = reemitPrompt('reviewer', REVIEW_SCHEMA, 'HEAD' + 'x'.repeat(400_000) + 'TAIL', 'p')
    expect(long.length).toBeLessThan(110_000)
    expect(long).toContain('HEAD')
    expect(long).toContain('TAIL')
  })
})

describe('the fresh re-emit turn after a failed repair (capability structuredReemit)', () => {
  it('stays invalid when the re-emit drops the findings of the reply, even though approval and score are stated', async () => {
    // The reviewer wrote its findings in a shape the schema refuses; the re-emit "fixes" it by leaving them out.
    const reply = '{"approved":true,"verdict":"approve","score":82,"issues":["missing test for X"],"confidence":"high"}'
    const f = fixture((_request, call) => call <= 2 ? reply : wrapped({ approved: true, verdict: 'approve', score: 82, issues: [] }))
    const outcome = await f.review()
    expect(outcome).toMatchObject({ ok: false, error: expect.stringContaining('Invalid structured role response') })
    expect(outcome).not.toHaveProperty('reemitted')
    expect(f.calls).toHaveLength(3)
  })

  it('re-emits a still-invalid reply once, read-only and in a fresh session, and accepts it only through the role\'s own validation', async () => {
    const f = fixture((_request, call) => call <= 2 ? EXTRA : wrapped({ approved: false, verdict: 'request-changes', score: 40, issues: ['Missing test for the empty list'] }))
    const outcome = await f.review()
    expect(outcome).toMatchObject({ ok: true, reemitted: true, value: { approved: false, verdict: 'request-changes', score: 40, issues: ['Missing test for the empty list'] } })
    expect(f.calls).toHaveLength(3)
    // Turn 2 is the existing in-session repair.
    expect(f.calls[1]).toMatchObject({ resumeSessionId: 'session-1' })
    // Turn 3: no session, no role instructions, no artifacts, no OpenSpec binding, read access.
    const reemit = f.calls[2]!
    expect(reemit).toMatchObject({ role: 'reviewer', access: 'read', artifacts: 'none', instructions: 'none', outputSchema: reemitSchema(REVIEW_SCHEMA) })
    expect(reemit.resumeSessionId).toBeUndefined()
    expect(reemit.openspec).toBeUndefined()
    expect(reemit.prompt).toContain(EXTRA)
    expect(reemit.prompt).not.toContain('FULL REVIEW')
    // The role keeps its own session: a later turn never resumes the formatter's.
    expect(outcome.ok && outcome.result.sessionId).toBe('session-2')
    // The extra turn is on the record: its usage, its invocation and a line in the run log.
    expect(f.usage).toHaveLength(3)
    expect(f.invocations[2]).toMatchObject({ kind: 'repair', routeReason: REEMIT_ROUTE_REASON, status: 'succeeded', provider: 'fixture', model: 'base' })
    expect(f.events.map(item => item.event.text ?? '').join('\n')).toContain('asking a fresh read-only session to re-emit that reply in the schema, with no new work')
  })

  it('never runs longer than the role turn it serves, and stays bounded when that turn has no limit', async () => {
    const answer = (_request: AgentRequest, call: number) => call <= 2 ? EXTRA : wrapped({ approved: false, verdict: 'request-changes', score: 40, issues: ['Missing test for the empty list'] })
    const tight = fixture(answer)
    await tight.invoke('reviewer', tight.step, { prompt: 'FULL REVIEW', structured: true, outputSchema: REVIEW_SCHEMA, timeoutMs: 60_000, idleTimeoutMs: 0 }, accept)
    expect(tight.calls[2]).toMatchObject({ timeoutMs: 60_000, idleTimeoutMs: REEMIT_IDLE_TIMEOUT_MS })
    const open = fixture(answer)
    await open.review()
    expect(open.calls[2]).toMatchObject({ timeoutMs: REEMIT_TIMEOUT_MS, idleTimeoutMs: REEMIT_IDLE_TIMEOUT_MS })
  })

  it('is read-only for a write role too', async () => {
    const f = fixture((_request, call) => call <= 2 ? EXTRA : wrapped({ approved: false, verdict: 'request-changes', score: 40, issues: ['Missing test for the empty list'] }))
    expect(await f.review('developer')).toMatchObject({ ok: true, reemitted: true })
    expect(f.calls[0]).toMatchObject({ access: 'write' })
    expect(f.calls[2]).toMatchObject({ role: 'developer', access: 'read', artifacts: 'none', instructions: 'none' })
  })

  it('is opt-in: without resilience.structuredReemit the reply is invalid after its repair turn, as before the capability', async () => {
    for (const resilience of [undefined, {}, { structuredReemit: false }, { launchRetry: true }]) {
      const f = fixture(() => EXTRA, { resilience })
      const outcome = await f.review()
      expect(outcome).toMatchObject({ ok: false })
      expect(outcome).not.toHaveProperty('code')
      expect(f.calls).toHaveLength(2)
    }
  })

  it('passes the tool window to a role turn only when resilience.toolIdleWindow asks for it', async () => {
    const valid = '{"approved":false,"verdict":"request-changes","score":40,"issues":[]}'
    const off = fixture(() => valid)
    await off.review()
    expect(off.calls[0]).not.toHaveProperty('toolIdleTimeoutMs')
    // Default idle limit 15 min; the longest check is the default 15 min: 17 min with the margin.
    const on = fixture(() => valid, { resilience: { toolIdleWindow: true } })
    await on.review()
    expect(on.calls[0]!.toolIdleTimeoutMs).toBe(17 * 60_000)
    // A longer configured check widens it, up to the hard ceiling of 60 min.
    const long = fixture(() => valid, { resilience: { toolIdleWindow: true }, verification: [{ repositoryId: 'repo', command: 'npm', args: ['test'], timeoutMs: 40 * 60_000 }] })
    await long.review()
    expect(long.calls[0]!.toolIdleTimeoutMs).toBe(42 * 60_000)
    const capped = fixture(() => valid, { resilience: { toolIdleWindow: true }, verification: [{ repositoryId: 'repo', command: 'npm', args: ['test'], timeoutMs: 3 * 60 * 60_000 }] })
    await capped.review()
    expect(capped.calls[0]!.toolIdleTimeoutMs).toBe(60 * 60_000)
  })

  it('does not mark a reply the repair turn fixed', async () => {
    const f = fixture((_request, call) => call === 1 ? EXTRA : '{"approved":false,"verdict":"request-changes","score":40,"issues":[]}')
    const outcome = await f.review()
    expect(outcome.ok).toBe(true)
    expect(outcome).not.toHaveProperty('reemitted')
    expect(f.calls).toHaveLength(2)
  })

  it('fails closed when the reply states no verdict: invalid, never approved', async () => {
    const vague = 'Looks mostly fine to me, a couple of nits.'
    const f = fixture((_request, call) => call <= 2 ? vague : JSON.stringify({ impossible: ['approved', 'verdict', 'score'] }))
    const outcome = await f.review()
    expect(outcome).toEqual({ ok: false, error: expect.stringContaining('Invalid structured role response') })
    expect(f.calls).toHaveLength(3)
    expect(f.events.map(item => item.event.text ?? '').join('\n')).toContain('the reply does not state approved, verdict, score')
  })

  it('refuses a verdict the re-emit turn invented, whatever it claims', async () => {
    const vague = 'Looks mostly fine to me, a couple of nits.'
    const f = fixture((_request, call) => call <= 2 ? vague : wrapped({ approved: true, verdict: 'approve', score: 90, issues: [] }))
    const outcome = await f.review()
    expect(outcome.ok).toBe(false)
    expect(f.events.map(item => item.event.text ?? '').join('\n')).toContain('is not stated in the reply it came from')
  })

  it('refuses a value mapped into the enumeration: no coercion', async () => {
    const offEnum = '{"approved":false,"verdict":"approve-with-nits","score":70,"issues":[]}'
    const f = fixture((_request, call) => call <= 2 ? offEnum : wrapped({ approved: false, verdict: 'approve', score: 70, issues: [] }))
    expect((await f.review()).ok).toBe(false)
    expect(f.calls).toHaveLength(3)
  })

  it('declares the reply invalid when the re-emitted object still fails the role schema, with no fourth turn', async () => {
    const f = fixture((_request, call) => call <= 2 ? EXTRA : wrapped({ approved: false, verdict: 'request-changes', score: 40, issues: [], confidence: 'high' }))
    const outcome = await f.review()
    expect(outcome).toEqual({ ok: false, error: 'Invalid structured role response: data must NOT have additional properties' })
    expect(f.calls).toHaveLength(3)
  })

  it.each([
    ['an answer that is not the wrapper', EXTRA],
    ['an answer that is not JSON', 'I cannot do that.'],
    ['a wrapper without a result', '{"impossible":[]}'],
  ])('declares the reply invalid on %s', async (_name, answer) => {
    const f = fixture((_request, call) => call <= 2 ? EXTRA : answer)
    expect(await f.review()).toEqual({ ok: false, error: 'Invalid structured role response: data must NOT have additional properties' })
    expect(f.calls).toHaveLength(3)
  })

  it.each(['provider_unavailable', 'launch_failed', 'provider_capability_unsupported', 'idle_timeout'])('leaves the reply invalid, with its own cause, when the re-emit turn itself fails (%s)', async code => {
    const f = fixture((_request, call) => { if (call === 3) throw new AgentExecutionError('re-emit transport failed', code, { inputTokens: 2, outputTokens: 0, costUsd: 0 }); return EXTRA })
    const outcome = await f.review()
    // The cause stays the invalid reply (invalid_role_output upstream), not the helper turn's transport.
    expect(outcome).toEqual({ ok: false, error: 'Invalid structured role response: data must NOT have additional properties' })
    expect(f.invocations[2]).toMatchObject({ status: 'failed', routeReason: REEMIT_ROUTE_REASON })
    expect(f.usage).toHaveLength(3)
  })

  it('stops with the run when the re-emit turn is cancelled', async () => {
    const f = fixture((_request, call) => { if (call === 3) throw new AgentExecutionError('Agent cancelled', 'aborted'); return EXTRA })
    expect(await f.review()).toEqual({ ok: false, error: 'Agent cancelled', code: 'aborted' })
  })

  it('does not re-emit an ambiguous turn that submitted several different results', async () => {
    const f = fixture(() => ({ text: '{"approved":true,"verdict":"approve","score":0,"issues":[]}', structured: { approved: true, verdict: 'approve', score: 0, issues: [] }, structuredResults: 2, sessionId: 's', usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }))
    const outcome = await f.review()
    expect(outcome).toEqual({ ok: false, error: expect.stringContaining('Duplicate structured results') })
    expect(f.calls).toHaveLength(2)
  })

  it('needs a schema to re-emit into, and budget to spend', async () => {
    const plain = fixture(() => 'not json at all')
    expect((await plain.invoke('reviewer', plain.step, { prompt: 'FULL REVIEW', structured: true }, accept)).ok).toBe(false)
    expect(plain.calls).toHaveLength(2)
    let spent = false
    const broke = fixture(() => { spent = true; return EXTRA }, { budget: {} })
    // The budget runs out after the repair turn: the re-emit turn is not started.
    const step = { ...broke.step, remainingBudget: () => broke.calls.length >= 2 ? { maxTokens: 0 } : {} } as WorkflowStepContext
    expect(await broke.invoke('reviewer', step, { prompt: 'FULL REVIEW', structured: true, outputSchema: REVIEW_SCHEMA }, accept)).toEqual({ ok: false, error: 'Invalid structured role response: data must NOT have additional properties' })
    expect(spent).toBe(true)
    expect(broke.calls).toHaveLength(2)
  })
})

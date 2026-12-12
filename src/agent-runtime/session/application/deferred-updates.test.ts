import { describe, expect, it } from 'vitest'

import type { SessionEventBody } from '../domain/events.js'
import { DEFAULT_LIMITS } from '../domain/policy.js'
import { FakeClock, SequentialIds } from '../testing/fake-clock.js'
import { MemoryJournal } from '../testing/memory-journal.js'
import { ScriptedDriverFactory, catalogOf, descriptor, type ScriptedDriverSession } from '../testing/scripted-driver.js'
import { SessionService } from './session-service.js'

const tick = () => new Promise((resolve) => setImmediate(resolve))

function setup(journal = new MemoryJournal(), clock = new FakeClock()) {
  const factory = new ScriptedDriverFactory(descriptor('claude-like'))
  const service = new SessionService({ journal, drivers: catalogOf(factory), clock, ids: new SequentialIds(), interruptGraceMs: 1_000 })
  const events = (sessionId: string) => journal.events(sessionId).map((envelope) => envelope.event)
  const updates = (sessionId: string) => events(sessionId)
    .filter((event): event is Extract<SessionEventBody, { type: 'session.updated' }> & { at: string } => event.type === 'session.updated')
    .map((event) => [event.outcome, event.reason ?? null])
  return { journal, clock, factory, service, events, updates }
}

type Ctx = ReturnType<typeof setup>

/** The user's turn launched a background sub-agent and the provider continued on its own. */
async function autonomousWork(ctx: Ctx) {
  const { sessionId } = await ctx.service.open({ driver: 'claude-like', model: 'm', cwd: '/r', systemPrompt: 'v1', policy: { subagents: 'enabled' } })
  await ctx.service.send(sessionId, { inputId: 'u1', text: 'work all night', delivery: 'queue' })
  const driver = ctx.factory.last
  driver.emit(
    { kind: 'input.receipt', inputId: 'u1', state: 'started' },
    { kind: 'turn.started', trigger: 'input', inputIds: ['u1'] },
    { kind: 'subagent.started', subagentId: 'a1', parentId: null, agentKind: 'background', description: 'Long job' },
    { kind: 'turn.completed', status: 'completed', text: 'LAUNCHED', usage: {} },
    { kind: 'turn.started', trigger: 'continuation', inputIds: [] },
  )
  return { sessionId, driver }
}

function userTurn(driver: ScriptedDriverSession, inputId: string) {
  driver.emit(
    { kind: 'input.receipt', inputId, state: 'started' },
    { kind: 'turn.started', trigger: 'input', inputIds: [inputId] },
    { kind: 'turn.completed', status: 'completed', text: 'ok', usage: {} },
  )
}

describe('deferred updates are never stranded', () => {
  const endings: Array<[string, (ctx: Ctx, sessionId: string, driver: ScriptedDriverSession) => Promise<void>]> = [
    ['a stalled turn', async (ctx) => { ctx.clock.advance(DEFAULT_LIMITS.turnInactivityMs); await tick() }],
    ['a provider crash', async (_ctx, _sessionId, driver) => { driver.emit({ kind: 'process.exited', exitCode: 1, signal: null }) }],
    ['a host stop of the sub-agents', async (ctx, sessionId) => { await ctx.service.stopSubagents(sessionId) }],
    ['a host shutdown', async (ctx) => { await ctx.service.shutdown() }],
  ]

  for (const [ending, end] of endings) {
    it(`applies a change deferred during autonomous work after ${ending}`, async () => {
      const ctx = setup()
      const { sessionId, driver } = await autonomousWork(ctx)
      expect(await ctx.service.update(sessionId, { systemPrompt: 'v2' })).toEqual({ outcome: 'deferred' })
      expect(ctx.service.snapshot(sessionId).pendingUpdate).toEqual({ systemPrompt: 'v2' })

      await end(ctx, sessionId, driver)

      const events = ctx.events(sessionId)
      const processEnd = events.map((event) => event.type).lastIndexOf('session.process')
      const applied = events.findIndex((event) => event.type === 'session.updated' && event.outcome === 'applied')
      expect(applied).toBeGreaterThan(processEnd)
      expect(ctx.updates(sessionId)).toEqual([['deferred', null], ['applied', null]])
      const snapshot = ctx.service.snapshot(sessionId)
      expect(snapshot.systemPrompt).toBe('v2')
      expect(snapshot).not.toHaveProperty('pendingUpdate')
    })
  }

  it('applies a change deferred behind background sub-agents when the background cap retires the process (live reproduction)', async () => {
    const ctx = setup()
    const backgroundMaxMs = 30 * 60_000
    const { sessionId } = await ctx.service.open({ driver: 'claude-like', model: 'm', cwd: '/r', systemPrompt: 'v1', policy: { subagents: 'enabled', limits: { backgroundMaxMs } } })
    await ctx.service.send(sessionId, { inputId: 'u1', text: 'work all night', delivery: 'queue' })
    const driver = ctx.factory.last
    driver.emit(
      { kind: 'input.receipt', inputId: 'u1', state: 'started' },
      { kind: 'turn.started', trigger: 'input', inputIds: ['u1'] },
      { kind: 'subagent.started', subagentId: 'a1', parentId: null, agentKind: 'background', description: 'Long job' },
      { kind: 'turn.completed', status: 'completed', text: 'LAUNCHED', usage: {} },
    )
    expect(await ctx.service.update(sessionId, { systemPrompt: 'v2' })).toEqual({ outcome: 'deferred' })
    const before = ctx.events(sessionId).length
    // The sub-agent keeps reporting until the cap retires the process between turns.
    while (driver.closed === null) {
      driver.emit({ kind: 'subagent.output', subagentId: 'a1', channel: 'text', delta: '.' })
      ctx.clock.advance(60_000)
    }
    await tick()

    const after = ctx.events(sessionId).slice(before).filter((event) => event.type !== 'subagent.output')
    expect(after.map((event) => event.type)).toEqual(['subagent.phase', 'session.phase', 'subagents.settled', 'session.process', 'session.updated'])
    expect(after[0]).toMatchObject({ phase: 'stopped', reason: 'limit' })
    expect(after[3]).toMatchObject({ state: 'retired', reason: 'limit', limit: { kind: 'time', turnCut: false } })
    expect(after[4]).toMatchObject({ outcome: 'applied', changes: { systemPrompt: 'v2' } })

    // The host re-sends the same configuration (the input it held is next): no deadlock.
    expect(await ctx.service.update(sessionId, { systemPrompt: 'v2' })).toEqual({ outcome: 'applied' })
    await ctx.service.send(sessionId, { inputId: 'u2', text: 'good morning', delivery: 'queue' })
    expect(ctx.factory.last).not.toBe(driver)
    expect(ctx.factory.last.spec.systemPrompt).toBe('v2')
    expect(ctx.factory.last.sent.map((input) => input.inputId)).toEqual(['u2'])
  })

  it('answers applied once nothing blocks the change, and the next process gets it', async () => {
    const ctx = setup()
    const { sessionId } = await autonomousWork(ctx)
    await ctx.service.update(sessionId, { systemPrompt: 'v2' })
    ctx.clock.advance(DEFAULT_LIMITS.turnInactivityMs)
    await tick()
    // Hosts re-send their configuration before the next turn: nothing is left pending.
    expect(await ctx.service.update(sessionId, { systemPrompt: 'v2' })).toEqual({ outcome: 'applied' })
    expect(ctx.updates(sessionId)).toEqual([['deferred', null], ['applied', null]])
    await ctx.service.send(sessionId, { inputId: 'u2', text: 'go on', delivery: 'queue' })
    expect(ctx.factory.last.spec.systemPrompt).toBe('v2')
  })

  it('settles a change left pending by an older Core: on recovery, on update and before the next input', async () => {
    for (const settle of ['recover', 'update', 'send'] as const) {
      const first = setup()
      const { sessionId } = await first.service.open({ driver: 'claude-like', model: 'm', cwd: '/r', systemPrompt: 'v1', policy: { subagents: 'enabled' } })
      // An older Core journaled the deferral and never an outcome.
      first.journal.append(sessionId, [{ type: 'session.updated', changes: { systemPrompt: 'v2' }, outcome: 'deferred', at: first.clock.iso() }])

      const ctx = setup(first.journal, first.clock)
      if (settle === 'recover') {
        expect(ctx.service.recover()).toEqual([sessionId])
      } else {
        await ctx.service.open({ driver: 'claude-like', model: 'm', cwd: '/r', policy: { subagents: 'enabled' }, resume: { sessionId } })
        if (settle === 'update') expect(await ctx.service.update(sessionId, { systemPrompt: 'v2' })).toEqual({ outcome: 'applied' })
        else await ctx.service.send(sessionId, { inputId: 'u1', text: 'hi', delivery: 'queue' })
      }
      expect(ctx.updates(sessionId)).toEqual([['deferred', null], ['applied', null]])
      expect(ctx.service.snapshot(sessionId).systemPrompt).toBe('v2')
      if (settle === 'send') expect(ctx.factory.last.spec.systemPrompt).toBe('v2')
    }
  })

  it('records a change the host reverted while it was deferred as superseded, without restarting the process', async () => {
    const ctx = setup()
    const { sessionId, driver } = await autonomousWork(ctx)
    expect(await ctx.service.update(sessionId, { model: 'bigger' })).toEqual({ outcome: 'deferred' })
    expect(await ctx.service.update(sessionId, { model: 'm' })).toEqual({ outcome: 'applied' })
    expect(ctx.updates(sessionId)).toEqual([['deferred', null], ['superseded', 'reverted']])
    expect(ctx.service.snapshot(sessionId)).not.toHaveProperty('pendingUpdate')
    driver.emit({ kind: 'turn.completed', status: 'completed', text: '', usage: {} }, { kind: 'subagent.phase', subagentId: 'a1', phase: 'idle' })
    ctx.clock.advance(DEFAULT_LIMITS.settleDebounceMs)
    await tick()
    expect(driver.closed).toBeNull()
    expect(ctx.updates(sessionId)).toHaveLength(2)
  })

  it('drops a pending change when the session closes first, with the reason', async () => {
    const ctx = setup()
    const { sessionId } = await autonomousWork(ctx)
    await ctx.service.update(sessionId, { effort: 'high' })
    await ctx.service.close(sessionId, 'conversation_deleted')
    expect(ctx.updates(sessionId)).toEqual([['deferred', null], ['dropped', 'session_closed']])
    expect(ctx.service.snapshot(sessionId)).toMatchObject({ status: 'closed', effort: null })
  })

  it('waits for an input already written to the provider, then applies at the next idle point', async () => {
    const ctx = setup()
    const { sessionId } = await ctx.service.open({ driver: 'claude-like', model: 'm', cwd: '/r', policy: { subagents: 'enabled' } })
    await ctx.service.send(sessionId, { inputId: 'u1', text: 'hello', delivery: 'queue' })
    const driver = ctx.factory.last
    // The turn has not started yet: restarting the process now would lose the input.
    expect(await ctx.service.update(sessionId, { model: 'bigger' })).toEqual({ outcome: 'deferred' })
    expect(driver.closed).toBeNull()
    userTurn(driver, 'u1')
    await tick()
    expect(ctx.service.snapshot(sessionId).inputs.u1?.state).toBe('completed')
    expect(ctx.updates(sessionId)).toEqual([['deferred', null], ['applied', null]])
    expect(driver.closed).toBe('config_change')
  })

  it('applies at once when only delegated sub-agents (child sessions) are running', async () => {
    const ctx = setup()
    const { sessionId } = await ctx.service.open({ driver: 'claude-like', model: 'm', cwd: '/r', policy: { subagents: 'enabled' } })
    ctx.service['session'](sessionId).delegatedStarted({ subagentId: 'd1', description: 'child', agentType: 'general', prompt: 'p', driver: 'claude-like', model: 'm' })
    expect(await ctx.service.update(sessionId, { model: 'bigger' })).toEqual({ outcome: 'applied' })
    expect(ctx.service.snapshot(sessionId).model).toBe('bigger')
  })
})

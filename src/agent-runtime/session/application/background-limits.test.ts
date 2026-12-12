import { describe, expect, it } from 'vitest'

import type { SessionEventBody } from '../domain/events.js'
import type { SessionLimits } from '../domain/types.js'
import { FakeClock, SequentialIds } from '../testing/fake-clock.js'
import { MemoryJournal } from '../testing/memory-journal.js'
import { ScriptedDriverFactory, catalogOf, descriptor, type ScriptedDriverSession } from '../testing/scripted-driver.js'
import { SessionService } from './session-service.js'

const tick = () => new Promise((resolve) => setImmediate(resolve))
const MINUTE = 60_000
const CAP = 60 * MINUTE
const GRACE = 10 * MINUTE

function setup() {
  const journal = new MemoryJournal()
  const clock = new FakeClock()
  const factory = new ScriptedDriverFactory(descriptor('claude-like'))
  const service = new SessionService({ journal, drivers: catalogOf(factory), clock, ids: new SequentialIds() })
  const events = (sessionId: string) => journal.events(sessionId).map((envelope) => envelope.event)
  const of = <T extends SessionEventBody['type']>(sessionId: string, type: T) =>
    events(sessionId).filter((event): event is Extract<SessionEventBody, { type: T }> & { at: string } => event.type === type)
  return { clock, factory, service, of }
}

type Ctx = ReturnType<typeof setup>

/**
 * The user's turn (cumulative cost 1.00) launched a background sub-agent and
 * ended; the provider then continued on its own.
 */
async function autonomousWork(ctx: Ctx, limits: Partial<SessionLimits> = {}) {
  const { sessionId } = await ctx.service.open({ driver: 'claude-like', model: 'm', cwd: '/r', policy: { subagents: 'enabled', limits: { backgroundMaxMs: CAP, limitGraceMs: GRACE, ...limits } } })
  await ctx.service.send(sessionId, { inputId: 'u1', text: 'work all night', delivery: 'queue' })
  const driver = ctx.factory.last
  driver.emit(
    { kind: 'input.receipt', inputId: 'u1', state: 'started' },
    { kind: 'turn.started', trigger: 'input', inputIds: ['u1'] },
    { kind: 'subagent.started', subagentId: 'a1', parentId: null, agentKind: 'background', description: 'Long job' },
    { kind: 'turn.completed', status: 'completed', text: 'LAUNCHED', usage: { costUsd: 1 } },
    { kind: 'turn.started', trigger: 'continuation', inputIds: [] },
  )
  return { sessionId, driver }
}

/** A continuation turn that keeps calling tools: one call every 30 s, each taking 15 s. */
function progress(ctx: Ctx, driver: ScriptedDriverSession, untilMs: number, start: number) {
  let call = 0
  while (ctx.clock.now() - start < untilMs && driver.closed === null) {
    const id = `t${++call}`
    driver.emit({ kind: 'turn.tool', toolUseId: id, name: 'Bash', phase: 'started' })
    ctx.clock.advance(15_000)
    if (driver.closed !== null) break
    driver.emit({ kind: 'turn.tool', toolUseId: id, name: 'Bash', phase: 'completed' })
    ctx.clock.advance(15_000)
  }
}

describe('background caps never cut useful work', () => {
  it('lets an actively progressing autonomous turn run past the time cap and retires when it ends', async () => {
    const ctx = setup()
    const start = ctx.clock.now()
    const { sessionId, driver } = await autonomousWork(ctx)
    progress(ctx, driver, CAP + 5 * MINUTE, start)
    await tick()
    expect(driver.closed).toBeNull()
    expect(ctx.of(sessionId, 'provider.diagnostic').map((event) => event.code)).toContain('session.limit_reached')

    driver.emit({ kind: 'turn.completed', status: 'completed', text: 'checkpoint', usage: { costUsd: 1.25 } })
    await tick()
    expect(driver.closed).toBe('limit')
    const retired = ctx.of(sessionId, 'session.process').find((event) => event.state === 'retired')
    expect(retired).toMatchObject({ reason: 'limit', limit: { kind: 'time', limitMs: CAP, turnCut: false, toolCut: false } })
    expect(retired?.limit?.sinceLastUserTurnMs).toBe(CAP + 5 * MINUTE)
    expect(retired?.limit?.spentUsd).toBeCloseTo(0.25, 10)
    expect(ctx.of(sessionId, 'turn.completed').map((event) => event.status)).toEqual(['completed', 'completed'])
    expect(ctx.service.snapshot(sessionId).subagents.a1).toMatchObject({ phase: 'stopped', reason: 'limit' })
  })

  it('stops waiting for the turn after the grace, and then only between tool calls', async () => {
    const ctx = setup()
    const start = ctx.clock.now()
    const { sessionId, driver } = await autonomousWork(ctx)
    progress(ctx, driver, CAP + GRACE - 30_000, start)
    driver.emit({ kind: 'turn.tool', toolUseId: 'build', name: 'Bash', phase: 'started' })
    ctx.clock.advance(MINUTE)
    await tick()
    // The grace is over, but a tool call is running: it is never cut here.
    expect(driver.closed).toBeNull()
    driver.emit({ kind: 'turn.tool', toolUseId: 'build', name: 'Bash', phase: 'completed' })
    await tick()
    expect(driver.closed).toBe('limit')
    expect(ctx.of(sessionId, 'session.process').at(-1)).toMatchObject({ state: 'retired', reason: 'limit', limit: { kind: 'time', turnCut: true, toolCut: false } })
    expect(ctx.of(sessionId, 'turn.completed').at(-1)).toMatchObject({ status: 'stopped', error: expect.stringContaining('background time limit') })
  })

  it('cuts a tool call only when it outlives the grace plus the tool inactivity bound', async () => {
    const ctx = setup()
    const start = ctx.clock.now()
    const toolInactivityMs = 20 * MINUTE
    const { sessionId, driver } = await autonomousWork(ctx, { toolInactivityMs })
    progress(ctx, driver, CAP - MINUTE, start)
    driver.emit({ kind: 'turn.tool', toolUseId: 'hung', name: 'Bash', phase: 'started' })
    // The background sub-agent keeps reporting, so the inactivity limits never fire.
    while (ctx.clock.now() - start < CAP + GRACE + toolInactivityMs - MINUTE) {
      driver.emit({ kind: 'subagent.output', subagentId: 'a1', channel: 'text', delta: '.' })
      ctx.clock.advance(MINUTE)
    }
    await tick()
    expect(driver.closed).toBeNull()
    ctx.clock.advance(2 * MINUTE)
    await tick()
    expect(driver.closed).toBe('limit')
    expect(ctx.of(sessionId, 'session.process').at(-1)).toMatchObject({ reason: 'limit', limit: { turnCut: true, toolCut: true } })
  })

  it('retires at once when the cap finds no turn and no tool call running', async () => {
    const ctx = setup()
    const { sessionId, driver } = await autonomousWork(ctx)
    driver.emit({ kind: 'turn.completed', status: 'completed', text: 'waiting', usage: {} })
    for (let elapsed = 0; elapsed < CAP && driver.closed === null; elapsed += MINUTE) {
      driver.emit({ kind: 'subagent.output', subagentId: 'a1', channel: 'text', delta: '.' })
      ctx.clock.advance(MINUTE)
    }
    await tick()
    expect(driver.closed).toBe('limit')
    expect(ctx.of(sessionId, 'provider.diagnostic').map((event) => event.code)).not.toContain('session.limit_reached')
    expect(ctx.of(sessionId, 'session.process').at(-1)).toMatchObject({ reason: 'limit', limit: { kind: 'time', turnCut: false, toolCut: false, spentUsd: null } })
  })

  it('never retires while a user input waits: the user restarts the caps', async () => {
    const ctx = setup()
    const start = ctx.clock.now()
    const { sessionId, driver } = await autonomousWork(ctx)
    progress(ctx, driver, CAP + MINUTE, start)
    expect(ctx.of(sessionId, 'provider.diagnostic').map((event) => event.code)).toContain('session.limit_reached')
    await ctx.service.send(sessionId, { inputId: 'u2', text: 'how is it going?', delivery: 'queue' })
    driver.emit({ kind: 'input.receipt', inputId: 'u2', state: 'queued' })
    driver.emit({ kind: 'turn.completed', status: 'completed', text: 'checkpoint', usage: {} })
    ctx.clock.advance(GRACE + MINUTE)
    await tick()
    expect(driver.closed).toBeNull()
    driver.emit({ kind: 'input.receipt', inputId: 'u2', state: 'started' }, { kind: 'turn.started', trigger: 'input', inputIds: ['u2'] })
    expect(ctx.service.snapshot(sessionId).openTurn?.origin).toBe('user')
    expect(ctx.of(sessionId, 'session.process').filter((event) => event.state === 'retired')).toEqual([])
  })

  it('retires at the background budget, counting autonomous turns only', async () => {
    const ctx = setup()
    const { sessionId, driver } = await autonomousWork(ctx, { backgroundBudgetUsd: 0.2 })
    // The user's own turn cost 1.00 and is not background spend.
    driver.emit({ kind: 'turn.completed', status: 'completed', text: 'one', usage: { costUsd: 1.12 } })
    await tick()
    expect(driver.closed).toBeNull()
    driver.emit({ kind: 'turn.started', trigger: 'continuation', inputIds: [] }, { kind: 'turn.completed', status: 'completed', text: 'two', usage: { costUsd: 1.25 } })
    await tick()
    expect(driver.closed).toBe('limit')
    const retired = ctx.of(sessionId, 'session.process').at(-1)
    expect(retired).toMatchObject({ reason: 'limit', limit: { kind: 'budget', budgetUsd: 0.2, turnCut: false } })
    expect(retired?.limit?.spentUsd).toBeCloseTo(0.25, 10)
    expect(ctx.service.snapshot(sessionId).subagents.a1).toMatchObject({ phase: 'stopped', reason: 'limit' })
  })

  it('never caps the user\'s own turn, even while background sub-agents run', async () => {
    const ctx = setup()
    const { sessionId, driver } = await autonomousWork(ctx)
    driver.emit({ kind: 'turn.completed', status: 'completed', text: 'waiting', usage: {} })
    await ctx.service.send(sessionId, { inputId: 'u2', text: 'one more thing', delivery: 'queue' })
    driver.emit({ kind: 'input.receipt', inputId: 'u2', state: 'started' }, { kind: 'turn.started', trigger: 'input', inputIds: ['u2'] })
    const start = ctx.clock.now()
    progress(ctx, driver, CAP + GRACE + 5 * MINUTE, start)
    await tick()
    expect(driver.closed).toBeNull()
    expect(ctx.of(sessionId, 'provider.diagnostic').map((event) => event.code)).not.toContain('session.limit_reached')
    // Autonomous work after it is capped from the end of the user's turn.
    driver.emit({ kind: 'turn.completed', status: 'completed', text: 'done', usage: {} })
    for (let elapsed = 0; elapsed < CAP - MINUTE; elapsed += MINUTE) {
      driver.emit({ kind: 'subagent.output', subagentId: 'a1', channel: 'text', delta: '.' })
      ctx.clock.advance(MINUTE)
    }
    await tick()
    expect(driver.closed).toBeNull()
    ctx.clock.advance(2 * MINUTE)
    await tick()
    expect(driver.closed).toBe('limit')
  })

  it('re-arms the cap from the end of a user turn that came and went while sub-agents stayed live (no idle in between)', async () => {
    const ctx = setup()
    const MAX = 2 * 60 * MINUTE
    const { sessionId } = await ctx.service.open({ driver: 'claude-like', model: 'm', cwd: '/r', policy: { subagents: 'enabled', limits: { backgroundMaxMs: MAX } } })
    await ctx.service.send(sessionId, { inputId: 'u1', text: 'start the jobs', delivery: 'queue' })
    const driver = ctx.factory.last
    const keepReporting = (untilMs: number) => {
      while (ctx.clock.now() < untilMs && driver.closed === null) {
        driver.emit({ kind: 'subagent.output', subagentId: 'a1', channel: 'text', delta: '.' })
        ctx.clock.advance(MINUTE)
      }
    }
    // T0: the user's turn ends with a background sub-agent live; the cap is armed for T0 + 2 h.
    driver.emit(
      { kind: 'input.receipt', inputId: 'u1', state: 'started' },
      { kind: 'turn.started', trigger: 'input', inputIds: ['u1'] },
      { kind: 'subagent.started', subagentId: 'a1', parentId: null, agentKind: 'background', description: 'Long job' },
      { kind: 'turn.completed', status: 'completed', text: 'LAUNCHED', usage: {} },
    )
    const t0 = ctx.clock.now()
    expect(ctx.service.snapshot(sessionId).phase).toBe('background')
    keepReporting(t0 + 100 * MINUTE)
    // T0 + 1 h 40: a user turn runs for 5 minutes and ends with the sub-agent still live.
    await ctx.service.send(sessionId, { inputId: 'u2', text: 'status?', delivery: 'queue' })
    driver.emit({ kind: 'input.receipt', inputId: 'u2', state: 'started' }, { kind: 'turn.started', trigger: 'input', inputIds: ['u2'] })
    keepReporting(t0 + 105 * MINUTE)
    driver.emit({ kind: 'turn.completed', status: 'completed', text: 'still running', usage: {} })
    const userTurnEnd = ctx.clock.now()
    expect(ctx.service.snapshot(sessionId).phase).toBe('background')

    // The old deadline (T0 + 2 h, 14 min after the user's message) passes without a retirement.
    keepReporting(userTurnEnd + MAX - MINUTE)
    await tick()
    expect(ctx.clock.now()).toBeGreaterThan(t0 + MAX)
    expect(driver.closed).toBeNull()
    // The cap fires at the end of the user turn + backgroundMaxMs.
    keepReporting(userTurnEnd + MAX + MINUTE)
    await tick()
    expect(driver.closed).toBe('limit')
    const retired = ctx.of(sessionId, 'session.process').find((event) => event.state === 'retired')!
    expect(Date.parse(retired.at)).toBe(userTurnEnd + MAX)
    expect(ctx.service.snapshot(sessionId).subagents.a1).toMatchObject({ phase: 'stopped', reason: 'limit' })
    // Live sub-agents throughout: the session never passed through idle before the retirement.
    const phases = ctx.of(sessionId, 'session.phase').filter((event) => Date.parse(event.at) < userTurnEnd + MAX).map((event) => event.phase)
    expect(phases).not.toContain('idle')
  })

  it('keeps a process idle after autonomous work ended on its own, even past the cap', async () => {
    const ctx = setup()
    const start = ctx.clock.now()
    const { sessionId, driver } = await autonomousWork(ctx)
    progress(ctx, driver, CAP + MINUTE, start)
    driver.emit({ kind: 'subagent.phase', subagentId: 'a1', phase: 'idle' }, { kind: 'turn.completed', status: 'completed', text: 'all done', usage: {} })
    await tick()
    expect(driver.closed).toBeNull()
    expect(ctx.service.snapshot(sessionId).phase).toBe('idle')
    expect(ctx.of(sessionId, 'session.process').filter((event) => event.state === 'retired')).toEqual([])
  })
})

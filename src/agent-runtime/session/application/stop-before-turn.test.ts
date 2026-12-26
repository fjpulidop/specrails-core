import { describe, expect, it } from 'vitest'

import type { SessionEventBody } from '../domain/events.js'
import { DEFAULT_LIMITS } from '../domain/policy.js'
import type { DriverOpenSpec, DriverEventSink, DriverSession } from '../ports.js'
import { FakeClock, SequentialIds } from '../testing/fake-clock.js'
import { MemoryJournal } from '../testing/memory-journal.js'
import { ScriptedDriverFactory, catalogOf, descriptor, type ScriptedDriverSession } from '../testing/scripted-driver.js'
import { SessionService } from './session-service.js'

/** Claude-like: it takes the messages at once and starts their turns by itself, seconds later when its process is new. */
const nativeQueue = () => new ScriptedDriverFactory(descriptor('claude-like', { interrupt: 'native' }))
/** Codex-like: one turn per request. */
const oneTurn = () => new ScriptedDriverFactory(descriptor('codex-like', { nativeInputQueue: false, autonomousContinuation: false, interrupt: 'native', usage: { costUsd: 'none', tokens: 'cumulative' } }))

const tick = () => new Promise((resolve) => setImmediate(resolve))

/** A provider whose process takes until `ready()` to answer. */
class SlowFactory extends ScriptedDriverFactory {
  ready!: () => void
  private readonly started = new Promise<void>((resolve) => { this.ready = resolve })
  override async open(spec: DriverOpenSpec, sink: DriverEventSink): Promise<DriverSession> {
    await this.started
    return super.open(spec, sink)
  }
}

function setup(factory: ScriptedDriverFactory) {
  const clock = new FakeClock()
  const journal = new MemoryJournal()
  const service = new SessionService({ journal, drivers: catalogOf(factory), clock, ids: new SequentialIds(), interruptGraceMs: 1_000 })
  return { clock, service, factory, events: (sessionId: string) => journal.events(sessionId).map((envelope) => envelope.event as SessionEventBody) }
}

type Ctx = ReturnType<typeof setup>

async function open(ctx: Ctx) {
  return (await ctx.service.open({ driver: ctx.factory.descriptor.id, model: 'm', cwd: '/repo', policy: { subagents: 'enabled' } })).sessionId
}

/** Open and give `u1`, whose turn has not begun. */
async function given(ctx: Ctx) {
  const sessionId = await open(ctx)
  await ctx.service.send(sessionId, { inputId: 'u1', text: 'look at the whole shop', delivery: 'queue' })
  return { sessionId, driver: ctx.factory.last }
}

const begins = (driver: ScriptedDriverSession, ...inputIds: string[]) => driver.emit(
  ...inputIds.map((inputId) => ({ kind: 'input.receipt' as const, inputId, state: 'started' as const })),
  { kind: 'turn.started', trigger: 'input', inputIds },
)
/** What the provider reports once it honoured the stop. */
const stopped = (driver: ScriptedDriverSession) => driver.emit({ kind: 'turn.completed', status: 'stopped', text: '', usage: {} })
const completed = (driver: ScriptedDriverSession) => driver.emit({ kind: 'turn.completed', status: 'completed', text: 'done', usage: {} })

const interrupts = (driver: ScriptedDriverSession) => driver.calls.filter((call) => call === 'interrupt').length
/** Each turn: the messages that began it, and how it ended. */
const turns = (ctx: Ctx, sessionId: string) => {
  const events = ctx.events(sessionId)
  return events.flatMap((event) => event.type === 'turn.started'
    ? [[event.inputIds.join(), events.flatMap((end) => end.type === 'turn.completed' && end.turnId === event.turnId ? [end.status] : [])[0] ?? 'running']]
    : [])
}
const inputState = (ctx: Ctx, sessionId: string, inputId: string) => {
  const events = ctx.events(sessionId).filter((event): event is Extract<SessionEventBody, { type: 'input.state' }> => event.type === 'input.state' && event.inputId === inputId)
  return { state: ctx.service.snapshot(sessionId).inputs[inputId]?.state, reason: events.at(-1)?.reason }
}

describe('stop before the turn has begun', () => {
  it.each([['a queueing provider', nativeQueue], ['one turn per request', oneTurn]])('%s: is kept, and stops the turn as soon as it starts', async (_name, make) => {
    const ctx = setup(make())
    const { sessionId, driver } = await given(ctx)
    expect(await ctx.service.interrupt(sessionId)).toEqual({ turnId: null, inputIds: ['u1'] })
    expect(interrupts(driver)).toBe(0)

    begins(driver, 'u1')
    expect(interrupts(driver)).toBe(1)
    stopped(driver)
    await tick()
    expect(turns(ctx, sessionId)).toEqual([['u1', 'stopped']])
    expect(inputState(ctx, sessionId, 'u1').state).toBe('completed')
    expect(ctx.service.snapshot(sessionId)).toMatchObject({ phase: 'idle', openTurn: null })

    // The process is still there, and the next message is a turn like any other.
    ctx.clock.advance(5_000)
    await ctx.service.send(sessionId, { inputId: 'u2', text: 'only the shop window', delivery: 'queue' })
    begins(driver, 'u2')
    completed(driver)
    expect(interrupts(driver)).toBe(1)
    expect(driver.closed).toBeNull()
    expect(turns(ctx, sessionId)).toEqual([['u1', 'stopped'], ['u2', 'completed']])
  })

  it('says that there was nothing to stop', async () => {
    const ctx = setup(nativeQueue())
    const { sessionId, driver } = await given(ctx)
    begins(driver, 'u1')
    completed(driver)
    expect(await ctx.service.interrupt(sessionId)).toEqual({ turnId: null, inputIds: [] })
    await ctx.service.send(sessionId, { inputId: 'u2', text: 'next', delivery: 'queue' })
    begins(driver, 'u2')
    expect(interrupts(driver)).toBe(0)
  })

  it('is done once however many times it is asked for', async () => {
    const ctx = setup(nativeQueue())
    const { sessionId, driver } = await given(ctx)
    await ctx.service.interrupt(sessionId)
    expect(await ctx.service.interrupt(sessionId)).toEqual({ turnId: null, inputIds: ['u1'] })
    begins(driver, 'u1')
    stopped(driver)
    expect(interrupts(driver)).toBe(1)
    expect(turns(ctx, sessionId)).toEqual([['u1', 'stopped']])
  })

  it('ends at once a message that the provider has not received, without waiting for its process', async () => {
    const factory = new SlowFactory(oneTurn().descriptor)
    const ctx = setup(factory)
    const sessionId = await open(ctx)
    const sent = ctx.service.send(sessionId, { inputId: 'u1', text: 'look at the whole shop', delivery: 'queue' })
    await tick()
    expect(factory.sessions).toHaveLength(0)
    const answer = ctx.service.interrupt(sessionId)
    await tick()
    expect(inputState(ctx, sessionId, 'u1')).toEqual({ state: 'interrupted', reason: 'user_stop' })

    factory.ready()
    expect(await sent).toEqual({ inputId: 'u1', state: 'interrupted' })
    expect(await answer).toEqual({ turnId: null, inputIds: ['u1'] })
    expect(factory.last.sent).toEqual([])
    // The agent is told of the message it never saw, and the process waits for the next one only as long as any idle one.
    await ctx.service.send(sessionId, { inputId: 'u2', text: 'only the shop window', delivery: 'queue' })
    expect(factory.sessions).toHaveLength(1)
    expect(factory.last.sent.map((input) => input.inputId)).toEqual(['u2'])
    expect(factory.last.sent[0]?.text).toContain('may not have reached you')
    expect(interrupts(factory.last)).toBe(0)
  })

  it('retires the process that it left with nothing to do, like any idle one', async () => {
    const factory = new SlowFactory(oneTurn().descriptor)
    const ctx = setup(factory)
    const sessionId = await open(ctx)
    const sent = ctx.service.send(sessionId, { inputId: 'u1', text: 'look', delivery: 'queue' })
    await tick()
    void ctx.service.interrupt(sessionId)
    factory.ready()
    await sent
    ctx.clock.advance(DEFAULT_LIMITS.idleMs)
    await tick()
    expect(factory.last.closed).toBe('idle')
  })

  it('stops every message given before it, also the one that waits behind the start of the process', async () => {
    const factory = new SlowFactory(nativeQueue().descriptor)
    const ctx = setup(factory)
    const sessionId = await open(ctx)
    const sent = ['u1', 'u2'].map((inputId) => ctx.service.send(sessionId, { inputId, text: inputId, delivery: 'queue' }))
    await tick()
    const answer = ctx.service.interrupt(sessionId)
    const after = ctx.service.send(sessionId, { inputId: 'u3', text: 'this one goes on', delivery: 'queue' })
    await tick()
    factory.ready()
    await Promise.all([...sent, after])
    expect(await answer).toEqual({ turnId: null, inputIds: ['u1', 'u2'] })
    const driver = factory.last
    expect(driver.sent.map((input) => input.inputId)).toEqual(['u2', 'u3'])
    begins(driver, 'u2')
    stopped(driver)
    begins(driver, 'u3')
    completed(driver)
    expect(interrupts(driver)).toBe(1)
    expect(turns(ctx, sessionId)).toEqual([['u2', 'stopped'], ['u3', 'completed']])
  })

  it('leaves alone a message sent after it', async () => {
    const ctx = setup(nativeQueue())
    const { sessionId, driver } = await given(ctx)
    await ctx.service.interrupt(sessionId)
    await ctx.service.send(sessionId, { inputId: 'u2', text: 'only the shop window', delivery: 'queue' })
    begins(driver, 'u1')
    stopped(driver)
    begins(driver, 'u2')
    completed(driver)
    expect(interrupts(driver)).toBe(1)
    expect(turns(ctx, sessionId)).toEqual([['u1', 'stopped'], ['u2', 'completed']])
  })

  it('does not cut the turn that the provider gives to it and to a later message together', async () => {
    const ctx = setup(nativeQueue())
    const { sessionId, driver } = await given(ctx)
    await ctx.service.interrupt(sessionId)
    await ctx.service.send(sessionId, { inputId: 'u2', text: 'only the shop window', delivery: 'queue' })
    begins(driver, 'u1', 'u2')
    ctx.clock.advance(5_000)
    completed(driver)
    expect(interrupts(driver)).toBe(0)
    expect(driver.closed).toBeNull()
    expect(turns(ctx, sessionId)).toEqual([['u1,u2', 'completed']])
  })

  it('stops the turn of the agent that takes the stopped message in', async () => {
    const ctx = setup(nativeQueue())
    const { sessionId, driver } = await given(ctx)
    await ctx.service.interrupt(sessionId)
    // The provider went on with something of its own first, and reads the message there.
    driver.emit({ kind: 'turn.started', trigger: 'continuation', inputIds: [] })
    expect(interrupts(driver)).toBe(0)
    driver.emit({ kind: 'input.receipt', inputId: 'u1', state: 'started' })
    expect(interrupts(driver)).toBe(1)
    stopped(driver)
    expect(turns(ctx, sessionId)).toEqual([['', 'stopped']])
  })

  it('ends the process when the turn does not start in time, and the message with it', async () => {
    const ctx = setup(nativeQueue())
    const { sessionId, driver } = await given(ctx)
    await ctx.service.interrupt(sessionId)
    ctx.clock.advance(999)
    await tick()
    expect(driver.closed).toBeNull()
    ctx.clock.advance(1)
    await tick()
    expect(driver.closed).toBe('user_stop')
    expect(inputState(ctx, sessionId, 'u1')).toEqual({ state: 'interrupted', reason: 'user_stop' })
    expect(ctx.service.snapshot(sessionId)).toMatchObject({ phase: 'idle', openTurn: null, turns: [] })
  })

  it('ends the process when the turn starts and does not end in time', async () => {
    const ctx = setup(nativeQueue())
    const { sessionId, driver } = await given(ctx)
    await ctx.service.interrupt(sessionId)
    ctx.clock.advance(900)
    begins(driver, 'u1')
    driver.emit({ kind: 'turn.output', channel: 'text', delta: 'I am looking' })
    // The provider has its whole time again: it did not know until now.
    ctx.clock.advance(999)
    await tick()
    expect(driver.closed).toBeNull()
    ctx.clock.advance(1)
    await tick()
    expect(driver.closed).toBe('user_stop')
    expect(turns(ctx, sessionId)).toEqual([['u1', 'stopped']])
  })

  it('records why the provider did not take the stop, and still ends the turn', async () => {
    const ctx = setup(nativeQueue())
    const { sessionId, driver } = await given(ctx)
    await ctx.service.interrupt(sessionId)
    driver.interrupt = async () => { throw new Error('rpc closed') }
    begins(driver, 'u1')
    await tick()
    expect(ctx.events(sessionId)).toContainEqual(expect.objectContaining({ type: 'provider.diagnostic', code: 'provider.interrupt_failed', message: 'rpc closed' }))
    ctx.clock.advance(1_000)
    await tick()
    expect(turns(ctx, sessionId)).toEqual([['u1', 'stopped']])
  })

  it.each<[string, (driver: ScriptedDriverSession) => void, { state: string; reason: string }]>([
    ['the process dies first', (driver) => driver.emit({ kind: 'process.exited', exitCode: 1, signal: null }), { state: 'interrupted', reason: 'user_stop' }],
    ['the provider refuses the message', (driver) => driver.emit({ kind: 'input.receipt', inputId: 'u1', state: 'rejected', reason: 'cancelled' }), { state: 'rejected', reason: 'cancelled' }],
  ])('is over when %s', async (_name, end, expected) => {
    const ctx = setup(nativeQueue())
    const { sessionId, driver } = await given(ctx)
    await ctx.service.interrupt(sessionId)
    end(driver)
    expect(inputState(ctx, sessionId, 'u1')).toEqual(expected)
    ctx.clock.advance(1_000)
    await tick()
    expect(driver.closed).toBeNull()
    await ctx.service.send(sessionId, { inputId: 'u2', text: 'next', delivery: 'queue' })
    begins(ctx.factory.last, 'u2')
    expect(interrupts(ctx.factory.last)).toBe(0)
  })
})

describe('stop while a correction is on its way', () => {
  async function corrected(ctx: Ctx) {
    const { sessionId, driver } = await given(ctx)
    begins(driver, 'u1')
    await ctx.service.send(sessionId, { inputId: 'i1', text: 'no, the window', delivery: 'interrupt' })
    return { sessionId, driver }
  }

  it('stops the turn of a correction that the provider has', async () => {
    const ctx = setup(nativeQueue())
    const { sessionId, driver } = await corrected(ctx)
    expect(await ctx.service.interrupt(sessionId)).toEqual({ turnId: 'turn-1', inputIds: ['i1'] })
    stopped(driver)
    begins(driver, 'i1')
    stopped(driver)
    expect(turns(ctx, sessionId)).toEqual([['u1', 'interrupted'], ['i1', 'stopped']])
    ctx.clock.advance(5_000)
    await tick()
    expect(driver.closed).toBeNull()
  })

  it('ends a correction that the provider does not have, and the turn that it was cutting is stopped by the person', async () => {
    const ctx = setup(oneTurn())
    const { sessionId, driver } = await corrected(ctx)
    expect(await ctx.service.interrupt(sessionId)).toEqual({ turnId: 'turn-1', inputIds: ['i1'] })
    expect(inputState(ctx, sessionId, 'i1')).toEqual({ state: 'interrupted', reason: 'user_stop' })
    stopped(driver)
    await tick()
    expect(driver.sent.map((input) => input.inputId)).toEqual(['u1'])
    expect(turns(ctx, sessionId)).toEqual([['u1', 'stopped']])
  })

  it('does not carry it to a new process when the provider ignores both', async () => {
    const ctx = setup(nativeQueue())
    const { sessionId, driver } = await corrected(ctx)
    await ctx.service.interrupt(sessionId)
    ctx.clock.advance(1_000)
    await tick()
    expect(driver.closed).toBe('user_stop')
    expect(ctx.factory.sessions).toHaveLength(1)
    expect(turns(ctx, sessionId)).toEqual([['u1', 'stopped']])
    expect(inputState(ctx, sessionId, 'i1')).toEqual({ state: 'interrupted', reason: 'user_stop' })
  })

  it('does not run it in the new process either when it is stopped while the old one closes', async () => {
    const ctx = setup(nativeQueue())
    const { sessionId, driver } = await corrected(ctx)
    let closed!: () => void
    const close = driver.close.bind(driver)
    driver.close = async (reason) => { await new Promise<void>((resolve) => { closed = resolve }); await close(reason) }
    ctx.clock.advance(1_000)
    await tick()
    expect((await ctx.service.interrupt(sessionId)).inputIds).toEqual(['i1'])
    closed()
    await tick()
    expect(ctx.factory.sessions.flatMap((session) => session.sent.map((input) => input.inputId))).toEqual(['u1', 'i1'])
    expect(ctx.factory.sessions).toHaveLength(1)
    expect(inputState(ctx, sessionId, 'i1')).toEqual({ state: 'interrupted', reason: 'user_stop' })
  })
})

describe('stop with a turn running', () => {
  it('stops that turn, and what waits behind it goes on', async () => {
    const ctx = setup(nativeQueue())
    const { sessionId, driver } = await given(ctx)
    begins(driver, 'u1')
    await ctx.service.send(sessionId, { inputId: 'q1', text: 'and then this', delivery: 'queue' })
    expect(await ctx.service.interrupt(sessionId)).toEqual({ turnId: 'turn-1', inputIds: [] })
    stopped(driver)
    begins(driver, 'q1')
    completed(driver)
    expect(interrupts(driver)).toBe(1)
    expect(turns(ctx, sessionId)).toEqual([['u1', 'stopped'], ['q1', 'completed']])
  })

  it('ends the turn even when the provider cannot be asked', async () => {
    const ctx = setup(oneTurn())
    const { sessionId, driver } = await given(ctx)
    begins(driver, 'u1')
    driver.interrupt = async () => { throw new Error('rpc closed') }
    expect(await ctx.service.interrupt(sessionId)).toEqual({ turnId: 'turn-1', inputIds: [] })
    ctx.clock.advance(1_000)
    await tick()
    expect(driver.closed).toBe('user_stop')
    expect(turns(ctx, sessionId)).toEqual([['u1', 'stopped']])
  })
})

describe('stop of a message held for a fresh provider session', () => {
  it('ends it: no process ever gets it', async () => {
    const ctx = setup(nativeQueue())
    const { sessionId, driver } = await given(ctx)
    begins(driver, 'u1')
    driver.emit({ kind: 'subagent.started', subagentId: 'a1', parentId: null, agentKind: 'background', description: 'Counts the shelves' })
    completed(driver)
    expect(await ctx.service.update(sessionId, { providerSession: 'fresh' })).toEqual({ outcome: 'deferred' })
    await ctx.service.send(sessionId, { inputId: 'u2', text: 'go on', delivery: 'queue' })
    expect(await ctx.service.interrupt(sessionId)).toEqual({ turnId: null, inputIds: ['u2'] })
    expect(inputState(ctx, sessionId, 'u2')).toEqual({ state: 'interrupted', reason: 'user_stop' })

    driver.emit({ kind: 'subagent.phase', subagentId: 'a1', phase: 'idle' })
    ctx.clock.advance(DEFAULT_LIMITS.settleDebounceMs)
    await tick()
    expect(ctx.factory.sessions.flatMap((session) => session.sent.map((input) => input.inputId))).toEqual(['u1'])
    expect(ctx.service.snapshot(sessionId).subagents.a1?.phase).toBe('idle')
  })
})

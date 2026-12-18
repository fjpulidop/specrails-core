import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { SessionEventBody } from '../domain/events.js'
import { DEFAULT_LIMITS, type SessionPolicyInput } from '../domain/policy.js'
import { SqliteSessionJournal } from '../journal/sqlite-journal.js'
import type { SessionJournal } from '../ports.js'
import { FakeClock, SequentialIds } from '../testing/fake-clock.js'
import { MemoryJournal } from '../testing/memory-journal.js'
import { ScriptedDriverFactory, catalogOf, descriptor, type ScriptedDriverSession } from '../testing/scripted-driver.js'
import { SessionService } from './session-service.js'

const tick = async () => { for (let index = 0; index < 5; index++) await new Promise((resolve) => setImmediate(resolve)) }
const roots: string[] = []
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }) })

/** Claude-like: native input queue and native interrupt. */
const nativeQueue = () => new ScriptedDriverFactory(descriptor('claude-like', { interrupt: 'native' }))
/** Codex-like: Core holds input while a turn runs; sub-agents are collected with `resume-agent`. */
const oneTurn = () => new ScriptedDriverFactory(descriptor('codex-like', { nativeInputQueue: false, autonomousContinuation: false, interrupt: 'native' }))

function setup(factories: ScriptedDriverFactory[] = [nativeQueue()], journal: SessionJournal = new MemoryJournal(), clock = new FakeClock()) {
  const service = new SessionService({ journal, drivers: catalogOf(...factories), clock, ids: new SequentialIds(), interruptGraceMs: 1_000 })
  const factory = factories[0]!
  const events = (sessionId: string) => service.events(sessionId, 0, 5_000).events.map((envelope) => envelope.event as SessionEventBody)
  const updates = (sessionId: string) => of(events(sessionId), 'session.updated').map((event) => [event.outcome, event.changes, event.reason ?? null])
  return { journal, clock, service, factory, events, updates }
}

type Ctx = ReturnType<typeof setup>

function of<T extends SessionEventBody['type']>(list: SessionEventBody[], type: T): Array<Extract<SessionEventBody, { type: T }>> {
  return list.filter((event): event is Extract<SessionEventBody, { type: T }> => event.type === type)
}

const FRESH = { providerSession: 'fresh' } as const

async function open(ctx: Ctx, policy: SessionPolicyInput = { subagents: 'enabled' }, extra: { systemPrompt?: string } = {}) {
  const { sessionId } = await ctx.service.open({ driver: ctx.factory.descriptor.id, model: 'm', cwd: '/repo', policy, ...extra })
  return sessionId
}

function startTurn(driver: ScriptedDriverSession, inputId: string) {
  driver.emit({ kind: 'input.receipt', inputId, state: 'started' }, { kind: 'turn.started', trigger: 'input', inputIds: [inputId] })
}

const endTurn = (driver: ScriptedDriverSession, text = 'done') => driver.emit({ kind: 'turn.completed', status: 'completed', text, usage: { costUsd: 0.5 } })

function turn(driver: ScriptedDriverSession, inputId: string) {
  startTurn(driver, inputId)
  endTurn(driver, `${inputId} done`)
}

/** One completed user turn: Core knows the provider session to resume. */
async function withHistory(ctx: Ctx, policy?: SessionPolicyInput) {
  const sessionId = await open(ctx, policy)
  await ctx.service.send(sessionId, { inputId: 'u1', text: 'start', delivery: 'queue' })
  const driver = ctx.factory.last
  driver.emit({ kind: 'provider.ref', providerSessionRef: 'prov-1' })
  turn(driver, 'u1')
  return { sessionId, driver }
}

/** A provider session with history and a second user turn running. */
async function running(ctx: Ctx, policy?: SessionPolicyInput) {
  const { sessionId, driver } = await withHistory(ctx, policy)
  await ctx.service.send(sessionId, { inputId: 'u2', text: 'keep going', delivery: 'queue' })
  startTurn(driver, 'u2')
  driver.emit({ kind: 'turn.output', channel: 'text', delta: 'partial' })
  return { sessionId, driver }
}

/** Events after index `from` that start a turn. */
const turnsStartedAfter = (ctx: Ctx, sessionId: string, from: number) => of(ctx.events(sessionId).slice(from), 'turn.started')

describe('session.update providerSession: fresh', () => {
  it('applies at once on an idle session: retires the process, forgets the resume reference, and the next turn starts a new provider session', async () => {
    const ctx = setup()
    const { sessionId, driver } = await withHistory(ctx)
    const before = ctx.events(sessionId).length

    expect(await ctx.service.update(sessionId, FRESH)).toEqual({ outcome: 'applied' })

    expect(driver.closed).toBe('fresh_session')
    const after = ctx.events(sessionId).slice(before)
    expect(after.map((event) => event.type)).toEqual(['session.updated', 'session.process'])
    expect(after[0]).toMatchObject({ changes: { providerSession: 'fresh' }, outcome: 'applied' })
    expect(after[1]).toMatchObject({ state: 'retired', reason: 'fresh_session' })
    expect(ctx.service.snapshot(sessionId)).toMatchObject({ providerSessionRef: null, process: { alive: false } })

    await ctx.service.send(sessionId, { inputId: 'h1', text: 'handoff', delivery: 'queue' })
    const next = ctx.factory.last
    expect(next).not.toBe(driver)
    expect(next.spec.providerSessionRef).toBeNull()
    next.emit({ kind: 'provider.ref', providerSessionRef: 'prov-2' })
    turn(next, 'h1')
    expect(of(ctx.events(sessionId), 'session.provider-ref').map((event) => event.providerSessionRef)).toEqual(['prov-1', 'prov-2'])
    // A new provider session reports its usage from zero: its first turn is not a delta of the old one.
    expect(of(ctx.events(sessionId), 'turn.completed').at(-1)?.usage.costUsd).toBe(0.5)
  })

  it('forgets the resume reference of a retired process without starting one', async () => {
    const ctx = setup()
    const { sessionId, driver } = await withHistory(ctx)
    ctx.clock.advance(DEFAULT_LIMITS.idleMs)
    await tick()
    expect(driver.closed).toBe('idle')
    const before = ctx.events(sessionId).length
    expect(await ctx.service.update(sessionId, FRESH)).toEqual({ outcome: 'applied' })
    expect(ctx.events(sessionId).slice(before).map((event) => event.type)).toEqual(['session.updated'])
    expect(ctx.service.snapshot(sessionId).providerSessionRef).toBeNull()
    expect(ctx.factory.sessions).toHaveLength(1)
  })

  it('defers while a turn runs and applies when the turn ends, without cutting it', async () => {
    const ctx = setup()
    const { sessionId, driver } = await running(ctx)

    expect(await ctx.service.update(sessionId, FRESH)).toEqual({ outcome: 'deferred' })
    expect(driver.closed).toBeNull()
    expect(ctx.updates(sessionId)).toEqual([['deferred', { providerSession: 'fresh' }, null]])
    expect(ctx.service.snapshot(sessionId)).toMatchObject({ pendingUpdate: { providerSession: 'fresh' }, providerSessionRef: 'prov-1' })

    endTurn(driver)
    await tick()

    expect(driver.closed).toBe('fresh_session')
    const list = ctx.events(sessionId)
    const completed = list.findIndex((event) => event.type === 'turn.completed' && event.status === 'completed' && list.indexOf(event) > 0 && event.text === 'done')
    const applied = list.findIndex((event) => event.type === 'session.updated' && event.outcome === 'applied')
    const retired = list.findIndex((event) => event.type === 'session.process' && event.reason === 'fresh_session')
    expect(completed).toBeGreaterThan(-1)
    expect(applied).toBeGreaterThan(completed)
    expect(retired).toBeGreaterThan(applied)
    expect(ctx.updates(sessionId)).toEqual([['deferred', { providerSession: 'fresh' }, null], ['applied', { providerSession: 'fresh' }, null]])
    const snapshot = ctx.service.snapshot(sessionId)
    expect(snapshot.providerSessionRef).toBeNull()
    expect(snapshot).not.toHaveProperty('pendingUpdate')
    expect(snapshot.turns.map((entry) => entry.status)).toEqual(['completed', 'completed'])
  })

  it('waits for native sub-agents to settle, then applies', async () => {
    const ctx = setup()
    const sessionId = await open(ctx)
    await ctx.service.send(sessionId, { inputId: 'u1', text: 'launch', delivery: 'queue' })
    const driver = ctx.factory.last
    driver.emit({ kind: 'provider.ref', providerSessionRef: 'prov-1' })
    startTurn(driver, 'u1')
    driver.emit({ kind: 'subagent.started', subagentId: 'a1', parentId: null, agentKind: 'background', description: 'Long job' })
    endTurn(driver, 'LAUNCHED')
    expect(ctx.service.snapshot(sessionId).phase).toBe('background')

    expect(await ctx.service.update(sessionId, FRESH)).toEqual({ outcome: 'deferred' })
    driver.emit({ kind: 'subagent.phase', subagentId: 'a1', phase: 'idle' })
    await tick()
    // The provider may still restart it: the request waits for the settle point.
    expect(driver.closed).toBeNull()

    ctx.clock.advance(DEFAULT_LIMITS.settleDebounceMs)
    await tick()
    expect(driver.closed).toBe('fresh_session')
    const list = ctx.events(sessionId)
    const settled = list.findIndex((event) => event.type === 'subagents.settled' && event.settled)
    const applied = list.findIndex((event) => event.type === 'session.updated' && event.outcome === 'applied')
    expect(applied).toBeGreaterThan(settled)
    expect(ctx.service.snapshot(sessionId)).toMatchObject({ providerSessionRef: null, subagents: { a1: { phase: 'idle' } } })
  })

  it('waits for a sub-agent that settles while the session is already idle', async () => {
    const ctx = setup()
    const sessionId = await open(ctx)
    await ctx.service.send(sessionId, { inputId: 'u1', text: 'launch', delivery: 'queue' })
    const driver = ctx.factory.last
    startTurn(driver, 'u1')
    driver.emit({ kind: 'subagent.started', subagentId: 'a1', parentId: null, agentKind: 'foreground', description: 'Quick look' }, { kind: 'subagent.phase', subagentId: 'a1', phase: 'idle' })
    endTurn(driver)
    // Idle, but the sub-agent's settle point is still ahead.
    expect(ctx.service.snapshot(sessionId)).toMatchObject({ phase: 'idle', settled: { settled: false } })
    expect(await ctx.service.update(sessionId, FRESH)).toEqual({ outcome: 'deferred' })
    ctx.clock.advance(DEFAULT_LIMITS.settleDebounceMs)
    await tick()
    expect(driver.closed).toBe('fresh_session')
    expect(ctx.updates(sessionId).map(([outcome]) => outcome)).toEqual(['deferred', 'applied'])
  })

  it('waits for delegated sub-agents too, unlike a configuration change', async () => {
    const ctx = setup()
    const { sessionId, driver } = await withHistory(ctx)
    const session = ctx.service['session'](sessionId)
    session.delegatedStarted({ subagentId: 'd1', description: 'child', agentType: 'general', prompt: 'p', driver: 'claude-like', model: 'm' })
    expect(await ctx.service.update(sessionId, { model: 'bigger' })).toEqual({ outcome: 'applied' })
    expect(driver.closed).toBe('config_change')
    // No provider process is left, yet the child still works for this conversation.
    expect(await ctx.service.update(sessionId, FRESH)).toEqual({ outcome: 'deferred' })
    expect(ctx.service.snapshot(sessionId).providerSessionRef).toBe('prov-1')
    session.delegatedFinished('d1', { status: 'completed', text: 'D1 RESULT', usage: null, collected: true })
    ctx.clock.advance(DEFAULT_LIMITS.settleDebounceMs)
    await tick()
    expect(ctx.updates(sessionId).map(([outcome, changes]) => [outcome, changes])).toEqual([['applied', { model: 'bigger' }], ['deferred', FRESH], ['applied', FRESH]])
    expect(ctx.service.snapshot(sessionId).providerSessionRef).toBeNull()
  })

  describe('a sub-agent result arriving while the request is pending', () => {
    it('starts no collect turn in the old provider session (resume-agent)', async () => {
      const ctx = setup([oneTurn()])
      const sessionId = await open(ctx)
      await ctx.service.send(sessionId, { inputId: 'u1', text: 'spawn and do not wait', delivery: 'queue' })
      const driver = ctx.factory.last
      driver.emit({ kind: 'provider.ref', providerSessionRef: 'thread-1' })
      startTurn(driver, 'u1')
      driver.emit({ kind: 'subagent.started', subagentId: 'c1', parentId: null, agentKind: 'background', description: 'child thread' })
      endTurn(driver)
      expect(await ctx.service.update(sessionId, FRESH)).toEqual({ outcome: 'deferred' })
      const requestedAt = ctx.events(sessionId).length

      driver.emit({ kind: 'subagent.result', subagentId: 'c1', summary: 'C1 DONE' }, { kind: 'subagent.phase', subagentId: 'c1', phase: 'idle' })
      ctx.clock.advance(DEFAULT_LIMITS.settleDebounceMs)
      await tick()

      // Without the request Core would ask this provider session to collect c1.
      expect(driver.sent.map((input) => input.inputId)).toEqual(['u1'])
      expect(driver.closed).toBe('fresh_session')
      expect(turnsStartedAfter(ctx, sessionId, requestedAt)).toEqual([])
      expect(of(ctx.events(sessionId), 'input.accepted').map((event) => event.inputId)).toEqual(['u1'])
    })

    it('starts no collect turn while an input sent before the request still keeps it pending', async () => {
      const ctx = setup([oneTurn()])
      const sessionId = await open(ctx)
      await ctx.service.send(sessionId, { inputId: 'u1', text: 'spawn and do not wait', delivery: 'queue' })
      const driver = ctx.factory.last
      startTurn(driver, 'u1')
      driver.emit({ kind: 'subagent.started', subagentId: 'c1', parentId: null, agentKind: 'background', description: 'child thread' })
      endTurn(driver)
      // Written to the provider before the request: it runs in this provider session.
      await ctx.service.send(sessionId, { inputId: 'u2', text: 'status?', delivery: 'queue' })
      expect(await ctx.service.update(sessionId, FRESH)).toEqual({ outcome: 'deferred' })

      driver.emit({ kind: 'subagent.phase', subagentId: 'c1', phase: 'idle' })
      ctx.clock.advance(DEFAULT_LIMITS.settleDebounceMs)
      await tick()
      expect(of(ctx.events(sessionId), 'input.accepted').map((event) => event.inputId)).toEqual(['u1', 'u2'])
      turn(driver, 'u2')
      await tick()
      expect(driver.closed).toBe('fresh_session')
      expect(of(ctx.events(sessionId), 'input.accepted').map((event) => event.inputId)).toEqual(['u1', 'u2'])
    })

    it('delivers delegated results to the fresh provider session after the host\'s first turn there', async () => {
      const parentFactory = oneTurn()
      const helperFactory = new ScriptedDriverFactory(descriptor('helper'))
      const ctx = setup([parentFactory, helperFactory])
      const { sessionId } = await ctx.service.open({ driver: 'codex-like', model: 'big', cwd: '/repo', policy: { subagents: 'enabled', subagentRuntime: { mode: 'delegated', driver: 'helper', model: 'small' } } })
      await ctx.service.send(sessionId, { inputId: 'u1', text: 'split the work', delivery: 'queue' })
      const parent = parentFactory.last
      parent.emit({ kind: 'provider.ref', providerSessionRef: 'thread-1' })
      startTurn(parent, 'u1')
      await ctx.service.delegate(sessionId, { description: 'Review the API', prompt: 'Review api.ts' })
      endTurn(parent)
      expect(await ctx.service.update(sessionId, FRESH)).toEqual({ outcome: 'deferred' })
      const requestedAt = ctx.events(sessionId).length

      const child = helperFactory.last
      turn(child, child.sent[0]!.inputId)
      await tick()
      ctx.clock.advance(DEFAULT_LIMITS.settleDebounceMs)
      await tick()

      // The result does not start a system turn in the provider session being replaced.
      expect(parent.sent.map((input) => input.inputId)).toEqual(['u1'])
      expect(parent.closed).toBe('fresh_session')
      expect(turnsStartedAfter(ctx, sessionId, requestedAt)).toEqual([])

      // Nor ahead of the host's handoff: it follows the fresh session's first turn.
      await ctx.service.send(sessionId, { inputId: 'h1', text: 'handoff', delivery: 'queue' })
      const fresh = parentFactory.last
      expect(fresh).not.toBe(parent)
      expect(fresh.spec.providerSessionRef).toBeNull()
      expect(fresh.sent.map((input) => input.inputId)).toEqual(['h1'])
      turn(fresh, 'h1')
      await tick()
      expect(fresh.sent).toHaveLength(2)
      expect(fresh.sent[1]).toMatchObject({ origin: 'system', text: expect.stringContaining('Review the API (completed)') })
    })

    it('never journals a turn the old provider starts on its own while it is being replaced', async () => {
      const ctx = setup()
      const { sessionId, driver } = await withHistory(ctx)
      // A late task notification makes the provider continue just as it is closed.
      driver.onClose = [{ kind: 'turn.started', trigger: 'continuation', inputIds: [] }, { kind: 'turn.output', channel: 'text', delta: 'stale' }]
      const requestedAt = ctx.events(sessionId).length
      expect(await ctx.service.update(sessionId, FRESH)).toEqual({ outcome: 'applied' })
      expect(turnsStartedAfter(ctx, sessionId, requestedAt)).toEqual([])
      expect(ctx.service.snapshot(sessionId)).toMatchObject({ openTurn: null, phase: 'idle' })
    })
  })

  describe('inputs sent while the request is pending', () => {
    it('reach the fresh provider session in order, after the request applies; an interrupt stops the running turn and goes first', async () => {
      const ctx = setup()
      const { sessionId, driver } = await running(ctx)
      expect(await ctx.service.update(sessionId, FRESH)).toEqual({ outcome: 'deferred' })
      const requestedAt = ctx.events(sessionId).length

      expect(await ctx.service.send(sessionId, { inputId: 'q1', text: 'next step', delivery: 'queue' })).toEqual({ inputId: 'q1', state: 'accepted' })
      await ctx.service.send(sessionId, { inputId: 's1', text: 'also this', delivery: 'steer' })
      // Nothing new reaches the provider session being replaced.
      expect(driver.calls).toEqual(['send:u1', 'send:u2'])
      await ctx.service.send(sessionId, { inputId: 'i1', text: 'stop, do this instead', delivery: 'interrupt' })
      expect(driver.calls).toEqual(['send:u1', 'send:u2', 'interrupt'])

      driver.emit({ kind: 'turn.completed', status: 'stopped', text: '', usage: {} })
      await tick()

      expect(driver.closed).toBe('fresh_session')
      const fresh = ctx.factory.last
      expect(fresh).not.toBe(driver)
      expect(fresh.spec.providerSessionRef).toBeNull()
      expect(fresh.sent.map((input) => [input.inputId, input.delivery])).toEqual([['i1', 'queue'], ['q1', 'queue'], ['s1', 'queue']])
      turn(fresh, 'i1')

      const list = ctx.events(sessionId)
      const cut = of(list, 'turn.completed').find((event) => event.turnId === 'turn-2')
      expect(cut).toMatchObject({ status: 'interrupted', text: 'partial' })
      const after = list.slice(requestedAt).filter((event) => ['turn.completed', 'session.updated', 'session.process', 'turn.started'].includes(event.type))
      expect(after.map((event) => `${event.type}:${'reason' in event ? event.reason ?? '' : ''}${'outcome' in event ? event.outcome : ''}${'state' in event ? event.state : ''}`)).toEqual([
        'turn.completed:',
        'session.updated:applied',
        'session.process:fresh_sessionretired',
        'session.process:started',
        'turn.started:',
        'turn.completed:',
      ])
      expect(of(list.slice(requestedAt), 'turn.started')[0]?.inputIds).toEqual(['i1'])
      // The journal keeps the requested deliveries.
      expect(of(list, 'input.accepted').map((event) => event.delivery)).toEqual(['queue', 'queue', 'queue', 'steer', 'interrupt'])
    })

    it('runs inputs sent before the request in the old provider session, and the ones sent after in the fresh one (held input)', async () => {
      const ctx = setup([oneTurn()])
      const { sessionId, driver } = await running(ctx)
      await ctx.service.send(sessionId, { inputId: 'before', text: 'queued before', delivery: 'queue' })
      expect(await ctx.service.update(sessionId, FRESH)).toEqual({ outcome: 'deferred' })
      await ctx.service.send(sessionId, { inputId: 'after-1', text: 'queued after', delivery: 'queue' })
      await ctx.service.send(sessionId, { inputId: 'after-2', text: 'and after', delivery: 'queue' })

      endTurn(driver)
      await tick()
      // The input Core held from before the request goes to the old provider session first.
      expect(driver.sent.map((input) => input.inputId)).toEqual(['u1', 'u2', 'before'])
      expect(driver.closed).toBeNull()
      turn(driver, 'before')
      await tick()

      expect(driver.closed).toBe('fresh_session')
      const fresh = ctx.factory.last
      expect(fresh.spec.providerSessionRef).toBeNull()
      // One turn at a time: the next held input follows when the first one's turn ends.
      expect(fresh.sent.map((input) => input.inputId)).toEqual(['after-1'])
      turn(fresh, 'after-1')
      await tick()
      expect(fresh.sent.map((input) => input.inputId)).toEqual(['after-1', 'after-2'])
    })

    it('carries the notice about interrupted work into no fresh provider session', async () => {
      const ctx = setup()
      const { sessionId, driver } = await running(ctx)
      // Work of the old provider session that did not finish: the next input would normally say so.
      driver.emit({ kind: 'subagent.started', subagentId: 'a1', parentId: null, agentKind: 'foreground', description: 'Long job' }, { kind: 'subagent.phase', subagentId: 'a1', phase: 'stopped' })
      expect(ctx.service.snapshot(sessionId).pendingInterruptions.subagentIds).toEqual(['a1'])
      expect(await ctx.service.update(sessionId, FRESH)).toEqual({ outcome: 'deferred' })
      await ctx.service.send(sessionId, { inputId: 'h1', text: 'handoff', delivery: 'queue' })
      endTurn(driver)
      ctx.clock.advance(DEFAULT_LIMITS.settleDebounceMs)
      await tick()
      expect(driver.closed).toBe('fresh_session')
      expect(ctx.factory.last.sent.map((input) => input.text)).toEqual(['handoff'])
      expect(of(ctx.events(sessionId), 'notice.interruption')).toEqual([])
      expect(ctx.service.snapshot(sessionId).pendingInterruptions).toEqual({ subagentIds: [], inputIds: [] })
    })
  })

  describe('a pending request is never stranded', () => {
    it('applies right after a crash and gives the held input to the fresh process', async () => {
      const ctx = setup()
      const { sessionId, driver } = await running(ctx)
      await ctx.service.update(sessionId, FRESH)
      await ctx.service.send(sessionId, { inputId: 'h1', text: 'handoff', delivery: 'queue' })
      driver.emit({ kind: 'process.exited', exitCode: 1, signal: null })
      await tick()
      expect(ctx.updates(sessionId).map(([outcome]) => outcome)).toEqual(['deferred', 'applied'])
      const fresh = ctx.factory.last
      expect(fresh).not.toBe(driver)
      expect(fresh.spec.providerSessionRef).toBeNull()
      expect(fresh.sent.map((input) => input.inputId)).toEqual(['h1'])
    })

    it('applies after the interrupt grace retires a provider that ignored the stop', async () => {
      const ctx = setup()
      const { sessionId, driver } = await running(ctx)
      await ctx.service.update(sessionId, FRESH)
      await ctx.service.send(sessionId, { inputId: 'i1', text: 'stop', delivery: 'interrupt' })
      ctx.clock.advance(1_000)
      await tick()
      expect(driver.closed).toBe('user_stop')
      expect(ctx.updates(sessionId).map(([outcome]) => outcome)).toEqual(['deferred', 'applied'])
      expect(ctx.factory.last.spec.providerSessionRef).toBeNull()
      expect(ctx.factory.last.sent.map((input) => input.inputId)).toEqual(['i1'])
    })

    it('drops the request and the input it held when the session closes first', async () => {
      const ctx = setup()
      const { sessionId } = await running(ctx)
      await ctx.service.update(sessionId, FRESH)
      await ctx.service.send(sessionId, { inputId: 'h1', text: 'handoff', delivery: 'queue' })
      await ctx.service.close(sessionId, 'conversation_deleted')
      expect(ctx.updates(sessionId).map(([outcome, , reason]) => [outcome, reason])).toEqual([['deferred', null], ['dropped', 'session_closed']])
      expect(ctx.service.snapshot(sessionId).inputs.h1).toMatchObject({ state: 'interrupted' })
      expect(ctx.factory.sessions).toHaveLength(1)
    })

    it('applies at a host shutdown without starting a process; the held input is interrupted', async () => {
      const ctx = setup()
      const { sessionId } = await running(ctx)
      await ctx.service.update(sessionId, FRESH)
      await ctx.service.send(sessionId, { inputId: 'h1', text: 'handoff', delivery: 'queue' })
      await ctx.service.shutdown()
      await tick()
      expect(ctx.updates(sessionId).map(([outcome]) => outcome)).toEqual(['deferred', 'applied'])
      expect(ctx.service.snapshot(sessionId)).toMatchObject({ providerSessionRef: null, inputs: { h1: { state: 'interrupted' } } })
      expect(ctx.factory.sessions).toHaveLength(1)
    })

    it('survives a host restart in the snapshot and applies at recovery', async () => {
      const first = setup()
      const { sessionId } = await running(first)
      await first.service.update(sessionId, FRESH)
      // The host dies here: no shutdown, the journal keeps the pending request.
      const ctx = setup([nativeQueue()], first.journal, first.clock)
      expect(ctx.service.snapshot(sessionId).pendingUpdate).toEqual({ providerSession: 'fresh' })
      expect(ctx.service.recover()).toEqual([sessionId])
      expect(ctx.updates(sessionId).map(([outcome]) => outcome)).toEqual(['deferred', 'applied'])
      expect(ctx.service.snapshot(sessionId).providerSessionRef).toBeNull()
      await ctx.service.open({ driver: 'claude-like', model: 'm', cwd: '/repo', policy: { subagents: 'enabled' }, resume: { sessionId } })
      await ctx.service.send(sessionId, { inputId: 'h1', text: 'handoff', delivery: 'queue' })
      expect(ctx.factory.last.spec.providerSessionRef).toBeNull()
    })

    it('survives a host restart in the SQLite journal', async () => {
      const home = await mkdtemp(path.join(tmpdir(), 'fresh provider ')); roots.push(home)
      const clock = new FakeClock()
      const journal = await SqliteSessionJournal.open({ scope: 'p', owner: 'host-a', home, heartbeat: false })
      const first = setup([nativeQueue()], journal, clock)
      const { sessionId } = await running(first)
      expect(await first.service.update(sessionId, { providerSession: 'fresh', freshSeed: 'HANDOFF' })).toEqual({ outcome: 'deferred' })
      journal.close()

      const reopened = await SqliteSessionJournal.open({ scope: 'p', owner: 'host-b', home, heartbeat: false })
      try {
        expect(reopened.snapshot(sessionId)).toMatchObject({ pendingUpdate: { providerSession: 'fresh', freshSeed: 'HANDOFF' }, providerSessionRef: 'prov-1' })
        const ctx = setup([nativeQueue()], reopened, clock)
        expect(ctx.service.recover()).toEqual([sessionId])
        expect(reopened.snapshot(sessionId)).toMatchObject({ providerSessionRef: null, freshSeed: 'HANDOFF' })
        expect(reopened.snapshot(sessionId)).not.toHaveProperty('pendingUpdate')
        expect(ctx.updates(sessionId).map(([outcome]) => outcome)).toEqual(['deferred', 'applied'])
      } finally { reopened.close() }
    })
  })

  describe('freshSeed: the text the fresh provider session\'s first turn starts with', () => {
    const SEEDED = { providerSession: 'fresh', freshSeed: 'HANDOFF: step 3 of 5, tests pass' } as const

    it('prefixes the first host input in the new provider session, once, and records it', async () => {
      const ctx = setup()
      const { sessionId } = await withHistory(ctx)
      expect(await ctx.service.update(sessionId, SEEDED)).toEqual({ outcome: 'applied' })
      expect(ctx.updates(sessionId)).toEqual([['applied', SEEDED, null]])
      expect(ctx.service.snapshot(sessionId).freshSeed).toBe(SEEDED.freshSeed)

      await ctx.service.send(sessionId, { inputId: 'h1', text: 'continue', delivery: 'queue' })
      const fresh = ctx.factory.last
      expect(fresh.sent[0]?.text).toBe(`${SEEDED.freshSeed}\n\ncontinue`)
      turn(fresh, 'h1')
      await ctx.service.send(sessionId, { inputId: 'h2', text: 'and then', delivery: 'queue' })
      expect(fresh.sent[1]?.text).toBe('and then')

      const list = ctx.events(sessionId)
      expect(of(list, 'notice.seed')).toEqual([expect.objectContaining({ inputId: 'h1', chars: SEEDED.freshSeed.length })])
      const noticed = list.findIndex((event) => event.type === 'notice.seed')
      expect(noticed).toBeLessThan(list.findIndex((event) => event.type === 'turn.started' && event.inputIds.includes('h1')))
      // The journal keeps what the host sent; the seed is in the applied change.
      expect(of(list, 'input.accepted').find((event) => event.inputId === 'h1')?.text).toBe('continue')
      expect(ctx.service.snapshot(sessionId)).not.toHaveProperty('freshSeed')
    })

    it('prefixes the held input when a deferred request applies', async () => {
      const ctx = setup([oneTurn()])
      const { sessionId, driver } = await running(ctx)
      expect(await ctx.service.update(sessionId, SEEDED)).toEqual({ outcome: 'deferred' })
      await ctx.service.send(sessionId, { inputId: 'h1', text: 'continue', delivery: 'queue' })
      await ctx.service.send(sessionId, { inputId: 'h2', text: 'then this', delivery: 'queue' })
      endTurn(driver)
      await tick()
      const fresh = ctx.factory.last
      expect(fresh.sent.map((input) => input.text)).toEqual([`${SEEDED.freshSeed}\n\ncontinue`])
      turn(fresh, 'h1')
      await tick()
      expect(fresh.sent.map((input) => input.text)).toEqual([`${SEEDED.freshSeed}\n\ncontinue`, 'then this'])
    })

    it('prefixes a turn Core starts with sub-agent results when that is the first one in the new provider session', async () => {
      const parentFactory = oneTurn()
      const helperFactory = new ScriptedDriverFactory(descriptor('helper'))
      const ctx = setup([parentFactory, helperFactory])
      const { sessionId } = await ctx.service.open({ driver: 'codex-like', model: 'big', cwd: '/repo', policy: { subagents: 'enabled', subagentRuntime: { mode: 'delegated', driver: 'helper', model: 'small' } } })
      await ctx.service.send(sessionId, { inputId: 'u1', text: 'split the work', delivery: 'queue' })
      const parent = parentFactory.last
      parent.emit({ kind: 'provider.ref', providerSessionRef: 'thread-1' })
      startTurn(parent, 'u1')
      const { subagentId } = await ctx.service.delegate(sessionId, { description: 'Review the API', prompt: 'Review api.ts' })
      endTurn(parent)
      expect(await ctx.service.update(sessionId, SEEDED)).toEqual({ outcome: 'deferred' })

      const child = helperFactory.last
      turn(child, child.sent[0]!.inputId)
      await tick()
      ctx.clock.advance(DEFAULT_LIMITS.settleDebounceMs)
      await tick()

      expect(parent.closed).toBe('fresh_session')
      const fresh = parentFactory.last
      expect(fresh).not.toBe(parent)
      expect(fresh.spec.providerSessionRef).toBeNull()
      expect(fresh.sent).toHaveLength(1)
      expect(fresh.sent[0]?.origin).toBe('system')
      expect(fresh.sent[0]?.text.startsWith(`${SEEDED.freshSeed}\n\n[Specrails session] Sub-agents you delegated have finished.`)).toBe(true)
      expect(fresh.sent[0]?.text).toContain('Review the API (completed)')
      startTurn(fresh, fresh.sent[0]!.inputId)
      const list = ctx.events(sessionId)
      expect(of(list, 'notice.seed')).toEqual([expect.objectContaining({ inputId: fresh.sent[0]!.inputId, chars: SEEDED.freshSeed.length })])
      expect(of(list, 'turn.started').at(-1)).toMatchObject({ origin: 'system', inputIds: [fresh.sent[0]!.inputId] })
      expect(ctx.service.snapshot(sessionId).subagents[subagentId]).toMatchObject({ phase: 'idle' })
      expect(ctx.service.snapshot(sessionId)).not.toHaveProperty('freshSeed')
    })

    it('gives the seed to a host input held for the new provider session; sub-agent results follow its turn', async () => {
      const parentFactory = oneTurn()
      const helperFactory = new ScriptedDriverFactory(descriptor('helper'))
      const ctx = setup([parentFactory, helperFactory])
      const { sessionId } = await ctx.service.open({ driver: 'codex-like', model: 'big', cwd: '/repo', policy: { subagents: 'enabled', subagentRuntime: { mode: 'delegated', driver: 'helper', model: 'small' } } })
      await ctx.service.send(sessionId, { inputId: 'u1', text: 'split the work', delivery: 'queue' })
      const parent = parentFactory.last
      startTurn(parent, 'u1')
      await ctx.service.delegate(sessionId, { description: 'Review the API', prompt: 'Review api.ts' })
      endTurn(parent)
      // No parent process is left when the child finishes (a configuration change retired it).
      expect(await ctx.service.update(sessionId, { effort: 'high' })).toEqual({ outcome: 'applied' })
      expect(parent.closed).toBe('config_change')
      expect(await ctx.service.update(sessionId, SEEDED)).toEqual({ outcome: 'deferred' })
      await ctx.service.send(sessionId, { inputId: 'h1', text: 'continue', delivery: 'queue' })

      const child = helperFactory.last
      turn(child, child.sent[0]!.inputId)
      await tick()
      ctx.clock.advance(DEFAULT_LIMITS.settleDebounceMs)
      await tick()

      const fresh = parentFactory.last
      expect(fresh.sent.map((input) => input.text)).toEqual([`${SEEDED.freshSeed}\n\ncontinue`])
      turn(fresh, 'h1')
      await tick()
      expect(fresh.sent).toHaveLength(2)
      expect(fresh.sent[1]).toMatchObject({ origin: 'system', text: expect.stringMatching(/^\[Specrails session\] Sub-agents you delegated/) })
    })

    it('keeps the seed for the next input when the first one cannot be delivered', async () => {
      const factory = nativeQueue()
      let failWrites = 0
      const open = factory.open.bind(factory)
      factory.open = async (spec, sink) => {
        const session = await open(spec, sink) as ScriptedDriverSession
        const send = session.send.bind(session)
        session.send = async (input) => { if (failWrites > 0) { failWrites -= 1; throw new Error('stdin closed') } return send(input) }
        return session
      }
      const ctx = setup([factory])
      const { sessionId } = await withHistory(ctx)
      await ctx.service.update(sessionId, SEEDED)
      // The process cannot start: the seed stays armed.
      ctx.factory.openError = new Error('CLI missing')
      await expect(ctx.service.send(sessionId, { inputId: 'h1', text: 'continue', delivery: 'queue' })).rejects.toMatchObject({ code: 'driver_unavailable' })
      expect(ctx.service.snapshot(sessionId).freshSeed).toBe(SEEDED.freshSeed)
      // The write fails after the seed was claimed: the next input carries it.
      ctx.factory.openError = null
      failWrites = 1
      await expect(ctx.service.send(sessionId, { inputId: 'h2', text: 'again', delivery: 'queue' })).rejects.toMatchObject({ code: 'internal' })
      await ctx.service.send(sessionId, { inputId: 'h3', text: 'retry', delivery: 'queue' })
      const delivered = ctx.factory.last.sent.map((input) => input.text)
      expect(delivered).toHaveLength(1)
      // The interruption notice about h1 and h2 sits between the seed and the text.
      expect(delivered[0]?.startsWith(`${SEEDED.freshSeed}\n\n[Specrails session notice]`)).toBe(true)
      expect(delivered[0]?.endsWith('retry')).toBe(true)
      expect(of(ctx.events(sessionId), 'notice.seed').map((event) => event.inputId)).toEqual(['h2', 'h3'])
      expect(ctx.service.snapshot(sessionId)).not.toHaveProperty('freshSeed')
    })

    it('survives a host restart while pending, and while armed for a first turn that has not started', async () => {
      // Pending when the host died.
      const first = setup()
      const { sessionId } = await running(first)
      expect(await first.service.update(sessionId, SEEDED)).toEqual({ outcome: 'deferred' })
      expect(first.service.snapshot(sessionId).pendingUpdate).toEqual(SEEDED)
      const second = setup([nativeQueue()], first.journal, first.clock)
      expect(second.service.recover()).toEqual([sessionId])
      expect(second.service.snapshot(sessionId)).toMatchObject({ providerSessionRef: null, freshSeed: SEEDED.freshSeed })

      // Armed (applied, no turn yet) when the host restarted again.
      const third = setup([nativeQueue()], first.journal, first.clock)
      expect(third.service.recover()).toEqual([])
      await third.service.open({ driver: 'claude-like', model: 'm', cwd: '/repo', policy: { subagents: 'enabled' }, resume: { sessionId } })
      await third.service.send(sessionId, { inputId: 'h1', text: 'continue', delivery: 'queue' })
      expect(third.factory.last.spec.providerSessionRef).toBeNull()
      expect(third.factory.last.sent[0]?.text).toBe(`${SEEDED.freshSeed}\n\ncontinue`)
    })

    it('coalesces to the latest seed', async () => {
      const ctx = setup()
      const { sessionId, driver } = await running(ctx)
      expect(await ctx.service.update(sessionId, { providerSession: 'fresh', freshSeed: 'S1' })).toEqual({ outcome: 'deferred' })
      expect(await ctx.service.update(sessionId, { providerSession: 'fresh', freshSeed: 'S1' })).toEqual({ outcome: 'deferred' })
      expect(await ctx.service.update(sessionId, { providerSession: 'fresh', freshSeed: 'S2' })).toEqual({ outcome: 'deferred' })
      // A request without a seed keeps the one pending.
      expect(await ctx.service.update(sessionId, FRESH)).toEqual({ outcome: 'deferred' })
      expect(ctx.service.snapshot(sessionId).pendingUpdate).toEqual({ providerSession: 'fresh', freshSeed: 'S2' })
      endTurn(driver)
      await tick()
      expect(ctx.updates(sessionId)).toEqual([
        ['deferred', { providerSession: 'fresh', freshSeed: 'S1' }, null],
        ['deferred', { providerSession: 'fresh', freshSeed: 'S2' }, null],
        ['applied', { providerSession: 'fresh', freshSeed: 'S2' }, null],
      ])

      // Already fresh, first turn not started yet: a new seed replaces the armed one; the same seed is a no-op.
      expect(await ctx.service.update(sessionId, { providerSession: 'fresh', freshSeed: 'S3' })).toEqual({ outcome: 'applied' })
      const settled = ctx.events(sessionId).length
      expect(await ctx.service.update(sessionId, { providerSession: 'fresh', freshSeed: 'S3' })).toEqual({ outcome: 'applied' })
      expect(ctx.events(sessionId)).toHaveLength(settled)
      expect(ctx.factory.sessions).toHaveLength(1)
      await ctx.service.send(sessionId, { inputId: 'h1', text: 'go', delivery: 'queue' })
      expect(ctx.factory.last.sent[0]?.text).toBe('S3\n\ngo')
      expect(of(ctx.events(sessionId), 'notice.seed').map((event) => event.chars)).toEqual([2])
    })
  })

  it('applies together with configuration changes in the same update', async () => {
    const ctx = setup()
    const { sessionId } = await ctx.service.open({ driver: 'claude-like', model: 'm', cwd: '/repo', systemPrompt: 'v1', policy: { subagents: 'enabled' } })
    await ctx.service.send(sessionId, { inputId: 'u1', text: 'go', delivery: 'queue' })
    const driver = ctx.factory.last
    driver.emit({ kind: 'provider.ref', providerSessionRef: 'prov-1' })
    startTurn(driver, 'u1')

    expect(await ctx.service.update(sessionId, { systemPrompt: 'v2', providerSession: 'fresh' })).toEqual({ outcome: 'deferred' })
    expect(ctx.service.snapshot(sessionId).pendingUpdate).toEqual({ systemPrompt: 'v2', providerSession: 'fresh' })
    endTurn(driver)
    await tick()

    expect(ctx.updates(sessionId)).toEqual([
      ['deferred', { systemPrompt: 'v2', providerSession: 'fresh' }, null],
      ['applied', { systemPrompt: 'v2', providerSession: 'fresh' }, null],
    ])
    expect(driver.closed).toBe('fresh_session')
    expect(of(ctx.events(sessionId), 'session.process').filter((event) => event.state === 'retired')).toHaveLength(1)
    await ctx.service.send(sessionId, { inputId: 'h1', text: 'handoff', delivery: 'queue' })
    expect(ctx.factory.last.spec).toMatchObject({ systemPrompt: 'v2', providerSessionRef: null })
  })

  it('merges with a configuration change deferred earlier: one applied outcome settles both', async () => {
    const ctx = setup()
    const { sessionId, driver } = await running(ctx)
    expect(await ctx.service.update(sessionId, { effort: 'high' })).toEqual({ outcome: 'deferred' })
    expect(await ctx.service.update(sessionId, FRESH)).toEqual({ outcome: 'deferred' })
    endTurn(driver)
    await tick()
    expect(ctx.updates(sessionId)).toEqual([
      ['deferred', { effort: 'high' }, null],
      ['deferred', { providerSession: 'fresh' }, null],
      ['applied', { effort: 'high', providerSession: 'fresh' }, null],
    ])
    expect(ctx.service.snapshot(sessionId)).toMatchObject({ effort: 'high', providerSessionRef: null })
  })

  it('coalesces repeated requests: one deferral, one application, and nothing to do on a session that is already fresh', async () => {
    const ctx = setup()
    const { sessionId, driver } = await running(ctx)
    for (let index = 0; index < 3; index++) expect(await ctx.service.update(sessionId, FRESH)).toEqual({ outcome: 'deferred' })
    endTurn(driver)
    await tick()
    expect(ctx.updates(sessionId).map(([outcome]) => outcome)).toEqual(['deferred', 'applied'])
    expect(driver.calls.filter((call) => call.startsWith('close:'))).toEqual(['close:fresh_session'])

    const settled = ctx.events(sessionId).length
    // Nothing has run since: the session is already fresh.
    expect(await ctx.service.update(sessionId, FRESH)).toEqual({ outcome: 'applied' })
    expect(await ctx.service.update(sessionId, FRESH)).toEqual({ outcome: 'applied' })
    expect(ctx.events(sessionId)).toHaveLength(settled)

    const brandNew = await open(ctx)
    expect(await ctx.service.update(brandNew, FRESH)).toEqual({ outcome: 'applied' })
    expect(ctx.updates(brandNew)).toEqual([])
  })
})

import { SessionService } from '../application/session-service.js'
import { validateDescriptor } from '../domain/descriptor.js'
import type { SessionEventBody } from '../domain/events.js'
import { resolvePolicy } from '../domain/policy.js'
import type { DriverFactory, DriverOpenSpec } from '../ports.js'
import { FakeClock, SequentialIds } from './fake-clock.js'
import { MemoryJournal } from './memory-journal.js'
import { catalogOf } from './scripted-driver.js'

/**
 * Shared behavioural contract for every session driver (Liskov substitution:
 * the application must not care which provider it talks to). Framework-free:
 * each check throws on failure, so any test runner can execute it.
 */
export interface ConformanceHarness {
  /** A fresh factory whose provider answers one simple prompt with text and ends the turn. */
  factory(): DriverFactory
  /** Let the provider progress until it waits for input (e.g. a replay's idle point). */
  settle(factory: DriverFactory): Promise<void>
  /** Model to open sessions with. */
  model: string
  /** Sub-agent policy the scripted turn was recorded with. */
  subagents: 'enabled' | 'disabled'
}

export interface ConformanceCheck {
  name: string
  run(harness: ConformanceHarness): Promise<void>
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Driver conformance: ${message}`)
}

async function oneTurn(harness: ConformanceHarness, delivery: 'queue' | 'interrupt' = 'queue', opened: DriverOpenSpec[] = []) {
  const factory = harness.factory()
  const journal = new MemoryJournal()
  // Records what each provider process was opened with (e.g. the session to resume).
  const recording: DriverFactory = { descriptor: factory.descriptor, open: (spec, sink) => { opened.push(spec); return factory.open(spec, sink) } }
  const service = new SessionService({ journal, drivers: catalogOf(recording), clock: new FakeClock(), ids: new SequentialIds() })
  const { sessionId } = await service.open({ driver: factory.descriptor.id, model: harness.model, cwd: process.cwd(), policy: { subagents: harness.subagents } })
  await service.send(sessionId, { inputId: 'conformance-1', text: 'Reply briefly.', delivery })
  await harness.settle(factory)
  const events = () => journal.events(sessionId).map((envelope) => envelope.event as SessionEventBody)
  return { factory, journal, service, sessionId, events }
}

export const DRIVER_CONFORMANCE: readonly ConformanceCheck[] = Object.freeze([
  {
    name: 'declares a valid, coherent descriptor',
    async run(harness) {
      validateDescriptor(harness.factory().descriptor)
    },
  },
  {
    name: 'refuses policies it cannot enforce instead of ignoring them',
    async run(harness) {
      const descriptor = harness.factory().descriptor
      const caps = descriptor.capabilities
      const refuses = (input: Parameters<typeof resolvePolicy>[0]) => {
        try { resolvePolicy(input, descriptor); return false } catch (error) { return (error as { code?: string }).code === 'policy_unenforceable' }
      }
      if (caps.subagents === 'supported') assert(refuses({ subagents: 'disabled' }) === !caps.subagentDisable, 'sub-agent disabling must match subagentDisable')
      assert(refuses({ subagents: 'disabled', tools: { mode: 'read-only' } }) === !caps.toolFiltering, 'tool filtering must match toolFiltering')
    },
  },
  {
    name: 'runs one user turn with ordered receipts and a terminal outcome',
    async run(harness) {
      const { events, service, sessionId } = await oneTurn(harness)
      const list = events()
      const types = list.map((event) => event.type)
      const index = (predicate: (event: SessionEventBody) => boolean) => list.findIndex(predicate)
      const accepted = index((event) => event.type === 'input.accepted')
      const started = index((event) => event.type === 'input.state' && event.state === 'started')
      const turnStarted = index((event) => event.type === 'turn.started')
      const turnDone = index((event) => event.type === 'turn.completed')
      assert(types.includes('session.process'), 'the provider process start is recorded')
      assert(accepted >= 0 && started > accepted, 'the input is accepted, then started')
      assert(turnStarted >= 0 && turnDone > turnStarted, 'the turn starts and completes')
      const turn = list[turnStarted] as Extract<SessionEventBody, { type: 'turn.started' }>
      assert(turn.origin === 'user' && turn.inputIds.includes('conformance-1'), 'the turn is a user turn bound to its input')
      const done = list[turnDone] as Extract<SessionEventBody, { type: 'turn.completed' }>
      assert(done.status === 'completed' && done.text.trim().length > 0, 'the turn completes with text')
      const snapshot = service.snapshot(sessionId)
      assert(snapshot.inputs['conformance-1']?.state === 'completed', 'the input completes with its turn')
      assert(snapshot.openTurn === null && snapshot.phase === 'idle', 'the session is idle after a turn without sub-agents')
    },
  },
  {
    name: 'says its text once: what the turn streams is what it ends with',
    async run(harness) {
      const { events } = await oneTurn(harness)
      const streamed = events().flatMap((event) => (event.type === 'turn.output' && event.channel === 'text' ? [event.delta] : [])).join('').trim()
      const done = events().find((event): event is Extract<SessionEventBody, { type: 'turn.completed' }> => event.type === 'turn.completed')
      assert(done, 'a turn completed')
      const text = done.text.trim()
      assert(streamed.endsWith(text), 'the streamed text ends with the text of the turn')
      assert(streamed.indexOf(text) === streamed.length - text.length, 'the text of the turn is streamed only once')
    },
  },
  {
    name: 'declares its interrupt mechanism and treats an interrupt on an idle session as a queued input',
    async run(harness) {
      const caps = harness.factory().descriptor.capabilities
      assert(caps.interrupt === 'native' || caps.interrupt === 'emulated', 'capabilities.interrupt is native or emulated')
      const { events, service, sessionId } = await oneTurn(harness, 'interrupt')
      const list = events()
      const accepted = list.find((event): event is Extract<SessionEventBody, { type: 'input.accepted' }> => event.type === 'input.accepted')
      assert(accepted?.delivery === 'interrupt', 'the journal keeps the requested delivery')
      const statuses = list.filter((event): event is Extract<SessionEventBody, { type: 'turn.completed' }> => event.type === 'turn.completed').map((event) => event.status)
      assert(statuses.length === 1 && statuses[0] === 'completed', 'nothing is interrupted on an idle session')
      assert(service.snapshot(sessionId).inputs['conformance-1']?.state === 'completed', 'the input completes with its turn')
    },
  },
  {
    name: 'reports usage according to its declared semantics',
    async run(harness) {
      const { events, factory } = await oneTurn(harness)
      const done = events().find((event): event is Extract<SessionEventBody, { type: 'turn.completed' }> => event.type === 'turn.completed')
      assert(done, 'a turn completed')
      const usage = factory.descriptor.capabilities.usage
      if (usage.costUsd === 'none') assert(done.usage.costUsd === null || done.usage.costEstimated, 'a driver without billed cost never reports billed USD')
      if (usage.tokens === 'none') assert(done.usage.inputTokens === null && done.usage.outputTokens === null, 'a driver without tokens reports none')
      for (const value of [done.usage.inputTokens, done.usage.outputTokens, done.usage.costUsd]) assert(value === null || (Number.isFinite(value) && value >= 0), 'usage values are null or non-negative')
    },
  },
  {
    name: 'starts a fresh provider session on request: no resume, a new provider reference',
    async run(harness) {
      const opened: DriverOpenSpec[] = []
      const { service, sessionId, factory, events } = await oneTurn(harness, 'queue', opened)
      assert(service.snapshot(sessionId).providerSessionRef !== null, 'the first turn reports the provider session to resume')
      assert((await service.update(sessionId, { providerSession: 'fresh' })).outcome === 'applied', 'an idle session applies the request at once')
      assert(service.snapshot(sessionId).providerSessionRef === null, 'the resume reference is forgotten')
      const requested = events().length
      await service.send(sessionId, { inputId: 'conformance-2', text: 'Reply briefly.', delivery: 'queue' })
      await harness.settle(factory)
      assert(opened.length === 2 && opened[0]!.providerSessionRef === null && opened[1]!.providerSessionRef === null, 'the next process opens without a provider session to resume')
      assert(events().slice(requested).some((event) => event.type === 'session.provider-ref'), 'the new provider session reports its reference')
      assert(service.snapshot(sessionId).inputs['conformance-2']?.state === 'completed', 'the next turn completes in the new provider session')
    },
  },
  {
    name: 'closes idempotently and emits nothing afterwards',
    async run(harness) {
      const { service, sessionId, journal, factory } = await oneTurn(harness)
      await service.close(sessionId, 'conformance')
      await service.close(sessionId, 'conformance')
      const count = journal.events(sessionId).length
      await harness.settle(factory)
      assert(journal.events(sessionId).length === count, 'no events after close')
      assert(service.snapshot(sessionId).status === 'closed', 'the session is closed')
    },
  },
])

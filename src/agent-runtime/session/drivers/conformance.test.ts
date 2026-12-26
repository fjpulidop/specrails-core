import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { AgentExecutionError, type AgentExecutor, type AgentRequest } from '../../executor-types.js'
import { SessionService } from '../application/session-service.js'
import { validateDescriptor } from '../domain/descriptor.js'
import type { TurnFailure } from '../domain/types.js'
import { DRIVER_CONFORMANCE, type ConformanceHarness } from '../testing/driver-conformance.js'
import { FakeClock, SequentialIds } from '../testing/fake-clock.js'
import { FixtureReplayer } from '../testing/fixture-replayer.js'
import { MemoryJournal } from '../testing/memory-journal.js'
import { catalogOf, descriptor } from '../testing/scripted-driver.js'
import { ClaudeDriverFactory } from './claude/driver.js'
import { CodexDriverFactory } from './codex/driver.js'
import { ExecutorDriverFactory, executorDescriptor } from './executor/driver.js'
import { DriverRegistry, createDriverRegistry } from './registry.js'

const fixture = (name: string) => fileURLToPath(new URL(`../testing/fixtures/${name}.jsonl`, import.meta.url))
const tick = () => new Promise((resolve) => setImmediate(resolve))

function replayHarness(name: string, make: (replayer: FixtureReplayer) => ConformanceHarness['factory'] extends () => infer F ? F : never, model: string, subagents: 'enabled' | 'disabled'): ConformanceHarness {
  const replayers = new WeakMap<object, FixtureReplayer>()
  return {
    model,
    subagents,
    factory() {
      const replayer = FixtureReplayer.fromFile(fixture(name))
      const factory = make(replayer)
      replayers.set(factory, replayer)
      return factory
    },
    async settle(factory) {
      const replayer = replayers.get(factory)!
      for (let index = 0; index < 5; index++) {
        if (replayer.sessions.length) await replayer.last.idle()
        await tick()
      }
    },
  }
}

/** A deterministic executor standing in for Gemini/Kimi/OpenAI-compatible CLIs. */
class EchoExecutor implements AgentExecutor {
  readonly requests: AgentRequest[] = []
  async execute(request: AgentRequest) {
    this.requests.push(request)
    request.onEvent?.({ kind: 'session', sessionId: 'echo-session' })
    request.onEvent?.({ kind: 'tool-start', tool: 'read_file', detail: 'README.md' })
    request.onEvent?.({ kind: 'tool-end', tool: 'read_file' })
    request.onEvent?.({ kind: 'text', text: 'ok' })
    return { text: 'ok', usage: { inputTokens: 10, outputTokens: 2, costUsd: null }, sessionId: 'echo-session' }
  }
}

const harnesses: Array<[string, ConformanceHarness]> = [
  ['claude', replayHarness('claude-disallowed', (replayer) => new ClaudeDriverFactory({ spawner: replayer.spawner, terminateGraceMs: 10 }), 'haiku', 'disabled')],
  ['claude, streaming its messages', replayHarness('claude-streamed', (replayer) => new ClaudeDriverFactory({ spawner: replayer.spawner, terminateGraceMs: 10 }), 'haiku', 'enabled')],
  ['codex', replayHarness('codex-disabled', (replayer) => new CodexDriverFactory({ spawner: replayer.spawner, terminateGraceMs: 10, declaredMcpServers: [] }), 'gpt-5.6-luna', 'disabled')],
  ['executor', {
    model: 'gemini-2.5-flash',
    subagents: 'disabled',
    factory: () => new ExecutorDriverFactory(executorDescriptor('gemini', 'Gemini CLI'), new EchoExecutor()),
    settle: async () => { for (let index = 0; index < 5; index++) await tick() },
  }],
]

describe.each(harnesses)('driver conformance: %s', (_name, harness) => {
  it.each(DRIVER_CONFORMANCE.map((check) => [check.name, check] as const))('%s', async (_check, check) => {
    await check.run(harness)
  })
})

describe('driver registry', () => {
  it('wires Claude, Codex and executor-backed drivers with valid descriptors', () => {
    const registry = createDriverRegistry({ executors: [{ id: 'gemini', displayName: 'Gemini CLI', executor: new EchoExecutor() }] })
    expect(registry.descriptors().map((item) => item.id)).toEqual(['claude', 'codex', 'gemini'])
    expect(registry.get('gemini')?.descriptor.capabilities).toMatchObject({ resident: false, subagents: 'unsupported' })
    expect(registry.descriptors().map((item) => [item.id, item.capabilities.interrupt])).toEqual([['claude', 'native'], ['codex', 'native'], ['gemini', 'emulated']])
    expect(registry.descriptors().map((item) => [item.id, item.capabilities.deferredMcpTools])).toEqual([['claude', true], ['codex', false], ['gemini', false]])
    expect(createDriverRegistry({ claude: false, codex: false }).descriptors()).toEqual([])
    expect(Object.isFrozen(registry)).toBe(true)
  })

  it('rejects duplicate ids and incoherent descriptors', () => {
    const fake = (id: string, caps = {}) => ({ descriptor: descriptor(id, caps), open: async () => { throw new Error('unused') } })
    expect(() => new DriverRegistry([fake('a'), fake('a')])).toThrow(/Duplicate/)
    expect(() => new DriverRegistry([fake('Bad Id')])).toThrow(/id must match/)
    expect(() => validateDescriptor(descriptor('x', { subagents: 'unsupported', subagentDisable: true }))).toThrow(/sub-agent capabilities/)
    expect(() => validateDescriptor(descriptor('x', { resident: false }))).toThrow(/native input queue requires/)
    expect(() => validateDescriptor(descriptor('x', { resident: false, nativeInputQueue: false }))).toThrow(/autonomous continuation requires/)
    expect(() => validateDescriptor(descriptor('x', { interrupt: 'sometimes' as never }))).toThrow(/interrupt must be/)
    expect(() => validateDescriptor(descriptor('x', { resident: false, nativeInputQueue: false, autonomousContinuation: false, subagents: 'unsupported', subagentDisable: false, interrupt: 'native' }))).toThrow(/native interrupt requires/)
    expect(() => validateDescriptor(descriptor('x', { interrupt: undefined }))).not.toThrow()
    expect(() => validateDescriptor(descriptor('x', { deferredMcpTools: 'yes' as never }))).toThrow(/deferredMcpTools must be a boolean/)
    expect(() => validateDescriptor(descriptor('x', { deferredMcpTools: undefined }))).not.toThrow()
  })
})

describe('executor-backed driver', () => {
  it('emulates interrupt delivery: aborts the running invocation, then resumes the provider session with the correction before held input', async () => {
    const requests: AgentRequest[] = []
    const executor: AgentExecutor = {
      async execute(request) {
        requests.push(request)
        request.onEvent?.({ kind: 'session', sessionId: 'exec-1' })
        if (request.prompt === 'long') {
          request.onEvent?.({ kind: 'text', text: 'halfway' })
          await new Promise((_, reject) => request.signal?.addEventListener('abort', () => reject(new AgentExecutionError('Agent cancelled', 'aborted'))))
        }
        return { text: `done: ${request.prompt}`, sessionId: 'exec-1', usage: { inputTokens: 1, outputTokens: 1, costUsd: null } }
      },
    }
    const journal = new MemoryJournal()
    const factory = new ExecutorDriverFactory(executorDescriptor('gemini', 'Gemini CLI'), executor)
    expect(factory.descriptor.capabilities.interrupt).toBe('emulated')
    const service = new SessionService({ journal, drivers: catalogOf(factory), clock: new FakeClock(), ids: new SequentialIds() })
    const { sessionId } = await service.open({ driver: 'gemini', model: 'm', cwd: '/repo', policy: { subagents: 'disabled' } })
    await service.send(sessionId, { inputId: 'u1', text: 'long', delivery: 'queue' })
    await tick()
    await service.send(sessionId, { inputId: 'q1', text: 'queued', delivery: 'queue' })
    await service.send(sessionId, { inputId: 'i1', text: 'correction', delivery: 'interrupt' })
    for (let index = 0; index < 10; index++) await tick()

    expect(requests.map((request) => [request.prompt, request.resumeSessionId ?? null])).toEqual([['long', null], ['correction', 'exec-1'], ['queued', 'exec-1']])
    const done = journal.events(sessionId).map((envelope) => envelope.event).filter((event) => event.type === 'turn.completed')
    expect(done.map((event) => [event.status, event.text])).toEqual([['interrupted', 'halfway'], ['completed', 'done: correction'], ['completed', 'done: queued']])
  })

  it('runs each input as one resumable executor invocation with the system prompt only once', async () => {
    const executor = new EchoExecutor()
    const events: unknown[] = []
    const factory = new ExecutorDriverFactory(executorDescriptor('kimi', 'Kimi'), executor)
    const session = await factory.open({ sessionId: 's', generation: 1, cwd: '/repo', model: 'k2', effort: 'high', systemPrompt: 'SYSTEM', providerSessionRef: null, policy: { subagents: 'disabled', subagentRuntime: { mode: 'native' as const }, onSubagentsSettled: 'notify-only', tools: { mode: 'default' }, permissions: 'read-only', mcp: { servers: [], inheritUserScope: false }, limits: { idleMs: 1000, stallMs: 1000, backgroundMaxMs: 1000, limitGraceMs: 1000, turnInactivityMs: 1000, toolInactivityMs: 1000, maxSettleHandoffs: 0, settleDebounceMs: 0, subagentHistory: 100 } } }, (event) => events.push(event))
    await session.send({ inputId: 'a', text: 'first', delivery: 'queue' })
    await tick()
    await session.send({ inputId: 'b', text: 'second', delivery: 'queue', attachments: [{ kind: 'file', path: '/repo/x.md' }] })
    await tick()
    expect(executor.requests.map((request) => [request.prompt, request.resumeSessionId, request.access, request.effort])).toEqual([
      ['SYSTEM\n\nfirst', undefined, 'read', 'high'],
      ['second\n\nAttached files:\n- /repo/x.md', 'echo-session', 'read', 'high'],
    ])
    expect(events).toContainEqual({ kind: 'turn.tool', toolUseId: 'tool-1', name: 'read_file', phase: 'started', input: 'README.md' })
  })

  it('records all the text that comes before a call before it', async () => {
    const executor: AgentExecutor = {
      async execute(request) {
        for (const text of ['Let me ', 'read it']) request.onEvent?.({ kind: 'text', text })
        request.onEvent?.({ kind: 'tool-start', tool: 'read_file', detail: 'README.md' })
        request.onEvent?.({ kind: 'tool-end', tool: 'read_file' })
        request.onEvent?.({ kind: 'text', text: 'It is a booking app' })
        return { text: 'It is a booking app', usage: { inputTokens: 10, outputTokens: 2, costUsd: null } }
      },
    }
    const journal = new MemoryJournal()
    const service = new SessionService({ journal, drivers: catalogOf(new ExecutorDriverFactory(executorDescriptor('gemini', 'Gemini CLI'), executor)), clock: new FakeClock(), ids: new SequentialIds() })
    const { sessionId } = await service.open({ driver: 'gemini', model: 'm', cwd: '/repo', policy: { subagents: 'disabled' } })
    await service.send(sessionId, { inputId: 'u1', text: 'What is it?', delivery: 'queue' })
    await tick()
    expect(journal.events(sessionId).flatMap(({ event }) => (event.type === 'turn.output' ? [event.delta] : event.type === 'turn.tool' ? [event.phase] : [])))
      .toEqual(['Let me read it', 'started', 'completed', '\n\nIt is a booking app'])
  })

  it.each([
    ['records the end of a complete answer as it is', () => undefined, 'I made the branch sk-login-2024'],
    ['records no beginning of a secret at the end of one that was cut', () => { throw new Error('The connection was lost') }, 'I made the branch [REDACTED]'],
  ])('%s', async (_name, end, expected) => {
    const executor: AgentExecutor = {
      async execute(request) {
        for (const text of ['I made the ', 'branch sk-login', '-2024']) request.onEvent?.({ kind: 'text', text })
        end()
        return { text: 'I made the branch sk-login-2024', usage: { inputTokens: 10, outputTokens: 2, costUsd: null } }
      },
    }
    const journal = new MemoryJournal()
    const service = new SessionService({ journal, drivers: catalogOf(new ExecutorDriverFactory(executorDescriptor('gemini', 'Gemini CLI'), executor)), clock: new FakeClock(), ids: new SequentialIds() })
    const { sessionId } = await service.open({ driver: 'gemini', model: 'm', cwd: '/repo', policy: { subagents: 'disabled' } })
    await service.send(sessionId, { inputId: 'u1', text: 'Make a branch', delivery: 'queue' })
    await tick()
    const events = journal.events(sessionId).map(({ event }) => event)
    expect(events.flatMap((event) => (event.type === 'turn.output' ? [event.delta] : [])).join('')).toBe(expected)
    expect(events.find((event) => event.type === 'turn.completed')).toMatchObject({ text: expected })
  })

  it('starts a fresh provider session without resuming, and sends the system prompt again', async () => {
    const executor = new EchoExecutor()
    const service = new SessionService({ journal: new MemoryJournal(), drivers: catalogOf(new ExecutorDriverFactory(executorDescriptor('kimi', 'Kimi'), executor)), clock: new FakeClock(), ids: new SequentialIds() })
    const { sessionId } = await service.open({ driver: 'kimi', model: 'k2', cwd: '/repo', systemPrompt: 'SYSTEM', policy: { subagents: 'disabled' } })
    const ask = async (inputId: string, text: string) => {
      await service.send(sessionId, { inputId, text, delivery: 'queue' })
      for (let index = 0; index < 5; index++) await tick()
    }
    await ask('a', 'first')
    await ask('b', 'second')
    expect(await service.update(sessionId, { providerSession: 'fresh' })).toEqual({ outcome: 'applied' })
    await ask('c', 'third')
    expect(executor.requests.map((request) => [request.prompt, request.resumeSessionId ?? null])).toEqual([
      ['SYSTEM\n\nfirst', null],
      ['second', 'echo-session'],
      ['SYSTEM\n\nthird', null],
    ])
    expect(service.snapshot(sessionId)).toMatchObject({ providerSessionRef: 'echo-session', inputs: { c: { state: 'completed' } } })
  })

  it('maps an aborted invocation to a stopped turn and failures to failed turns', async () => {
    const events: Array<{ kind: string; status?: string; error?: string }> = []
    const executor: AgentExecutor = {
      async execute(request) {
        if (request.prompt === 'boom') throw new Error('provider crashed')
        await new Promise((_, reject) => request.signal?.addEventListener('abort', () => reject(new AgentExecutionError('Agent cancelled', 'aborted'))))
        throw new Error('unreachable')
      },
    }
    const session = await new ExecutorDriverFactory(executorDescriptor('gemini', 'Gemini'), executor).open({ sessionId: 's', generation: 1, cwd: '/r', model: 'm', effort: null, systemPrompt: null, providerSessionRef: 'prev', policy: { subagents: 'disabled', subagentRuntime: { mode: 'native' as const }, onSubagentsSettled: 'notify-only', tools: { mode: 'default' }, permissions: 'workspace-write', mcp: { servers: [], inheritUserScope: false }, limits: { idleMs: 1000, stallMs: 1000, backgroundMaxMs: 1000, limitGraceMs: 1000, turnInactivityMs: 1000, toolInactivityMs: 1000, maxSettleHandoffs: 0, settleDebounceMs: 0, subagentHistory: 100 } } }, (event) => events.push(event as never))
    await session.send({ inputId: 'a', text: 'long', delivery: 'queue' })
    await expect(session.send({ inputId: 'x', text: 'parallel', delivery: 'queue' })).rejects.toThrow(/one turn at a time/)
    await session.interrupt()
    await tick()
    await session.send({ inputId: 'b', text: 'boom', delivery: 'queue' })
    await tick()
    const done = events.filter((event) => event.kind === 'turn.completed')
    expect(done.map((event) => event.status)).toEqual(['stopped', 'failed'])
    expect(done[1]?.error).toBe('provider crashed')
    await session.close('host_request')
    await expect(session.send({ inputId: 'c', text: 'late', delivery: 'queue' })).rejects.toThrow(/closed/)
  })

  it.each<[string, string, TurnFailure | undefined]>([
    ['provider_spawn_error', 'Cannot launch gemini: spawn gemini ENOENT', { kind: 'not_installed' }],
    ['provider_spawn_error', 'Cannot launch gemini: spawn gemini EACCES', { kind: 'not_started' }],
    ['provider_not_found', 'Kimi executable was not found on Windows PATH', { kind: 'not_installed' }],
    ['provider_execution_error', 'Gemini execution failed: RESOURCE_EXHAUSTED', { kind: 'limit' }],
    ['provider_auth', 'Gemini execution failed: sign in', { kind: 'signed_out' }],
    ['missing_credential', 'Credential environment variable MADE_UP_KEY is not set', { kind: 'signed_out' }],
    ['provider_unavailable', 'Gemini execution failed: API Error: fetch failed', { kind: 'provider_unavailable', network: true }],
    ['max_turns', 'The turn limit was reached', undefined],
  ])('types why an invocation failed: %s, %s', async (code, message, failure) => {
    const factory = new ExecutorDriverFactory(executorDescriptor('gemini', 'Gemini'), {
      async execute(request) {
        request.onEvent?.({ kind: 'text', text: 'I will read it.' })
        throw new AgentExecutionError(message, code)
      },
    })
    const journal = new MemoryJournal()
    const service = new SessionService({ journal, drivers: catalogOf(factory), clock: new FakeClock(), ids: new SequentialIds() })
    const { sessionId } = await service.open({ driver: 'gemini', model: 'm', cwd: '/r', policy: { subagents: 'disabled' } })
    await service.send(sessionId, { inputId: 'a', text: 'go', delivery: 'queue' })
    await tick()
    const end = journal.events(sessionId).map((envelope) => envelope.event).find((event) => event.type === 'turn.completed')
    expect(end).toMatchObject({ status: 'failed', text: 'I will read it.', error: message })
    expect((end as { failure?: TurnFailure }).failure).toEqual(failure)
  })
})

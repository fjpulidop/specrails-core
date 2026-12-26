import { describe, expect, it } from 'vitest'

import { SessionService } from '../application/session-service.js'
import type { SessionEventBody } from '../domain/events.js'
import { systemClock } from '../index.js'
import type { DriverFactory } from '../ports.js'
import { SequentialIds } from '../testing/fake-clock.js'
import { MemoryJournal } from '../testing/memory-journal.js'
import { catalogOf } from '../testing/scripted-driver.js'
import { ClaudeDriverFactory } from './claude/driver.js'
import { CodexDriverFactory } from './codex/driver.js'
import { spawnResidentProcess, type ProcessSpawner } from './common/process.js'

/** A program that is really started, instead of the provider's. */
const program = (script: string): ProcessSpawner => (spec, handlers) => spawnResidentProcess({ ...spec, command: process.execPath, args: ['-e', script], extraEnv: undefined }, handlers)
const missing: ProcessSpawner = (spec, handlers) => spawnResidentProcess({ ...spec, command: 'specrails-definitely-missing-binary' }, handlers)
const claude = (spawner: ProcessSpawner): DriverFactory => new ClaudeDriverFactory({ spawner, terminateGraceMs: 10 })
const codex = (spawner: ProcessSpawner): DriverFactory => new CodexDriverFactory({ spawner, terminateGraceMs: 10, declaredMcpServers: [] })

const frames = (...list: unknown[]) => list.map((frame) => `process.stdout.write(${JSON.stringify(`${JSON.stringify(frame)}\n`)});`).join('')
/** Answers each request as the app-server does, up to the first turn, and ends in the middle of it. */
const APP_SERVER = `
  const say = (frame) => process.stdout.write(JSON.stringify(frame) + '\\n')
  require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
    const { id, method } = JSON.parse(line)
    if (method === 'initialize') say({ id, result: {} })
    if (method === 'thread/start') say({ id, result: { thread: { id: 'thread-1' } } })
    if (method === 'turn/start') {
      say({ id, result: {} })
      say({ method: 'turn/started', params: { threadId: 'thread-1', turn: { id: 'turn-1' } } })
      say({ method: 'item/agentMessage/delta', params: { threadId: 'thread-1', itemId: 'msg-1', delta: 'I will read' } })
      setTimeout(() => process.stderr.write('the made-up program ran out of memory\\n', () => process.exit(3)), 20)
    }
  })`

async function send(factory: DriverFactory): Promise<{ events: SessionEventBody[]; error: unknown }> {
  const journal = new MemoryJournal()
  const service = new SessionService({ journal, drivers: catalogOf(factory), clock: systemClock, ids: new SequentialIds() })
  const { sessionId } = await service.open({ driver: factory.descriptor.id, model: 'm', cwd: process.cwd(), policy: { subagents: 'enabled' } })
  const events = () => journal.events(sessionId).map((envelope) => envelope.event as SessionEventBody)
  const error = await service.send(sessionId, { inputId: 'in-1', text: 'Read the guide', delivery: 'queue' }).then(() => null, (reason: unknown) => reason)
  for (let waited = 0; waited < 5_000 && !events().some((event) => event.type === 'input.state' && event.state === 'interrupted'); waited += 10) await new Promise((resolve) => setTimeout(resolve, 10))
  await service.shutdown()
  return { events: events(), error }
}

const of = <T extends SessionEventBody['type']>(events: SessionEventBody[], type: T) => events.filter((event): event is Extract<SessionEventBody, { type: T }> => event.type === type)

describe('a provider CLI that is gone', () => {
  it.each([['claude', claude], ['codex', codex]])('is told apart from one that does not start: %s is not installed', async (_name, factory) => {
    const { events } = await send(factory(missing))
    expect(of(events, 'input.state').at(-1)).toMatchObject({ inputId: 'in-1', state: 'interrupted', failure: { kind: 'not_installed' } })
    expect(of(events, 'turn.started')).toEqual([])
  })

  it.each([['claude', claude], ['codex', codex]])('says what it wrote when it ends before its first turn: %s', async (_name, factory) => {
    const { events } = await send(factory(program("process.stderr.write('error: unknown option --made-up, near TOKEN=abcdefgh\\n', () => process.exit(1))")))
    expect(of(events, 'input.state').at(-1)).toMatchObject({ state: 'interrupted', failure: { kind: 'not_started', said: 'error: unknown option --made-up, near TOKEN=[REDACTED]' } })
  })

  it('says it also when it is written where the protocol goes', async () => {
    const { events } = await send(claude(program("process.stdout.write('Not logged in · Please run /login\\n', () => process.exit(1))")))
    expect(of(events, 'input.state').at(-1)).toMatchObject({ failure: { kind: 'signed_out', said: 'Not logged in · Please run /login' } })
  })

  it.each<[string, DriverFactory]>([
    ['claude', claude(program(`${frames({ type: 'system', subtype: 'init', session_id: 's', model: 'm' }, { type: 'assistant', parent_tool_use_id: null, session_id: 's', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'I will read' }] } })} setTimeout(() => process.stderr.write('the made-up program ran out of memory\\n', () => process.exit(3)), 20)`))],
    ['codex', codex(program(APP_SERVER))],
  ])('ends its turn with what it had said and why, when it was in the middle of it: %s', async (_name, factory) => {
    const { events } = await send(factory)
    expect(of(events, 'turn.completed')).toMatchObject([{ status: 'failed', text: 'I will read', error: 'Provider process exited (code 3)', failure: { kind: 'exited', said: 'the made-up program ran out of memory' } }])
  })

  it('gives the sentence of a Codex that answers that it cannot open the conversation', async () => {
    const refuses = `require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
      const { id, method } = JSON.parse(line)
      if (method === 'initialize') process.stdout.write(JSON.stringify({ id, result: {} }) + '\\n')
      if (method === 'thread/start') process.stdout.write(JSON.stringify({ id, error: { code: -32600, message: 'invalid configuration: made up' } }) + '\\n')
    })`
    const { events, error } = await send(codex(program(refuses)))
    const failure = { kind: 'not_started', said: 'invalid configuration: made up' }
    expect(of(events, 'input.state').at(-1)).toMatchObject({ state: 'interrupted', reason: 'delivery_failed', failure })
    expect(error).toMatchObject({ code: 'driver_unavailable', message: 'Could not start codex: invalid configuration: made up', detail: { failure } })
  })
})

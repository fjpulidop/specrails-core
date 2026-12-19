import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { ClaudeDriverFactory } from '../drivers/claude/driver.js'
import { spawnResidentProcess, type ProcessSpec, type ProcessSpawner } from '../drivers/common/process.js'
import { SqliteSessionJournal } from '../journal/sqlite-journal.js'
import { FakeClock, SequentialIds } from '../testing/fake-clock.js'
import { MemoryJournal } from '../testing/memory-journal.js'
import { ScriptedDriverFactory, catalogOf, descriptor } from '../testing/scripted-driver.js'
import { SessionService } from './session-service.js'

const roots: string[] = []
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }) })

const PORTS = { PORT: '4100', SPECRAILS_RUN_PORT: '4100', SPECRAILS_RUN_PORT_RANGE_START: '4100', SPECRAILS_RUN_PORT_RANGE_END: '4109' }

describe('session.open env: the extra environment of the provider process', () => {
  it('reaches the spawned provider process, over the inherited environment', async () => {
    const spawned: ProcessSpec[] = []
    // A fake spawner that records the spec and never starts anything.
    const spawner: ProcessSpawner = (spec) => {
      spawned.push(spec)
      const exited = new Promise<{ exitCode: number | null; signal: string | null }>(() => {})
      return { pid: 1, write: () => true, endInput: () => {}, terminate: async () => ({ exitCode: 0, signal: null }), exited }
    }
    const factory = new ClaudeDriverFactory({ spawner, terminateGraceMs: 10, env: { ...process.env, PORT: '3000' } })
    const service = new SessionService({ journal: new MemoryJournal(), drivers: catalogOf(factory), clock: new FakeClock(), ids: new SequentialIds() })
    const { sessionId } = await service.open({ driver: 'claude', model: 'haiku', cwd: '/repo', policy: { subagents: 'enabled' }, env: PORTS })
    await service.send(sessionId, { inputId: 'in-1', text: 'start the dev server', delivery: 'queue' })
    expect(spawned).toHaveLength(1)
    expect(spawned[0]!.extraEnv).toEqual(PORTS)
    expect(spawned[0]!.env.PORT).toBe('3000')
  })

  it('wins over an inherited value in a real process', async () => {
    const lines: string[] = []
    const child = spawnResidentProcess(
      { command: process.execPath, args: ['-e', 'console.log(process.env.PORT + " " + process.env.SPECRAILS_RUN_PORT_RANGE_END)'], cwd: process.cwd(), env: { ...process.env, PORT: '3000' }, extraEnv: PORTS },
      { onLine: (line) => { lines.push(line) } },
    )
    await child.exited
    expect(lines).toEqual(['4100 4109'])
  })

  it('refuses a key outside the list, naming it, and a value with a line break', async () => {
    const factory = new ScriptedDriverFactory(descriptor('scripted'))
    const service = new SessionService({ journal: new MemoryJournal(), drivers: catalogOf(factory), clock: new FakeClock(), ids: new SequentialIds() })
    const open = (env: Record<string, string>) => service.open({ driver: 'scripted', model: 'm', cwd: '/repo', policy: { subagents: 'enabled' }, env })
    await expect(open({ PORT: '4100', NODE_OPTIONS: '--require x' })).rejects.toMatchObject({ code: 'invalid_params', message: expect.stringContaining('NODE_OPTIONS'), detail: { path: 'env.NODE_OPTIONS' } })
    await expect(open({ SPECRAILS_BROWSE: 'a\nb' })).rejects.toMatchObject({ code: 'invalid_params', detail: { path: 'env.SPECRAILS_BROWSE' } })
    await expect(open({ PORT: 'x'.repeat(4097) })).rejects.toMatchObject({ code: 'invalid_params' })
    expect(factory.sessions).toHaveLength(0)
  })

  it('is kept by the session: a fresh provider session and a resume after a host restart get it again', async () => {
    const home = await mkdtemp(path.join(tmpdir(), 'session env ')); roots.push(home)
    const clock = new FakeClock()
    const journal = await SqliteSessionJournal.open({ scope: 'p', owner: 'host-a', home, heartbeat: false })
    const first = new ScriptedDriverFactory(descriptor('scripted'))
    const service = new SessionService({ journal, drivers: catalogOf(first), clock, ids: new SequentialIds() })
    const { sessionId } = await service.open({ driver: 'scripted', model: 'm', cwd: '/repo', policy: { subagents: 'enabled' }, env: PORTS })
    await service.send(sessionId, { inputId: 'u1', text: 'start', delivery: 'queue' })
    expect(first.last.spec.env).toEqual(PORTS)
    first.last.emit({ kind: 'input.receipt', inputId: 'u1', state: 'started' }, { kind: 'turn.started', trigger: 'input', inputIds: ['u1'] }, { kind: 'turn.completed', status: 'completed', text: 'ok', usage: {} })
    expect(await service.update(sessionId, { providerSession: 'fresh' })).toEqual({ outcome: 'applied' })
    await service.send(sessionId, { inputId: 'u2', text: 'again', delivery: 'queue' })
    expect(first.sessions.length).toBeGreaterThanOrEqual(2)
    expect(first.last.spec.env).toEqual(PORTS)
    journal.close()

    const reopened = await SqliteSessionJournal.open({ scope: 'p', owner: 'host-b', home, heartbeat: false })
    try {
      expect(reopened.getSession(sessionId)?.env).toEqual(PORTS)
      const second = new ScriptedDriverFactory(descriptor('scripted'))
      const restarted = new SessionService({ journal: reopened, drivers: catalogOf(second), clock, ids: new SequentialIds() })
      restarted.recover()
      await restarted.open({ resume: { sessionId }, driver: 'scripted', model: 'm', cwd: '/repo', policy: { subagents: 'enabled' } })
      await restarted.send(sessionId, { inputId: 'u3', text: 'after restart', delivery: 'queue' })
      expect(second.last.spec.env).toEqual(PORTS)
    } finally { reopened.close() }
  })
})

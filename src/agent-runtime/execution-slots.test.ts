import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  MACHINE_SLOT_SCOPE, SLOTS_ROOT_ENV, SLOT_HELD_ENV, SLOT_SCOPE_ENV, SlotUsageError, SlotWaitTimeoutError,
  acquireSlots, declareSlotClass, defaultSlotProbes, executionSlotsRoot, holderAlive, parseHeldSlots, releaseStaleSlots, resolveSlotClass, slotStatus,
  type SlotLease, type SlotOwnerRecord, type SlotProbes, type SlotQueueEvent,
} from './execution-slots.js'

let root: string
beforeEach(() => { root = mkdtempSync(path.join(os.tmpdir(), 'execution-slots-')) })
afterEach(() => rmSync(root, { recursive: true, force: true }))

const declare = (name: string, capacity: number, extra: { scope?: string; maxWaitSec?: number } = {}): string =>
  declareSlotClass({ name, capacity, scope: extra.scope ?? MACHINE_SLOT_SCOPE, ...(extra.maxWaitSec !== undefined ? { maxWaitSec: extra.maxWaitSec } : {}) }, { root })
const classDir = (name: string, scope = MACHINE_SLOT_SCOPE): string => path.join(root, scope, name)
const tickets = (name: string): string[] => { try { return readdirSync(path.join(classDir(name), 'queue')).filter(file => file.endsWith('.json')) } catch { return [] } }
const owner = (name: string, slot = 0): SlotOwnerRecord | null => { try { return JSON.parse(readFileSync(path.join(classDir(name), `slot-${slot}`, 'owner.json'), 'utf8')) as SlotOwnerRecord } catch { return null } }
const occupy = (name: string, slot: number, record: SlotOwnerRecord): void => {
  mkdirSync(path.join(classDir(name), `slot-${slot}`), { recursive: true })
  writeFileSync(path.join(classDir(name), `slot-${slot}`, 'owner.json'), JSON.stringify(record))
}
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))
async function until(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not reached in time')
    await sleep(10)
  }
}
/** A pid that certainly exited. */
function deadPid(): number {
  const result = spawnSync(process.execPath, ['-e', ''])
  return result.pid!
}
const base = () => ({ root, env: {} as NodeJS.ProcessEnv })
/** Real probes, minus the process-table lookup: no fake holder pid may pass for an ancestor. */
const probesWith = (overrides: Partial<SlotProbes>): SlotProbes => ({ ...defaultSlotProbes(), ancestors: () => new Set<number>(), ...overrides })
const options = (extra: Parameters<typeof acquireSlots>[1] = {}) => ({ root, env: {}, pollMs: 50, ...extra })

describe('acquireSlots', () => {
  it('hands slots out first come, first served and tells each waiter its place', async () => {
    declare('alpha', 1)
    const first = await acquireSlots(['alpha'], options({ label: 'first' }))
    expect(owner('alpha')).toMatchObject({ pid: process.pid, host: os.hostname(), label: 'first', token: first.token })
    const events: Record<string, SlotQueueEvent[]> = { b: [], c: [], d: [] }
    const order: string[] = []
    const start = (id: string): Promise<SlotLease> => acquireSlots(['alpha'], options({ label: id, onQueue: event => events[id]!.push(event) })).then(lease => { order.push(id); return lease })
    const b = start('b')
    const c = start('c')
    const d = start('d')
    await until(() => events.d!.length > 0)
    expect(tickets('alpha')).toHaveLength(3)
    expect(events.b![0]).toMatchObject({ class: 'machine/alpha', position: 1, waiting: 1, capacity: 1, holders: [expect.objectContaining({ slot: 0, pid: process.pid, label: 'first' })] })
    expect(events.c![0]).toMatchObject({ position: 2, waiting: 2 })
    expect(events.d![0]).toMatchObject({ position: 3, waiting: 3 })
    first.release()
    const leaseB = await b
    expect(order).toEqual(['b'])
    await until(() => events.d!.at(-1)?.position === 2)
    expect(events.c!.at(-1)).toMatchObject({ position: 1, waiting: 2, holders: [expect.objectContaining({ label: 'b' })] })
    leaseB.release()
    const leaseC = await c
    leaseC.release()
    const leaseD = await d
    expect(order).toEqual(['b', 'c', 'd'])
    expect(leaseD.entries).toEqual([{ class: 'machine/alpha', outcome: 'held', slot: 0, waitedMs: expect.any(Number) }])
    leaseD.release()
    leaseD.release()
    expect(tickets('alpha')).toEqual([])
    expect(existsSync(path.join(classDir('alpha'), 'slot-0'))).toBe(false)
  })

  it('lets as many holders in as the class has slots', async () => {
    declare('beta', 2)
    const a = await acquireSlots(['beta'], options())
    const b = await acquireSlots(['beta'], options())
    expect([a.entries[0]!.slot, b.entries[0]!.slot]).toEqual([0, 1])
    let queued: SlotQueueEvent | undefined
    const c = acquireSlots(['beta'], options({ onQueue: event => { queued = event } }))
    await until(() => queued !== undefined)
    expect(queued).toMatchObject({ position: 1, waiting: 1, capacity: 2 })
    expect(queued!.holders.map(holder => holder.slot)).toEqual([0, 1])
    a.release()
    const leaseC = await c
    expect(leaseC.entries[0]!.slot).toBe(0)
    b.release()
    leaseC.release()
  })

  it('reclaims a slot whose holder died', async () => {
    declare('gamma', 1)
    occupy('gamma', 0, { pid: deadPid(), host: os.hostname(), since: '2026-01-01T00:00:00.000Z', token: 'a'.repeat(32) })
    const lease = await acquireSlots(['gamma'], options({ maxWaitMs: 0 }))
    expect(owner('gamma')).toMatchObject({ pid: process.pid, token: lease.token })
    lease.release()
  })

  it('keeps a slot while the holder\'s command group lives and reclaims it when the group is gone', async () => {
    declare('gamma', 1)
    const groups = new Set([5_000])
    const probes = probesWith({ platform: 'linux', pidAlive: pid => pid === process.pid, groupAlive: pgid => groups.has(pgid) })
    // A wrapper killed with SIGKILL: its pid is gone, its command's group is not.
    occupy('gamma', 0, { pid: 4_242, host: os.hostname(), since: '2026-01-01T00:00:00.000Z', token: 'b'.repeat(32), childPid: 5_000, pgid: 5_000 })
    let waited = false
    const pending = acquireSlots(['gamma'], options({ probes, onQueue: () => { waited = true } }))
    await until(() => waited)
    await sleep(120)
    expect(owner('gamma')).toMatchObject({ pid: 4_242 })
    groups.clear()
    const lease = await pending
    expect(owner('gamma')).toMatchObject({ pid: process.pid })
    lease.release()
  })

  it('records the command it runs, its process group on POSIX only', async () => {
    declare('delta', 1)
    const posix = await acquireSlots(['delta'], options({ probes: probesWith({ platform: 'darwin' }) }))
    posix.attachChild(9_999, { group: true })
    expect(owner('delta')).toMatchObject({ childPid: 9_999, pgid: 9_999 })
    posix.release()
    const windows = await acquireSlots(['delta'], options({ probes: probesWith({ platform: 'win32' }) }))
    windows.attachChild(9_998, { group: true })
    expect(owner('delta')).toMatchObject({ childPid: 9_998 })
    expect(owner('delta')!.pgid).toBeUndefined()
    windows.release()
  })

  it('takes several classes in sorted order, so opposite requests never deadlock', async () => {
    declare('alpha', 1)
    declare('beta', 1)
    const holder = await acquireSlots(['alpha'], options())
    // Asked as beta,alpha: it waits for alpha first and holds nothing of beta meanwhile.
    let queued: SlotQueueEvent | undefined
    const waiting = acquireSlots(['beta', 'alpha'], options({ onQueue: event => { queued = event } }))
    await until(() => queued !== undefined)
    expect(queued!.class).toBe('machine/alpha')
    expect(existsSync(path.join(classDir('beta'), 'slot-0'))).toBe(false)
    const other = await acquireSlots(['beta'], options({ maxWaitMs: 0 }))
    other.release()
    holder.release()
    const both = await waiting
    expect(both.entries.map(entry => entry.class)).toEqual(['machine/alpha', 'machine/beta'])
    both.release()

    let inside = 0, overlap = false
    await Promise.all(Array.from({ length: 6 }, async (_, index) => {
      const lease = await acquireSlots(index % 2 ? ['beta', 'alpha'] : ['alpha', 'beta'], options())
      inside++
      if (inside > 1) overlap = true
      await sleep(5)
      inside--
      lease.release()
    }))
    expect(overlap).toBe(false)
  })

  it('passes through when the enclosing work already holds the class', async () => {
    declare('alpha', 1)
    declare('beta', 1)
    const outer = await acquireSlots(['alpha'], options())
    const env = outer.childEnvironment({ KEEP: '1' })
    expect(env.KEEP).toBe('1')
    expect(env[SLOT_HELD_ENV]).toBe(`machine/alpha@${outer.token}`)
    const inner = await acquireSlots(['alpha', 'beta'], options({ env, maxWaitMs: 0 }))
    expect(inner.entries.map(entry => [entry.class, entry.outcome])).toEqual([['machine/alpha', 'nested'], ['machine/beta', 'held']])
    // The inner command passes the enclosing token on, so deeper levels pass through too.
    expect([...parseHeldSlots(inner.childEnvironment(env)[SLOT_HELD_ENV])]).toEqual([['machine/alpha', new Set([outer.token])], ['machine/beta', new Set([inner.token])]])
    inner.release()
    expect(owner('alpha')).toMatchObject({ token: outer.token })
    outer.release()
    // A token whose slot is gone grants nothing.
    const later = await acquireSlots(['alpha'], options({ env, maxWaitMs: 0 }))
    expect(later.entries[0]!.outcome).toBe('held')
    later.release()
  })

  it('passes through when it descends from the command a holder runs, not from the holder process alone', async () => {
    declare('alpha', 1)
    occupy('alpha', 0, { pid: 777, host: os.hostname(), since: '2026-01-01T00:00:00.000Z', token: 'c'.repeat(32) })
    // A host process holding the slot in-process starts unrelated work too: that work waits.
    const hostChild = probesWith({ pidAlive: pid => pid === 777 || pid === process.pid, ancestors: () => new Set([777]) })
    await expect(acquireSlots(['alpha'], options({ probes: hostChild, maxWaitMs: 0 }))).rejects.toBeInstanceOf(SlotWaitTimeoutError)
    occupy('alpha', 0, { pid: 777, host: os.hostname(), since: '2026-01-01T00:00:00.000Z', token: 'c'.repeat(32), childPid: 778, pgid: 778 })
    const probes = probesWith({ pidAlive: pid => pid === 777 || pid === process.pid, ancestors: () => new Set([778, 777]) })
    const lease = await acquireSlots(['alpha'], options({ probes, maxWaitMs: 0 }))
    expect(lease.entries[0]).toMatchObject({ outcome: 'nested' })
    expect(lease.childEnvironment({})[SLOT_HELD_ENV]).toBe(`machine/alpha@${'c'.repeat(32)}`)
    lease.release()
    expect(owner('alpha')).toMatchObject({ pid: 777 })
  })

  it('stops waiting on abort, leaving no ticket and nothing held', async () => {
    declare('alpha', 1)
    declare('beta', 1)
    const holder = await acquireSlots(['beta'], options())
    const controller = new AbortController()
    let queued = false
    const waiting = acquireSlots(['alpha', 'beta'], options({ signal: controller.signal, onQueue: () => { queued = true } }))
    await until(() => queued)
    // alpha was taken before waiting for beta.
    expect(owner('alpha')).toMatchObject({ pid: process.pid })
    controller.abort()
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' })
    expect(tickets('beta')).toEqual([])
    expect(existsSync(path.join(classDir('alpha'), 'slot-0'))).toBe(false)
    holder.release()
    await expect(acquireSlots(['alpha'], options({ signal: AbortSignal.abort() }))).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('gives up after the longest wait, from the caller or from the class declaration', async () => {
    declare('alpha', 1)
    declare('slow', 1, { maxWaitSec: 0.1 })
    const holders = [await acquireSlots(['alpha'], options()), await acquireSlots(['slow'], options())]
    const started = Date.now()
    await expect(acquireSlots(['alpha'], options({ maxWaitMs: 150 }))).rejects.toBeInstanceOf(SlotWaitTimeoutError)
    expect(Date.now() - started).toBeGreaterThanOrEqual(140)
    await expect(acquireSlots(['slow'], options())).rejects.toMatchObject({ name: 'SlotWaitTimeoutError', code: 'slot_max_wait', slotClass: 'machine/slow', maxWaitMs: 100 })
    await expect(acquireSlots(['alpha'], options({ maxWaitMs: 0 }))).rejects.toBeInstanceOf(SlotWaitTimeoutError)
    expect(tickets('alpha')).toEqual([])
    for (const lease of holders) lease.release()
  })

  it('runs an undeclared or badly declared class at once, with a warning', async () => {
    const warnings: string[] = []
    const lease = await acquireSlots(['nowhere'], options({ onWarning: message => warnings.push(message) }))
    expect(lease.entries).toEqual([{ class: 'machine/nowhere', outcome: 'undeclared', waitedMs: 0, problem: expect.stringContaining('class.json') }])
    expect(warnings).toEqual([expect.stringContaining('slot class nowhere is not declared')])
    mkdirSync(classDir('broken'), { recursive: true })
    writeFileSync(path.join(classDir('broken'), 'class.json'), JSON.stringify({ name: 'broken', scope: 'machine', capacity: 40 }))
    const broken = await acquireSlots(['broken'], options({ onWarning: message => warnings.push(message) }))
    expect(broken.entries[0]).toMatchObject({ outcome: 'undeclared', problem: expect.stringContaining('capacity must be an integer from 1 to 16') })
    expect(warnings[1]).toContain('invalid declaration')
    expect(existsSync(path.join(classDir('broken'), 'slot-0'))).toBe(false)
  })
})

describe('class declarations and resolution', () => {
  it('validates declarations and names', () => {
    expect(() => declareSlotClass({ name: 'alpha', capacity: 0, scope: 'machine' }, { root })).toThrow(SlotUsageError)
    expect(() => declareSlotClass({ name: 'alpha', capacity: 17, scope: 'machine' }, { root })).toThrow(/1 to 16/)
    expect(() => declareSlotClass({ name: 'Alpha', capacity: 1, scope: 'machine' }, { root })).toThrow(/name/)
    expect(() => declareSlotClass({ name: 'alpha', capacity: 1, scope: 'machine', maxWaitSec: -1 }, { root })).toThrow(/maxWaitSec/)
    const dir = declare('alpha', 3, { maxWaitSec: 600 })
    expect(JSON.parse(readFileSync(path.join(dir, 'class.json'), 'utf8'))).toEqual({ name: 'alpha', capacity: 3, scope: 'machine', maxWaitSec: 600 })
    expect(() => resolveSlotClass('bad name', base())).toThrow(SlotUsageError)
    expect(() => resolveSlotClass('Bad/alpha', base())).toThrow(/scope/)
  })

  it('looks a bare name up in the project scope, then machine; a qualified name exactly', async () => {
    declare('alpha', 1)
    declare('alpha', 2, { scope: 'project-a' })
    expect(resolveSlotClass('alpha', base())).toMatchObject({ key: 'machine/alpha', declaration: { capacity: 1 } })
    expect(resolveSlotClass('alpha', { ...base(), scope: 'project-a' })).toMatchObject({ key: 'project-a/alpha', declaration: { capacity: 2 } })
    expect(resolveSlotClass('alpha', { ...base(), scope: 'project-b' })).toMatchObject({ key: 'machine/alpha' })
    expect(resolveSlotClass('machine/alpha', { ...base(), scope: 'project-a' })).toMatchObject({ key: 'machine/alpha' })
    expect(resolveSlotClass({ scope: 'project-a', name: 'alpha' }, base())).toMatchObject({ key: 'project-a/alpha' })
    const lease = await acquireSlots(['alpha'], { root, env: { [SLOT_SCOPE_ENV]: 'project-a' } })
    expect(lease.entries[0]!.class).toBe('project-a/alpha')
    lease.release()
    const warnings: string[] = []
    const fallback = await acquireSlots(['alpha'], { root, env: { [SLOT_SCOPE_ENV]: 'Not A Slug' }, onWarning: message => warnings.push(message) })
    expect(fallback.entries[0]!.class).toBe('machine/alpha')
    expect(warnings[0]).toContain(SLOT_SCOPE_ENV)
    fallback.release()
  })

  it('places the store under the Specrails home unless overridden', () => {
    expect(executionSlotsRoot({ [SLOTS_ROOT_ENV]: root })).toBe(path.resolve(root))
    expect(executionSlotsRoot({ SPECRAILS_REGISTRY_HOME: root })).toBe(path.join(root, '.specrails', 'execution-slots'))
  })
})

describe('holderAlive', () => {
  const probes = (overrides: Partial<SlotProbes>): SlotProbes => ({
    host: 'here', platform: 'win32', pidAlive: () => false, descendantsAlive: () => false, ancestors: () => new Set(),
    groupAlive: () => { throw new Error('Windows has no process groups') }, ...overrides,
  })
  const record: SlotOwnerRecord = { pid: 10, host: 'here', since: 'x', childPid: 20, pgid: 20 }

  it('on Windows, holds while the wrapper, its command or a process the command started lives', () => {
    expect(holderAlive(record, probes({ pidAlive: pid => pid === 10 }))).toBe(true)
    expect(holderAlive(record, probes({ pidAlive: pid => pid === 20 }))).toBe(true)
    expect(holderAlive(record, probes({ descendantsAlive: pid => pid === 20 }))).toBe(true)
    expect(holderAlive(record, probes({}))).toBe(false)
    expect(holderAlive({ pid: 10, host: 'here', since: 'x' }, probes({ descendantsAlive: () => true }))).toBe(false)
  })

  it('on POSIX, holds while the wrapper or any process of the command\'s group lives', () => {
    expect(holderAlive(record, probes({ platform: 'linux', groupAlive: pgid => pgid === 20 }))).toBe(true)
    expect(holderAlive(record, probes({ platform: 'darwin', groupAlive: () => false }))).toBe(false)
    expect(holderAlive({ ...record, pgid: undefined }, probes({ platform: 'linux', pidAlive: pid => pid === 20 }))).toBe(true)
    expect(holderAlive({ pid: 10, host: 'here', since: 'x' }, probes({ platform: 'linux' }))).toBe(false)
  })

  it('never judges a record from another host', () => {
    expect(holderAlive({ ...record, host: 'elsewhere' }, probes({}))).toBe(true)
  })

  it('reclaims through the Windows branch end to end', async () => {
    declare('alpha', 1)
    const alive = new Set([process.pid, 20])
    const windows = probesWith({ platform: 'win32', pidAlive: pid => alive.has(pid), descendantsAlive: () => false })
    occupy('alpha', 0, { pid: 10, host: os.hostname(), since: 'x', token: 'd'.repeat(32), childPid: 20 })
    let waited = false
    const pending = acquireSlots(['alpha'], options({ probes: windows, onQueue: () => { waited = true } }))
    await until(() => waited)
    alive.delete(20)
    const lease = await pending
    expect(owner('alpha')).toMatchObject({ pid: process.pid })
    lease.release()
  })
})

describe('slotStatus and releaseStaleSlots', () => {
  it('reports holders and queues without changing them, and removes only what dead processes left', async () => {
    declare('alpha', 2, { maxWaitSec: 30 })
    const dead = deadPid()
    const live = await acquireSlots(['alpha'], options({ label: 'live work' }))
    occupy('alpha', 1, { pid: dead, host: os.hostname(), since: '2026-01-01T00:00:00.000Z', label: 'crashed' })
    mkdirSync(path.join(classDir('alpha'), 'queue'), { recursive: true })
    writeFileSync(path.join(classDir('alpha'), 'queue', '000000000000001-0000000001-000001.json'), JSON.stringify({ pid: dead, host: os.hostname(), since: '2026-01-01T00:00:00.000Z', label: 'gone waiter' }))
    declare('other', 1, { scope: 'project-a' })

    const report = slotStatus({ root })
    expect(report.root).toBe(root)
    expect(report.classes.map(entry => entry.key)).toEqual(['machine/alpha', 'project-a/other'])
    expect(report.classes[0]).toMatchObject({
      declared: true, capacity: 2, maxWaitSec: 30,
      holders: [{ slot: 0, state: 'held', pid: process.pid, label: 'live work' }, { slot: 1, state: 'stale', pid: dead, label: 'crashed' }],
      queue: [{ position: null, state: 'stale', pid: dead, label: 'gone waiter' }],
    })
    expect(owner('alpha', 1)).toMatchObject({ pid: dead })

    const { removed } = releaseStaleSlots({ root })
    expect(removed.map(entry => [entry.class, entry.kind, entry.pid])).toEqual([['machine/alpha', 'holder', dead], ['machine/alpha', 'ticket', dead]])
    expect(slotStatus({ root }).classes[0]!.holders).toEqual([expect.objectContaining({ slot: 0, state: 'held' })])
    live.release()
  })
})

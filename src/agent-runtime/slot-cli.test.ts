import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MACHINE_SLOT_SCOPE, SLOTS_ROOT_ENV, SLOT_HELD_ENV, SLOT_SCOPE_ENV, acquireSlots, declareSlotClass, slotStatus, type SlotOwnerRecord } from './execution-slots.js'
import { SLOT_EXIT_CODES, parseRunArguments, queueLine, runSlotCli, statusText } from './slot-cli.js'

let root: string
beforeEach(() => { root = mkdtempSync(path.join(os.tmpdir(), 'slot-cli-')) })
afterEach(() => rmSync(root, { recursive: true, force: true }))

const declare = (name: string, capacity = 1): void => { declareSlotClass({ name, capacity, scope: MACHINE_SLOT_SCOPE }, { root }) }
const owner = (name: string, slot = 0): SlotOwnerRecord | null => { try { return JSON.parse(readFileSync(path.join(root, MACHINE_SLOT_SCOPE, name, `slot-${slot}`, 'owner.json'), 'utf8')) as SlotOwnerRecord } catch { return null } }
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))
async function until(predicate: () => boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not reached in time')
    await sleep(20)
  }
}

async function cli(argv: string[], env: NodeJS.ProcessEnv = { [SLOTS_ROOT_ENV]: root }): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '', stderr = ''
  const code = await runSlotCli(argv, { stdout: text => { stdout += text }, stderr: text => { stderr += text }, env })
  return { code, stdout, stderr }
}

describe('slot run arguments', () => {
  it('reads the classes and wrapper options before the command', () => {
    expect(parseRunArguments(['alpha,beta', '--max-wait', '1.5', '--label=build', '--scope', 'project-a', '--', './scripts/test-all', '--', '-x'])).toEqual({
      classes: ['alpha', 'beta'], maxWaitMs: 1500, label: 'build', scope: 'project-a', command: ['./scripts/test-all', '--', '-x'],
    })
    // Without `--`, the command starts at the first word after the classes; its flags stay its own.
    expect(parseRunArguments(['--max-wait', '0', 'alpha', 'build-all', '--jobs', '4'])).toEqual({ classes: ['alpha'], maxWaitMs: 0, command: ['build-all', '--jobs', '4'] })
  })

  it('rejects what it cannot run', () => {
    expect(() => parseRunArguments([])).toThrow(/name the slot classes/)
    expect(() => parseRunArguments(['alpha'])).toThrow(/name the command/)
    expect(() => parseRunArguments(['alpha', '--'])).toThrow(/name the command/)
    expect(() => parseRunArguments(['alpha,', '--', 'x'])).toThrow(/empty class/)
    expect(() => parseRunArguments(['alpha', '--max-wait', 'soon', '--', 'x'])).toThrow(/--max-wait/)
    expect(() => parseRunArguments(['alpha', '--max-wait', '-1', '--', 'x'])).toThrow(/--max-wait/)
    expect(() => parseRunArguments(['alpha', '--other', 'x', '--', 'y'])).toThrow(/unknown option --other/)
    expect(() => parseRunArguments(['alpha', 'stray', '--', 'y'])).toThrow(/unexpected "stray"/)
  })

  it('exits 64 on bad arguments and prints usage on help', async () => {
    expect(await cli(['run', 'alpha'])).toMatchObject({ code: SLOT_EXIT_CODES.usage, stderr: expect.stringContaining('name the command') })
    expect(await cli(['run', 'Bad Class', '--', 'x'])).toMatchObject({ code: 64, stderr: expect.stringContaining('invalid slot class') })
    expect(await cli(['nope'])).toMatchObject({ code: 64 })
    expect(await cli(['release'])).toMatchObject({ code: 64, stderr: expect.stringContaining('--stale') })
    expect(await cli(['status', '--verbose'])).toMatchObject({ code: 64 })
    expect(await cli(['help'])).toMatchObject({ code: 0, stdout: expect.stringContaining('slot run <class[,class…]>') })
  })
})

describe('slot progress and status', () => {
  it('names the place in the queue and who holds the slots', () => {
    const since = new Date(Date.now() - 65_000)
    const line = queueLine({ class: 'machine/heavy', position: 2, waiting: 3, capacity: 1, waitedMs: 10, holders: [{ slot: 0, pid: 42, host: 'h', since: since.toISOString(), label: './scripts/test-all' }] })
    const clock = [since.getHours(), since.getMinutes(), since.getSeconds()].map(value => String(value).padStart(2, '0')).join(':')
    expect(line).toBe(`slot: waiting for heavy: position 2/3, held by ./scripts/test-all since ${clock} (1m 5s)\n`)
    expect(queueLine({ class: 'project-a/gpu', position: 1, waiting: 1, capacity: 2, waitedMs: 0, holders: [] })).toBe('slot: waiting for project-a/gpu: position 1/1, a slot is being handed over\n')
  })

  it('reports classes, holders and queues as text and JSON, and sweeps stale holders', async () => {
    expect(await cli(['status'])).toMatchObject({ code: 0, stdout: `No execution slot classes in ${root}.\n` })
    declare('alpha', 2)
    const lease = await acquireSlots(['alpha'], { root, env: {}, label: 'live work' })
    const dead = spawnSync(process.execPath, ['-e', '']).pid!
    mkdirSync(path.join(root, MACHINE_SLOT_SCOPE, 'alpha', 'slot-1'))
    writeFileSync(path.join(root, MACHINE_SLOT_SCOPE, 'alpha', 'slot-1', 'owner.json'), JSON.stringify({ pid: dead, host: os.hostname(), since: new Date().toISOString(), label: 'crashed' }))
    const json = await cli(['status', '--json'])
    expect(JSON.parse(json.stdout)).toMatchObject({ type: 'slot-status', root, classes: [{ key: 'machine/alpha', capacity: 2, holders: [{ slot: 0, state: 'held', label: 'live work' }, { slot: 1, state: 'stale', label: 'crashed' }] }] })
    const text = await cli(['status'])
    expect(text.stdout).toContain('alpha (machine): 1/2 held, 0 waiting')
    expect(text.stdout).toMatch(/slot-0 {2}live work \(pid \d+\) since/)
    expect(text.stdout).toMatch(/slot-1 {2}STALE crashed/)
    const swept = await cli(['release', '--stale', '--json'])
    expect(JSON.parse(swept.stdout)).toMatchObject({ type: 'slot-release', removed: [{ class: 'machine/alpha', kind: 'holder', slot: 1, pid: dead }] })
    expect(await cli(['release', '--stale'])).toMatchObject({ code: 0, stdout: 'Nothing stale.\n' })
    lease.release()
    expect(statusText({ root, classes: [{ scope: 'project-a', name: 'gpu', key: 'project-a/gpu', declared: false, problem: 'x', holders: [], queue: [] }] })).toContain('project-a/gpu: not declared (x)')
  })
})

const distCli = fileURLToPath(new URL('../../dist/agent-runtime/cli.js', import.meta.url))
const built = existsSync(distCli) ? describe : describe.skip

built('specrails-core slot run (compiled CLI)', () => {
  const children: ChildProcess[] = []
  afterEach(() => { for (const child of children.splice(0)) { try { child.kill('SIGKILL') } catch { /* exited */ } } })

  const env = (): NodeJS.ProcessEnv => {
    const value: NodeJS.ProcessEnv = { ...process.env, [SLOTS_ROOT_ENV]: root }
    delete value[SLOT_HELD_ENV]
    delete value[SLOT_SCOPE_ENV]
    return value
  }
  const node = (script: string): string[] => [process.execPath, '-e', script]
  const run = (args: string[]) => spawnSync(process.execPath, [distCli, 'slot', 'run', ...args], { env: env(), encoding: 'utf8', timeout: 60_000 })
  const start = (args: string[]): ChildProcess => {
    const child = spawn(process.execPath, [distCli, 'slot', 'run', ...args], { env: env(), stdio: ['ignore', 'ignore', 'pipe'] })
    children.push(child)
    return child
  }
  const exited = (child: ChildProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null }> =>
    child.exitCode !== null || child.signalCode !== null ? Promise.resolve({ code: child.exitCode, signal: child.signalCode }) : new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))

  it('runs the command within the slot, exits with its code and frees the slot', () => {
    declare('alpha')
    const result = run(['alpha', '--', ...node(`process.exit(/^machine\\/alpha@[a-f0-9]{32}$/.test(process.env.${SLOT_HELD_ENV} || '') ? 7 : 1)`)])
    expect(result.status, result.stderr).toBe(7)
    expect(existsSync(path.join(root, MACHINE_SLOT_SCOPE, 'alpha', 'slot-0'))).toBe(false)
  })

  it('runs an undeclared class at once with a warning, and reports a command that cannot start', () => {
    const result = run(['nowhere', '--', ...node('process.exit(0)')])
    expect(result.status).toBe(0)
    expect(result.stderr).toContain('slot: slot class nowhere is not declared')
    const missing = run(['nowhere', '--', path.join(root, 'no-such-command')])
    expect(missing.status).toBe(SLOT_EXIT_CODES.notFound)
    expect(missing.stderr).toContain('cannot start')
  })

  it('prints its place in the queue and exits 75 when the longest wait passes', async () => {
    declare('alpha')
    const holder = await acquireSlots(['alpha'], { root, env: {}, label: 'holder work' })
    try {
      const result = spawn(process.execPath, [distCli, 'slot', 'run', 'alpha', '--max-wait', '0.5', '--', ...node('process.exit(0)')], { env: env(), stdio: ['ignore', 'ignore', 'pipe'] })
      children.push(result)
      let stderr = ''
      result.stderr!.on('data', chunk => { stderr += String(chunk) })
      const { code } = await exited(result)
      expect(code).toBe(SLOT_EXIT_CODES.maxWait)
      expect(stderr).toMatch(/slot: waiting for alpha: position 1\/1, held by holder work since \d\d:\d\d:\d\d/)
      expect(stderr).toContain('gave up waiting for alpha')
    } finally { holder.release() }
    expect(slotStatus({ root }).classes[0]!.queue).toEqual([])
  })

  it('passes a nested run of the same class through instead of waiting for itself', () => {
    declare('alpha')
    const result = run(['alpha', '--', process.execPath, distCli, 'slot', 'run', 'alpha', '--max-wait', '0', '--', ...node('process.exit(3)')])
    expect(result.status, result.stderr).toBe(3)
  })

  // POSIX: the command runs in its own process group and outlives a SIGKILLed wrapper.
  // Windows (libuv puts non-detached children in a kill-on-close job object): the
  // command dies with the wrapper, so the slot frees at once (test below).
  it.skipIf(process.platform === 'win32')('keeps the slot while the command of a SIGKILLed wrapper runs, and frees it when the command ends', async () => {
    declare('alpha')
    const go = path.join(root, 'go'), done = path.join(root, 'done')
    const script = `const fs = require('fs'); const tick = setInterval(() => { if (fs.existsSync(${JSON.stringify(go)})) { fs.writeFileSync(${JSON.stringify(done)}, 'x'); clearInterval(tick); clearTimeout(limit) } }, 25); const limit = setTimeout(() => process.exit(0), 60000)`
    const wrapper = start(['alpha', '--label', 'killed wrapper', '--', ...node(script)])
    try {
      await until(() => owner('alpha')?.childPid !== undefined)
      const childPid = owner('alpha')!.childPid!
      wrapper.kill('SIGKILL')
      await exited(wrapper)
      expect(slotStatus({ root }).classes[0]!.holders).toEqual([expect.objectContaining({ state: 'held', label: 'killed wrapper', childPid, pid: wrapper.pid })])
      let acquired = false
      const waiting = acquireSlots(['alpha'], { root, env: {}, pollMs: 50 }).then(lease => { acquired = true; return lease })
      await sleep(400)
      expect(acquired).toBe(false)
      writeFileSync(go, 'x')
      const lease = await waiting
      expect(existsSync(done)).toBe(true)
      expect(owner('alpha')).toMatchObject({ pid: process.pid })
      lease.release()
    } finally { writeFileSync(go, 'x') }
  })

  it.runIf(process.platform === 'win32')('on Windows a SIGKILLed wrapper takes its command with it and the slot frees at once', async () => {
    declare('alpha')
    const wrapper = start(['alpha', '--label', 'killed wrapper', '--', ...node('setTimeout(() => process.exit(0), 60000)')])
    await until(() => owner('alpha')?.childPid !== undefined)
    const childPid = owner('alpha')!.childPid!
    wrapper.kill('SIGKILL')
    await exited(wrapper)
    await until(() => { try { process.kill(childPid, 0); return false } catch { return true } })
    const lease = await acquireSlots(['alpha'], { root, env: {}, pollMs: 50 })
    expect(owner('alpha')).toMatchObject({ pid: process.pid })
    lease.release()
  })

  it.skipIf(process.platform === 'win32')('forwards a termination signal to the command and releases the slot', async () => {
    declare('alpha')
    const ready = path.join(root, 'ready'), mark = path.join(root, 'mark')
    const script = `const fs = require('fs'); process.on('SIGTERM', () => { fs.writeFileSync(${JSON.stringify(mark)}, 'term'); process.exit(42) }); fs.writeFileSync(${JSON.stringify(ready)}, 'x'); setInterval(() => {}, 1000)`
    const wrapper = start(['alpha', '--', ...node(script)])
    await until(() => existsSync(ready) && owner('alpha')?.childPid !== undefined)
    wrapper.kill('SIGTERM')
    const { code } = await exited(wrapper)
    expect(code).toBe(42)
    expect(readFileSync(mark, 'utf8')).toBe('term')
    expect(existsSync(path.join(root, MACHINE_SLOT_SCOPE, 'alpha', 'slot-0'))).toBe(false)
  })

  it.skipIf(process.platform === 'win32')('stops waiting on a signal and leaves no ticket behind', async () => {
    declare('alpha')
    const holder = await acquireSlots(['alpha'], { root, env: {} })
    try {
      const wrapper = start(['alpha', '--', ...node('process.exit(0)')])
      await until(() => (slotStatus({ root }).classes[0]?.queue.length ?? 0) === 1)
      wrapper.kill('SIGTERM')
      const { code } = await exited(wrapper)
      expect(code).toBe(128 + os.constants.signals.SIGTERM)
      expect(slotStatus({ root }).classes[0]!.queue).toEqual([])
    } finally { holder.release() }
  })
})

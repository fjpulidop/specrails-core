import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { RUNTIME_CAPABILITIES, runRuntimeCommand, runtimeFailure } from './cli.js'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
const collect = async (flags: Record<string, string | boolean>, positionals: string[]) => {
  const messages: unknown[] = []
  const code = await runRuntimeCommand(flags, positionals, value => messages.push(value))
  return { code, messages }
}

describe('runtime command line', () => {
  it('answers api with its version and capabilities, and help with the three operations', async () => {
    const api = await collect({}, ['api'])
    expect(api.code).toBe(0)
    expect(api.messages[0]).toMatchObject({ type: 'runtime-api', apiVersion: 1, coreVersion: expect.any(String), capabilities: { ...RUNTIME_CAPABILITIES } })
    const help = await collect({}, ['help'])
    expect((help.messages[0] as { usage: string[] }).usage).toEqual([
      'specrails-core runtime api',
      'specrails-core runtime host --stdio [--scope <projectKey|global>]',
      'specrails-core runtime verify --stdin [--baseline | --identify]',
    ])
    expect((await collect({ help: true }, ['api'])).messages[0]).toHaveProperty('usage')
  })

  it('refuses a removed operation with a clear message and a malformed call before doing anything', async () => {
    await expect(collect({ stdin: true }, ['validate'])).rejects.toThrow('runtime validate was removed')
    await expect(collect({}, ['run'])).rejects.toThrow('runtime run was removed')
    await expect(collect({}, ['host'])).rejects.toThrow('runtime host requires --stdio')
    await expect(collect({}, ['verify'])).rejects.toThrow('verify takes --stdin')
    expect(runtimeFailure(new Error('boom'))).toEqual({ type: 'runtime-result', status: 'failed', error: 'boom' })
    const sessionError = Object.assign(new Error('locked'), { name: 'SessionError', code: 'journal_locked' })
    expect(runtimeFailure(sessionError)).toEqual({ type: 'runtime-result', status: 'failed', error: { code: 'journal_locked', message: 'locked' } })
  })
})

// The entry Desktop spawns: `node dist/agent-runtime/cli.js …` (built by `npm test`).
const cli = fileURLToPath(new URL('../../dist/agent-runtime/cli.js', import.meta.url))
describe.skipIf(!existsSync(cli))('the runtime entry run directly', () => {
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 60_000 })

  it('answers api and fails a removed operation as one JSON line', () => {
    const api = run('api')
    expect(api.status).toBe(0)
    expect(JSON.parse(api.stdout)).toMatchObject({ type: 'runtime-api', capabilities: { sessions: 1, slots: 1, rulesInventory: 1, sessionEnv: 1 } })
    const removed = run('run', '--context', 'x.json')
    expect(removed.status).toBe(1)
    expect(JSON.parse(removed.stdout)).toMatchObject({ type: 'runtime-result', status: 'failed', error: expect.stringContaining('runtime run was removed') })
  })

  it('takes rules inventory and slot like the package bin', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'runtime entry ')); roots.push(root)
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { lint: 'eslint .' } }))
    const rules = run('rules', 'inventory', '--root', root, '--json')
    expect(rules.status, rules.stderr).toBe(0)
    expect(JSON.parse(rules.stdout)).toMatchObject({ type: 'rules-inventory', gates: [{ id: 'lint' }] })
    expect(JSON.parse(readFileSync(path.join(root, '.specrails', 'rules.json'), 'utf8'))).toMatchObject({ gates: [{ id: 'lint' }] })
    const slots = spawnSync(process.execPath, [cli, 'slot', 'status', '--json'], { encoding: 'utf8', env: { ...process.env, SPECRAILS_SLOTS_ROOT: root } })
    expect(slots.status, slots.stderr).toBe(0)
    expect(JSON.parse(slots.stdout)).toMatchObject({ type: 'slot-status' })
  })
})

import { tmpdir } from 'node:os'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import { MAX_LINE_BYTES, spawnResidentProcess, type ProcessExit } from './process.js'

const node = process.execPath

function run(script: string) {
  const lines: string[] = []
  const stderr: string[] = []
  const proc = spawnResidentProcess({ command: node, args: ['-e', script], cwd: process.cwd(), env: process.env }, { onLine: (line) => lines.push(line), onStderr: (chunk) => stderr.push(chunk) })
  return { proc, lines, stderr }
}

const until = async (check: () => boolean, ms = 5_000) => {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > ms) throw new Error('timeout')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('resident provider process', () => {
  it('echoes stdin lines and keeps running until input ends', async () => {
    const { proc, lines } = run("process.stdin.setEncoding('utf8');let b='';process.stdin.on('data',d=>{b+=d;let i;while((i=b.indexOf('\\n'))>=0){process.stdout.write('echo:'+b.slice(0,i)+'\\n');b=b.slice(i+1)}});process.stdin.on('end',()=>process.exit(0))")
    expect(proc.write('one')).toBe(true)
    expect(proc.write('two')).toBe(true)
    await until(() => lines.length === 2)
    expect(lines).toEqual(['echo:one', 'echo:two'])
    proc.endInput()
    expect(proc.write('late')).toBe(false)
    await expect(proc.exited).resolves.toEqual({ exitCode: 0, signal: null })
  })

  it('splits chunked output into lines and flushes the last partial line on exit', async () => {
    const { proc, lines } = run("process.stdout.write('a\\r\\nb');setTimeout(()=>process.stdout.write('c\\n\\nd'),20)")
    await proc.exited
    expect(lines).toEqual(['a', 'bc', 'd'])
  })

  it('drops a line that is too long whole, says how it began, and reads the next one', async () => {
    const lines: string[] = [], heads: string[] = []
    const script = `process.stdout.write('{"id":2,' + 'x'.repeat(${MAX_LINE_BYTES} + 3000000) + 'tail\\nnext\\n')`
    const proc = spawnResidentProcess({ command: node, args: ['-e', script], cwd: process.cwd(), env: process.env }, { onLine: (line) => lines.push(line), onDropped: (head) => heads.push(head) })
    await proc.exited
    expect(lines).toEqual(['next'])
    expect(heads).toHaveLength(1)
    expect(heads[0]).toMatch(/^\{"id":2,x+$/)
    expect(heads[0]!.length).toBeLessThanOrEqual(1_024)
  })

  it('reads a long line that fits', async () => {
    const lines: string[] = []
    const proc = spawnResidentProcess({ command: node, args: ['-e', "process.stdout.write('é'.repeat(4000000) + '\\nnext\\n')"], cwd: process.cwd(), env: process.env }, { onLine: (line) => lines.push(line) })
    await proc.exited
    expect(lines.map((line) => line.length)).toEqual([4_000_000, 4])
    expect(lines[0]).toBe('é'.repeat(4_000_000))
  })

  it.skipIf(process.platform === 'win32')('lets a cooperative process stop gracefully on SIGTERM', async () => {
    const { proc, lines } = run("process.on('SIGTERM',()=>{process.stdout.write('stopping\\n');process.exit(0)});process.stdout.write('ready\\n');setInterval(()=>{},1000)")
    await until(() => lines.includes('ready'))
    const result: ProcessExit = await proc.terminate(5_000)
    expect(lines).toContain('stopping')
    expect(result.exitCode).toBe(0)
  })

  it('forces a process that ignores the graceful stop, including its children', async () => {
    const { proc, lines } = run([
      "const { spawn } = require('node:child_process')",
      "const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' })",
      "process.stdout.write('child:' + child.pid + '\\n')",
      "process.on('SIGTERM', () => {})",
      'setInterval(() => {}, 1000)',
    ].join(';'))
    await until(() => lines.some((line) => line.startsWith('child:')))
    const grandchild = Number(lines.find((line) => line.startsWith('child:'))!.slice(6))
    const result = await proc.terminate(200)
    expect(result.exitCode === null || result.exitCode !== 0).toBe(true)
    await until(() => { try { process.kill(grandchild, 0); return false } catch { return true } })
  })

  it('reports a missing executable as an exit instead of throwing', async () => {
    const proc = spawnResidentProcess({ command: 'specrails-definitely-missing-binary', args: [], cwd: process.cwd(), env: process.env }, { onLine: () => {} })
    await expect(proc.exited).resolves.toEqual({ exitCode: null, signal: 'spawn-error', missing: true })
  })

  it('does not call a program missing when it is its folder that is not there', async () => {
    const written: string[] = []
    const cwd = path.join(tmpdir(), 'specrails-definitely-missing-folder')
    const proc = spawnResidentProcess({ command: node, args: ['-e', ''], cwd, env: process.env }, { onLine: () => {}, onStderr: (chunk) => written.push(chunk) })
    await expect(proc.exited).resolves.toEqual({ exitCode: null, signal: 'spawn-error' })
    expect(written).toEqual([`spawn error: the folder ${cwd} does not exist`])
  })
})

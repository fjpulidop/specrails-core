import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { runVerifyCommand } from './cli.js'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function fixture(files: Record<string, string>) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'verify-cli-repo-'))), outside = realpathSync(mkdtempSync(path.join(tmpdir(), 'verify-cli-state-')))
  roots.push(root, outside)
  for (const [file, content] of Object.entries(files)) { mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); writeFileSync(path.join(root, file), content) }
  const git = (...args: string[]): string => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' })
  execFileSync('git', ['init', '-q', root]); git('add', '-A'); git('commit', '-q', '-m', 'base')
  return { root, workspace: { id: 'spec-1', stateRoot: path.join(outside, 'state'), repositories: [{ id: 'repo', name: 'Repo', path: root, baseSha: git('rev-parse', 'HEAD').trim() }] } }
}
const node = (script: string) => ({ repositoryId: 'repo', command: process.execPath, args: [script] })
async function run(flags: Record<string, string | boolean>, request: unknown): Promise<{ code: number; lines: Array<Record<string, any>> }> {
  const lines: Array<Record<string, any>> = []
  const code = await runVerifyCommand(flags, async () => request, value => lines.push(value as Record<string, any>))
  return { code, lines }
}

describe('runtime verify', () => {
  it('reports progress and ends with the outcome, exit 0 whatever the checks said', async () => {
    const f = fixture({ 'ok.js': 'process.exit(0)\n', 'bad.js': "console.log(' FAIL  t.test.js > x'); process.exit(1)\n", 't.test.js': '//\n' })
    const passed = await run({ stdin: true }, { workspace: f.workspace, checks: [node('ok.js')], guardrails: { 'environment-repair': false } })
    expect(passed.code).toBe(0)
    expect(passed.lines.at(-1)).toMatchObject({ type: 'verification-result', outcome: { result: { status: 'passed', deliverable: true }, state: { schemaVersion: 1 } } })
    const failed = await run({ stdin: true }, { workspace: { ...f.workspace, id: 'spec-2' }, checks: [node('bad.js')], guardrails: { 'environment-repair': false } })
    expect(failed.code).toBe(0)
    expect(failed.lines.at(-1)!.outcome.result).toMatchObject({ status: 'failed', deliverable: false, repeats: 1 })
    // The state it returned is all a later call needs.
    const again = await run({ stdin: true }, { workspace: f.workspace, checks: [node('ok.js')], state: passed.lines.at(-1)!.outcome.state, guardrails: { 'environment-repair': false } })
    expect(again.lines.at(-1)!.outcome.result.reused).toBe(true)
    expect(again.lines.some(line => line.type === 'verification-progress' && /Nothing changed/.test(line.line))).toBe(true)
  })

  it('measures a baseline with --baseline', async () => {
    const f = fixture({ 'ok.js': 'process.exit(0)\n' })
    const { code, lines } = await run({ stdin: true, baseline: true }, { workspace: f.workspace, checks: [node('ok.js')], guardrails: { 'environment-repair': false } })
    expect(code).toBe(0)
    expect(lines.at(-1)).toMatchObject({ type: 'verification-baseline', outcome: { facts: { status: 'green' } } })
  })

  it('hands back what it learnt about flaky checks, for the caller to keep', async () => {
    const f = fixture({ 'flaky.js': "const fs = require('node:fs'); if (!fs.existsSync(process.env.MARK)) { fs.writeFileSync(process.env.MARK, '1'); console.log('listen EADDRINUSE: address already in use'); process.exit(1) } process.exit(0)\n" })
    writeFileSync(path.join(f.root, 'note.txt'), 'a change\n')
    const mark = path.join(path.dirname(f.workspace.stateRoot), 'mark')
    const { lines } = await run({ stdin: true }, { workspace: f.workspace, checks: [{ ...node('flaky.js'), env: { MARK: mark } }], guardrails: { 'environment-repair': false }, flakeHistory: {} })
    const last = lines.at(-1)!
    expect(last.outcome.result).toMatchObject({ status: 'passed', counts: { flaky: 1 } })
    expect(Object.values(last.flakeHistory)).toEqual([{ recent: [true] }])
  })

  it('refuses a request it cannot run, before running anything', async () => {
    await expect(run({ stdin: true }, { checks: [] })).rejects.toThrow(/workspace/)
    await expect(run({}, {})).rejects.toThrow(/--stdin/)
    await expect(run({ stdin: true, context: 'x' }, {})).rejects.toThrow(/--stdin and, optionally, --baseline/)
    await expect(run({ stdin: true, baseline: true, identify: true }, {})).rejects.toThrow(/not both/)
  })

  it('names the content without running anything, and the name moves when the content does', async () => {
    const f = fixture({ 'ok.js': 'process.exit(0)\n' })
    const first = await run({ stdin: true, identify: true }, { workspace: f.workspace })
    expect(first.lines).toEqual([{ type: 'verification-candidate', candidateHash: expect.stringMatching(/^[a-f0-9]{64}$/) }])
    const verified = await run({ stdin: true }, { workspace: f.workspace, checks: [node('ok.js')], guardrails: { 'environment-repair': false } })
    expect(verified.lines.at(-1)!.outcome.result.candidateHash).toBe(first.lines[0]!.candidateHash)
    writeFileSync(path.join(f.root, 'new.txt'), 'x\n')
    expect((await run({ stdin: true, identify: true }, { workspace: f.workspace })).lines[0]!.candidateHash).not.toBe(first.lines[0]!.candidateHash)
  })

  it('works as a real process: a request on stdin, JSON lines on stdout', async () => {
    const cli = fileURLToPath(new URL('../../../dist/agent-runtime/cli.js', import.meta.url))
    if (!existsSync(cli)) return // The process form needs a build; `npm test` builds first.
    const f = fixture({ 'ok.js': 'process.exit(0)\n' })
    const child = spawn(process.execPath, [cli, 'verify', '--stdin'], { stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', chunk => { out += String(chunk) })
    child.stdin.end(JSON.stringify({ workspace: f.workspace, checks: [node('ok.js')], guardrails: { 'environment-repair': false } }))
    const code = await new Promise<number | null>(resolve => child.on('close', resolve))
    expect(code).toBe(0)
    const last = JSON.parse(out.trim().split('\n').at(-1)!)
    expect(last).toMatchObject({ type: 'verification-result', outcome: { result: { status: 'passed' } } })
    expect(existsSync(path.join(f.root, '.specrails'))).toBe(false)
  })
})

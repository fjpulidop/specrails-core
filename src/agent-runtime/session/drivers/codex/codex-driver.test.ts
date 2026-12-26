import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { SessionService } from '../../application/session-service.js'
import type { SessionEventBody } from '../../domain/events.js'
import { DEFAULT_LIMITS, resolvePolicy } from '../../domain/policy.js'
import { FakeClock, SequentialIds } from '../../testing/fake-clock.js'
import { FixtureReplayer, loadFixture, type FixtureRow } from '../../testing/fixture-replayer.js'
import { MemoryJournal } from '../../testing/memory-journal.js'
import type { DriverEvent, DriverOpenSpec } from '../../ports.js'
import { catalogOf } from '../../testing/scripted-driver.js'
import type { ProcessSpawner } from '../common/process.js'
import { codexArgs, codexSandbox, declaredCodexMcpServers } from './argv.js'
import { CODEX_DESCRIPTOR, CodexDriverFactory } from './driver.js'
import { JsonRpcPeer, RpcError } from './rpc.js'

const fixture = (name: string) => fileURLToPath(new URL(`../../testing/fixtures/${name}.jsonl`, import.meta.url))
const tick = () => new Promise((resolve) => setImmediate(resolve))

function setup(replayer: Pick<FixtureReplayer, 'spawner'>) {
  const journal = new MemoryJournal()
  const clock = new FakeClock()
  const factory = new CodexDriverFactory({ spawner: replayer.spawner, terminateGraceMs: 10, declaredMcpServers: ['blender', 'premiere-pro'] })
  const service = new SessionService({ journal, drivers: catalogOf(factory), clock, ids: new SequentialIds() })
  const events = (sessionId: string) => journal.events(sessionId).map((envelope) => envelope.event as SessionEventBody)
  return { journal, clock, service, events }
}

function of<T extends SessionEventBody['type']>(list: SessionEventBody[], type: T): Array<Extract<SessionEventBody, { type: T }>> {
  return list.filter((event): event is Extract<SessionEventBody, { type: T }> => event.type === type)
}

async function drain(replayer: FixtureReplayer) {
  for (let index = 0; index < 5; index++) { await replayer.last.idle(); await tick() }
}

describe('Codex driver against recorded transcripts', () => {
  it('maps child threads to sub-agents with results and per-thread usage, without a redundant collect turn', async () => {
    const replayer = FixtureReplayer.fromFile(fixture('codex-multi-wait'))
    const ctx = setup(replayer)
    const { sessionId } = await ctx.service.open({ driver: 'codex', model: 'gpt-5.6-luna', cwd: '/repo', policy: { subagents: 'enabled' } })
    await ctx.service.send(sessionId, { inputId: 'in-1', text: 'Spawn two sub-agents and wait', delivery: 'queue' })
    await drain(replayer)
    ctx.clock.advance(DEFAULT_LIMITS.settleDebounceMs)
    await drain(replayer)

    const snapshot = ctx.service.snapshot(sessionId)
    expect(snapshot.providerSessionRef).toBe('01a115dc-0139-7ef3-bb8d-a59303bfb5db')
    expect(snapshot.turns.map((turn) => [turn.origin, turn.status])).toEqual([['user', 'completed']])
    const a = snapshot.subagents['01a115dc-2eb0-7521-8f9b-fc82f33cbfe9']!
    const b = snapshot.subagents['01a115dc-2f2e-7201-bc09-90d485217f31']!
    expect(a).toMatchObject({ parentId: null, kind: 'background', phase: 'idle', resultSummary: 'A_DONE' })
    expect(b).toMatchObject({ parentId: null, phase: 'idle', resultSummary: 'B_DONE' })
    expect(a.description).toContain('sleep 15')
    expect(a.usage?.totalTokens).toBe(29_200)
    const turn = of(ctx.events(sessionId), 'turn.completed')[0]!
    expect(turn.text).toBe('A_DONE; B_DONE')
    expect(turn.usage).toMatchObject({ costUsd: null, inputTokens: expect.any(Number) })
    expect(snapshot).toMatchObject({ phase: 'idle', settled: { settled: true, live: 0 } })
    // Children finished while the parent was in its turn (it waited): no system handoff.
    expect(replayer.last.written.filter((line) => line.method === 'turn/start')).toHaveLength(1)
    const childTools = of(ctx.events(sessionId), 'subagent.output').filter((event) => event.tool).map((event) => event.tool!.name)
    expect(childTools).toContain('commandExecution')
  })

  it('keeps a child running after the parent turn completes and collects it on the next turn', async () => {
    const replayer = FixtureReplayer.fromFile(fixture('codex-spawn-nowait'))
    const ctx = setup(replayer)
    const { sessionId } = await ctx.service.open({ driver: 'codex', model: 'gpt-5.6-luna', cwd: '/repo', policy: { subagents: 'enabled' } })
    await ctx.service.send(sessionId, { inputId: 'in-1', text: 'Spawn one sub-agent, do not wait', delivery: 'queue' })
    await drain(replayer)
    const background = ctx.service.snapshot(sessionId)
    expect(background.phase).toBe('background')
    const [child] = Object.values(background.subagents)
    expect(child?.phase).toBe('running')

    await ctx.service.send(sessionId, { inputId: 'in-2', text: 'Now wait for it', delivery: 'queue' })
    await drain(replayer)
    ctx.clock.advance(DEFAULT_LIMITS.settleDebounceMs)
    const done = ctx.service.snapshot(sessionId)
    expect(done.turns.map((turn) => turn.origin)).toEqual(['user', 'user'])
    expect(done.subagents[child!.subagentId]).toMatchObject({ phase: 'idle', resultSummary: expect.stringContaining('LATE_DONE') })
    expect(done.phase).toBe('idle')
    const costs = of(ctx.events(sessionId), 'turn.completed').map((turn) => turn.usage.inputTokens)
    expect(costs.every((value) => value !== null && value > 0)).toBe(true)
  })

  it('enforces sub-agents disabled and isolates user MCP servers through config overrides', async () => {
    const replayer = FixtureReplayer.fromFile(fixture('codex-disabled'))
    const ctx = setup(replayer)
    const { sessionId } = await ctx.service.open({ driver: 'codex', model: 'gpt-5.6-luna', cwd: '/repo', policy: { subagents: 'disabled' } })
    await ctx.service.send(sessionId, { inputId: 'in-1', text: 'Try to spawn a sub-agent', delivery: 'queue' })
    await drain(replayer)
    const args = replayer.last.spec.args
    expect(args).toEqual(['-c', 'features.multi_agent=false', '-c', 'mcp_servers.blender.enabled=false', '-c', 'mcp_servers.premiere-pro.enabled=false', 'app-server', '--listen', 'stdio://'])
    expect(of(ctx.events(sessionId), 'turn.completed')[0]?.text).toMatch(/^NO_AGENT_TOOL/)
    const threadStart = replayer.last.written.find((line) => line.method === 'thread/start') as { params: Record<string, unknown> }
    expect(threadStart.params).toMatchObject({ approvalPolicy: 'never', sandbox: 'workspace-write', model: 'gpt-5.6-luna' })
  })
})

describe('Codex text as it is written (contract 6.1)', () => {
  /** A setup whose clock advances with every line, as far as the application gathers text. */
  function paced(replayer: FixtureReplayer): ReturnType<typeof setup> {
    const ctx = setup({ spawner: (spec, handlers) => replayer.spawner(spec, { ...handlers, onLine: (line) => { handlers.onLine(line); ctx.clock.advance(50) } }) })
    return ctx
  }

  it('records the pieces of a message with its id, and never a secret in parts', async () => {
    // The recorded turn, saying something else.
    const text = 'The password: hunter2 and the key sk-proj-abcdefghij1234567890KLMNOP are in .env, and both work.'
    const rows = loadFixture(fixture('codex-disabled'))
    const isPiece = (row: FixtureRow) => row.json?.method === 'item/agentMessage/delta'
    const recorded = rows.filter(isPiece).map((row) => (row.json!.params as { delta: string }).delta).join('')
    const first = rows.findIndex(isPiece)
    const said = text.match(/.{1,3}/g)!.map((delta) => ({ ...rows[first]!, json: { ...rows[first]!.json, params: { ...rows[first]!.json!.params as object, delta } } }))
    const replayer = new FixtureReplayer([
      ...rows.slice(0, first), ...said,
      ...rows.slice(first).filter((row) => !isPiece(row)).map((row) => JSON.parse(JSON.stringify(row).replaceAll(JSON.stringify(recorded), JSON.stringify(text))) as FixtureRow),
    ])
    const ctx = paced(replayer)
    const { sessionId } = await ctx.service.open({ driver: 'codex', model: 'gpt-5.6-luna', cwd: '/repo', policy: { subagents: 'disabled' } })
    await ctx.service.send(sessionId, { inputId: 'in-1', text: 'Where are they?', delivery: 'queue' })
    await drain(replayer)

    const pieces = of(ctx.events(sessionId), 'turn.output')
    expect(pieces.map((event) => event.delta).join('')).toBe('The password: [REDACTED] and the key [REDACTED] are in .env, and both work.')
    expect(of(ctx.events(sessionId), 'turn.completed')[0]?.text).toBe(pieces.map((event) => event.delta).join(''))
    expect(pieces.length).toBeGreaterThan(8)
    expect(new Set(pieces.map((event) => event.messageId))).toEqual(new Set(['msg_0d19fd78889afd52016ac61bab67b08191b51a0235df35b13a']))
    expect(JSON.stringify(ctx.events(sessionId))).not.toMatch(/hunter|unter2|abcdefghij|KLMNOP/)
  })

  it('records each text of a sub-agent whole, though it arrives in pieces', async () => {
    const replayer = FixtureReplayer.fromFile(fixture('codex-spawn-nowait'))
    const ctx = paced(replayer)
    const { sessionId } = await ctx.service.open({ driver: 'codex', model: 'gpt-5.6-luna', cwd: '/repo', policy: { subagents: 'enabled' } })
    for (const inputId of ['in-1', 'in-2']) {
      await ctx.service.send(sessionId, { inputId, text: 'Go on', delivery: 'queue' })
      await drain(replayer)
    }
    const said = of(ctx.events(sessionId), 'subagent.output').flatMap((event) => event.delta ?? [])
    expect(said).toEqual(['I’m running the requested command and will report the exact output.', 'The command output was:\n\n```text\nLATE_DONE\n```'])
  })
})

describe('an answer of Codex that is too large to read', () => {
  /** A Codex that begins an answer to `method` that never fits. */
  const opening = (method: string, head: (id: number) => string) => {
    const events: DriverEvent[] = []
    const spawner: ProcessSpawner = (_spec, handlers) => ({
      pid: 1,
      exited: new Promise(() => {}),
      write: (line) => {
        const { id, method: asked } = JSON.parse(line) as { id?: number; method: string }
        if (id !== undefined) queueMicrotask(() => asked === method ? handlers.onDropped?.(head(id)) : handlers.onLine(JSON.stringify({ id, result: { thread: { id: 't-1' } } })))
        return true
      },
      endInput: () => {},
      terminate: async () => ({ exitCode: 0, signal: null }),
    })
    const spec = { sessionId: 's', model: 'gpt-5.6-luna', cwd: '/repo', policy: resolvePolicy({ subagents: 'disabled' }, CODEX_DESCRIPTOR), providerSessionRef: 't-1' } as unknown as DriverOpenSpec
    return { events, session: new CodexDriverFactory({ spawner, declaredMcpServers: [], terminateGraceMs: 0 }).open(spec, (event) => events.push(event)) }
  }

  it('ends what asked for it at once, and says why', async () => {
    const { session, events } = opening('thread/resume', (id) => `{"id":${id},"result":{"thread":{"id":"t-1","turns":[`)
    await expect(session).rejects.toMatchObject({ code: 'driver_unavailable', message: 'The answer of Codex to thread/resume is too large to read' })
    expect(events).toEqual([])
  })

  it('is told in words when nobody asked for it', async () => {
    const peer = new JsonRpcPeer(() => true, { onNotification: () => {}, onRequest: () => ({}) })
    expect(peer.dropped('{"method":"item/completed","params":{"id":1')).toBe(false)
    expect(peer.dropped('{"id":7,"result":{')).toBe(false)
    peer.close('done')
  })
})

describe('Codex fresh provider session', () => {
  it('resumes the thread after a retirement, and starts a new thread for a fresh provider session', async () => {
    const replayer = FixtureReplayer.fromFile(fixture('codex-disabled'))
    const ctx = setup(replayer)
    const { sessionId } = await ctx.service.open({ driver: 'codex', model: 'gpt-5.6-luna', cwd: '/repo', policy: { subagents: 'disabled' } })
    const ask = async (inputId: string) => {
      await ctx.service.send(sessionId, { inputId, text: 'Try to spawn a sub-agent', delivery: 'queue' })
      await drain(replayer)
    }
    const threadMethods = (index: number) => replayer.sessions[index]!.written.map((line) => line.method).filter((method) => method === 'thread/start' || method === 'thread/resume')
    await ask('in-1')
    const threadId = ctx.service.snapshot(sessionId).providerSessionRef!
    expect(threadMethods(0)).toEqual(['thread/start'])
    ctx.clock.advance(DEFAULT_LIMITS.idleMs)
    await drain(replayer)
    await ask('in-2')
    expect(threadMethods(1)).toEqual(['thread/resume'])
    expect((replayer.sessions[1]!.written.find((line) => line.method === 'thread/resume') as { params: Record<string, unknown> }).params).toMatchObject({ threadId, excludeTurns: true })

    expect(await ctx.service.update(sessionId, { providerSession: 'fresh' })).toEqual({ outcome: 'applied' })
    expect(ctx.service.snapshot(sessionId).providerSessionRef).toBeNull()
    await ask('in-3')
    expect(replayer.sessions).toHaveLength(3)
    expect(threadMethods(2)).toEqual(['thread/start'])
    expect(ctx.service.snapshot(sessionId).inputs['in-3']?.state).toBe('completed')
    expect(ctx.service.snapshot(sessionId).providerSessionRef).toBe(threadId)
  })

  it('starts a new thread when the one it had never had a turn: Codex does not write it down', async () => {
    const replayer = FixtureReplayer.fromFile(fixture('codex-disabled'))
    let answers = (): void => {}
    const isAnswering = new Promise<void>((resolve) => { answers = resolve })
    const ctx = setup({ spawner: (spec, handlers) => replayer.spawner(spec, { ...handlers, onLine: (line) => { void isAnswering.then(() => handlers.onLine(line)) } }) })
    const { sessionId } = await ctx.service.open({ driver: 'codex', model: 'gpt-5.6-luna', cwd: '/repo', policy: { subagents: 'disabled' } })
    const methods = (index: number) => replayer.sessions[index]!.written.map((line) => line.method).filter((method) => /^(?:thread|turn)\//.test(String(method)))
    // Stopped while Codex starts: the message is not given to it.
    const sending = ctx.service.send(sessionId, { inputId: 'in-1', text: 'Try to spawn a sub-agent', delivery: 'queue' })
    await tick()
    const stopping = ctx.service.interrupt(sessionId)
    answers()
    await Promise.all([sending, stopping])
    await drain(replayer)
    expect(methods(0)).toEqual(['thread/start'])
    expect(ctx.service.snapshot(sessionId)).toMatchObject({ providerSessionRef: null, process: { alive: true } })

    ctx.clock.advance(DEFAULT_LIMITS.idleMs)
    await drain(replayer)
    await ctx.service.send(sessionId, { inputId: 'in-2', text: 'Try to spawn a sub-agent', delivery: 'queue' })
    await drain(replayer)
    expect(methods(1)).toEqual(['thread/start', 'turn/start'])
    expect(ctx.service.snapshot(sessionId).inputs['in-2']?.state).toBe('completed')
    expect(ctx.service.snapshot(sessionId).providerSessionRef).not.toBeNull()
  })
})

describe('Codex interrupt delivery (recorded on 0.160.1)', () => {
  it('sends turn/interrupt, waits for the interrupted turn, then turn/start with the correction', async () => {
    const replayer = FixtureReplayer.fromFile(fixture('codex-0160-interrupt-then-start'))
    const ctx = setup(replayer)
    const { sessionId } = await ctx.service.open({ driver: 'codex', model: 'gpt-6-astra', cwd: '/repo', policy: { subagents: 'enabled' } })
    await ctx.service.send(sessionId, { inputId: 'u1', text: 'Run a long command', delivery: 'queue' })
    await drain(replayer)
    expect(ctx.service.snapshot(sessionId).openTurn).not.toBeNull()
    await ctx.service.send(sessionId, { inputId: 'i1', text: 'Reply with exactly: I-OK', delivery: 'interrupt' })
    await drain(replayer)

    const methods = replayer.last.written.map((line) => line.method).filter((method) => typeof method === 'string' && method.startsWith('turn/'))
    expect(methods).toEqual(['turn/start', 'turn/interrupt', 'turn/start'])
    const interrupt = replayer.last.written.find((line) => line.method === 'turn/interrupt') as { params: Record<string, unknown> }
    expect(interrupt.params).toMatchObject({ threadId: '01a15ebd-21f4-7200-881b-3c9a33be7254', turnId: '01a15ebd-2406-7f23-a5d0-70116adbef26' })
    const restart = replayer.last.written.filter((line) => line.method === 'turn/start')[1] as { params: { clientUserMessageId: string } }
    expect(restart.params.clientUserMessageId).toBe('i1')

    const events = ctx.events(sessionId)
    expect(of(events, 'turn.started').map((event) => event.inputIds)).toEqual([['u1'], ['i1']])
    const done = of(events, 'turn.completed')
    expect(done.map((event) => event.status)).toEqual(['interrupted', 'completed'])
    expect(done[0]?.text).toContain('wait for it to finish')
    expect(done[1]?.text).toBe('I-OK')
    expect(ctx.service.snapshot(sessionId).inputs.i1?.state).toBe('completed')
  })
})

describe('Codex 0.160 transcripts (subAgentActivity)', () => {
  it('maps named child threads to sub-agents with results', async () => {
    const replayer = FixtureReplayer.fromFile(fixture('codex-0160-multi-wait'))
    const ctx = setup(replayer)
    const { sessionId } = await ctx.service.open({ driver: 'codex', model: 'gpt-6.1-sol', cwd: '/repo', policy: { subagents: 'enabled' } })
    await ctx.service.send(sessionId, { inputId: 'in-1', text: 'Spawn two sub-agents and wait', delivery: 'queue' })
    await drain(replayer)
    ctx.clock.advance(DEFAULT_LIMITS.settleDebounceMs)
    await drain(replayer)

    const snapshot = ctx.service.snapshot(sessionId)
    const nodes = Object.values(snapshot.subagents)
    expect(nodes.map((node) => [node.description, node.phase, node.resultSummary])).toEqual([['agent a', 'idle', 'A_DONE'], ['agent b', 'idle', 'B_DONE']])
    expect(nodes.every((node) => node.parentId === null && node.kind === 'background')).toBe(true)
    expect(of(ctx.events(sessionId), 'turn.completed')[0]?.text).toBe('A_DONE B_DONE')
    expect(snapshot).toMatchObject({ phase: 'idle', settled: { settled: true, live: 0 } })
  })

  it('records each child thread\'s own consumption (fresh input apart from cache) and context window (contract 5.26)', async () => {
    const replayer = FixtureReplayer.fromFile(fixture('codex-0160-multi-wait'))
    const ctx = setup(replayer)
    const { sessionId } = await ctx.service.open({ driver: 'codex', model: 'gpt-6.1-sol', cwd: '/repo', policy: { subagents: 'enabled' } })
    await ctx.service.send(sessionId, { inputId: 'in-1', text: 'Spawn two sub-agents and wait', delivery: 'queue' })
    await drain(replayer)
    ctx.clock.advance(DEFAULT_LIMITS.settleDebounceMs)
    await drain(replayer)

    const nodes = Object.fromEntries(Object.values(ctx.service.snapshot(sessionId).subagents).map((node) => [node.description, node]))
    expect(nodes['agent a']?.consumed ?? nodes['agent b']?.consumed).toBeDefined()
    const byThread = Object.values(ctx.service.snapshot(sessionId).subagents).map((node) => [node.subagentId, node.consumed, node.context])
    expect(byThread).toEqual(expect.arrayContaining([
      ['01a11684-2fcf-75d2-9c73-22268f1a33e4', { inputTokens: 3_214, cacheReadTokens: 50_048, cacheWriteTokens: 0, outputTokens: 95 }, { usedTokens: 17_841, windowTokens: 258_400, model: null }],
      ['01a11684-1cf1-7283-b7a0-69ca64250a8b', { inputTokens: 17_887, cacheReadTokens: 17_536, cacheWriteTokens: 0, outputTokens: 45 }, { usedTokens: 17_766, windowTokens: 258_400, model: null }],
    ]))
  })

  it('keeps an announced child running past the parent turn', async () => {
    const replayer = FixtureReplayer.fromFile(fixture('codex-0160-spawn-nowait'))
    const ctx = setup(replayer)
    const { sessionId } = await ctx.service.open({ driver: 'codex', model: 'gpt-6.1-sol', cwd: '/repo', policy: { subagents: 'enabled' } })
    await ctx.service.send(sessionId, { inputId: 'in-1', text: 'Spawn one sub-agent, do not wait', delivery: 'queue' })
    await drain(replayer)
    const background = ctx.service.snapshot(sessionId)
    expect(background.phase).toBe('background')
    const [child] = Object.values(background.subagents)
    expect(child).toMatchObject({ phase: 'running', description: 'late command' })

    await ctx.service.send(sessionId, { inputId: 'in-2', text: 'Now wait for it', delivery: 'queue' })
    await drain(replayer)
    ctx.clock.advance(DEFAULT_LIMITS.settleDebounceMs)
    expect(ctx.service.snapshot(sessionId).subagents[child!.subagentId]).toMatchObject({ phase: 'idle', resultSummary: expect.stringContaining('LATE_DONE') })
  })

  it('stops a sub-agent the provider starts although the policy disables them', async () => {
    const replayer = FixtureReplayer.fromFile(fixture('codex-0160-disabled'))
    const ctx = setup(replayer)
    const { sessionId } = await ctx.service.open({ driver: 'codex', model: 'gpt-6.1-sol', cwd: '/repo', policy: { subagents: 'disabled' } })
    await ctx.service.send(sessionId, { inputId: 'in-1', text: 'Try to spawn a sub-agent', delivery: 'queue' })
    await drain(replayer)

    expect(replayer.last.spec.args.slice(0, 2)).toEqual(['-c', 'features.multi_agent=false'])
    const events = ctx.events(sessionId)
    expect(of(events, 'provider.diagnostic').map((event) => event.code)).toContain('policy.subagent_blocked')
    const [child] = of(events, 'subagent.started')
    expect(of(events, 'subagent.phase').find((event) => event.subagentId === child!.subagentId)).toMatchObject({ phase: 'stopped', reason: 'policy' })
    // The child is interrupted on its own thread as soon as its turn starts.
    expect(replayer.last.written.some((line) => line.method === 'turn/interrupt' && (line.params as Record<string, unknown>).threadId === child!.subagentId)).toBe(true)
    expect(ctx.service.snapshot(sessionId).subagents[child!.subagentId]?.phase).toBe('stopped')
  })
})

describe('Codex argv and config discovery', () => {
  it('disables declared user servers, enables requested ones and maps sandbox modes', () => {
    const policy = resolvePolicy({ subagents: 'enabled', mcp: { servers: [{ name: 'specrails', url: 'http://127.0.0.1:9/mcp', headers: { Authorization: 'Bearer x' }, autoApprove: true }, { name: 'local', command: 'node', args: ['s.js'], env: { A: '1' } }] } }, CODEX_DESCRIPTOR)
    const values = codexArgs(policy, ['specrails', 'blender', 'my.server']).filter((_, index, all) => all[index - 1] === '-c')
    expect(values).toEqual([
      'mcp_servers.blender.enabled=false',
      'mcp_servers."my.server".enabled=false',
      'mcp_servers.specrails.enabled=true',
      'mcp_servers.specrails.url="http://127.0.0.1:9/mcp"',
      'mcp_servers.specrails.http_headers.Authorization="Bearer x"',
      'mcp_servers.specrails.default_tools_approval_mode="approve"',
      'mcp_servers.local.enabled=true',
      'mcp_servers.local.command="node"',
      'mcp_servers.local.args=["s.js"]',
      'mcp_servers.local.env.A="1"',
    ])
    expect(codexArgs(resolvePolicy({ subagents: 'enabled', mcp: { inheritUserScope: true } }, CODEX_DESCRIPTOR), ['blender'])).toEqual(['app-server', '--listen', 'stdio://'])
    // Native overrides (verified live) and delegated mode.
    const native = codexArgs(resolvePolicy({ subagents: 'enabled', subagentRuntime: { mode: 'native', model: 'gpt-5.6-terra', effort: 'low' }, mcp: { inheritUserScope: true } }, CODEX_DESCRIPTOR), [])
    expect(native).toEqual(['-c', 'agents.default_subagent_model="gpt-5.6-terra"', '-c', 'agents.default_subagent_reasoning_effort="low"', 'app-server', '--listen', 'stdio://'])
    const delegated = codexArgs(resolvePolicy({ subagents: 'enabled', subagentRuntime: { mode: 'delegated', driver: 'claude', model: 'sonnet' }, mcp: { inheritUserScope: true } }, CODEX_DESCRIPTOR), [])
    expect(delegated).toEqual(['-c', 'features.multi_agent=false', 'app-server', '--listen', 'stdio://'])
    expect([codexSandbox('bypass'), codexSandbox('workspace-write'), codexSandbox('read-only')]).toEqual(['danger-full-access', 'workspace-write', 'read-only'])
  })

  it('reads declared servers from CODEX_HOME/config.toml', () => {
    const home = mkdtempSync(path.join(tmpdir(), 'codex home '))
    try {
      writeFileSync(path.join(home, 'config.toml'), ['model = "x"', '[mcp_servers.node_repl]', '[mcp_servers.node_repl.env]', '[mcp_servers."dotted.name"] # comment', '[profiles.a]', '[mcp_servers.blender]'].join('\n'))
      expect(declaredCodexMcpServers({ CODEX_HOME: home })).toEqual(['node_repl', 'dotted.name', 'blender'])
      expect(declaredCodexMcpServers({ CODEX_HOME: path.join(home, 'missing') })).toEqual([])
    } finally { rmSync(home, { recursive: true, force: true }) }
  })

  it('refuses tool filtering, which Codex cannot enforce', () => {
    expect(() => resolvePolicy({ subagents: 'enabled', tools: { mode: 'read-only' } }, CODEX_DESCRIPTOR)).toThrow(expect.objectContaining({ code: 'policy_unenforceable' }))
  })
})

describe('JSON-RPC peer', () => {
  it('correlates responses, answers server requests and rejects in-flight calls on close', async () => {
    const written: Array<Record<string, unknown>> = []
    const notifications: string[] = []
    const peer = new JsonRpcPeer((line) => { written.push(JSON.parse(line)); return true }, {
      onNotification: (method) => notifications.push(method),
      onRequest: (method) => { if (method === 'ok') return { fine: true }; throw new RpcError('nope', -32601) },
    })
    const first = peer.request('a', {})
    const second = peer.request('b', {})
    peer.receive({ id: 2, error: { code: 7, message: 'bad b' } })
    peer.receive({ id: 1, result: { value: 1 } })
    await expect(first).resolves.toEqual({ value: 1 })
    await expect(second).rejects.toMatchObject({ message: 'bad b', code: 7 })
    peer.receive({ id: 'srv-1', method: 'ok', params: {} })
    peer.receive({ id: 'srv-2', method: 'other', params: {} })
    peer.receive({ method: 'note', params: {} })
    expect(written.slice(-2)).toEqual([{ id: 'srv-1', result: { fine: true } }, { id: 'srv-2', error: { code: -32601, message: 'nope' } }])
    expect(notifications).toEqual(['note'])
    const pending = peer.request('c', {})
    peer.close('gone')
    await expect(pending).rejects.toMatchObject({ message: 'gone' })
    await expect(peer.request('d', {})).rejects.toMatchObject({ message: 'gone' })
  })

  it('times out unanswered requests and fails fast when input is closed', async () => {
    const peer = new JsonRpcPeer(() => true, { onNotification: () => {}, onRequest: () => ({}) }, 20)
    await expect(peer.request('slow', {})).rejects.toThrow(/did not answer slow/)
    const closed = new JsonRpcPeer(() => false, { onNotification: () => {}, onRequest: () => ({}) })
    await expect(closed.request('x', {})).rejects.toThrow(/input is closed/)
  })
})

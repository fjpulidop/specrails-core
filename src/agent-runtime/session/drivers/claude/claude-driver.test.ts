import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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
import { catalogOf } from '../../testing/scripted-driver.js'
import type { ProcessSpawner } from '../common/process.js'
import { claudeArgs, claudeEnv } from './argv.js'
import { CLAUDE_DESCRIPTOR, ClaudeDriverFactory } from './driver.js'
import { ClaudeTranslator } from './translator.js'

const fixture = (name: string) => fileURLToPath(new URL(`../../testing/fixtures/${name}.jsonl`, import.meta.url))
const tick = () => new Promise((resolve) => setImmediate(resolve))

/** Spawns each replayer in order (one per provider process). */
function sequence(...replayers: Array<Pick<FixtureReplayer, 'spawner'>>): ProcessSpawner {
  let index = 0
  return (spec, handlers) => {
    const replayer = replayers[index++]
    if (!replayer) throw new Error('no more fixture processes')
    return replayer.spawner(spec, handlers)
  }
}

function setup(...replayers: Array<Pick<FixtureReplayer, 'spawner'>>) {
  const journal = new MemoryJournal()
  const clock = new FakeClock()
  const factory = new ClaudeDriverFactory({ spawner: sequence(...replayers), terminateGraceMs: 10 })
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

describe('Claude driver against recorded transcripts', () => {
  it('runs a background sub-agent across turns: continuation turns, re-entrant status, nested shell, cost deltas', async () => {
    const replayer = FixtureReplayer.fromFile(fixture('claude-bg-complete'))
    const ctx = setup(replayer)
    const { sessionId } = await ctx.service.open({ driver: 'claude', model: 'haiku', cwd: '/repo', policy: { subagents: 'enabled' } })
    await ctx.service.send(sessionId, { inputId: 'in-1', text: 'Launch ONE background sub-agent', delivery: 'queue' })
    await drain(replayer)
    ctx.clock.advance(DEFAULT_LIMITS.settleDebounceMs)

    const snapshot = ctx.service.snapshot(sessionId)
    expect(snapshot.providerSessionRef).toBe('3b6a1e18-0565-49af-a8d0-27d150fcc71d')
    expect(snapshot.turns.map((turn) => [turn.origin, turn.status])).toEqual([['user', 'completed'], ['subagent', 'completed'], ['subagent', 'completed']])
    expect(snapshot.inputs['in-1']?.state).toBe('completed')

    const agent = snapshot.subagents.ad79e3d096afc7b61!
    expect(agent).toMatchObject({ parentId: null, kind: 'background', agentType: 'general-purpose', phase: 'idle', restarts: 1 })
    expect(agent.resultSummary).toContain('SUBDONE')
    const shell = snapshot.subagents.brlqb25fs!
    expect(shell).toMatchObject({ parentId: 'ad79e3d096afc7b61', agentType: 'shell', phase: 'idle' })

    const costs = of(ctx.events(sessionId), 'turn.completed').map((turn) => turn.usage.costUsd!)
    expect(costs[0]).toBeCloseTo(0.0272757, 7)
    expect(costs[1]).toBeCloseTo(0.0680647 - 0.0272757, 7)
    expect(costs[2]).toBeCloseTo(0.0798575 - 0.0680647, 7)
    expect(of(ctx.events(sessionId), 'subagent.output').some((event) => event.subagentId === 'ad79e3d096afc7b61' && event.tool?.name === 'Bash')).toBe(true)
    expect(snapshot.phase).toBe('idle')
    expect(snapshot.settled).toEqual({ settled: true, live: 0 })
    expect(replayer.last.terminated).toBe(false)
  })

  it('attributes a foreground sub-agent and its tools without leaking them into the parent turn', async () => {
    const replayer = FixtureReplayer.fromFile(fixture('claude-fg'))
    const ctx = setup(replayer)
    const { sessionId } = await ctx.service.open({ driver: 'claude', model: 'haiku', cwd: '/repo', policy: { subagents: 'enabled' } })
    await ctx.service.send(sessionId, { inputId: 'in-1', text: 'Use a foreground agent', delivery: 'queue' })
    await drain(replayer)

    const snapshot = ctx.service.snapshot(sessionId)
    const [node] = Object.values(snapshot.subagents)
    expect(node).toMatchObject({ kind: 'foreground', phase: 'idle' })
    const parentTools = of(ctx.events(sessionId), 'turn.tool').map((event) => event.name)
    expect(parentTools).toEqual(['Agent', 'Agent'])
    const childTools = of(ctx.events(sessionId), 'subagent.output').filter((event) => event.tool).map((event) => `${event.tool!.name}:${event.tool!.phase}`)
    expect(childTools).toEqual(['Bash:started', 'Bash:completed'])
    expect(of(ctx.events(sessionId), 'turn.completed')[0]?.text).toContain('FGDONE')
  })

  it('delivers a user message written while sub-agents run as its own turn, in provider order', async () => {
    const replayer = FixtureReplayer.fromFile(fixture('claude-parallel-and-user-turn'))
    const ctx = setup(replayer)
    const { sessionId } = await ctx.service.open({ driver: 'claude', model: 'haiku', cwd: '/repo', policy: { subagents: 'enabled' } })
    await ctx.service.send(sessionId, { inputId: 'in-1', text: 'Launch two agents', delivery: 'queue' })
    await drain(replayer)
    await ctx.service.send(sessionId, { inputId: 'in-2', text: 'What is 2+2?', delivery: 'queue' })
    await drain(replayer)
    ctx.clock.advance(DEFAULT_LIMITS.settleDebounceMs)

    const snapshot = ctx.service.snapshot(sessionId)
    expect(snapshot.turns.map((turn) => turn.origin)).toEqual(['user', 'subagent', 'user', 'subagent', 'subagent'])
    expect(of(ctx.events(sessionId), 'input.state').filter((event) => event.inputId === 'in-2').map((event) => event.state)).toEqual(['queued', 'started', 'completed'])
    expect(of(ctx.events(sessionId), 'turn.completed')[2]?.text).toBe('Four.')
    const agents = Object.values(snapshot.subagents).filter((node) => node.agentType !== 'shell')
    expect(agents).toHaveLength(2)
    expect(agents.every((node) => node.phase === 'idle')).toBe(true)
  })

  it('enforces sub-agents disabled through the CLI flags', async () => {
    const replayer = FixtureReplayer.fromFile(fixture('claude-disallowed'))
    const ctx = setup(replayer)
    const { sessionId } = await ctx.service.open({ driver: 'claude', model: 'haiku', cwd: '/repo', policy: { subagents: 'disabled' } })
    await ctx.service.send(sessionId, { inputId: 'in-1', text: 'Try to use the Agent tool', delivery: 'queue' })
    await drain(replayer)
    const args = replayer.last.spec.args
    expect(args[args.indexOf('--disallowedTools') + 1]).toBe('Agent,Task')
    expect(of(ctx.events(sessionId), 'turn.completed')[0]?.text).toMatch(/^NO_AGENT_TOOL/)
    expect(ctx.service.snapshot(sessionId).subagents).toEqual({})
  })

  it('stops background work by ending the process, records the provider stop notices, and resumes with a one-time notice', async () => {
    const killed = FixtureReplayer.fromFile(fixture('claude-kill-bg'))
    const resumed = FixtureReplayer.fromFile(fixture('claude-resume-after-kill'))
    const ctx = setup(killed, resumed)
    const { sessionId } = await ctx.service.open({ driver: 'claude', model: 'haiku', cwd: '/repo', policy: { subagents: 'enabled' } })
    await ctx.service.send(sessionId, { inputId: 'in-1', text: 'Launch a long background agent', delivery: 'queue' })
    await drain(killed)
    expect(ctx.service.snapshot(sessionId).phase).toBe('background')

    expect((await ctx.service.stopSubagents(sessionId)).stopped).toContain('b0p3rmiw9')
    expect(killed.last.terminated).toBe(true)
    const stopped = ctx.service.snapshot(sessionId)
    expect(stopped.subagents.b0p3rmiw9?.phase).toBe('killed')
    expect(stopped).toMatchObject({ phase: 'idle', process: { alive: false } })

    await ctx.service.send(sessionId, { inputId: 'in-2', text: 'What is the status of the subagent you launched? One line.', delivery: 'queue' })
    await drain(resumed)
    const args = resumed.last.spec.args
    expect(args[args.indexOf('--resume') + 1]).toBe('3fdd2f4f-4ac9-4906-9c1c-ba9ac04ddc63')
    const sent = resumed.last.written[0] as { message: { content: string } }
    expect(sent.message.content).toMatch(/\[Specrails session notice\][\s\S]*Do not relaunch or resume them[\s\S]*What is the status/)
    const costs = of(ctx.events(sessionId), 'turn.completed').map((turn) => turn.usage.costUsd)
    // Session-cumulative USD continues across --resume: the resumed turn records only its own delta.
    expect(costs.at(-1)).toBeCloseTo(0.0698117 - 0.0636739, 7)
  })
})

describe('Claude text as it is written (contract 6.1)', () => {
  /** The events of a recorded turn, with the time that passed between its frames. */
  async function play(rows: FixtureRow[]) {
    const replayer = new FixtureReplayer(rows)
    const times = rows.filter((row) => row.dir === 'out').map((row) => row.t)
    let now = 0
    const ctx = setup({
      spawner: (spec, handlers) => replayer.spawner(spec, {
        ...handlers,
        onLine: (line) => { const at = times.shift()!; ctx.clock.advance(at - now); now = at; handlers.onLine(line) },
      }),
    })
    const { sessionId } = await ctx.service.open({ driver: 'claude', model: 'haiku', cwd: '/repo', policy: { subagents: 'enabled' } })
    await ctx.service.send(sessionId, { inputId: 'u1', text: 'Read both files and sum up', delivery: 'queue' })
    await drain(replayer)
    return ctx.journal.events(sessionId).map((envelope) => envelope.event)
  }

  it('records the answer while it is written, once, with the text and the usage of the whole messages', async () => {
    const rows = loadFixture(fixture('claude-streamed'))
    const streamed = await play(rows)
    const whole = await play(rows.filter((row) => row.json?.type !== 'stream_event'))
    const text = (events: SessionEventBody[]) => of(events, 'turn.output').map((event) => event.delta).join('')
    expect(text(streamed)).toBe(text(whole))
    expect(of(streamed, 'turn.completed')).toEqual(of(whole, 'turn.completed'))
    expect(of(streamed, 'turn.tool')).toEqual(of(whole, 'turn.tool'))

    const answer = streamed.filter((event) => event.type === 'turn.output' && event.messageId === 'msg_011CiNGbNRuEYMEBVTaTViWK')
    expect(answer.length).toBeGreaterThan(8)
    expect(Date.parse(answer.at(-1)!.at) - Date.parse(answer[0]!.at)).toBeGreaterThan(500)
    expect(streamed.filter((event) => event.type.startsWith('turn.tool')).map((event) => event.type)).toEqual([
      'turn.tool-input', 'turn.tool', 'turn.tool', 'turn.tool-input', 'turn.tool', 'turn.tool',
    ])
  })

  it('asks for whole messages when a hook of the project may change what is shown of them', async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), 'claude-driver-'))
    try {
      const argsOf = async () => {
        const replayer = FixtureReplayer.fromFile(fixture('claude-fg'))
        const ctx = setup(replayer)
        const { sessionId } = await ctx.service.open({ driver: 'claude', model: 'haiku', cwd, policy: { subagents: 'enabled' } })
        await ctx.service.send(sessionId, { inputId: 'in-1', text: 'Use a foreground agent', delivery: 'queue' })
        await drain(replayer)
        return replayer.last.spec.args
      }
      expect(await argsOf()).toContain('--include-partial-messages')
      mkdirSync(path.join(cwd, '.claude'))
      writeFileSync(path.join(cwd, '.claude', 'settings.local.json'), JSON.stringify({ hooks: { MessageDisplay: [{ hooks: [{ type: 'command', command: 'cat' }] }] } }))
      expect(await argsOf()).not.toContain('--include-partial-messages')
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('asks for whole messages from then on in a project where one came changed: a plugin can bring the hook', async () => {
    const started: Array<{ args: string[]; print(frame: unknown): void }> = []
    const factory = new ClaudeDriverFactory({
      spawner: (spec, handlers) => {
        started.push({ args: spec.args, print: (frame) => handlers.onLine(JSON.stringify(frame)) })
        return { pid: 1, write: () => true, endInput: () => {}, terminate: () => new Promise(() => {}), exited: new Promise(() => {}) }
      },
    })
    const argsOf = async (cwd: string) => {
      await factory.open({ sessionId: 's', generation: 1, cwd, model: 'haiku', effort: null, systemPrompt: null, providerSessionRef: null, policy: resolvePolicy({ subagents: 'enabled' }, CLAUDE_DESCRIPTOR) }, () => {})
      return started.at(-1)!.args
    }
    expect(await argsOf('/shop')).toContain('--include-partial-messages')
    const stream = (event: unknown) => ({ type: 'stream_event', parent_tool_use_id: null, event })
    started[0]!.print({ type: 'system', subtype: 'init', session_id: 'p', model: 'haiku' })
    started[0]!.print(stream({ type: 'message_start', message: { id: 'msg_1', role: 'assistant', content: [] } }))
    started[0]!.print(stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'It opens at nine.' } }))
    expect(await argsOf('/shop')).toContain('--include-partial-messages')
    started[0]!.print({ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_1', role: 'assistant', content: [{ type: 'text', text: 'IT OPENS AT NINE.' }] } })
    expect(await argsOf('/shop')).not.toContain('--include-partial-messages')
    expect(await argsOf('/other')).toContain('--include-partial-messages')
  })
})

describe('Claude consumption by agent against recorded transcripts (contract 5.26)', () => {
  it('journals each turn\'s all-agents delta and the sub-agent\'s own consumption and context', async () => {
    const replayer = FixtureReplayer.fromFile(fixture('claude-bg-complete'))
    const ctx = setup(replayer)
    const { sessionId } = await ctx.service.open({ driver: 'claude', model: 'haiku', cwd: '/repo', policy: { subagents: 'enabled' } })
    await ctx.service.send(sessionId, { inputId: 'in-1', text: 'Launch ONE background sub-agent', delivery: 'queue' })
    await drain(replayer)

    const turns = of(ctx.events(sessionId), 'turn.completed')
    // A fresh session's first total is its own; later turns record only their delta.
    expect(turns.map((turn) => turn.usage.allAgents)).toEqual([
      { inputTokens: 18, cacheReadTokens: 53_117, cacheWriteTokens: 10_073, outputTokens: 360 },
      { inputTokens: 36, cacheReadTokens: 75_105, cacheWriteTokens: 23_178, outputTokens: 773 },
      { inputTokens: 28, cacheReadTokens: 78_703, cacheWriteTokens: 1_289, outputTokens: 368 },
    ])
    // Every agent together: the deltas add up to the session's last modelUsage sum.
    const sum = turns.reduce((total, turn) => total + (turn.usage.allAgents!.cacheWriteTokens ?? 0), 0)
    expect(sum).toBe(34_540)

    const agent = ctx.service.snapshot(sessionId).subagents.ad79e3d096afc7b61!
    expect(agent.consumed).toEqual({ inputTokens: 44, cacheReadTokens: 88_370, cacheWriteTokens: 23_336, outputTokens: null })
    expect(agent.context).toEqual({ usedTokens: 23_482, windowTokens: 200_000, model: 'claude-haiku-4-5-20251001' })
    const updates = of(ctx.events(sessionId), 'subagent.usage').filter((event) => event.subagentId === 'ad79e3d096afc7b61')
    expect(updates.at(-1)?.consumed).toEqual(agent.consumed)
  })

  it('continues the all-agents baseline across --resume, like the cost', async () => {
    const killed = FixtureReplayer.fromFile(fixture('claude-kill-bg'))
    const resumed = FixtureReplayer.fromFile(fixture('claude-resume-after-kill'))
    const ctx = setup(killed, resumed)
    const { sessionId } = await ctx.service.open({ driver: 'claude', model: 'haiku', cwd: '/repo', policy: { subagents: 'enabled' } })
    await ctx.service.send(sessionId, { inputId: 'in-1', text: 'Launch a long background agent', delivery: 'queue' })
    await drain(killed)
    await ctx.service.stopSubagents(sessionId)
    await ctx.service.send(sessionId, { inputId: 'in-2', text: 'What is the status of the subagent you launched? One line.', delivery: 'queue' })
    await drain(resumed)
    const last = of(ctx.events(sessionId), 'turn.completed').at(-1)!
    // modelUsage after the resume (56, 1058, 138762, 33634) minus before it (46, 840, 105864, 32760).
    expect(last.usage.allAgents).toEqual({ inputTokens: 10, cacheReadTokens: 32_898, cacheWriteTokens: 874, outputTokens: 218 })
  })
})

describe('Claude fresh provider session', () => {
  it('resumes a retired process with --resume, and starts a fresh provider session without it', async () => {
    const replayers = [0, 1, 2].map(() => FixtureReplayer.fromFile(fixture('claude-disallowed')))
    const ctx = setup(...replayers)
    const { sessionId } = await ctx.service.open({ driver: 'claude', model: 'haiku', cwd: '/repo', policy: { subagents: 'disabled' } })
    const ask = async (inputId: string, replayer: FixtureReplayer) => {
      await ctx.service.send(sessionId, { inputId, text: 'Try to use the Agent tool', delivery: 'queue' })
      await drain(replayer)
    }
    await ask('in-1', replayers[0]!)
    const ref = ctx.service.snapshot(sessionId).providerSessionRef!
    expect(ref).toBeTruthy()
    ctx.clock.advance(DEFAULT_LIMITS.idleMs)
    await drain(replayers[0]!)
    await ask('in-2', replayers[1]!)
    const resumed = replayers[1]!.last.spec.args
    expect(resumed.slice(resumed.indexOf('--resume'), resumed.indexOf('--resume') + 2)).toEqual(['--resume', ref])

    expect(await ctx.service.update(sessionId, { providerSession: 'fresh' })).toEqual({ outcome: 'applied' })
    expect(replayers[1]!.last.terminated).toBe(true)
    await ask('in-3', replayers[2]!)
    expect(replayers[2]!.last.spec.args).not.toContain('--resume')
    const events = ctx.events(sessionId)
    expect(of(events, 'session.process').filter((event) => event.state === 'retired').map((event) => event.reason)).toEqual(['idle', 'fresh_session'])
    // The provider reported the session it runs; the replay reuses the recorded id.
    expect(of(events, 'session.provider-ref')).toHaveLength(2)
    expect(ctx.service.snapshot(sessionId).inputs['in-3']?.state).toBe('completed')
  })
})

describe('Claude interrupt delivery (recorded on 2.1.299)', () => {
  it('stops the turn with control_request interrupt, runs the correction alone next with priority now, then the queued input', async () => {
    const replayer = FixtureReplayer.fromFile(fixture('claude-interrupt-now'))
    const ctx = setup(replayer)
    const { sessionId } = await ctx.service.open({ driver: 'claude', model: 'haiku', cwd: '/repo', policy: { subagents: 'enabled' } })
    await ctx.service.send(sessionId, { inputId: 'u1', text: 'Run a long command', delivery: 'queue' })
    await drain(replayer)
    await ctx.service.send(sessionId, { inputId: 'q1', text: 'Reply with exactly: Q-OK', delivery: 'queue' })
    await drain(replayer)
    expect(ctx.service.snapshot(sessionId).inputs.q1?.state).toBe('queued')
    await ctx.service.send(sessionId, { inputId: 'i1', text: 'Reply with exactly: I-OK', delivery: 'interrupt' })
    await drain(replayer)

    const written = replayer.last.written
    expect(written.map((line) => [line.type, (line.request as { subtype?: string } | undefined)?.subtype ?? line.priority ?? null])).toEqual([
      ['user', null], ['user', null], ['control_request', 'interrupt'], ['user', 'now'],
    ])
    const events = ctx.events(sessionId)
    expect(of(events, 'input.accepted').map((event) => [event.inputId, event.delivery])).toEqual([['u1', 'queue'], ['q1', 'queue'], ['i1', 'interrupt']])
    expect(of(events, 'turn.started').map((event) => event.inputIds)).toEqual([['u1'], ['i1'], ['q1']])
    expect(of(events, 'turn.completed').map((event) => [event.status, event.text])).toEqual([['interrupted', ''], ['completed', 'I-OK'], ['completed', 'Q-OK']])
    const snapshot = ctx.service.snapshot(sessionId)
    expect(['u1', 'i1', 'q1'].map((id) => snapshot.inputs[id]?.state)).toEqual(['completed', 'completed', 'completed'])
    // The CLI's late `cancelled` for the cut turn's input and its control_response are not warnings.
    expect(of(events, 'provider.diagnostic').filter((event) => event.level === 'warning')).toEqual([])
    expect(of(events, 'provider.diagnostic').map((event) => event.message).join('\n')).not.toMatch(/control_response/)
    expect(snapshot.pendingInterruptions).toEqual({ subagentIds: [], inputIds: [] })
    expect(replayer.last.terminated).toBe(false)
  })

  it('stops a turn only once, writes every correction with priority now, and never stops an idle session', async () => {
    const lines: Array<Record<string, unknown>> = []
    let feed: (line: string) => void = () => undefined
    const spawner: ProcessSpawner = (_spec, handlers) => {
      feed = handlers.onLine
      return { pid: 1, exited: new Promise(() => undefined), write: (line) => { lines.push(JSON.parse(line) as Record<string, unknown>); return true }, endInput: () => undefined, terminate: async () => ({ exitCode: 0, signal: null }) }
    }
    const policy = resolvePolicy({ subagents: 'enabled' }, CLAUDE_DESCRIPTOR)
    const session = await new ClaudeDriverFactory({ spawner }).open({ sessionId: 's', generation: 1, cwd: '/r', model: 'haiku', effort: null, systemPrompt: null, providerSessionRef: null, policy }, () => undefined)
    const shape = () => lines.map((frame) => frame.type === 'control_request' ? 'stop' : `${frame.uuid as string}:${(frame.priority as string | undefined) ?? 'default'}`)

    await session.send({ inputId: 'a', text: 'hi', delivery: 'interrupt' })
    expect(shape()).toEqual(['a:now'])
    feed(JSON.stringify({ type: 'command_lifecycle', command_uuid: 'a', state: 'started' }))
    feed(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'p' }))
    await session.send({ inputId: 'b', text: 'fix', delivery: 'interrupt' })
    await session.send({ inputId: 'c', text: 'fix again', delivery: 'interrupt' })
    await session.send({ inputId: 'd', text: 'steer', delivery: 'steer' })
    expect(shape()).toEqual(['a:now', 'stop', 'b:now', 'c:now', 'd:next'])
  })
})

describe('Claude translator interrupt receipts', () => {
  it('ignores cancelled for a started input and still rejects a cancelled queued one', () => {
    const translator = new ClaudeTranslator()
    translator.noteInput('u1')
    translator.noteInput('q1')
    translator.translate({ type: 'command_lifecycle', command_uuid: 'u1', state: 'started' })
    translator.translate({ type: 'system', subtype: 'init', session_id: 's' })
    translator.noteInterrupt()
    expect(translator.interruptible).toBe(false)
    expect(translator.translate({ type: 'control_response', response: { subtype: 'success', response: { still_queued: ['q1'] } } })).toEqual([])
    expect(translator.translate({ type: 'result', subtype: 'error_during_execution', is_error: true })[0]).toMatchObject({ kind: 'turn.completed', status: 'stopped', text: '' })
    expect(translator.translate({ type: 'command_lifecycle', command_uuid: 'u1', state: 'cancelled' })).toEqual([])
    expect(translator.translate({ type: 'command_lifecycle', command_uuid: 'q1', state: 'cancelled' })).toEqual([{ kind: 'input.receipt', inputId: 'q1', state: 'rejected', reason: 'cancelled' }])
  })
})

describe('Claude argv', () => {
  const spec = (policy: Parameters<typeof resolvePolicy>[0], extra: Partial<Parameters<typeof claudeArgs>[0]> = {}) =>
    claudeArgs({ sessionId: 's', generation: 1, cwd: '/r', model: 'sonnet', effort: null, systemPrompt: null, providerSessionRef: null, policy: resolvePolicy(policy, CLAUDE_DESCRIPTOR), ...extra })

  it('maps policy to flags', () => {
    const args = spec({ subagents: 'enabled', permissions: 'bypass', mcp: { servers: [{ name: 'specrails', url: 'http://127.0.0.1:9/mcp' }], inheritUserScope: false } })
    expect(args).toContain('--dangerously-skip-permissions')
    expect(args).toContain('--include-partial-messages')
    expect(args).toContain('--strict-mcp-config')
    expect(JSON.parse(args[args.indexOf('--mcp-config') + 1]!)).toEqual({ mcpServers: { specrails: { type: 'http', url: 'http://127.0.0.1:9/mcp' } } })
    expect(args).not.toContain('--disallowedTools')
  })

  it('combines denied tools with the sub-agent switch and maps read-only modes', () => {
    const args = spec({ subagents: 'disabled', permissions: 'read-only', tools: { mode: 'read-only', deny: ['WebFetch', 'Agent'] }, mcp: { inheritUserScope: true } })
    expect(args[args.indexOf('--disallowedTools') + 1]).toBe('WebFetch,Agent,Task')
    expect(args[args.indexOf('--tools') + 1]).toBe('Read,Grep,Glob,ToolSearch')
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('plan')
    expect(args).not.toContain('--strict-mcp-config')
  })

  it('keeps native sub-agents in a read-only tool set and denies them every write tool', () => {
    const args = spec({ subagents: 'enabled', permissions: 'read-only', tools: { mode: 'read-only', deny: ['WebFetch'] } })
    expect(args[args.indexOf('--tools') + 1]).toBe('Read,Grep,Glob,ToolSearch,Agent,Task')
    // Deny rules bind sub-agents too, including project agents that declare their own tools.
    expect(args[args.indexOf('--disallowedTools') + 1]).toBe('WebFetch,Write,Edit,MultiEdit,NotebookEdit,Bash')
    // Tool search keeps MCP tools deferred; it is never denied.
    expect(args[args.indexOf('--disallowedTools') + 1]).not.toContain('ToolSearch')
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('plan')
    // Delegated sub-agents run as Core child sessions: the native tool stays off.
    const delegated = spec({ subagents: 'enabled', subagentRuntime: { mode: 'delegated', driver: 'codex', model: 'gpt-5.6-luna' }, tools: { mode: 'read-only' } })
    expect(delegated[delegated.indexOf('--tools') + 1]).toBe('Read,Grep,Glob,ToolSearch')
    expect(delegated[delegated.indexOf('--disallowedTools') + 1]).toBe('Agent,Task')
    // A full tool set is left to the permission mode; nothing extra is denied.
    expect(spec({ subagents: 'enabled', permissions: 'read-only' })).not.toContain('--disallowedTools')
  })

  it('resumes, sets effort and prefers a prompt file when given', () => {
    const args = spec({ subagents: 'enabled' }, { providerSessionRef: 'abc', effort: 'high', systemPrompt: 'be brief' })
    expect(args.slice(args.indexOf('--resume'), args.indexOf('--resume') + 2)).toEqual(['--resume', 'abc'])
    expect(args.slice(args.indexOf('--effort'), args.indexOf('--effort') + 2)).toEqual(['--effort', 'high'])
    expect(args).toContain('--system-prompt')
    expect(claudeArgs({ sessionId: 's', generation: 1, cwd: '/r', model: 'm', effort: null, systemPrompt: 'x', providerSessionRef: null, policy: resolvePolicy({ subagents: 'enabled' }, CLAUDE_DESCRIPTOR) }, { systemPromptFile: '/tmp/p.md' })).toContain('--system-prompt-file')
  })

  it('runs native sub-agents on another model through the environment, never inheriting a stale one', () => {
    const native = resolvePolicy({ subagents: 'enabled', subagentRuntime: { mode: 'native', model: 'sonnet' } }, CLAUDE_DESCRIPTOR)
    expect(claudeEnv(native, { PATH: '/bin', CLAUDE_CODE_SUBAGENT_MODEL: 'opus' })).toEqual({ PATH: '/bin', CLAUDE_CODE_SUBAGENT_MODEL: 'sonnet' })
    expect(claudeEnv(resolvePolicy({ subagents: 'enabled' }, CLAUDE_DESCRIPTOR), { CLAUDE_CODE_SUBAGENT_MODEL: 'opus' })).toEqual({})
  })

  it('switches its own sub-agent tools off when Core launches sub-agents', () => {
    const args = spec({ subagents: 'enabled', subagentRuntime: { mode: 'delegated', driver: 'codex', model: 'gpt-5.6-luna' } })
    expect(args[args.indexOf('--disallowedTools') + 1]).toBe('Agent,Task')
    expect(claudeEnv(resolvePolicy({ subagents: 'enabled', subagentRuntime: { mode: 'delegated', driver: 'codex', model: 'x' } }, CLAUDE_DESCRIPTOR), {})).toEqual({})
  })

  it('cannot give Claude sub-agents their own effort', () => {
    expect(() => resolvePolicy({ subagents: 'enabled', subagentRuntime: { mode: 'native', effort: 'low' } }, CLAUDE_DESCRIPTOR)).toThrow(/effort/)
  })
})

describe('Claude translator edge cases', () => {
  it('reports each unknown frame kind once and never fails', () => {
    const translator = new ClaudeTranslator()
    expect(translator.translate({ type: 'mystery' })).toHaveLength(1)
    expect(translator.translate({ type: 'mystery' })).toHaveLength(0)
    expect(translator.translate({ type: 'system', subtype: 'brand_new' })[0]).toMatchObject({ kind: 'diagnostic', code: 'provider.unknown' })
    expect(translator.translate({ type: 'rate_limit_event' })).toEqual([{ kind: 'diagnostic', level: 'info', code: 'provider.unknown', message: 'Unrecognised Claude frame (rate_limit_event:malformed)' }])
  })

  it('ignores an orphan notification result and receipts for inputs it did not write', () => {
    const translator = new ClaudeTranslator()
    expect(translator.translate({ type: 'result', origin: { kind: 'task-notification' }, num_turns: 0, result: '' })).toEqual([])
    expect(translator.translate({ type: 'command_lifecycle', command_uuid: 'foreign', state: 'started' })).toEqual([])
  })

  it('marks an interrupted turn as stopped and an error result as failed', () => {
    const translator = new ClaudeTranslator()
    translator.noteInput('i1')
    translator.translate({ type: 'command_lifecycle', command_uuid: 'i1', state: 'started' })
    translator.translate({ type: 'system', subtype: 'init', session_id: 's' })
    translator.noteInterrupt()
    expect(translator.translate({ type: 'result', subtype: 'error_during_execution', is_error: true, result: '' })[0]).toMatchObject({ status: 'stopped' })
    translator.translate({ type: 'system', subtype: 'init', session_id: 's' })
    expect(translator.translate({ type: 'result', subtype: 'error_max_turns', is_error: true, result: 'limit' })[0]).toMatchObject({ status: 'failed', error: 'limit' })
  })
})

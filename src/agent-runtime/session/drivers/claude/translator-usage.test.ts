import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

import type { DriverEvent } from '../../ports.js'
import { loadFixture } from '../../testing/fixture-replayer.js'
import { ClaudeTranslator } from './translator.js'

type Frame = Record<string, unknown>
type SubagentUsage = Extract<DriverEvent, { kind: 'subagent.usage' }>
type TurnCompleted = Extract<DriverEvent, { kind: 'turn.completed' }>

const fixture = (name: string) => fileURLToPath(new URL(`../../testing/fixtures/${name}`, import.meta.url))

/** Every frame the recorded CLI printed, through one translator. */
function replay(name: string): DriverEvent[] {
  const translator = new ClaudeTranslator()
  return loadFixture(fixture(name)).filter((row) => row.dir === 'out' && row.json).flatMap((row) => translator.translate(row.json as Frame))
}

const usages = (events: DriverEvent[]) => events.filter((event): event is SubagentUsage => event.kind === 'subagent.usage')
const turns = (events: DriverEvent[]) => events.filter((event): event is TurnCompleted => event.kind === 'turn.completed')

/** Sums of the recorded CLI frames, computed independently of the translator. */
function recordedSubagentPrompt(name: string): Map<string, { input: number; cacheRead: number; cacheWrite: number }> {
  const byMessage = new Map<string, { parent: string; input: number; cacheRead: number; cacheWrite: number }>()
  for (const row of loadFixture(fixture(name))) {
    const frame = row.json as Frame | undefined
    if (row.dir !== 'out' || frame?.type !== 'assistant' || typeof frame.parent_tool_use_id !== 'string') continue
    const message = frame.message as Frame
    const usage = message.usage as Record<string, number>
    byMessage.set(String(message.id), { parent: frame.parent_tool_use_id, input: usage.input_tokens, cacheRead: usage.cache_read_input_tokens, cacheWrite: usage.cache_creation_input_tokens })
  }
  const byParent = new Map<string, { input: number; cacheRead: number; cacheWrite: number }>()
  for (const request of byMessage.values()) {
    const sum = byParent.get(request.parent) ?? { input: 0, cacheRead: 0, cacheWrite: 0 }
    byParent.set(request.parent, { input: sum.input + request.input, cacheRead: sum.cacheRead + request.cacheRead, cacheWrite: sum.cacheWrite + request.cacheWrite })
  }
  return byParent
}

describe('Claude sub-agent consumption (contract 5.26)', () => {
  it('counts each streamed request of a background sub-agent once, despite the repeated message frames', () => {
    const events = replay('claude-bg-complete.jsonl')
    const last = usages(events).at(-1)!
    const [expected] = [...recordedSubagentPrompt('claude-bg-complete.jsonl').values()]
    expect(expected).toEqual({ input: 44, cacheRead: 88_370, cacheWrite: 23_336 })
    expect(last.consumed).toEqual({ inputTokens: 44, cacheReadTokens: 88_370, cacheWriteTokens: 23_336, outputTokens: null })
  })

  it('never decreases between progress updates', () => {
    const totals = usages(replay('claude-bg-complete.jsonl')).map((event) => {
      const c = event.consumed
      return c ? (c.inputTokens ?? 0) + (c.cacheReadTokens ?? 0) + (c.cacheWriteTokens ?? 0) : 0
    })
    expect(totals.length).toBeGreaterThan(2)
    for (let i = 1; i < totals.length; i++) expect(totals[i]).toBeGreaterThanOrEqual(totals[i - 1]!)
  })

  it('keeps parallel sub-agents apart', () => {
    const events = replay('claude-parallel-and-user-turn.jsonl')
    const byId = new Map<string, SubagentUsage>()
    for (const event of usages(events)) byId.set(event.subagentId, event)
    expect(byId.size).toBe(2)
    const recorded = [...recordedSubagentPrompt('claude-parallel-and-user-turn.jsonl').values()].map((r) => r.input + r.cacheRead + r.cacheWrite).sort()
    const translated = [...byId.values()].map((event) => (event.consumed!.inputTokens ?? 0) + (event.consumed!.cacheReadTokens ?? 0) + (event.consumed!.cacheWriteTokens ?? 0)).sort()
    expect(translated).toEqual(recorded)
  })

  it('reports the sub-agent\'s own context from the CLI progress total, with the model window once known', () => {
    const events = replay('claude-bg-complete.jsonl')
    const last = usages(events).at(-1)!
    expect(last.usage.totalTokens).toBe(23_482)
    // The first result already reported the model's window: progress after it carries it.
    expect(last.context).toEqual({ usedTokens: 23_482, windowTokens: 200_000, model: 'claude-haiku-4-5-20251001' })
  })

  it('a foreground sub-agent that finishes inside the first turn has no window yet', () => {
    const [progress, done] = usages(replay('claude-fg.jsonl'))
    // Its first progress comes before any of its requests: the model is not known yet.
    expect(progress!.context).toEqual({ usedTokens: 21_472, windowTokens: null, model: null })
    expect(done!.context).toEqual({ usedTokens: 23_091, windowTokens: null, model: 'claude-haiku-4-5-20251001' })
  })
})

describe('Claude all-agents turn totals (contract 5.26)', () => {
  it('reports the session-cumulative modelUsage sum on each turn', () => {
    const done = turns(replay('claude-bg-complete.jsonl'))
    expect(done.map((turn) => turn.usage.allAgents)).toEqual([
      { inputTokens: 18, cacheReadTokens: 53_117, cacheWriteTokens: 10_073, outputTokens: 360 },
      { inputTokens: 54, cacheReadTokens: 128_222, cacheWriteTokens: 33_251, outputTokens: 1_133 },
      { inputTokens: 82, cacheReadTokens: 206_925, cacheWriteTokens: 34_540, outputTokens: 1_501 },
    ])
  })

  it('the total covers the main agent and every streamed sub-agent request', () => {
    const events = replay('claude-bg-complete.jsonl')
    const main = turns(events).reduce((sum, turn) => sum + (turn.usage.cacheWriteTokens ?? 0), 0)
    const sub = usages(events).at(-1)!.consumed!.cacheWriteTokens ?? 0
    expect(main + sub).toBe(turns(events).at(-1)!.usage.allAgents!.cacheWriteTokens)
  })

  it('omits the total when the result has no modelUsage', () => {
    const translator = new ClaudeTranslator()
    const frames: Frame[] = [
      { type: 'system', subtype: 'init', session_id: 's', model: 'claude-sonnet-4-5', tools: [] },
      { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 's', total_cost_usd: 0.01, usage: { input_tokens: 1, output_tokens: 1 } },
    ]
    const done = frames.flatMap((frame) => translator.translate(frame)).find((event): event is TurnCompleted => event.kind === 'turn.completed')!
    expect(done.usage.allAgents).toBeUndefined()
  })
})

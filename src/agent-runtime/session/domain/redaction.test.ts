import { describe, expect, it } from 'vitest'

import type { SessionEvent } from './events.js'
import { fingerprint } from './fingerprint.js'
import { DEFAULT_LIMITS } from './policy.js'
import { redactSessionEvent, redactSessionSnapshot } from './redaction.js'
import { emptySnapshot, foldEvents } from './snapshot.js'
import type { SessionPolicy, Usage } from './types.js'

const at = '2026-10-21T10:00:00.000Z'
const SECRET = 'ghp_' + 'Z9y8X7w6V5'.repeat(4)
const usage: Usage = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 1, cacheWriteTokens: 0, totalTokens: null, costUsd: 0.25, costEstimated: false, model: 'm' }
const policy: SessionPolicy = { subagents: 'enabled', subagentRuntime: { mode: 'native' as const }, onSubagentsSettled: 'provider-native', tools: { mode: 'default' }, permissions: 'bypass', mcp: { servers: [], inheritUserScope: false }, limits: DEFAULT_LIMITS }

describe('redactSessionEvent', () => {
  it('hides the beginning of a secret at the end of a turn that was cut, and nothing at the end of one that was not', () => {
    const ended = (status: 'completed' | 'interrupted' | 'stopped' | 'failed') => redactSessionEvent({ type: 'turn.completed', turnId: 't1', status, text: 'It is sk-proj-abcdef12', usage, at })
    expect(ended('completed')).toMatchObject({ text: 'It is sk-proj-abcdef12' })
    for (const status of ['interrupted', 'stopped', 'failed'] as const) expect(ended(status)).toMatchObject({ text: 'It is [REDACTED]' })
  })

  it.each<[string, SessionEvent]>([
    ['input text', { type: 'input.accepted', inputId: 'i1', delivery: 'queue', text: `use ${SECRET}`, at }],
    ['turn output', { type: 'turn.output', turnId: 't1', channel: 'text', delta: `export TOKEN=${SECRET}`, at }],
    ['tool input and output', { type: 'turn.tool', turnId: 't1', toolUseId: 'u1', name: 'Bash', phase: 'completed', input: { command: `GH_TOKEN=${SECRET} gh pr list`, env: { API_KEY: 'k' } }, output: `TOKEN=${SECRET}`, at }],
    ['turn completion', { type: 'turn.completed', turnId: 't1', status: 'failed', text: `key ${SECRET}`, error: `Authorization: Bearer ${SECRET}`, usage, at }],
    ['what a CLI wrote before it ended', { type: 'turn.completed', turnId: 't1', status: 'failed', text: '', failure: { kind: 'exited', said: `key ${SECRET}` }, usage, at }],
    ['why an input had no turn', { type: 'input.state', inputId: 'i1', state: 'interrupted', reason: 'crashed', failure: { kind: 'not_started', said: `key ${SECRET}` }, at }],
    ['sub-agent start', { type: 'subagent.started', subagentId: 'a1', parentId: null, kind: 'background', description: `check ${SECRET}`, prompt: `password=${SECRET}`, at }],
    ['sub-agent text', { type: 'subagent.output', subagentId: 'a1', channel: 'text', delta: SECRET, at }],
    ['sub-agent tool', { type: 'subagent.output', subagentId: 'a1', channel: 'tool', tool: { toolUseId: 'u2', name: 'Read', phase: 'completed', input: { file_path: '.env' }, output: `SECRET_KEY=${SECRET}` }, at }],
    ['sub-agent result', { type: 'subagent.result', subagentId: 'a1', summary: `found ${SECRET}`, at }],
    ['sub-agent reason', { type: 'subagent.phase', subagentId: 'a1', phase: 'failed', reason: `token=${SECRET}`, at }],
    ['diagnostic', { type: 'provider.diagnostic', level: 'warning', code: 'x', message: `--api-key ${SECRET}`, at }],
    ['close reason', { type: 'session.closed', reason: `secret=${SECRET}`, at }],
  ])('redacts %s without changing the event shape', (_name, event) => {
    const redacted = redactSessionEvent(event)
    expect(JSON.stringify(redacted)).not.toContain(SECRET)
    expect(JSON.stringify(redacted)).toContain('[REDACTED]')
    expect(Object.keys(redacted).sort()).toEqual(Object.keys(event).sort())
    expect(redacted.type).toBe(event.type)
    expect(redacted.at).toBe(event.at)
  })

  it('keeps usage numbers, identifiers and host configuration untouched', () => {
    const completed: SessionEvent = { type: 'turn.completed', turnId: 't1', status: 'completed', text: 'done', usage, at }
    expect(redactSessionEvent(completed)).toEqual(completed)
    const opened: SessionEvent = { type: 'session.opened', driver: 'claude', model: 'm', systemPrompt: 'API_KEY=configured', policy, resumed: false, providerSessionRef: 'ref', at }
    expect(redactSessionEvent(opened)).toBe(opened)
    const usageEvent: SessionEvent = { type: 'subagent.usage', subagentId: 'a1', usage, toolUses: 3, at }
    expect(redactSessionEvent(usageEvent)).toBe(usageEvent)
  })

  it('does not add absent optional fields', () => {
    const tool: SessionEvent = { type: 'turn.tool', turnId: 't1', toolUseId: 'u1', name: 'Bash', phase: 'started', at }
    expect(redactSessionEvent(tool)).toEqual(tool)
    const phase: SessionEvent = { type: 'subagent.phase', subagentId: 'a1', phase: 'running', at }
    expect(redactSessionEvent(phase)).toEqual(phase)
  })
})

describe('redactSessionSnapshot', () => {
  it('redacts free text and keeps input fingerprints and configuration', () => {
    const raw = `deploy with TOKEN=${SECRET}`
    const snapshot = foldEvents(emptySnapshot('s1'), [
      { sessionId: 's1', seq: 1, event: { type: 'session.opened', driver: 'claude', model: 'm', systemPrompt: 'prompt', policy, resumed: false, providerSessionRef: null, at } },
      { sessionId: 's1', seq: 2, event: { type: 'input.accepted', inputId: 'i1', delivery: 'queue', text: raw, at } },
      { sessionId: 's1', seq: 3, event: { type: 'turn.started', turnId: 't1', origin: 'user', inputIds: ['i1'], at } },
      { sessionId: 's1', seq: 4, event: { type: 'turn.output', turnId: 't1', channel: 'text', delta: `echo ${SECRET}`, at } },
      { sessionId: 's1', seq: 5, event: { type: 'subagent.started', subagentId: 'a1', parentId: null, kind: 'background', description: `use ${SECRET}`, at } },
    ])
    const redacted = redactSessionSnapshot(snapshot)
    expect(JSON.stringify(redacted)).not.toContain(SECRET)
    expect(redacted.inputs.i1!.fingerprint).toBe(fingerprint(raw))
    expect(redacted.inputs.i1!.textLength).toBe(raw.length)
    expect(redacted.systemPrompt).toBe('prompt')
    expect(redacted.policy).toEqual(policy)
    expect(redacted.lastSeq).toBe(snapshot.lastSeq)
    expect(redactSessionSnapshot(redacted)).toEqual(redacted)
  })
})

describe('incremental snapshot redaction', () => {
  /** Deterministic PRNG (mulberry32), so a failure reproduces from its seed. */
  function random(seed: number): () => number {
    let state = seed >>> 0
    return () => {
      state = (state + 0x6d2b79f5) >>> 0
      let t = state
      t = Math.imul(t ^ (t >>> 15), t | 1)
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
  }

  const FRAGMENTS = ['plain words ', 'GITHUB_TOKEN=', SECRET, ' Authorization: Bearer ', 'sk-' + 'a1B2c3D4'.repeat(4), ' password: hunter2hunter2 ', '\n', 'export API_KEY=', 'x'.repeat(40)]

  /** A random, foldable batch of events for the current state (secrets split across deltas included). */
  function batch(next: () => number, state: ReturnType<typeof foldEvents>, step: number): SessionEvent[] {
    const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!
    // Fragments are space-separated: a token glued to other letters is not a recognisable secret.
    const text = () => ` ${Array.from({ length: 1 + Math.floor(next() * 4) }, () => pick(FRAGMENTS)).join(' ')} `
    const events: SessionEvent[] = []
    for (let count = 1 + Math.floor(next() * 3); count > 0; count--) {
      const running = Object.values(state.subagents).filter((node) => node.phase === 'running').map((node) => node.subagentId)
      const roll = next()
      const turn = state.openTurn ?? null
      if (roll < 0.2) events.push({ type: 'subagent.started', subagentId: `a${step}-${count}`, parentId: running.length && next() < 0.3 ? pick(running) : null, kind: 'background', description: text(), at })
      else if (roll < 0.35 && running.length) events.push({ type: 'subagent.result', subagentId: pick(running), summary: text(), at })
      else if (roll < 0.5 && running.length) events.push({ type: 'subagent.phase', subagentId: pick(running), phase: pick(['idle', 'failed', 'stopped', 'interrupted'] as const), reason: text(), at })
      else if (roll < 0.6 && running.length) events.push({ type: 'subagent.usage', subagentId: pick(running), usage, at })
      else if (roll < 0.7 && !turn && !events.some((event) => event.type === 'turn.started')) events.push({ type: 'turn.started', turnId: `t${step}`, origin: 'user', inputIds: [], at })
      else if (roll < 0.85 && turn) events.push({ type: 'turn.output', turnId: turn.turnId, channel: 'text', delta: text(), at })
      else if (turn && !events.some((event) => event.type === 'turn.completed')) events.push({ type: 'turn.completed', turnId: turn.turnId, status: 'completed', text: text(), usage, at })
      else events.push({ type: 'provider.diagnostic', level: 'info', code: 'noise', message: text(), at })
      // Later events of the batch must fold on top of the earlier ones.
      state = foldEvents(state, [{ sessionId: 's1', seq: state.lastSeq + 1, event: events.at(-1)! }])
    }
    return events
  }

  it('equals a full redaction on random event streams (pruning and secrets split across deltas included)', () => {
    for (let seed = 1; seed <= 40; seed++) {
      const next = random(seed)
      const small = { ...policy, limits: { ...DEFAULT_LIMITS, subagentHistory: 1 + (seed % 4) } }
      let base = redactSessionSnapshot(foldEvents(emptySnapshot('s1'), [{ sessionId: 's1', seq: 1, event: { type: 'session.opened', driver: 'claude', model: 'm', policy: small, resumed: false, providerSessionRef: null, at } }]))
      for (let step = 0; step < 60; step++) {
        const events = batch(next, base, step)
        const folded = foldEvents(base, events.map((event, index) => ({ sessionId: 's1', seq: base.lastSeq + index + 1, event })))
        const incremental = redactSessionSnapshot(folded, base)
        expect(incremental, `seed ${seed}, step ${step}`).toEqual(redactSessionSnapshot(folded))
        expect(JSON.stringify(incremental)).not.toContain(SECRET)
        base = incremental
      }
    }
  })

  it('reuses the redacted nodes the fold left untouched and redacts the changed ones', () => {
    const base = redactSessionSnapshot(foldEvents(emptySnapshot('s1'), [
      { sessionId: 's1', seq: 1, event: { type: 'session.opened', driver: 'claude', model: 'm', policy, resumed: false, providerSessionRef: null, at } },
      { sessionId: 's1', seq: 2, event: { type: 'subagent.started', subagentId: 'a1', parentId: null, kind: 'background', description: `old ${SECRET}`, at } },
    ]))
    const folded = foldEvents(base, [{ sessionId: 's1', seq: 3, event: { type: 'subagent.started', subagentId: 'a2', parentId: null, kind: 'background', description: `new ${SECRET}`, at } }])
    const redacted = redactSessionSnapshot(folded, base)
    expect(redacted.subagents.a1).toBe(base.subagents.a1)
    expect(redacted.subagents.a2?.description).toBe('new [REDACTED]')
  })
})

import { describe, expect, it } from 'vitest'

import type { SessionEventBody } from './events.js'
import { SUBAGENT_DESCRIPTION_CAP, TOOL_INPUT_CAP, capSessionEvent, capToolInput, truncateText } from './payload-caps.js'

describe('payload caps', () => {
  it('cuts long text to the cap with a marker that states the original size, once', () => {
    const text = 'a'.repeat(10_000)
    const cut = truncateText(text, 4_096)
    expect(cut.length).toBeLessThanOrEqual(4_096)
    expect(cut.endsWith('…[truncated from 10000 chars]')).toBe(true)
    expect(truncateText(cut, 4_096)).toBe(cut)
    expect(truncateText('short', 4_096)).toBe('short')
    // A surrogate pair is never split.
    const emoji = truncateText(`${'b'.repeat(4_050)}${'😀'.repeat(100)}`, 4_096)
    expect(emoji.length).toBeLessThanOrEqual(4_096)
    expect(() => encodeURIComponent(emoji)).not.toThrow()
  })

  it('keeps a small tool input as the same object', () => {
    const input = { command: 'npm test', timeout: 120_000 }
    expect(capToolInput(input)).toBe(input)
  })

  it('fits a large tool input in the cap, keeping keys, numbers and array lengths', () => {
    const input = { file_path: '/repo/src/big.ts', content: 'x'.repeat(69_000), mode: 420, flags: [true, false] }
    const capped = capToolInput(input) as typeof input
    expect(JSON.stringify(capped).length).toBeLessThanOrEqual(TOOL_INPUT_CAP)
    expect(capped).toMatchObject({ file_path: '/repo/src/big.ts', mode: 420, flags: [true, false] })
    expect(capped.content).toMatch(/…\[truncated from 69000 chars\]$/)
    expect(capToolInput(capped)).toBe(capped)
  })

  it('shares the room among many long strings and leaves short ones alone', () => {
    const input = { edits: Array.from({ length: 30 }, (_, index) => ({ old_string: `o${index}`.repeat(600), new_string: 'n'.repeat(2_000) })), path: '/repo/a.ts' }
    const capped = capToolInput(input) as typeof input
    expect(JSON.stringify(capped).length).toBeLessThanOrEqual(TOOL_INPUT_CAP)
    expect(capped.edits).toHaveLength(30)
    expect(capped.path).toBe('/repo/a.ts')
    expect(capped.edits.every((edit) => edit.new_string.includes('…[truncated from 2000 chars]'))).toBe(true)
  })

  it('caps tool inputs and sub-agent descriptions and leaves every other event untouched', () => {
    const big = { content: 'y'.repeat(40_000) }
    const tool = capSessionEvent({ type: 'turn.tool', turnId: 't1', toolUseId: 'u1', name: 'Write', phase: 'started', input: big })
    expect(JSON.stringify(tool.input).length).toBeLessThanOrEqual(TOOL_INPUT_CAP)
    const sub = capSessionEvent({ type: 'subagent.output', subagentId: 'a1', channel: 'tool', tool: { toolUseId: 'u2', name: 'Write', phase: 'started', input: big } })
    expect(JSON.stringify(sub.tool?.input).length).toBeLessThanOrEqual(TOOL_INPUT_CAP)
    const started = capSessionEvent({ type: 'subagent.started', subagentId: 'a1', parentId: null, kind: 'background', description: 'd'.repeat(19_000) })
    expect(started.description.length).toBeLessThanOrEqual(SUBAGENT_DESCRIPTION_CAP)
    expect(started.description).toMatch(/…\[truncated from 19000 chars\]$/)
    const untouched: SessionEventBody = { type: 'turn.output', turnId: 't1', channel: 'text', delta: 'z'.repeat(50_000) }
    expect(capSessionEvent(untouched)).toBe(untouched)
  })
})

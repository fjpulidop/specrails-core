import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

import type { DriverEvent } from '../../ports.js'
import { loadFixture } from '../../testing/fixture-replayer.js'
import { ClaudeTranslator } from './translator.js'

type Frame = Record<string, unknown>

/** What the CLI printed with `--include-partial-messages`: text, a call, text, a call, text. */
const RECORDED = loadFixture(fileURLToPath(new URL('../../testing/fixtures/claude-streamed.jsonl', import.meta.url)))
  .filter((row) => row.dir === 'out' && row.json).map((row) => row.json as Frame)

function translate(frames: Frame[], translator = new ClaudeTranslator()): DriverEvent[] {
  return frames.flatMap((frame) => translator.translate(frame))
}

const of = <K extends DriverEvent['kind']>(events: DriverEvent[], ...kinds: K[]) =>
  events.filter((event): event is Extract<DriverEvent, { kind: K }> => (kinds as string[]).includes(event.kind))

/** What each message says, by the id it goes out with. */
function said(events: DriverEvent[]): Record<string, string> {
  const texts: Record<string, string> = {}
  for (const { messageId, delta } of of(events, 'turn.output')) texts[messageId!] = (texts[messageId!] ?? '') + delta
  return texts
}

// The frames of a turn as Claude Code 2.1.356 prints them.
const stream = (event: Frame, extra: Frame = {}): Frame => ({ type: 'stream_event', event, parent_tool_use_id: null, session_id: 's', ...extra })
const INIT: Frame = { type: 'system', subtype: 'init', session_id: 's', model: 'claude-haiku-5-5' }
const begin = (id: string): Frame => stream({ type: 'message_start', message: { id, type: 'message', role: 'assistant', content: [], usage: { input_tokens: 30, output_tokens: 1 } } })
const open = (index: number, content_block: Frame): Frame => stream({ type: 'content_block_start', index, content_block })
const text = (index: number, value: string): Frame => stream({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: value } })
const input = (index: number, partial_json: string): Frame => stream({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json } })
const close = (index: number): Frame => stream({ type: 'content_block_stop', index })
const END: Frame = stream({ type: 'message_stop' })
const whole = (id: string, block: Frame, extra: Frame = {}): Frame => ({
  type: 'assistant', parent_tool_use_id: null, session_id: 's', message: { id, role: 'assistant', content: [block], usage: { input_tokens: 30, output_tokens: 1 } }, ...extra,
})
const read = (id: string): Frame => ({ type: 'tool_use', id, name: 'Read', input: { file_path: 'guide.md' } })
const result = (extra: Frame = {}): Frame => ({ type: 'result', subtype: 'success', is_error: false, session_id: 's', result: '', usage: {}, ...extra })

describe('a turn that is streamed', () => {
  const streamed = translate(RECORDED)

  it('gives its text in pieces and everything else as without them: usage, cost, context, calls, receipts', () => {
    const withoutPieces = translate(RECORDED.filter((frame) => frame.type !== 'stream_event'))
    expect(of(withoutPieces, 'turn.output')).toHaveLength(3)
    expect(of(streamed, 'turn.output').filter(({ delta }) => delta)).toHaveLength(49)
    expect(said(streamed)).toEqual(said(withoutPieces))
    const rest = (events: DriverEvent[]) => events.filter(({ kind }) => !['turn.output', 'turn.tool-input', 'activity'].includes(kind))
    expect(rest(streamed)).toEqual(rest(withoutPieces))

    const [turn] = of(streamed, 'turn.completed')
    expect(turn).toMatchObject({
      status: 'completed',
      usage: { costUsd: 0.0012066400000000001, inputTokens: 6, outputTokens: 477, cacheReadTokens: 12_774, cacheWriteTokens: 4_199, model: 'claude-haiku-5-5' },
      context: { usedTokens: 2 + 247 + 5_653, windowTokens: 1_000_000 },
    })
    expect(Object.values(said(streamed)).at(-1)).toBe(turn!.text)
  })

  it('says once that a call is being written, after the text before it and before the call', () => {
    const steps = streamed.flatMap((event) => {
      if (event.kind === 'turn.tool-input') return [`writes ${event.name} ${event.toolUseId.slice(-4)}`]
      if (event.kind === 'turn.tool') return [`${event.phase} ${event.name} ${event.toolUseId.slice(-4)}`]
      return event.kind === 'turn.output' && event.ended ? ['said'] : []
    })
    const [first, second] = of(streamed, 'turn.tool-input').map(({ toolUseId }) => toolUseId.slice(-4))
    expect(steps).toEqual([
      'said', `writes Read ${first}`, `started Read ${first}`, `completed Read ${first}`,
      'said', `writes Read ${second}`, `started Read ${second}`, `completed Read ${second}`,
      'said',
    ])
  })
})

describe('what is taken from a streamed message', () => {
  it('counts what has nothing to show as activity: the input of a call, a note that is being written, the ends', () => {
    const translator = new ClaudeTranslator()
    translate([INIT], translator)
    const quiet = [
      begin('a'), open(0, { type: 'thinking', thinking: '' }), stream({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Let me see' } }), close(0),
      open(1, { type: 'text', text: '' }), input(2, '{"file_'), stream({ type: 'message_delta', delta: { stop_reason: 'tool_use' } }), END, stream({ type: 'ping' }),
    ]
    for (const frame of quiet) expect(translator.translate(frame)).toEqual([{ kind: 'activity' }])
  })

  it('gives a note whole, with its place in the message', () => {
    const events = translate([INIT, begin('a'), whole('a', { type: 'thinking', thinking: 'First the guide.' }), whole('a', { type: 'thinking', thinking: 'Then the prices.' }), whole('a', { type: 'text', text: 'I read both.' })])
    expect(of(events, 'turn.output')).toEqual([
      { kind: 'turn.output', channel: 'thinking', delta: 'First the guide.', messageId: 'a:0', ended: true },
      { kind: 'turn.output', channel: 'thinking', delta: 'Then the prices.', messageId: 'a:1', ended: true },
      { kind: 'turn.output', channel: 'text', delta: 'I read both.', messageId: 'a', ended: true },
    ])
  })

  it('takes no text of nothing but blanks, which the CLI does not repeat whole', () => {
    const events = translate([
      INIT, begin('a'), whole('a', { type: 'thinking', thinking: 'First the guide.' }), open(1, { type: 'text', text: '' }), text(1, '\n'), text(1, '\n'), close(1),
      open(2, { ...read('toolu_a'), input: {} }), whole('a', read('toolu_a')), close(2), END,
    ])
    expect(of(events, 'turn.output', 'turn.tool-input', 'turn.tool').map((event) => (event.kind === 'turn.output' ? event.delta : event.kind)))
      .toEqual(['First the guide.', 'turn.tool-input', 'turn.tool'])
  })

  it('tells messages apart when the provider gives them no id', () => {
    const unnamed = (frame: Frame, uuid: string): Frame => JSON.parse(JSON.stringify({ ...frame, uuid }).replaceAll('"id":"b",', '')) as Frame
    const events = translate([
      INIT, begin('a'), text(0, 'It opens at nine.'), whole('a', { type: 'text', text: 'It opens at nine.' }), END,
      unnamed(begin('b'), 'frame-1'), text(0, 'It closes '), text(0, 'at six.'), unnamed(whole('b', { type: 'text', text: 'It closes at six.' }), 'frame-2'), END,
    ])
    expect(said(events)).toEqual({ a: 'It opens at nine.', 'frame-1': 'It closes at six.' })
  })

  it('takes nothing of a sub-agent, nor of a message outside a turn', () => {
    const translator = new ClaudeTranslator()
    const ofChild = { parent_tool_use_id: 'toolu_agent' }
    expect(translate([begin('a'), text(0, 'Hello')], translator)).toEqual([{ kind: 'activity' }, { kind: 'activity' }])
    translate([INIT], translator)
    const child = [{ ...begin('b'), ...ofChild }, { ...text(0, 'Hello'), ...ofChild }, { ...open(1, read('toolu_b')), ...ofChild }]
    expect(translate(child, translator)).toEqual(child.map(() => ({ kind: 'activity' })))
  })
})

describe('an answer that is cut', () => {
  const cut = (id: string, from: number): Frame => ({ ...END, api_message_id: id, abandoned_blocks: { api_message_id: id, from_block_index: from } })
  const RETRY: Frame = { type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 10, retry_delay_ms: 600, error_status: null, error: 'unknown', session_id: 's' }

  it('is said once when the CLI asks again', () => {
    const events = translate([
      INIT, begin('a'), open(0, { type: 'text', text: '' }), text(0, 'The guide says '), text(0, 'that the '), close(0), cut('a', 0), RETRY,
      begin('b'), open(0, { type: 'text', text: '' }), text(0, 'The guide '), text(0, 'says that the shop '), text(0, 'opens at nine.'), whole('b', { type: 'text', text: 'The guide says that the shop opens at nine.' }), close(0), END,
      result({ result: 'The guide says that the shop opens at nine.' }),
    ])
    expect(said(events)).toEqual({ a: 'The guide says that the shop opens at nine.' })
  })

  it('may leave a call that never comes: the new answer writes another one', () => {
    const events = translate([
      INIT, begin('a'), open(0, { type: 'text', text: '' }), text(0, 'I read it.'), whole('a', { type: 'text', text: 'I read it.' }), close(0), open(1, { ...read('toolu_a'), input: {} }), input(1, '{"file_'), cut('a', 1),
      { type: 'user', isSynthetic: true, parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'text', text: 'Your response above was cut off mid-stream.' }] } },
      begin('b'), open(0, { ...read('toolu_b'), input: {} }), whole('b', read('toolu_b')), close(0), END,
    ])
    expect(of(events, 'turn.tool-input', 'turn.tool').map((event) => [event.kind, event.toolUseId])).toEqual([['turn.tool-input', 'toolu_a'], ['turn.tool-input', 'toolu_b'], ['turn.tool', 'toolu_b']])
    expect(said(events)).toEqual({ a: 'I read it.' })
  })

  it('is said once when the CLI gives up, and what failed is not said by the agent', () => {
    const events = translate([
      INIT, begin('a'), open(0, { type: 'text', text: '' }), text(0, 'The guide says '), close(0), cut('a', 0), RETRY,
      whole('msg_cut_a', { type: 'text', text: 'The guide says ' }, { aborted: true }),
      whole('0ed2da44', { type: 'text', text: 'API Error: 529 Overloaded.' }, { error: 'overloaded', is_api_error_message: true }),
      result({ is_error: true, result: 'API Error: 529 Overloaded.' }),
    ])
    expect(said(events)).toEqual({ a: 'The guide says ' })
    expect(of(events, 'turn.output').map(({ ended }) => ended).filter(Boolean)).toEqual(['cut'])
    expect(of(events, 'turn.completed')[0]).toMatchObject({ status: 'failed', error: 'API Error: 529 Overloaded.', failure: { kind: 'provider_unavailable', network: false } })
  })

  it('keeps what it said when the person stops it', () => {
    const translator = new ClaudeTranslator()
    const events = translate([INIT, begin('a'), open(0, { type: 'text', text: '' }), text(0, 'One '), text(0, 'two ')], translator)
    translator.noteInterrupt()
    events.push(...translate([
      { type: 'control_response', response: { subtype: 'success' } }, whole('a', { type: 'text', text: 'One two ' }, { aborted: true }), close(0), cut('a', 1),
      result({ subtype: 'error_during_execution', is_error: true }),
    ], translator))
    expect(said(events)).toEqual({ a: 'One two ' })
    expect(of(events, 'turn.output').map(({ ended }) => ended).filter(Boolean)).toEqual(['cut'])
    expect(of(events, 'turn.completed')[0]).toMatchObject({ status: 'stopped' })
  })

  it('says of a sub-agent too that its text was left in the middle', () => {
    const events = translate([
      INIT, whole('a', { type: 'tool_use', id: 'toolu_a', name: 'Agent', input: { prompt: 'Read it.' } }),
      { type: 'system', subtype: 'task_started', task_id: 't1', tool_use_id: 'toolu_a', description: 'Reads', task_type: 'local_agent', session_id: 's' },
      whole('b', { type: 'text', text: 'It opens at nine.' }, { parent_tool_use_id: 'toolu_a' }),
      whole('c', { type: 'text', text: 'It clo' }, { parent_tool_use_id: 'toolu_a', aborted: true }),
    ])
    expect(of(events, 'subagent.output').map(({ delta, ended }) => [delta, ended])).toEqual([['It opens at nine.', true], ['It clo', 'cut']])
  })

  it('stays, apart from the message that takes its place', () => {
    const events = translate([
      INIT, begin('a'), open(0, { type: 'text', text: '' }), text(0, 'The guide says '), close(0), cut('a', 0),
      whole('b', { type: 'text', text: 'The shop opens at nine.' }, { supersedes: ['a'] }),
    ])
    expect(said(events)).toEqual({ a: 'The guide says ', b: 'The shop opens at nine.' })
  })
})

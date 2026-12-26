import { describe, expect, it } from 'vitest'

import { redactCutText, redactSecrets } from '../../../shared/secret-redaction.js'
import type { SessionEventBody } from '../domain/events.js'
import { OutputBuffer, type OutputDelta } from './output-buffer.js'

const text = (delta: string, messageId?: string): OutputDelta => ({ type: 'turn.output', turnId: 't1', channel: 'text', delta, ...(messageId ? { messageId } : {}) })
const note = (delta: string, messageId?: string): OutputDelta => ({ ...text(delta, messageId), channel: 'thinking' } as OutputDelta)
const child = (delta: string): OutputDelta => ({ type: 'subagent.output', subagentId: 'a1', channel: 'text', delta })
const deltas = (bodies: SessionEventBody[]) => bodies.map((body) => (body as { delta: string }).delta)

/** Put together here: written whole, the secret scan of the repository takes it for a real key. */
const edge = (which: 'BEGIN' | 'END'): string => ['-----' + which, 'PRIVATE KEY-----'].join(' ')

describe('what is joined', () => {
  it('joins the deltas of a message and never those of two, in the order they began', () => {
    const buffer = new OutputBuffer()
    for (const delta of [text('It opens ', 'a'), text('at nine. ', 'a'), note('Now the prices. ', 'b:0'), text('It costs ', 'b'), text('20. ', 'b')]) buffer.add(delta)
    expect(buffer.flush()).toEqual([text('It opens at nine. ', 'a'), note('Now the prices. ', 'b:0'), text('It costs 20. ', 'b')])
    expect(buffer.flush()).toEqual([])
  })

  it('keeps two notes apart that come one after the other', () => {
    const buffer = new OutputBuffer()
    buffer.add(note('First the guide.', 'a:0'), true)
    buffer.add(note('Then the prices.', 'a:1'), true)
    expect(deltas(buffer.flush())).toEqual(['First the guide.', 'Then the prices.'])
  })

  it('keeps two texts of a sub-agent apart, however close they come', () => {
    const buffer = new OutputBuffer()
    expect(buffer.add(child('Reading the guide.'), true)).toEqual([])
    expect(buffer.add(child('Now the prices.'), true)).toEqual([child('Reading the guide.')])
    expect(buffer.flush()).toEqual([child('Now the prices.')])
  })

  it('joins what a driver sends without telling its messages apart', () => {
    const buffer = new OutputBuffer()
    buffer.add(text('It opens '))
    buffer.add(child('Reading. '), true)
    buffer.add(text('at nine. '))
    expect(buffer.flush()).toEqual([text('It opens at nine. '), child('Reading. ')])
  })

  it('gives everything once it reaches the size limit', () => {
    const buffer = new OutputBuffer({ flushChars: 10, turnCap: 1_000, subagentCap: 1_000 })
    expect(buffer.add(child('Reading. '), true)).toEqual([])
    expect(buffer.add(text('It opens '))).toEqual([])
    expect(buffer.add(text('at nine. '))).toEqual([child('Reading. '), text('It opens at nine. ')])
    expect(buffer.hasPending()).toBe(false)
  })
})

describe('texts that are given whole', () => {
  it('gives each one once, when it is complete', () => {
    const buffer = new OutputBuffer({ flushChars: 10, turnCap: 1_000, subagentCap: 1_000 }, true)
    expect(buffer.add(text('It opens ', 'a'))).toEqual([])
    expect(buffer.add(text('at nine. ', 'a'))).toEqual([])
    expect(buffer.flush()).toEqual([])
    expect(buffer.hasPending()).toBe(false)
    expect(buffer.add(text('Every day.', 'a'), true)).toEqual([text('It opens at nine. Every day.', 'a')])
    buffer.add(text('It costs ', 'b'))
    expect(buffer.drainTurn('t1')).toEqual([text('It costs ', 'b')])
  })

  it('gives those of a sub-agent so in any session', () => {
    const buffer = new OutputBuffer()
    buffer.add(child('Reading '))
    expect(buffer.flush()).toEqual([])
    buffer.add(child('the guide.'), true)
    expect(buffer.flush()).toEqual([child('Reading the guide.')])
  })
})

describe('what waits', () => {
  it('holds the word that is being written until it is whole', () => {
    const buffer = new OutputBuffer()
    buffer.add(text('It opens at ni', 'a'))
    expect(deltas(buffer.flush())).toEqual(['It opens at '])
    // Asking again gives nothing: no timer has to run for it.
    expect(buffer.hasPending()).toBe(false)
    expect(buffer.flush()).toEqual([])
    buffer.add(text('ne. And', 'a'))
    expect(buffer.hasPending()).toBe(true)
    expect(deltas(buffer.flush())).toEqual(['nine. '])
  })

  it('gives it when its text is complete, with or without more of it', () => {
    const buffer = new OutputBuffer()
    buffer.add(text('It opens at nine.', 'a'))
    buffer.flush()
    buffer.add(text('', 'a'), true)
    expect(buffer.hasPending()).toBe(true)
    expect(buffer.flush()).toEqual([text('nine.', 'a')])

    buffer.add(text('And closes', 'b'))
    buffer.add(text(' at six.', 'b'), true)
    expect(deltas(buffer.flush())).toEqual(['And closes at six.'])
    // The end of a text that is out says nothing.
    expect(buffer.add(text('', 'b'), true)).toEqual([])
    expect(buffer.hasPending()).toBe(false)
  })

  it('gives it when another message begins, in front of it', () => {
    const buffer = new OutputBuffer()
    buffer.add(text('It opens at ni', 'a'))
    buffer.flush()
    buffer.add(text('It closes at six. ', 'b'))
    expect(buffer.flush()).toEqual([text('ni', 'a'), text('It closes at six. ', 'b')])
  })

  it('waits again for a text of which more came after it was complete', () => {
    const buffer = new OutputBuffer()
    buffer.add(text('One.', 'a'), true)
    expect(buffer.add(text('Two', 'a'))).toEqual([text('One.', 'a')])
    expect(buffer.flush()).toEqual([])
    buffer.add(text('.', 'a'), true)
    expect(deltas(buffer.flush())).toEqual(['Two.'])
  })

  it('gives it with the end of its turn or of its sub-agent, and nothing of the others', () => {
    const buffer = new OutputBuffer()
    buffer.add(text('nine', 'a'))
    buffer.add(note('hm', 'b'))
    buffer.add(child('done'))
    expect(buffer.drainTurn('t1')).toEqual([text('nine', 'a'), note('hm', 'b')])
    expect(buffer.drainTurn('t1')).toEqual([])
    expect(buffer.drainSubagent('a1')).toEqual([child('done')])
    expect(buffer.hasPending()).toBe(false)
  })

  it('holds a text that never has a space without asking again for each piece of it', () => {
    const buffer = new OutputBuffer({ flushChars: 100, turnCap: 100_000, subagentCap: 0 })
    for (let index = 0; index < 1_000; index++) expect(buffer.add(text('x1y2z3', 'a'))).toEqual([])
    buffer.add(text('', 'a'), true)
    expect(deltas(buffer.flush())).toEqual(['x1y2z3'.repeat(1_000)])
  })
})

describe('a silence', () => {
  it('gives the word that waits, and later only what comes after it', () => {
    const buffer = new OutputBuffer()
    buffer.add(text('It opens at http://localhost', 'a'))
    expect(deltas(buffer.flush())).toEqual(['It opens at '])
    expect(buffer.release()).toEqual([text('http://localhost', 'a')])
    expect(buffer.release()).toEqual([])
    expect(buffer.hasPending()).toBe(false)
    buffer.add(text(':3000', 'a'))
    expect(buffer.flush()).toEqual([])
    expect(buffer.release()).toEqual([text(':3000', 'a')])
    buffer.add(text('/ and on your phone.', 'a'), true)
    expect(buffer.flush()).toEqual([text('/ and on your phone.', 'a')])
  })

  it.each<[string, (buffer: OutputBuffer) => SessionEventBody[]]>([
    ['is complete', (buffer) => [...buffer.add(text('', 'a'), true), ...buffer.flush()]],
    ['is followed by another', (buffer) => { buffer.add(text('Again', 'b')); return buffer.flush() }],
    ['ends with its turn', (buffer) => buffer.drainTurn('t1')],
  ])('gives a word once when its text %s', (_name, end) => {
    const buffer = new OutputBuffer()
    buffer.add(text('Done.', 'a'))
    expect(buffer.release()).toEqual([text('Done.', 'a')])
    expect(end(buffer)).toEqual([])
  })

  it('gives nothing of a text that goes out whole', () => {
    const whole = new OutputBuffer(undefined, true)
    whole.add(text('Done.', 'a'))
    whole.add(child('Done.'))
    expect(whole.release()).toEqual([])
    const written = new OutputBuffer()
    written.add(child('Done.'))
    expect(written.release()).toEqual([])
  })

  it.each([
    ['a value that follows its name', ['The password:', ' hunter2', ' is old'], ['The ', 'password:', ' [REDACTED] is ', 'old']],
    ['a value that is written little by little', ['password: hun', 'ter2', ' ok'], ['password: [REDACTED] ', 'ok']],
    ['a value in quotes', ['password: "a b', ' c', '" ok'], ['password: "[REDACTED]" ', 'ok']],
    ['a name in two pieces', ['pass', 'word=hunter2', ' ok'], ['pass', 'word=[REDACTED] ', 'ok']],
    ['a key', ['It is sk-proj-abc', 'defghij1234567890KLMNOP', ' ok'], ['It is ', '[REDACTED] ', 'ok']],
    ['a key that begins like a word', ['It is s', 'k-proj-abcdefghij1234567890 ok'], ['It is ', 's', '[REDACTED] ', 'ok']],
    ['the password of a URL', ['postgres://admin', ':S3cret', '@db/shop', ' ok'], ['postgres://admin', ':[REDACTED]@db/shop ', 'ok']],
    ['a password that begins like a port', ['postgres://admin', ':12345', '6789@db/shop', ' ok'], ['postgres://admin', ':[REDACTED]@db/shop ', 'ok']],
    ['a private key', ['-----BEGIN', ' PRIVATE KEY-----\n', 'MIIabc\n', '-----END PRIVATE KEY-----\n', 'ok'], ['-----BEGIN', '[REDACTED]\n', 'ok']],
  ])('never shows a part of %s', (_name, pieces, expected) => {
    const buffer = new OutputBuffer()
    const bodies = pieces.flatMap((piece) => [...buffer.add(text(piece, 'a')), ...buffer.flush(), ...buffer.release()])
    expect(deltas([...bodies, ...buffer.drainTurn('t1')]).map(redactSecrets)).toEqual(expected)
  })
})

describe('secrets', () => {
  /** The events as the journal keeps them, with a flush after every piece. */
  function written(pieces: string[]): string[] {
    const buffer = new OutputBuffer()
    const bodies = pieces.flatMap((piece) => [...buffer.add(text(piece, 'a')), ...buffer.flush()])
    return deltas([...bodies, ...buffer.drainTurn('t1')]).map(redactSecrets)
  }

  it.each([
    ['a key in three pieces', ['It is sk-proj-abc', 'defghij1234567890', 'KLMNOP and it works.'], ['It is ', '[REDACTED] and it ', 'works.']],
    ['a password after its colon', ['password:', ' hunter2', ' for the demo'], ['password: [REDACTED] for the ', 'demo']],
    ['a header by parts', ['Authorization: ', 'Bearer ', 'abc', 'def\nHost: x '], ['Authorization: Bearer [REDACTED]\nHost: x ']],
    ['a private key by lines', [`Here:\n${edge('BEGIN')}\n`, 'MIIabc\n', 'def==\n', `${edge('END')}\n`, 'Keep it. '], ['Here:\n', '[REDACTED]\n', 'Keep it. ']],
    ['a key that is cut for good', ['The key is sk-proj-abcdef', 'ghij12'], ['The key is ', '[REDACTED]']],
  ])('%s never goes out in parts', (_name, pieces, expected) => {
    expect(written(pieces)).toEqual(expected)
    expect(expected.join('')).toBe(redactCutText(pieces.join('')))
  })

  it.each<[string, (buffer: OutputBuffer) => SessionEventBody[]]>([
    ['its driver says so', (buffer) => { buffer.add(text('', 'a'), 'cut'); return buffer.flush() }],
    ['another message begins', (buffer) => { buffer.add(text('Again', 'b')); return buffer.flush() }],
    ['its turn ends', (buffer) => buffer.drainTurn('t1')],
    ['the rest of it does not fit', (buffer) => { buffer.add(text('3'.repeat(100), 'a')); buffer.add(text('', 'a'), true); return buffer.flush() }],
  ])('hides the beginning of one at the end of a text that was cut: %s', (_name, end) => {
    const buffer = new OutputBuffer({ flushChars: 1_000, turnCap: 100, subagentCap: 0 })
    buffer.add(text('It is sk-proj-abcdef12', 'a'))
    expect(end(buffer)).toEqual([text('It is [REDACTED]', 'a')])
  })

  it('hides nothing at the end of a text that is complete', () => {
    const buffer = new OutputBuffer()
    buffer.add(text('git checkout sk-login-2024', 'a'), true)
    expect(deltas(buffer.flush()).map(redactSecrets)).toEqual(['git checkout sk-login-2024'])
  })
})

describe('the cap', () => {
  it('stores no text after the first that did not fit, and says how much', () => {
    const buffer = new OutputBuffer({ flushChars: 1_000, turnCap: 12, subagentCap: 3 })
    for (const delta of ['It opens ', 'at nine', ' .', ' ']) buffer.add(text(delta, 'a'))
    buffer.add(child('done'))
    expect(buffer.drainTurn('t1')).toEqual([text('It opens ', 'a'), { type: 'output.truncated', scope: { turnId: 't1' }, droppedEvents: 3, droppedBytes: 10 }])
    expect(buffer.drainSubagent('a1')).toEqual([{ type: 'output.truncated', scope: { subagentId: 'a1' }, droppedEvents: 1, droppedBytes: 4 }])
    // Its budget starts again with the next run.
    buffer.add(child('ok'))
    expect(buffer.drainSubagent('a1')).toEqual([child('ok')])
  })
})

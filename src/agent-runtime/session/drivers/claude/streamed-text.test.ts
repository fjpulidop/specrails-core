import { describe, expect, it } from 'vitest'

import type { DriverEvent } from '../../ports.js'
import { StreamedText } from './streamed-text.js'

/** The texts a person sees, one per message id, in the order they began. */
function seen(events: DriverEvent[]): Array<[id: string, text: string]> {
  const texts = new Map<string, string>()
  for (const event of events) {
    if (event.kind !== 'turn.output' || !event.delta) continue
    texts.set(event.messageId!, (texts.get(event.messageId!) ?? '') + event.delta)
  }
  return [...texts]
}

/** A message as it is streamed, up to where the connection dies. */
function stream(text: StreamedText, id: string, ...pieces: string[]): DriverEvent[] {
  text.begin(id)
  return pieces.flatMap((piece) => text.grow(piece))
}

const out = (messageId: string, delta: string, ended?: true | 'cut') => ({ kind: 'turn.output', channel: 'text', delta, messageId, ...(ended ? { ended } : {}) })

describe('the text of a streamed message', () => {
  it('goes out piece by piece, and only its end is said when it arrives whole', () => {
    const text = new StreamedText()
    expect(stream(text, 'a', 'It opens ', 'at nine.')).toEqual([out('a', 'It opens '), out('a', 'at nine.')])
    expect(text.whole('a', 'It opens at nine.')).toEqual([out('a', '', true)])
  })

  it('gives what was not streamed of a text that arrives whole', () => {
    const text = new StreamedText()
    stream(text, 'a', 'It opens ')
    expect(text.whole('a', 'It opens at nine.')).toEqual([out('a', 'at nine.', true)])
  })

  it('is the same with another space around it', () => {
    const text = new StreamedText()
    stream(text, 'a', '\nIt opens at nine.\n')
    expect(text.whole('a', 'It opens at nine.')).toEqual([out('a', '', true)])
  })

  it('keeps the texts of a message under its id, whether they were streamed or not', () => {
    const text = new StreamedText()
    const events = [...stream(text, 'a', 'One.'), ...text.whole('a', 'One.'), ...text.grow(' Tw'), ...text.grow('o.'), ...text.whole('a', ' Two.'), ...text.whole('a', ' Three.')]
    expect(seen(events)).toEqual([['a', 'One. Two. Three.']])
  })

  it('waits when the whole text says less than what was streamed', () => {
    const text = new StreamedText()
    const events = [...stream(text, 'a', 'One. Two.'), ...text.whole('a', 'One.')]
    expect(events).toEqual([out('a', 'One. Two.')])
    expect(text.whole('a', ' Two.')).toEqual([out('a', '', true)])
  })

  it('begins with its first word: blanks go out in front of it, and not at all when something else comes', () => {
    const text = new StreamedText()
    expect(stream(text, 'a', '\n', ' \n', 'It opens', ' ', 'at nine.')).toEqual([out('a', '\n \nIt opens'), out('a', ' '), out('a', 'at nine.')])
    text.whole('a', 'It opens at nine.')
    // A call.
    expect([...text.grow('\n\n'), ...text.settle(), ...text.grow('It closes.')]).toEqual([out('a', 'It closes.')])
    text.whole('a', 'It closes.')
    // Another message, and another turn.
    expect([...text.grow('\n\n'), ...stream(text, 'b', 'It costs 20.')]).toEqual([out('b', 'It costs 20.')])
    text.whole('b', 'It costs 20.')
    text.grow('\n\n')
    text.reset()
    expect(stream(text, 'c', 'Done.')).toEqual([out('c', 'Done.')])
  })

  it('goes whole when nothing was streamed', () => {
    const text = new StreamedText()
    expect(text.whole('a', 'It opens at nine.')).toEqual([out('a', 'It opens at nine.', true)])
    expect(text.whole('b', 'And closes at six.')).toEqual([out('b', 'And closes at six.', true)])
  })

  it('is another message under an id that was already used, as some gateways do', () => {
    const text = new StreamedText()
    const events = [...stream(text, 'a', 'Done. Now the tests.'), ...text.whole('a', 'Done. Now the tests.'), ...stream(text, 'a', 'Done.'), ...text.whole('a', 'Done.')]
    expect(seen(events)).toEqual([['a', 'Done. Now the tests.'], ['a#2', 'Done.']])
  })

  it('starts each turn afresh', () => {
    const text = new StreamedText()
    stream(text, 'a', 'It opens ')
    text.reset()
    expect(stream(text, 'a', 'It opens at ten.')).toEqual([out('a', 'It opens at ten.')])
  })
})

describe('a text that was cut', () => {
  it('goes on where it was when the answer starts over with the same words', () => {
    const text = new StreamedText()
    const events = [...stream(text, 'a', 'It opens ', 'at '), ...stream(text, 'b', 'It ', 'opens a', 't nine', '.')]
    expect(events).toEqual([out('a', 'It opens '), out('a', 'at '), out('a', 'nine'), out('a', '.')])
    expect(text.whole('b', 'It opens at nine.')).toEqual([out('a', '', true)])
  })

  it('goes on when the CLI falls back to an answer that is not streamed', () => {
    const text = new StreamedText()
    stream(text, 'a', 'It opens ')
    expect(text.whole('b', 'It opens at nine.')).toEqual([out('a', 'at nine.', true)])
  })

  it('stays as it is when the new answer says something else, which goes whole under its own id', () => {
    const text = new StreamedText()
    const events = [...stream(text, 'a', 'It opens '), ...stream(text, 'b', 'It ', 'closes ', 'at six.'), ...text.whole('b', 'It closes at six.')]
    expect(events).toEqual([out('a', 'It opens '), out('b', 'It closes '), out('b', 'at six.'), out('b', '', true)])
    stream(text, 'c', 'I read ')
    expect(text.whole('d', 'The guide says so.')).toEqual([out('d', 'The guide says so.', true)])
  })

  it('is said once however many times the answer is cut', () => {
    const text = new StreamedText()
    const events = [
      ...stream(text, 'a', 'It opens at '),
      ...stream(text, 'b', 'It op'),
      ...stream(text, 'c', 'It opens at nine and '),
      ...stream(text, 'd', 'It opens at nine'),
      ...text.whole('e', 'It opens at nine and closes at six.'),
    ]
    expect(seen(events)).toEqual([['a', 'It opens at nine and closes at six.']])
  })

  it('ends there when the CLI gives up and closes it under an id of its own', () => {
    const text = new StreamedText()
    stream(text, 'a', 'It opens ')
    expect(text.whole('cut_a', 'It opens ', 'cut')).toEqual([out('a', '', 'cut')])
    expect(text.whole('error', 'API Error: 529 Overloaded.')).toEqual([out('error', 'API Error: 529 Overloaded.', true)])
  })

  it('ends there when the new answer says less', () => {
    const text = new StreamedText()
    stream(text, 'a', 'It opens at nine')
    expect([...stream(text, 'b', 'It opens'), ...text.whole('b', 'It opens')]).toEqual([out('a', '', 'cut')])
    expect(stream(text, 'c', 'It opens at ten.')).toEqual([out('c', 'It opens at ten.')])
  })

  it('ends there when the new answer goes on with a note or a call', () => {
    const streamed = new StreamedText()
    stream(streamed, 'a', 'It opens ')
    streamed.begin('b')
    expect(streamed.settle()).toEqual([out('a', '', 'cut')])
    expect(streamed.settle()).toEqual([])
    expect(streamed.grow('It opens at nine.')).toEqual([out('b', 'It opens at nine.')])

    const whole = new StreamedText()
    stream(whole, 'a', 'It opens ')
    expect(whole.settle('b')).toEqual([out('a', '', 'cut')])
    expect(whole.whole('b', 'It opens at nine.')).toEqual([out('b', 'It opens at nine.', true)])
  })

  it('is not over because of the blanks before what comes next', () => {
    const text = new StreamedText()
    const events = [...stream(text, 'a', 'It opens '), ...stream(text, 'b', '\n', '\n'), ...stream(text, 'c', '\n'), ...text.settle()]
    expect(events).toEqual([out('a', 'It opens '), out('a', '', 'cut')])

    const again = new StreamedText()
    expect([...stream(again, 'a', '\nIt opens '), ...stream(again, 'b', '\n', 'It opens at'), ...stream(again, 'c', '\n', '\n', 'It closes at six.')])
      .toEqual([out('a', '\nIt opens '), out('a', 'at'), out('c', '\n\nIt closes at six.')])
  })

  it('is not over because its own message goes on with a call', () => {
    const text = new StreamedText()
    stream(text, 'a', 'It opens ')
    expect(text.settle('a')).toEqual([])
    expect(text.whole('a', 'It opens at nine.')).toEqual([out('a', 'at nine.', true)])
  })
})

describe('a text that a display hook changes', () => {
  it('goes whole under an id of its own, and nothing is streamed from then on', () => {
    const text = new StreamedText()
    stream(text, 'a', 'It opens at nine.')
    expect(text.whole('a', 'IT OPENS AT NINE.')).toEqual([
      expect.objectContaining({ kind: 'diagnostic', level: 'info', code: 'provider.text-changed' }),
      out('a#2', 'IT OPENS AT NINE.', true),
    ])
    text.reset()
    expect(stream(text, 'b', 'It closes ', 'at six.')).toEqual([])
    expect(text.whole('b', 'IT CLOSES AT SIX.')).toEqual([out('b', 'IT CLOSES AT SIX.', true)])
  })
})

describe('any turn', () => {
  function random(seed: number): (below: number) => number {
    let state = seed
    return (below) => {
      state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x6d2b79f5 | 0
      return ((state ^ (state >>> 12)) >>> 0) % below
    }
  }

  it('shows each text once: whole, or as far as it came when the answer went another way', () => {
    const TEXTS = ['It opens at nine.', 'It opens at ten.', 'It opens', 'I', 'I read the guide.', 'Done.', 'Done. Now the tests.', '\n', 'It opens at nine. It closes at six.']
    for (let seed = 1; seed <= 2_000; seed++) {
      const next = random(seed)
      const text = new StreamedText()
      const events: DriverEvent[] = []
      /** What a person has to see; `isCut`: the last one was not finished. */
      const expected: string[] = []
      let isCut = false
      const answered = (said: string, isWhole: boolean) => {
        // Blanks are no text: the CLI does not repeat them whole.
        if (!said.trim()) return
        const last = expected.at(-1)
        if (isCut && last !== undefined && (said.startsWith(last) || last.startsWith(said))) expected[expected.length - 1] = said.length > last.length ? said : last
        else expected.push(said)
        isCut = !isWhole
      }
      for (let answers = 1 + next(4); answers > 0; answers--) {
        // The answers to one request: all of them cut but the last.
        const whole = TEXTS[next(TEXTS.length)]!
        for (let tries = next(4); tries >= 0; tries--) {
          const answer = next(3) === 0 ? TEXTS[next(TEXTS.length)]! : whole
          const id = `msg_${next(3)}`
          const wholeId = `whole_${id}_${answers}`
          const isStreamed = tries > 0 || next(4) > 0
          const length = tries > 0 ? next(answer.length + 1) : answer.length
          if (isStreamed) text.begin(id)
          // A note or a call in front of the text.
          if (next(4) === 0) {
            events.push(...text.settle(isStreamed ? undefined : wholeId))
            isCut = false
          }
          if (isStreamed) {
            for (let at = 0; at < length;) {
              const size = Math.min(1 + next(6), length - at)
              events.push(...text.grow(answer.slice(at, at += size)))
            }
          }
          if (tries === 0 && answer.trim()) events.push(...text.whole(isStreamed ? id : wholeId, answer))
          answered(answer.slice(0, length), tries === 0)
        }
      }
      expect(seen(events).map(([, said]) => said), `seed ${seed}`).toEqual(expected)
      expect(events.filter((event) => event.kind !== 'turn.output'), `seed ${seed}`).toEqual([])
    }
  })
})

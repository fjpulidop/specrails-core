import type { DriverEvent } from '../../ports.js'

/** A message of the turn: the id its text goes out with, and what is out of it and has not arrived whole yet. */
interface Message { id: string; messageId: string | null; streamed: string }

/** What `text` says after `start`, or null when it does not begin with it. Blanks around a text do not make another of it. */
function after(text: string, start: string): string | null {
  if (text.startsWith(start)) return text.slice(start.length)
  return text.trim() === start.trim() ? '' : null
}

/**
 * The main agent's text while Claude Code streams it (`--include-partial-messages`):
 * each part of it goes out once, whatever comes after. Pinned by the recorded
 * transcripts (Claude Code 2.1.356):
 * - a text arrives again whole, in an `assistant` frame, before its block ends;
 *   one of nothing but blanks does not, because the CLI drops it;
 * - when the connection dies the text stays without its end, and the CLI asks
 *   again: the answer starts over under another id, streamed or only whole. When
 *   it gives up, the cut text arrives whole under an id the CLI makes up;
 * - a `MessageDisplay` hook changes the whole text, not what was streamed.
 */
export class StreamedText {
  private readonly messages = new Map<string, Message>()
  private readonly usedIds = new Set<string>()
  /** The message being written. */
  private current: Message | null = null
  /** The message that was cut before it: its text may be said again. */
  private cut: Message | null = null
  /** What `current` has written and is not out: blanks that no word follows yet, or the cut text said again. */
  private held = ''
  /** What is streamed is not what the person has to see. */
  private changed = false

  /** A turn starts. */
  reset(): void {
    this.messages.clear()
    this.usedIds.clear()
    this.current = null
    this.cut = null
    this.held = ''
  }

  /** The provider begins to write a message. An id that comes again is another message. */
  begin(id: string): void {
    if (this.current?.streamed) this.cut = this.current
    this.held = ''
    this.current = { id, messageId: null, streamed: '' }
    this.messages.set(id, this.current)
  }

  /** The message being written goes on. */
  grow(delta: string): DriverEvent[] {
    const { current, cut } = this
    if (!current || this.changed) return []
    if (current.streamed) {
      current.streamed += delta
      return this.send(current, delta)
    }
    this.held += delta
    if (!this.held.trim() || cut?.streamed.startsWith(this.held)) return []
    current.streamed = this.held
    this.held = ''
    this.cut = null
    if (!cut || !current.streamed.startsWith(cut.streamed)) return this.send(current, current.streamed)
    current.messageId = cut.messageId
    return this.send(current, current.streamed.slice(cut.streamed.length))
  }

  /** A text of a message arrived whole, or as far as it came when the CLI says that it was cut. */
  whole(id: string, text: string, ended: true | 'cut' = true): DriverEvent[] {
    const message = this.messages.get(id) ?? { id, messageId: null, streamed: '' }
    this.messages.set(id, message)
    const { streamed } = message
    const cut = this.leaveCut(message)
    message.streamed = ''
    if (cut) {
      const more = after(text, cut.streamed)
      if (more !== null || after(cut.streamed, text) !== null) {
        message.messageId = cut.messageId
        return this.send(message, more ?? '', more === null ? 'cut' : ended)
      }
    }
    const rest = after(text, streamed)
    if (rest !== null) return this.send(message, rest, ended)
    const ahead = after(streamed, text)
    if (ahead !== null) {
      message.streamed = ahead
      return []
    }
    this.changed = true
    message.messageId = null
    return [
      { kind: 'diagnostic', level: 'info', code: 'provider.text-changed', message: 'Claude Code changed a message after streaming it (a MessageDisplay hook does that): its messages are shown when they are whole from now on' },
      ...this.send(message, text, ended),
    ]
  }

  /** Message `id` goes on with something else, a note or a call: the text that was cut before it is not said again. */
  settle(id = this.current?.id): DriverEvent[] {
    const cut = this.leaveCut(id === undefined ? undefined : this.messages.get(id))
    return cut ? this.send(cut, '', 'cut') : []
  }

  /** The text that was cut before `message`, for the last time. A fallback that does not stream does not begin a message either. */
  private leaveCut(message: Message | undefined): Message | null {
    let { cut } = this
    this.cut = null
    this.held = ''
    if (message !== this.current) {
      if (this.current?.streamed) cut = this.current
      this.current = null
    }
    return cut
  }

  private send(message: Message, delta: string, ended?: true | 'cut'): DriverEvent[] {
    message.messageId ??= this.freeId(message.id)
    return [{ kind: 'turn.output', channel: 'text', delta, messageId: message.messageId, ...(ended ? { ended } : {}) }]
  }

  private freeId(id: string): string {
    let free = id
    for (let n = 2; this.usedIds.has(free); n++) free = `${id}#${n}`
    this.usedIds.add(free)
    return free
  }
}

import { isPlainWord, redactableLength, redactCutText, redactSecrets } from '../../../shared/secret-redaction.js'
import type { SessionEventBody } from '../domain/events.js'
import type { OutputChannel } from '../domain/types.js'

export interface OutputLimits {
  /** Flush buffered deltas once they reach this many characters. */
  flushChars: number
  /** Stored characters per turn before output is elided. */
  turnCap: number
  /** Stored characters per sub-agent before output is elided. */
  subagentCap: number
}

export const DEFAULT_OUTPUT_LIMITS: OutputLimits = Object.freeze({ flushChars: 4_096, turnCap: 4 * 1024 * 1024, subagentCap: 1024 * 1024 })

export type OutputDelta =
  | { type: 'turn.output'; turnId: string; channel: OutputChannel; delta: string; messageId?: string }
  | { type: 'subagent.output'; subagentId: string; channel: 'text'; delta: string }

type Key = string
interface Pending {
  target: Key
  body: OutputDelta
  /** Nothing of the text follows, so all of it can go. `'cut'`: it was left in the middle, perhaps of a secret. */
  ended: true | 'cut' | undefined
  /** How much of the text there was when it was last asked where it can be cut. */
  tried: number
  /** How much of its start is out already: a word that nothing followed for a while. */
  shown: number
}
interface Budget { stored: number; droppedEvents: number; droppedBytes: number; scope: { turnId: string } | { subagentId: string } }

/**
 * Coalesces streaming text deltas and enforces per-turn / per-sub-agent caps.
 * Deltas of the same message are merged until a size threshold, a timer, or any
 * non-delta event forces a flush (which preserves ordering). Beyond the cap,
 * deltas are counted but not stored; `drain*` reports one `output.truncated`.
 *
 * The journal redacts each event on its own, so a flush gives a text that is
 * still being written only as far as nothing that follows can change what is
 * redacted of it. The rest (a word without its end, `password:` without its
 * value, a private key without its end) waits here for what follows, for the
 * text to be complete, or for its turn or sub-agent to end. Not every provider
 * says that a text is complete, so a word also goes after a silence (`release`),
 * and what follows is still redacted together with it.
 */
export class OutputBuffer {
  private readonly pending = new Map<Key, Pending>()
  private readonly budgets = new Map<Key, Budget>()

  /** `whole`: a text goes out once, when it is complete. Those of a sub-agent always do: hosts show each event as one. */
  constructor(private readonly limits: OutputLimits = DEFAULT_OUTPUT_LIMITS, private readonly whole = false) {}

  /** Buffer a delta; `ended` = nothing of its text follows. Returns events that must be committed now. */
  add(body: OutputDelta, ended?: true | 'cut'): SessionEventBody[] {
    const target = body.type === 'turn.output' ? `turn:${body.turnId}` : `subagent:${body.subagentId}`
    const stream = `${target}:${body.channel}`
    const key = body.type === 'turn.output' && body.messageId !== undefined ? `${stream}:${body.messageId}` : stream
    const ready: SessionEventBody[] = []
    if (body.delta && this.store(target, body)) {
      // The texts of a sub-agent have no id: what comes after one that is complete is another.
      if (this.pending.get(key)?.ended) ready.push(...this.flush())
      // Another message begins: nothing else of the one before it comes.
      for (const [other, before] of this.pending) if (other !== key && before.target === target && before.body.channel === body.channel) before.ended ??= 'cut'
      const entry = this.pending.get(key)
      if (entry) entry.body.delta += body.delta
      else this.pending.set(key, { target, body: { ...body }, ended: undefined, tried: 0, shown: 0 })
    }
    const entry = this.pending.get(key)
    if (!entry) return ready
    // Past its cap, nothing else of it is stored.
    entry.ended = this.budgets.get(target)?.droppedEvents ? 'cut' : ended
    if (entry.body.delta.length - entry.tried >= this.limits.flushChars) ready.push(...this.flush())
    return ready
  }

  /** A flush may have something to give: text that arrived, or was completed, since the last one. */
  hasPending(): boolean {
    return [...this.pending.values()].some((entry) => entry.ended || entry.body.delta.length > entry.tried)
  }

  /** Nothing waits, neither for the next flush nor for what follows it. */
  isEmpty(): boolean {
    return this.pending.size === 0
  }

  /** All buffered deltas as far as they can be shown, in first-buffered order. */
  flush(): SessionEventBody[] {
    const bodies: SessionEventBody[] = []
    for (const [key, entry] of this.pending) {
      const { body } = entry
      bodies.push(...this.take(entry, entry.ended ? body.delta.length : this.isWhole(body) ? 0 : redactableLength(body.delta, entry.tried)))
      if (!body.delta) this.pending.delete(key)
    }
    return bodies
  }

  /** After a silence: the words that wait only because they could go on. What could be a secret goes on waiting. */
  release(): SessionEventBody[] {
    const bodies: SessionEventBody[] = []
    for (const entry of this.pending.values()) {
      const { body, shown } = entry
      if (entry.ended || shown === body.delta.length || this.isWhole(body) || !isPlainWord(body.delta)) continue
      bodies.push({ ...body, delta: body.delta.slice(shown) })
      entry.shown = entry.tried = body.delta.length
    }
    return bodies
  }

  /** What is left of a finished turn's text, and its truncation report (and forget its budget). */
  drainTurn(turnId: string): SessionEventBody[] {
    return this.drain(`turn:${turnId}`)
  }

  /** What is left of the text of a sub-agent that stopped running, and its truncation report (and reset its budget). */
  drainSubagent(subagentId: string): SessionEventBody[] {
    return this.drain(`subagent:${subagentId}`)
  }

  private isWhole(body: OutputDelta): boolean {
    return this.whole || body.type === 'subagent.output'
  }

  /** Take the first `length` characters of a text, and give what is not out of them. */
  private take(entry: Pending, length: number): SessionEventBody[] {
    const { body, shown } = entry
    const text = body.delta.slice(0, length)
    let delta = entry.ended === 'cut' ? redactCutText(text) : text
    if (shown > 0 && length > 0) {
      // Only together do `password:` and ` x` show that x is a secret.
      delta = redactSecrets(delta)
      let same = 0
      while (same < shown && delta[same] === text[same]) same++
      delta = delta.slice(same)
      entry.shown = 0
    }
    body.delta = body.delta.slice(length)
    entry.tried = body.delta.length
    return delta ? [{ ...body, delta }] : []
  }

  /** Whether the delta fits its cap. Once one did not, none does: text with a hole would read as if it had none. */
  private store(target: Key, body: OutputDelta): boolean {
    const cap = body.type === 'turn.output' ? this.limits.turnCap : this.limits.subagentCap
    const scope = body.type === 'turn.output' ? { turnId: body.turnId } : { subagentId: body.subagentId }
    const budget = this.budgets.get(target) ?? { stored: 0, droppedEvents: 0, droppedBytes: 0, scope }
    this.budgets.set(target, budget)
    if (budget.droppedEvents > 0 || budget.stored + body.delta.length > cap) {
      budget.droppedEvents += 1
      budget.droppedBytes += body.delta.length
      return false
    }
    budget.stored += body.delta.length
    return true
  }

  private drain(target: Key): SessionEventBody[] {
    const bodies: SessionEventBody[] = []
    for (const [key, entry] of this.pending) {
      if (entry.target !== target) continue
      entry.ended ??= 'cut'
      bodies.push(...this.take(entry, entry.body.delta.length))
      this.pending.delete(key)
    }
    const budget = this.budgets.get(target)
    this.budgets.delete(target)
    if (budget && budget.droppedEvents > 0) bodies.push({ type: 'output.truncated', scope: budget.scope, droppedEvents: budget.droppedEvents, droppedBytes: budget.droppedBytes })
    return bodies
  }
}

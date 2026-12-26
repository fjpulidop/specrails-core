import { redactSecrets } from '../../../../shared/secret-redaction.js'

/** What was written before a silence of this long says nothing of how the process ended. */
const RECENT_MS = 10_000
const MAX_LINES = 6
const MAX_CHARS = 600

// Colours, links and the like.
const TERMINAL = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\))/g
/** Where in the program's own code it was, and what it only warns of: never why it ended. */
const NOT_WHY = /^\s+at \S|^\s*\^+\s*$|^Node\.js v\d|^\W*warn(?:ing)?\b|^\s*\u26a0/i

/**
 * What a provider's CLI writes outside its protocol. It says there why it ends, when it
 * says it, so its last lines are kept for when it does.
 */
export class LastWords {
  private tail = ''
  private at = Number.NEGATIVE_INFINITY

  constructor(private readonly now: () => number = Date.now) {}

  add(chunk: string): void {
    const now = this.now()
    this.tail = ((now - this.at > RECENT_MS ? '' : this.tail) + chunk).slice(-8_192)
    this.at = now
  }

  /** What it wrote just now, without secrets; undefined when it wrote nothing that says why. */
  get text(): string | undefined {
    if (this.now() - this.at > RECENT_MS) return undefined
    const lines = redactSecrets(this.tail.replace(TERMINAL, '')).split(/\r?\n/).filter((line) => line.trim() && !NOT_WHY.test(line))
    const text = lines.slice(-MAX_LINES).join('\n').trim()
    return text ? text.slice(-MAX_CHARS) : undefined
  }
}

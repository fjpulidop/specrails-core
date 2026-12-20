
export interface LivenessClock {
  /** Milliseconds on a steadily advancing clock; only differences are used. */
  now(): number
  /** Wall-clock milliseconds, when it can differ from `now()` across a suspend. */
  wall?(): number
  setTimeout(callback: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export const systemLivenessClock: LivenessClock = {
  now: () => performance.now(),
  wall: () => Date.now(),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

/** Longest gap between two observations while the host is awake. */
export const DEFAULT_LIVENESS_TICK_MS = 5_000
/** How late an observation may be before the gap counts as a suspend. */
export const DEFAULT_SUSPEND_TOLERANCE_MS = 10_000

export interface AwakeSnapshot {
  /** Time the host was awake since the watch started (or since the last `resetTotal`). */
  awakeMs: number
  /** Awake time since the last activity or resume, whichever is later. */
  silentMs: number
  /** Awake time since the last activity, resumes not restarting it. */
  silentSinceActivityMs: number
  /** Silence the limits are compared with: `silentMs`, raised so that total awake silence is capped at twice the idle limit. */
  effectiveSilentMs: number
  /** Time detected as suspended and not counted. */
  suspendedMs: number
  /** How many resumes were detected. */
  suspensions: number
}
export interface AwakeLimit extends AwakeSnapshot {
  kind: 'total' | 'idle'
  /** The limit that was reached, in awake milliseconds. */
  limitMs: number
  /** The idle limit fired at the ceiling, after at least one resume restarted its window. */
  afterResume: boolean
}
export interface AwakeResume extends AwakeSnapshot { gapMs: number }

export interface AwakeWatchOptions {
  clock?: LivenessClock
  /** Awake milliseconds the whole execution may take; 0 or undefined: no total limit. */
  totalLimitMs?: number
  /** Awake milliseconds without activity; 0 or undefined: no idle limit. */
  idleLimitMs?: number
  tickMs?: number
  suspendToleranceMs?: number
  /** Do not keep the event loop alive for the ticker alone. */
  unref?: boolean
  /**
   * Replaces the built-in decision (total first, then idle). Receives awake
   * elapsed time and the effective silence; scheduling still follows the limits above.
   */
  decide?: (awakeMs: number, effectiveSilentMs: number) => 'total' | 'idle' | undefined
  onLimit: (limit: AwakeLimit) => void
  onResume?: (resume: AwakeResume) => void
}

const usable = (value: number | undefined): number => value !== undefined && Number.isFinite(value) && value > 0 ? value : 0

export class AwakeWatch {
  private readonly clock: LivenessClock
  private readonly tickMs: number
  private readonly toleranceMs: number
  private totalLimitMs: number
  private idleLimitMs: number
  private last = 0
  private lastWall: number | undefined
  private dueAt = 0
  private handle: unknown
  private running = false
  private awakeMs = 0
  private silentMs = 0
  private silentSinceActivityMs = 0
  private suspendedMs = 0
  private suspensions = 0
  private resumedSinceActivity = false

  private readonly options: AwakeWatchOptions

  constructor(options: AwakeWatchOptions) {
    this.options = options
    this.clock = options.clock ?? systemLivenessClock
    this.tickMs = Math.max(1, usable(options.tickMs) || DEFAULT_LIVENESS_TICK_MS)
    this.toleranceMs = Math.max(1, usable(options.suspendToleranceMs) || DEFAULT_SUSPEND_TOLERANCE_MS)
    this.totalLimitMs = usable(options.totalLimitMs)
    this.idleLimitMs = usable(options.idleLimitMs)
  }

  /** Starts (or restarts) counting from now. */
  start(): this {
    this.stop()
    this.running = true
    this.last = this.clock.now()
    this.lastWall = this.clock.wall?.()
    this.awakeMs = this.silentMs = this.silentSinceActivityMs = this.suspendedMs = 0
    this.suspensions = 0
    this.resumedSinceActivity = false
    this.arm()
    return this
  }

  stop(): void {
    this.running = false
    if (this.handle !== undefined) { this.clock.clearTimeout(this.handle); this.handle = undefined }
  }

  /** The process showed life: the silence window restarts. */
  activity(): void {
    if (!this.running) return
    this.observe()
    this.silentMs = this.silentSinceActivityMs = 0
    this.resumedSinceActivity = false
  }

  /** Changes the idle limit for the silence in progress and the ones after it (0 disables it). */
  setIdleLimit(ms: number): void {
    const next = usable(ms)
    if (next === this.idleLimitMs) return
    this.idleLimitMs = next
    if (this.running) { this.observe(); this.rearm() }
  }

  /** Restarts the total budget (a unit of work finished); silence and suspend totals are kept. */
  resetTotal(totalLimitMs?: number): void {
    if (totalLimitMs !== undefined) this.totalLimitMs = usable(totalLimitMs)
    if (!this.running) return
    this.observe()
    this.awakeMs = 0
    this.rearm()
  }

  snapshot(): AwakeSnapshot {
    if (this.running) this.observe()
    return this.state()
  }

  private state(): AwakeSnapshot {
    return { awakeMs: this.awakeMs, silentMs: this.silentMs, silentSinceActivityMs: this.silentSinceActivityMs, effectiveSilentMs: this.effectiveSilentMs(), suspendedMs: this.suspendedMs, suspensions: this.suspensions }
  }

  /** A resume restarts the window once per idle limit of grace: total awake silence stays under twice the limit. */
  private effectiveSilentMs(): number {
    return this.idleLimitMs > 0 ? Math.max(this.silentMs, this.silentSinceActivityMs - this.idleLimitMs) : this.silentMs
  }

  private observe(): void {
    const now = this.clock.now()
    const wall = this.clock.wall?.()
    let delta = now - this.last
    if (!(delta > 0)) delta = 0
    let gapMs = 0
    if (now - this.dueAt > this.toleranceMs) {
      // The ticker should have run long ago: nothing ran in between. None of the gap is counted.
      gapMs = delta
      delta = 0
      // The overdue timer fires right after this observation; expect it now, not in the past.
      this.dueAt = now
    } else if (wall !== undefined && this.lastWall !== undefined && (wall - this.lastWall) - delta > this.toleranceMs) {
      // The timer clock stood still while the wall clock moved on: the awake part is already exact.
      gapMs = (wall - this.lastWall) - delta
    }
    this.last = now
    this.lastWall = wall
    this.awakeMs += delta
    this.silentMs += delta
    this.silentSinceActivityMs += delta
    if (gapMs > 0) {
      this.suspendedMs += gapMs
      this.suspensions += 1
      this.silentMs = 0
      this.resumedSinceActivity = true
      try { this.options.onResume?.({ ...this.state(), gapMs }) } catch { /* observer */ }
    }
  }

  private reached(): 'total' | 'idle' | undefined {
    const silent = this.effectiveSilentMs()
    if (this.options.decide) return this.options.decide(this.awakeMs, silent)
    if (this.totalLimitMs > 0 && this.awakeMs >= this.totalLimitMs) return 'total'
    if (this.idleLimitMs > 0 && silent >= this.idleLimitMs) return 'idle'
    return undefined
  }

  private arm(): void {
    let delay = this.tickMs
    if (this.totalLimitMs > 0) delay = Math.min(delay, this.totalLimitMs - this.awakeMs)
    if (this.idleLimitMs > 0) delay = Math.min(delay, this.idleLimitMs - this.effectiveSilentMs())
    // Timers fire a hair early on some hosts; never spin on a zero delay.
    delay = Math.max(1, Math.ceil(delay))
    this.dueAt = this.clock.now() + delay
    const handle = this.clock.setTimeout(() => this.tick(), delay)
    if (this.options.unref) (handle as { unref?: () => void } | undefined)?.unref?.()
    this.handle = handle
  }

  private rearm(): void {
    if (this.handle !== undefined) this.clock.clearTimeout(this.handle)
    this.handle = undefined
    this.arm()
  }

  private tick(): void {
    this.handle = undefined
    if (!this.running) return
    this.observe()
    const kind = this.reached()
    if (kind) {
      this.running = false
      const afterResume = kind === 'idle' && this.resumedSinceActivity && this.silentMs < this.idleLimitMs
      this.options.onLimit({ ...this.state(), kind, limitMs: kind === 'total' ? this.totalLimitMs : this.idleLimitMs, afterResume })
      return
    }
    this.arm()
  }
}

/** " The machine was suspended …" for a limit or a log line; empty when no suspend was seen. */
export function suspendNote(state: { suspendedMs: number; suspensions: number }): string {
  if (!state.suspensions) return ''
  const seconds = Math.round(state.suspendedMs / 1000)
  const span = seconds >= 120 ? `${Math.round(seconds / 60)} min` : `${Math.max(1, seconds)} s`
  return ` The machine was suspended ${state.suspensions === 1 ? 'once' : `${state.suspensions} times`} (${span} in total) while this ran; that time was not counted against the limit.`
}

export interface ManualLivenessClock extends LivenessClock {
  /** The host runs for `ms`: timers fire in order as they come due. */
  advance(ms: number): void
  /** The host is suspended for `ms`: no timer fires until the next `advance` (use `advance(0)` to wake). */
  suspend(ms: number): void
  readonly pending: number
}

/**
 * A clock driven by hand, for tests and machine-sleep fixtures.
 * `monotonicPausesInSleep` models a host whose timer clock stands still while
 * suspended (only the wall clock moves).
 */
export function manualLivenessClock(options: { start?: number; monotonicPausesInSleep?: boolean } = {}): ManualLivenessClock {
  let now = options.start ?? 0
  let wallOffset = 0
  let sequence = 0
  const timers = new Map<number, { due: number; callback: () => void }>()
  return {
    now: () => now,
    wall: () => now + wallOffset,
    setTimeout(callback, ms) { const id = ++sequence; timers.set(id, { due: now + Math.max(0, ms), callback }); return id },
    clearTimeout(handle) { timers.delete(handle as number) },
    advance(ms) {
      const target = now + Math.max(0, ms)
      for (;;) {
        let next: [number, { due: number; callback: () => void }] | undefined
        for (const entry of timers) if (entry[1].due <= target && (!next || entry[1].due < next[1].due || (entry[1].due === next[1].due && entry[0] < next[0]))) next = entry
        if (!next) break
        timers.delete(next[0])
        now = Math.max(now, next[1].due)
        next[1].callback()
      }
      now = target
    },
    suspend(ms) { if (options.monotonicPausesInSleep) wallOffset += Math.max(0, ms); else now += Math.max(0, ms) },
    get pending() { return timers.size },
  }
}
// ── End of awake-time limits ─────────────────────────────────────────────────

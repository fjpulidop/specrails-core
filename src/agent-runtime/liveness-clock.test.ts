import { describe, expect, it } from 'vitest'
import { AwakeWatch, manualLivenessClock, suspendNote, type AwakeLimit, type AwakeResume } from './liveness-clock.js'

const MIN = 60_000

function harness(options: { totalLimitMs?: number; idleLimitMs?: number; monotonicPausesInSleep?: boolean } = {}) {
  const clock = manualLivenessClock({ start: 1_000, monotonicPausesInSleep: options.monotonicPausesInSleep })
  const limits: AwakeLimit[] = [], resumes: AwakeResume[] = []
  const watch = new AwakeWatch({ clock, totalLimitMs: options.totalLimitMs, idleLimitMs: options.idleLimitMs, onLimit: limit => limits.push(limit), onResume: resume => resumes.push(resume) }).start()
  return { clock, watch, limits, resumes }
}

describe('AwakeWatch without sleep', () => {
  it('fires the idle limit exactly on time and not a millisecond earlier', () => {
    const { clock, limits } = harness({ idleLimitMs: 15 * MIN })
    clock.advance(15 * MIN - 1)
    expect(limits).toEqual([])
    clock.advance(1)
    expect(limits).toHaveLength(1)
    expect(limits[0]).toMatchObject({ kind: 'idle', limitMs: 15 * MIN, awakeMs: 15 * MIN, silentMs: 15 * MIN, suspendedMs: 0, suspensions: 0, afterResume: false })
    expect(clock.pending).toBe(0)
  })

  it('fires the total limit on time whatever the activity, and before a later idle limit', () => {
    const { clock, watch, limits } = harness({ totalLimitMs: 60 * MIN, idleLimitMs: 15 * MIN })
    for (let minute = 0; minute < 59; minute++) { clock.advance(MIN); watch.activity() }
    expect(limits).toEqual([])
    clock.advance(MIN)
    expect(limits).toHaveLength(1)
    expect(limits[0]).toMatchObject({ kind: 'total', limitMs: 60 * MIN, awakeMs: 60 * MIN, suspensions: 0 })
  })

  it('prefers the total limit when both are reached at the same instant', () => {
    const { clock, limits } = harness({ totalLimitMs: 10 * MIN, idleLimitMs: 10 * MIN })
    clock.advance(10 * MIN)
    expect(limits.map(limit => limit.kind)).toEqual(['total'])
  })

  it('restarts the silence window on activity', () => {
    const { clock, watch, limits } = harness({ idleLimitMs: 15 * MIN })
    clock.advance(14 * MIN)
    watch.activity()
    clock.advance(14 * MIN)
    expect(limits).toEqual([])
    clock.advance(MIN)
    expect(limits.map(limit => limit.kind)).toEqual(['idle'])
    expect(limits[0]!.awakeMs).toBe(29 * MIN)
  })

  it('never fires after stop, with no limits, or twice', () => {
    const stopped = harness({ idleLimitMs: MIN })
    stopped.watch.stop()
    stopped.clock.advance(10 * MIN)
    expect(stopped.limits).toEqual([])
    expect(stopped.clock.pending).toBe(0)
    const unlimited = harness()
    unlimited.clock.advance(24 * 60 * MIN)
    expect(unlimited.limits).toEqual([])
    expect(unlimited.watch.snapshot().awakeMs).toBe(24 * 60 * MIN)
    const once = harness({ idleLimitMs: MIN })
    once.clock.advance(10 * MIN)
    expect(once.limits).toHaveLength(1)
  })

  it('does not take a late but plausible tick for a suspend', () => {
    const { clock, watch, limits, resumes } = harness({ idleLimitMs: 15 * MIN })
    // A busy event loop: the 5 s ticker runs 8 s late. That is awake time and is counted.
    clock.suspend(13_000)
    clock.advance(0)
    expect(resumes).toEqual([])
    expect(watch.snapshot().awakeMs).toBe(13_000)
    expect(limits).toEqual([])
  })
})

describe('AwakeWatch across a machine suspend', () => {
  it('does not count a sleep in a silent period, and restarts the silence window at the resume', () => {
    const { clock, watch, limits, resumes } = harness({ idleLimitMs: 15 * MIN })
    clock.advance(10 * MIN)
    clock.suspend(8 * 60 * MIN)
    clock.advance(0)
    expect(limits).toEqual([])
    expect(resumes).toHaveLength(1)
    expect(resumes[0]).toMatchObject({ gapMs: 8 * 60 * MIN, suspendedMs: 8 * 60 * MIN, suspensions: 1, silentMs: 0 })
    expect(watch.snapshot()).toMatchObject({ awakeMs: 10 * MIN, silentMs: 0, silentSinceActivityMs: 10 * MIN })
    clock.advance(15 * MIN - 1)
    expect(limits).toEqual([])
    clock.advance(1)
    expect(limits).toHaveLength(1)
    expect(limits[0]).toMatchObject({ kind: 'idle', awakeMs: 25 * MIN, silentMs: 15 * MIN, silentSinceActivityMs: 25 * MIN, suspendedMs: 8 * 60 * MIN, suspensions: 1 })
  })

  it('does not count a sleep against the total limit', () => {
    const { clock, limits } = harness({ totalLimitMs: 60 * MIN })
    clock.advance(30 * MIN)
    clock.suspend(3 * 60 * MIN)
    clock.advance(30 * MIN - 1)
    expect(limits).toEqual([])
    clock.advance(1)
    expect(limits[0]).toMatchObject({ kind: 'total', awakeMs: 60 * MIN, suspendedMs: 3 * 60 * MIN, suspensions: 1 })
  })

  it('survives repeated dark wakes: ticks that arrive 15 minutes apart all night', () => {
    const { clock, watch, limits, resumes } = harness({ totalLimitMs: 60 * MIN, idleLimitMs: 15 * MIN })
    for (let wake = 0; wake < 40; wake++) {
      clock.suspend(15 * MIN)
      // The machine is up for two seconds, then dozes off again.
      clock.advance(2_000)
    }
    expect(limits).toEqual([])
    expect(resumes).toHaveLength(40)
    const state = watch.snapshot()
    expect(state.suspendedMs).toBeGreaterThanOrEqual(40 * 15 * MIN)
    expect(state.suspensions).toBe(40)
    // Only time actually observed awake is counted, and never more than the awake stretches.
    expect(state.awakeMs).toBeLessThanOrEqual(40 * 2_000)
    // In the morning the limits apply as usual.
    clock.advance(15 * MIN)
    expect(limits.map(limit => limit.kind)).toEqual(['idle'])
  })

  it('notices the resume from activity that arrives before the overdue tick, once', () => {
    const { clock, watch, limits, resumes } = harness({ idleLimitMs: 15 * MIN })
    clock.advance(MIN)
    clock.suspend(20 * MIN)
    // Output is read before the timer callback runs.
    watch.activity()
    expect(resumes).toHaveLength(1)
    clock.advance(0)
    expect(resumes).toHaveLength(1)
    expect(limits).toEqual([])
    expect(watch.snapshot()).toMatchObject({ awakeMs: MIN, suspendedMs: 20 * MIN, suspensions: 1 })
  })

  it('caps awake silence at twice the idle limit when the machine keeps dozing', () => {
    const { clock, limits, resumes } = harness({ idleLimitMs: 15 * MIN })
    // Ten awake minutes, then a sleep, again and again: each resume restarts the window,
    // so the plain limit is never reached. The ceiling is.
    clock.advance(10 * MIN); clock.suspend(30 * MIN)
    clock.advance(10 * MIN); clock.suspend(30 * MIN)
    expect(limits).toEqual([])
    clock.advance(10 * MIN - 1)
    expect(limits).toEqual([])
    clock.advance(1)
    expect(resumes).toHaveLength(2)
    expect(limits).toHaveLength(1)
    expect(limits[0]).toMatchObject({ kind: 'idle', afterResume: true, silentSinceActivityMs: 30 * MIN, silentMs: 10 * MIN, suspensions: 2 })
  })

  it('detects a resume from the wall clock where the timer clock stands still during sleep', () => {
    const { clock, watch, limits, resumes } = harness({ idleLimitMs: 15 * MIN, totalLimitMs: 60 * MIN, monotonicPausesInSleep: true })
    clock.advance(10 * MIN)
    clock.suspend(2 * 60 * MIN)
    clock.advance(5_000)
    expect(resumes).toHaveLength(1)
    expect(resumes[0]!.gapMs).toBe(2 * 60 * MIN)
    // The awake part is exact on such a host; only the silence window restarts.
    expect(watch.snapshot()).toMatchObject({ awakeMs: 10 * MIN + 5_000, silentMs: 0, suspendedMs: 2 * 60 * MIN })
    clock.advance(15 * MIN)
    expect(limits.map(limit => limit.kind)).toEqual(['idle'])
  })
})

describe('AwakeWatch controls', () => {
  it('applies a longer idle limit to the silence in progress and returns to the plain one', () => {
    const { clock, watch, limits } = harness({ idleLimitMs: 15 * MIN })
    clock.advance(10 * MIN)
    watch.setIdleLimit(20 * MIN)
    clock.advance(10 * MIN - 1)
    expect(limits).toEqual([])
    clock.advance(1)
    expect(limits[0]).toMatchObject({ kind: 'idle', limitMs: 20 * MIN, silentMs: 20 * MIN })
    const back = harness({ idleLimitMs: 15 * MIN })
    back.watch.setIdleLimit(20 * MIN)
    back.clock.advance(5 * MIN)
    back.watch.setIdleLimit(15 * MIN)
    back.clock.advance(10 * MIN)
    expect(back.limits[0]).toMatchObject({ kind: 'idle', limitMs: 15 * MIN })
  })

  it('restarts the total budget for the next unit of work', () => {
    const { clock, watch, limits } = harness({ totalLimitMs: 45 * MIN })
    clock.advance(40 * MIN)
    watch.resetTotal()
    clock.advance(45 * MIN - 1)
    expect(limits).toEqual([])
    clock.advance(1)
    expect(limits.map(limit => limit.kind)).toEqual(['total'])
  })

  it('lets the caller decide from awake time and effective silence', () => {
    const clock = manualLivenessClock()
    const seen: Array<[number, number]> = [], limits: AwakeLimit[] = []
    new AwakeWatch({ clock, totalLimitMs: 10_000, idleLimitMs: 4_000, tickMs: 1_000, decide: (awake, silent) => { seen.push([awake, silent]); return awake >= 3_000 ? 'idle' : undefined }, onLimit: limit => limits.push(limit) }).start()
    clock.advance(10_000)
    expect(seen).toEqual([[1_000, 1_000], [2_000, 2_000], [3_000, 3_000]])
    expect(limits.map(limit => limit.kind)).toEqual(['idle'])
  })

  it('survives an observer that throws', () => {
    const clock = manualLivenessClock()
    const limits: AwakeLimit[] = []
    new AwakeWatch({ clock, idleLimitMs: MIN, onResume: () => { throw new Error('observer') }, onLimit: limit => limits.push(limit) }).start()
    clock.suspend(60 * MIN)
    clock.advance(MIN)
    expect(limits).toHaveLength(1)
  })
})

describe('suspendNote', () => {
  it('is empty without a suspend and names count and span otherwise', () => {
    expect(suspendNote({ suspendedMs: 0, suspensions: 0 })).toBe('')
    expect(suspendNote({ suspendedMs: 45_000, suspensions: 1 })).toBe(' The machine was suspended once (45 s in total) while this ran; that time was not counted against the limit.')
    expect(suspendNote({ suspendedMs: 86 * MIN, suspensions: 6 })).toBe(' The machine was suspended 6 times (86 min in total) while this ran; that time was not counted against the limit.')
  })
})

import { describe, expect, it } from 'vitest'
import { CLI_OUTPUT_LIMIT_BYTES, MAX_TOOL_IDLE_TIMEOUT_MS, TOOL_IDLE_MARGIN_MS, runCliProcess, toolIdleWindowMs, type CliDuplexControl, type CliLimitEvent, type CliLivenessControl, type CliProcessOptions, type CliProcessResult } from './cli-process.js'
import { AgentExecutionError } from './executor-types.js'
import { AgentLimitError, limitStopOf } from './limit-stop.js'
import { manualLivenessClock, type ManualLivenessClock } from './liveness-clock.js'

const MIN = 60_000
const node = (script: string) => ({ command: process.execPath, args: ['-e', script] })
/** Prints `ready`, then stays silent and alive. */
const SILENT = 'process.stdout.write("ready\\n"); setInterval(() => {}, 1000)'
/** Prints `ready`, then echoes every stdin line. */
const ECHO = 'process.stdout.write("ready\\n"); process.stdin.on("data", chunk => process.stdout.write(chunk))'

async function until(condition: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 20_000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

interface Started {
  clock: ManualLivenessClock; lines: string[]; events: CliLimitEvent[]
  settled: () => 'pending' | 'resolved' | 'rejected'
  outcome: Promise<{ result?: CliProcessResult; error?: unknown }>
  duplex?: CliDuplexControl; liveness?: CliLivenessControl
}
/** Starts a real child on a manual clock and waits for its first line, so every limit below is driven by hand. */
async function start(script: string, options: Partial<CliProcessOptions> & { echo?: boolean; toolLines?: string[] } = {}): Promise<Started> {
  const clock = manualLivenessClock({ start: 5_000 })
  const { echo, toolLines, ...rest } = options
  const started: Started = { clock, lines: [], events: [], settled: () => state, outcome: undefined as never }
  let state: 'pending' | 'resolved' | 'rejected' = 'pending'
  started.outcome = runCliProcess(node(script), {
    cwd: process.cwd(), timeoutMs: 0, clock,
    onLimitEvent: event => started.events.push(event),
    liveness: control => { started.liveness = control },
    ...(echo ? { duplex: (control: CliDuplexControl) => { started.duplex = control } } : {}),
    ...rest,
    onLine: line => { started.lines.push(line); if (toolLines?.includes(line)) started.liveness!.toolStarted(); rest.onLine?.(line) },
  }).then(result => { state = 'resolved'; return { result } }, error => { state = 'rejected'; return { error } })
  await until(() => started.lines.length > 0 || state !== 'pending', 'the first output line')
  return started
}
/** Lets pending I/O callbacks run, then reports whether the turn is still alive. */
async function alive(started: Started): Promise<boolean> {
  await new Promise(resolve => setTimeout(resolve, 30))
  return started.settled() === 'pending'
}
async function failure(started: Started): Promise<AgentLimitError> {
  const { error } = await started.outcome
  expect(error).toBeInstanceOf(AgentLimitError)
  expect(error).toBeInstanceOf(AgentExecutionError)
  return error as AgentLimitError
}

describe('runCliProcess time limits without sleep', () => {
  it('stops a silent turn at the idle limit, on time, with a typed reason', async () => {
    const turn = await start(SILENT, { idleTimeoutMs: 15 * MIN })
    turn.clock.advance(15 * MIN - 1)
    expect(await alive(turn)).toBe(true)
    turn.clock.advance(1)
    const error = await failure(turn)
    expect(error.code).toBe('idle_timeout')
    expect(error.interrupted).toBe(true)
    expect(error.message).toBe('Agent produced no output for 900000 ms (idle timeout)')
    expect(error.limit).toEqual({ reason: 'idle_timeout', limitMs: 15 * MIN, awakeMs: 15 * MIN, silentMs: 15 * MIN, suspendedMs: 0, suspensions: 0, afterResume: false, toolInFlight: false })
    expect(limitStopOf(error)).toBe(error.limit)
    expect(turn.events).toEqual([])
  })

  it('stops a turn at the total limit, on time, with the code hosts already map', async () => {
    const turn = await start(SILENT, { timeoutMs: 60 * MIN, idleTimeoutMs: 0 })
    turn.clock.advance(60 * MIN - 1)
    expect(await alive(turn)).toBe(true)
    turn.clock.advance(1)
    const error = await failure(turn)
    expect(error.code).toBe('timeout')
    expect(error.message).toBe('Agent reached the total execution limit (3600000 ms)')
    expect(error.limit).toMatchObject({ reason: 'total_timeout', limitMs: 60 * MIN, awakeMs: 60 * MIN, suspensions: 0 })
  })

  it('restarts the idle window on output and reports nothing extra on a normal exit', async () => {
    const turn = await start(ECHO, { idleTimeoutMs: 15 * MIN, echo: true })
    turn.clock.advance(14 * MIN)
    turn.duplex!.send('still working')
    await until(() => turn.lines.includes('still working'), 'the echoed line')
    turn.clock.advance(14 * MIN)
    expect(await alive(turn)).toBe(true)
    turn.duplex!.complete()
    const { result } = await turn.outcome
    expect(result).toEqual({ stdout: 'ready\nstill working\n', stderr: '', exitCode: 0 })
  })

  it('rejects an invalid tool window like any other limit', async () => {
    await expect(runCliProcess(node(''), { cwd: process.cwd(), timeoutMs: 0, toolIdleTimeoutMs: -1 })).rejects.toMatchObject({ code: 'invalid_limit' })
    await expect(runCliProcess(node(''), { cwd: process.cwd(), timeoutMs: 0, toolIdleTimeoutMs: 1.5 })).rejects.toMatchObject({ code: 'invalid_limit' })
  })
})

describe('runCliProcess across a machine suspend', () => {
  it('does not stop a silent turn that slept, and restarts its idle window at the resume', async () => {
    const turn = await start(SILENT, { idleTimeoutMs: 15 * MIN })
    turn.clock.advance(10 * MIN)
    turn.clock.suspend(8 * 60 * MIN)
    turn.clock.advance(0)
    expect(await alive(turn)).toBe(true)
    expect(turn.events).toEqual([{ type: 'suspended_resume', gapMs: 8 * 60 * MIN, suspendedMs: 8 * 60 * MIN, suspensions: 1 }])
    turn.clock.advance(15 * MIN - 1)
    expect(await alive(turn)).toBe(true)
    turn.clock.advance(1)
    const error = await failure(turn)
    expect(error.code).toBe('idle_timeout')
    expect(error.message).toBe('Agent produced no output for 900000 ms (idle timeout) The machine was suspended once (480 min in total) while this ran; that time was not counted against the limit.')
    expect(error.limit).toMatchObject({ reason: 'idle_timeout', awakeMs: 25 * MIN, silentMs: 25 * MIN, suspendedMs: 8 * 60 * MIN, suspensions: 1, afterResume: false })
  })

  it('survives the production signature: dark wakes with ticks 15 minutes apart', async () => {
    const turn = await start(SILENT, { idleTimeoutMs: 15 * MIN, timeoutMs: 60 * MIN })
    for (let wake = 0; wake < 12; wake++) { turn.clock.suspend(15 * MIN); turn.clock.advance(1_500) }
    expect(await alive(turn)).toBe(true)
    expect(turn.events).toHaveLength(12)
    expect(turn.events.every(event => event.type === 'suspended_resume')).toBe(true)
    // Awake again: a turn that is really silent still stops after 15 awake minutes.
    turn.clock.advance(15 * MIN)
    const error = await failure(turn)
    expect(error.limit).toMatchObject({ reason: 'idle_timeout', suspensions: 12 })
    expect(error.limit.suspendedMs).toBeGreaterThanOrEqual(12 * 15 * MIN)
  })

  it('does not let a machine that keeps dozing keep a hung turn alive for ever', async () => {
    const turn = await start(SILENT, { idleTimeoutMs: 15 * MIN })
    turn.clock.advance(10 * MIN); turn.clock.suspend(30 * MIN)
    turn.clock.advance(10 * MIN); turn.clock.suspend(30 * MIN)
    turn.clock.advance(10 * MIN - 1)
    expect(await alive(turn)).toBe(true)
    turn.clock.advance(1)
    const error = await failure(turn)
    expect(error.limit).toMatchObject({ reason: 'idle_timeout', afterResume: true, silentMs: 30 * MIN, suspensions: 2 })
  })

  it('records a sleep during output on the result and keeps the turn', async () => {
    const turn = await start(ECHO, { idleTimeoutMs: 15 * MIN, timeoutMs: 60 * MIN, echo: true })
    for (let step = 0; step < 5; step++) {
      turn.clock.advance(step < 4 ? 12 * MIN : 11 * MIN)
      turn.duplex!.send(`line ${step}`)
      await until(() => turn.lines.includes(`line ${step}`), 'an echoed line')
    }
    turn.clock.suspend(3 * 60 * MIN)
    // Output is read before the overdue ticker runs.
    turn.duplex!.send('after the nap')
    await until(() => turn.lines.includes('after the nap'), 'the echoed line')
    turn.clock.advance(0)
    expect(turn.events).toEqual([{ type: 'suspended_resume', gapMs: 3 * 60 * MIN, suspendedMs: 3 * 60 * MIN, suspensions: 1 }])
    // The total budget lost nothing to the sleep: one awake minute is still left.
    turn.clock.advance(MIN - 1)
    expect(await alive(turn)).toBe(true)
    turn.duplex!.complete()
    const { result } = await turn.outcome
    expect(result).toEqual({ stdout: 'ready\nline 0\nline 1\nline 2\nline 3\nline 4\nafter the nap\n', stderr: '', exitCode: 0, suspendedMs: 3 * 60 * MIN, suspensions: 1 })
  })
})

describe('runCliProcess tool window', () => {
  it('gives a turn with a tool call in flight the longer window, and stops it there with its own reason', async () => {
    const turn = await start(ECHO, { idleTimeoutMs: 15 * MIN, toolIdleTimeoutMs: 20 * MIN, echo: true, toolLines: ['tool-start'] })
    turn.duplex!.send('tool-start')
    await until(() => turn.lines.includes('tool-start'), 'the tool start')
    turn.clock.advance(20 * MIN - 1)
    expect(await alive(turn)).toBe(true)
    turn.clock.advance(1)
    const error = await failure(turn)
    expect(error.code).toBe('idle_timeout')
    expect(error.message).toBe('Agent produced no output for 1200000 ms while a tool call was in flight (idle timeout)')
    expect(error.limit).toMatchObject({ reason: 'tool_idle_timeout', limitMs: 20 * MIN, silentMs: 20 * MIN, toolInFlight: true })
  })

  it('closes the window at the next output line, since no provider reports a tool end', async () => {
    const turn = await start(ECHO, { idleTimeoutMs: 15 * MIN, toolIdleTimeoutMs: 20 * MIN, echo: true, toolLines: ['tool-start'] })
    turn.duplex!.send('tool-start')
    await until(() => turn.lines.includes('tool-start'), 'the tool start')
    turn.clock.advance(18 * MIN)
    turn.duplex!.send('tool-result')
    await until(() => turn.lines.includes('tool-result'), 'the tool result')
    turn.clock.advance(15 * MIN - 1)
    expect(await alive(turn)).toBe(true)
    turn.clock.advance(1)
    const error = await failure(turn)
    expect(error.limit).toMatchObject({ reason: 'idle_timeout', limitMs: 15 * MIN, toolInFlight: false })
  })

  it('never waits for a tool longer than the hard ceiling, nor shorter than the idle limit', async () => {
    const capped = await start(ECHO, { idleTimeoutMs: 15 * MIN, toolIdleTimeoutMs: 6 * 60 * MIN, echo: true, toolLines: ['tool-start'] })
    capped.duplex!.send('tool-start')
    await until(() => capped.lines.includes('tool-start'), 'the tool start')
    capped.clock.advance(MAX_TOOL_IDLE_TIMEOUT_MS - 1)
    expect(await alive(capped)).toBe(true)
    capped.clock.advance(1)
    expect((await failure(capped)).limit).toMatchObject({ reason: 'tool_idle_timeout', limitMs: MAX_TOOL_IDLE_TIMEOUT_MS })
    const floor = await start(ECHO, { idleTimeoutMs: 15 * MIN, toolIdleTimeoutMs: MIN, echo: true, toolLines: ['tool-start'] })
    floor.duplex!.send('tool-start')
    await until(() => floor.lines.includes('tool-start'), 'the tool start')
    floor.clock.advance(15 * MIN - 1)
    expect(await alive(floor)).toBe(true)
    floor.clock.advance(1)
    expect((await failure(floor)).limit).toMatchObject({ reason: 'tool_idle_timeout', limitMs: 15 * MIN })
  })

  it('keeps the plain idle limit when the caller sets no tool window, and still says a tool was in flight', async () => {
    const turn = await start(ECHO, { idleTimeoutMs: 15 * MIN, echo: true, toolLines: ['tool-start'] })
    turn.duplex!.send('tool-start')
    await until(() => turn.lines.includes('tool-start'), 'the tool start')
    turn.clock.advance(15 * MIN)
    expect((await failure(turn)).limit).toMatchObject({ reason: 'tool_idle_timeout', limitMs: 15 * MIN, toolInFlight: true })
  })

  it('derives the window from the longest check a role may run, within the bounds', () => {
    expect(toolIdleWindowMs(15 * MIN)).toBe(15 * MIN)
    expect(toolIdleWindowMs(15 * MIN, 5 * MIN)).toBe(15 * MIN)
    expect(toolIdleWindowMs(15 * MIN, 15 * MIN)).toBe(15 * MIN + TOOL_IDLE_MARGIN_MS)
    expect(toolIdleWindowMs(15 * MIN, 60 * MIN)).toBe(MAX_TOOL_IDLE_TIMEOUT_MS)
    expect(toolIdleWindowMs(90 * MIN, 60 * MIN)).toBe(90 * MIN)
    expect(toolIdleWindowMs(0, 60 * MIN)).toBe(0)
    expect(toolIdleWindowMs(15 * MIN, Number.NaN)).toBe(15 * MIN)
  })
})

describe('runCliProcess output cap', () => {
  /** A JSON-lines stream of about `mebibytes`, with a session line first and the structured result last. */
  const stream = (mebibytes: number) => `
    const filler = 'x'.repeat(1000)
    process.stdout.write(JSON.stringify({ type: 'init', session_id: 'session-1' }) + '\\n')
    let index = 0
    const total = ${mebibytes} * 1024
    const pump = () => {
      while (index < total) { index++; if (!process.stdout.write(JSON.stringify({ type: 'delta', index, filler }) + '\\n')) { process.stdout.once('drain', pump); return } }
      process.stdout.write(JSON.stringify({ type: 'result', structured: { status: 'done', index } }) + '\\n')
    }
    pump()`

  it('ends the turn with a typed output_limit by default, as before', async () => {
    const lines: string[] = []
    const error = await runCliProcess(node(stream(9)), { cwd: process.cwd(), timeoutMs: 0, onLine: line => { lines.push(line) } }).then(() => undefined, caught => caught as AgentLimitError)
    expect(error).toBeInstanceOf(AgentLimitError)
    expect(error!.code).toBe('output_limit')
    expect(error!.message).toBe('CLI output exceeded 8 MiB')
    expect(error!.limit).toMatchObject({ reason: 'output_limit', limitBytes: CLI_OUTPUT_LIMIT_BYTES, suspensions: 0 })
    // Everything read before the cap had reached the observer: usage and the session are not lost.
    expect(JSON.parse(lines[0]!)).toEqual({ type: 'init', session_id: 'session-1' })
    expect(lines.length).toBeGreaterThan(7_000)
  }, 60_000)

  it('keeps the first lines and the final structured result when the caller opts into truncation', async () => {
    const events: CliLimitEvent[] = []
    let count = 0, last = ''
    const result = await runCliProcess(node(stream(12)), { cwd: process.cwd(), timeoutMs: 0, outputOverflow: 'truncate', onLimitEvent: event => events.push(event), onLine: line => { count++; last = line } })
    expect(result.exitCode).toBe(0)
    expect(result.stdoutTruncated).toBe(true)
    expect(result.stdoutDroppedBytes).toBeGreaterThan(3 * 1024 * 1024)
    expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(CLI_OUTPUT_LIMIT_BYTES)
    expect(events).toEqual([{ type: 'output_truncated', limitBytes: CLI_OUTPUT_LIMIT_BYTES }])
    // Every line still reached the observer, in order, the result included.
    expect(count).toBe(12 * 1024 + 2)
    expect(JSON.parse(last)).toEqual({ type: 'result', structured: { status: 'done', index: 12 * 1024 } })
    // The buffered result holds only whole lines: the session line first, the structured result last.
    const kept = result.stdout.trimEnd().split('\n').map(line => JSON.parse(line) as { type: string; index?: number })
    expect(kept[0]).toEqual({ type: 'init', session_id: 'session-1' })
    expect(kept.at(-1)).toEqual({ type: 'result', structured: { status: 'done', index: 12 * 1024 } })
    const indexes = kept.filter(line => line.type === 'delta').map(line => line.index!)
    expect(indexes[0]).toBe(1)
    expect(indexes.at(-1)).toBe(12 * 1024)
    // One gap, in the middle.
    expect(indexes.filter((value, position) => position > 0 && value !== indexes[position - 1]! + 1)).toHaveLength(1)
  }, 60_000)

  it('does not report truncation for a stream within the cap', async () => {
    const result = await runCliProcess(node(stream(1)), { cwd: process.cwd(), timeoutMs: 0, outputOverflow: 'truncate' })
    expect(result.stdoutTruncated).toBeUndefined()
    expect(result.stdout.trimEnd().split('\n')).toHaveLength(1024 + 2)
  }, 60_000)

  it('still ends a truncating turn whose single line exceeds the cap, typed', async () => {
    const script = 'const chunk = "y".repeat(1024 * 1024); let sent = 0; const pump = () => { while (sent < 10) { sent++; if (!process.stdout.write(chunk)) { process.stdout.once("drain", pump); return } } process.stdout.write("\\n") }; pump()'
    const error = await runCliProcess(node(script), { cwd: process.cwd(), timeoutMs: 0, outputOverflow: 'truncate' }).then(() => undefined, caught => caught as AgentLimitError)
    expect(error).toBeInstanceOf(AgentLimitError)
    expect(error!.code).toBe('output_limit')
    expect(error!.message).toBe('CLI output exceeded 8 MiB in a single line')
    expect(error!.limit).toMatchObject({ reason: 'output_limit', limitBytes: CLI_OUTPUT_LIMIT_BYTES })
  }, 60_000)
})

describe('runCliProcess with a caller that chooses what the result keeps', () => {
  /** `count` tool results of about `mebibytes` each (the bytes of a file the agent opened), then the turn's result. */
  const images = (count: number, mebibytes: number) => `
    const data = 'A'.repeat(${mebibytes} * 1024 * 1024)
    process.stdout.write(JSON.stringify({ type: 'init', session_id: 'session-1' }) + '\\n')
    let index = 0
    const pump = () => {
      while (index < ${count}) { index++; if (!process.stdout.write(JSON.stringify({ type: 'user', index, data }) + '\\n')) { process.stdout.once('drain', pump); return } }
      process.stdout.write(JSON.stringify({ type: 'result', structured: { status: 'done', index } }))
    }
    pump()`
  const short = (line: string): string => line.length > 1024 ? JSON.stringify({ ...JSON.parse(line), data: '[not kept]' }) : line

  it('counts what is kept against the cap, not what streamed: a turn that opened large files completes', async () => {
    const seen: number[] = []
    const result = await runCliProcess(node(images(6, 3)), { cwd: process.cwd(), timeoutMs: 0, retain: short, onLine: line => { seen.push(line.length) } })
    // 18 MiB streamed, and the observer saw every line whole.
    expect(seen.filter(length => length > 3 * 1024 * 1024)).toHaveLength(6)
    const lines = result.stdout.split('\n')
    expect(JSON.parse(lines[0]!)).toEqual({ type: 'init', session_id: 'session-1' })
    expect(lines.slice(1, 7).map(line => JSON.parse(line))).toEqual([1, 2, 3, 4, 5, 6].map(index => ({ type: 'user', index, data: '[not kept]' })))
    // The last line had no newline: kept too.
    expect(JSON.parse(lines[7]!)).toEqual({ type: 'result', structured: { status: 'done', index: 6 } })
    expect(result.stdoutTruncated).toBeUndefined()
  }, 60_000)

  it('still ends the turn when what is kept passes the cap', async () => {
    const error = await runCliProcess(node(images(4, 3)), { cwd: process.cwd(), timeoutMs: 0, retain: line => line }).then(() => undefined, caught => caught as AgentLimitError)
    expect(error).toBeInstanceOf(AgentLimitError)
    expect(error!.message).toBe('CLI output exceeded 8 MiB')
  }, 60_000)

  it('ends the turn when the observer that chooses fails', async () => {
    const error = await runCliProcess(node(images(1, 1)), { cwd: process.cwd(), timeoutMs: 0, retain: () => { throw new Error('cannot choose') } }).then(() => undefined, caught => caught as Error)
    expect(error?.message).toBe('cannot choose')
  }, 60_000)
})

describe('limitStopOf', () => {
  it('reads the typed limit from a limit error or a copy that kept it, and nothing else', () => {
    const limit = { reason: 'idle_timeout' as const, suspendedMs: 0, suspensions: 0 }
    expect(limitStopOf(new AgentLimitError('x', 'idle_timeout', limit))).toBe(limit)
    expect(limitStopOf(Object.assign(new AgentExecutionError('x', 'idle_timeout'), { limit }))).toBe(limit)
    expect(limitStopOf(new AgentExecutionError('x', 'idle_timeout'))).toBeUndefined()
    expect(limitStopOf({ limit: { reason: 'made-up' } })).toBeUndefined()
    expect(limitStopOf(undefined)).toBeUndefined()
  })
})

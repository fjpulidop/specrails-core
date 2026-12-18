import crossSpawn from 'cross-spawn'
import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { headlessEnvironment, projectCommandEnvironment, type LoginShellPathProbe } from '../pipeline/pipeline-state.js'
import { AgentExecutionError } from './executor-types.js'
import { AwakeWatch, suspendNote, type LivenessClock } from './liveness-clock.js'
import { AgentLimitError } from './limit-stop.js'

export interface CliInvocation { command: string; args: string[]; stdin?: string }
export interface CliDuplexControl { send(line: string): void; complete(): void }
/**
 * What a transport can tell the process runner about a turn beyond its output bytes.
 * `toolStarted`: the line just delivered to `onLine` announced a tool call. Until the
 * next output line the silence limit is `toolIdleTimeoutMs`. No CLI reports the end of
 * a tool call as such, so the next line (the tool's result, or the model going on) is
 * what ends the window. `activity`: a sign of life that is not process output.
 */
export interface CliLivenessControl { toolStarted(): void; activity(): void }
export type CliLimitEvent =
  /** The machine was suspended and resumed: the gap is not counted and the silence window restarted. */
  | { type: 'suspended_resume'; gapMs: number; suspendedMs: number; suspensions: number }
  /** Buffered output reached its cap; the middle of the stream is dropped from the result from here on. */
  | { type: 'output_truncated'; limitBytes: number }
export interface CliProcessOptions {
  cwd: string; signal?: AbortSignal; timeoutMs: number; idleTimeoutMs?: number; env?: NodeJS.ProcessEnv; onLine?: (line: string) => void; duplex?: (control: CliDuplexControl) => void
  /**
   * Silence allowed while a tool call is in flight (see `CliLivenessControl.toolStarted`).
   * Never shorter than `idleTimeoutMs`, never longer than `MAX_TOOL_IDLE_TIMEOUT_MS`.
   * Unset: a tool call in flight gets the plain idle limit, as before.
   */
  toolIdleTimeoutMs?: number
  /** Receives the liveness control once, before any output. */
  liveness?: (control: CliLivenessControl) => void
  /** Non-fatal limit facts, for the run's evidence. */
  onLimitEvent?: (event: CliLimitEvent) => void
  /**
   * What reaching the stdout cap does. `fail` (default): the turn ends with `output_limit`.
   * `truncate`: every line still reaches `onLine`, and the result keeps the first lines and a
   * rolling tail of whole lines (`stdoutTruncated`), so the terminal result line survives.
   * Only for callers that take totals from `onLine`, since the middle is gone.
   */
  outputOverflow?: 'fail' | 'truncate'
  /**
   * What the result keeps of each complete line of stdout; `onLine` still receives the line whole.
   * For streams whose lines can carry payloads nobody reads back from the result (a tool result with
   * the bytes of an image the agent opened): the cap then counts what is kept, not what streamed, so a
   * turn that only looked at large files does not end with `output_limit`. A single line is still
   * bounded (`CLI_LINE_LIMIT_BYTES`) and so is the whole stream (`CLI_STREAM_LIMIT_BYTES`).
   */
  retain?: (line: string) => string
  /** Time source of the limits; tests and sleep fixtures drive a manual one. */
  clock?: LivenessClock
}
export interface CliProcessResult {
  stdout: string; stderr: string; exitCode: number
  /** Set when `outputOverflow: 'truncate'` dropped the middle of stdout. */
  stdoutTruncated?: true; stdoutDroppedBytes?: number
  /** Machine suspend detected while the process ran (not counted against its limits). */
  suspendedMs?: number; suspensions?: number
}
export type CliProcessRunner = (invocation: CliInvocation, options: CliProcessOptions) => Promise<CliProcessResult>
/** Bytes of stdout a turn may buffer. */
export const CLI_OUTPUT_LIMIT_BYTES = 8 * 1024 * 1024
/** Bytes one line of stdout may hold while a caller's `retain` decides what to keep of it. */
export const CLI_LINE_LIMIT_BYTES = 64 * 1024 * 1024
/** First bytes of stdout a truncating turn always keeps (session and init lines). */
export const CLI_OUTPUT_HEAD_BYTES = 1024 * 1024
/** Bytes of stdout a truncating turn may stream in all before it is stopped as runaway output. */
export const CLI_STREAM_LIMIT_BYTES = 256 * 1024 * 1024
/** Hard ceiling of the silence a tool call in flight may keep. */
export const MAX_TOOL_IDLE_TIMEOUT_MS = 60 * 60_000
/** Margin a tool window adds over the longest check a role may run inside its turn. */
export const TOOL_IDLE_MARGIN_MS = 2 * 60_000
/**
 * The silence window for a turn with a tool call in flight: long enough for the longest
 * check the project allows (plus a margin), never shorter than the idle limit and never
 * longer than the hard ceiling. Without a known check it is the idle limit: a stuck tool
 * is not waited for longer than before. Pure.
 */
export function toolIdleWindowMs(idleTimeoutMs: number, longestCheckMs?: number): number {
  if (!(idleTimeoutMs > 0)) return 0
  const wanted = longestCheckMs !== undefined && Number.isFinite(longestCheckMs) && longestCheckMs > 0 ? longestCheckMs + TOOL_IDLE_MARGIN_MS : 0
  return Math.max(idleTimeoutMs, Math.min(wanted, MAX_TOOL_IDLE_TIMEOUT_MS))
}
const PROMPT_MARKER = '__SPECRAILS_KIMI_STDIN__'
const BOOTSTRAP = "const fs=require('node:fs');const u=require('node:url');const entry=process.argv[1];const i=process.argv.lastIndexOf('-p')+1;if(i<2||process.argv[i]!=='__SPECRAILS_KIMI_STDIN__')throw Error('Missing prompt marker');process.argv[i]=fs.readFileSync(0,'utf8');import(u.pathToFileURL(entry).href).catch(()=>{process.exitCode=1});"

/** Kimi print mode requires -p. Standard npm shims can transport even large prompts via stdin without cmd.exe parsing them. */
export function windowsKimiInvocation(invocation: CliInvocation, options: { env?: NodeJS.ProcessEnv; exists?: (file: string) => boolean; read?: (file: string) => string; node?: string } = {}): CliInvocation {
  const env = options.env ?? process.env, exists = options.exists ?? existsSync
  const search = Object.entries(env).reverse().find(([key]) => key.toLowerCase() === 'path')?.[1] ?? ''
  let binary: string | undefined
  for (const entry of search.split(';').map(value => value.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean)) {
    binary = ['kimi.cmd', 'kimi.bat', 'kimi.exe', 'kimi.com'].map(name => path.win32.join(entry, name)).find(exists)
    if (binary) break
  }
  if (!binary) throw new AgentExecutionError('Kimi executable was not found on Windows PATH', 'provider_not_found')
  if (/\.(cmd|bat)$/i.test(binary)) {
    const shim = (options.read ?? (file => readFileSync(file, 'utf8')))(binary)
    const entry = /%dp0%[\\/]([^"\r\n]*?\.(?:mjs|cjs|js))["']?\s+%\*/i.exec(shim)?.[1]
    if (!entry) throw new AgentExecutionError('Unsupported Kimi Windows shim; install the standard npm distribution or a native executable', 'unsupported_windows_shim')
    const localNode = path.win32.join(path.win32.dirname(binary), 'node.exe')
    // process.execPath can be the Desktop pkg sidecar, not a Node interpreter.
    const nodeBinary = options.node ?? (exists(localNode) ? localNode : 'node')
    const args = [...invocation.args], index = args.indexOf('-p') + 1
    if (index === 0) return { command: nodeBinary, args: [path.win32.join(path.win32.dirname(binary), entry), ...args], stdin: invocation.stdin }
    const prompt = args[index]
    args[index] = PROMPT_MARKER
    return { command: nodeBinary, args: ['-e', BOOTSTRAP, path.win32.join(path.win32.dirname(binary), entry), ...args], stdin: prompt }
  }
  if (JSON.stringify(invocation.args).length + binary.length > 28_000) throw new AgentExecutionError('Kimi prompt exceeds the native Windows command line limit; use the standard npm Kimi installation', 'windows_argument_limit')
  return { ...invocation, command: binary }
}
export function cliProcessEnvironment(base: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const env = { ...base }
  // A nested invocation must not accidentally inherit the surrounding workflow's transport.
  delete env.CLAUDECODE
  delete env.SPECRAILS_INVOCATION_ID
  if (platform === 'win32') {
    for (const name of ['SystemRoot', 'windir', 'ComSpec', 'PATH']) {
      const aliases = Object.keys(env).filter(key => key.toLowerCase() === name.toLowerCase())
      // Match cross-spawn's last-defined alias precedence, then supply one key
      // to both executable lookup and the Windows child's environment block.
      const value = aliases.length ? env[aliases[aliases.length - 1]] : undefined
      for (const key of aliases) delete env[key]
      if (value !== undefined) env[name] = value
    }
    env.SystemRoot ??= env.windir ?? 'C:\\Windows'
    env.windir ??= env.SystemRoot
    env.ComSpec ??= path.win32.join(env.SystemRoot, 'System32', 'cmd.exe')
  }
  return env
}
/**
 * The environment of a process an agent run starts: transport-clean, headless
 * (see `headlessEnvironment`) and with the same PATH as the project's own
 * installs and verification (see `projectCommandEnvironment`). An agent whose
 * shell finds another Node than verification rebuilds native addons for the
 * wrong ABI, and every check that loads them then fails.
 */
export function agentProcessEnvironment(base: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform, probe?: LoginShellPathProbe): NodeJS.ProcessEnv {
  return cliProcessEnvironment(headlessEnvironment(projectCommandEnvironment(base, { platform, ...(probe ? { probe } : {}) })), platform)
}
/**
 * Signal a child started detached (on POSIX it leads its own process group)
 * together with what it started. POSIX: the signal goes to the group, or to the
 * process alone when it leads none. Windows has neither groups nor POSIX
 * signals: taskkill /T ends the tree, forced (/F) for SIGKILL.
 */
export function signalProcessTree(pid: number, signal: NodeJS.Signals, options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {}): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 1) return Promise.resolve()
  if ((options.platform ?? process.platform) === 'win32') {
    const env = options.env ?? process.env
    const taskkill = path.win32.join(env.SystemRoot ?? env.windir ?? 'C:\\Windows', 'System32', 'taskkill.exe')
    return new Promise<void>(done => { execFile(taskkill, ['/PID', String(pid), '/T', ...(signal === 'SIGKILL' ? ['/F'] : [])], { windowsHide: true, timeout: 10_000 }, () => done()) })
  }
  try { process.kill(-pid, signal) } catch { try { process.kill(pid, signal) } catch { /* exited */ } }
  return Promise.resolve()
}
export const runCliProcess: CliProcessRunner = async (raw, options) => {
  if (options.signal?.aborted) throw new AgentExecutionError('Agent cancelled', 'aborted')
  for (const value of [options.timeoutMs, options.idleTimeoutMs, options.toolIdleTimeoutMs]) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0 || value > 2_147_483_647)) throw new AgentExecutionError('Invalid process timeout', 'invalid_limit')
  }
  const env = agentProcessEnvironment(options.env ?? process.env)
  const invocation = process.platform === 'win32' && raw.command === 'kimi' ? windowsKimiInvocation(raw, { env }) : raw
  const idleLimitMs = options.idleTimeoutMs ?? 0
  // A tool window only ever extends the idle limit, within the hard ceiling.
  const toolLimitMs = idleLimitMs > 0 ? Math.max(idleLimitMs, Math.min(options.toolIdleTimeoutMs ?? 0, MAX_TOOL_IDLE_TIMEOUT_MS)) : 0
  const truncating = options.outputOverflow === 'truncate'
  const retain = options.retain
  return new Promise<CliProcessResult>((resolve, reject) => {
    const child = crossSpawn(invocation.command, invocation.args, { cwd: options.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true, detached: process.platform !== 'win32' })
    let stdout = '', stderr = '', pending = '', failure: Error | undefined, completed = false
    // Truncating mode: `head` is kept for good, `stdout` becomes the rolling tail.
    let head = '', stdoutBytes = 0, streamedBytes = 0, droppedBytes = 0, truncated = false
    let toolInFlight = false
    const decoder = new StringDecoder('utf8')
    let termination: Promise<void> | undefined
    const terminate = (): void => {
      if (termination || !child.pid) return
      const pid = child.pid
      termination = process.platform === 'win32'
        ? new Promise<void>(done => {
          const taskkill = path.win32.join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe')
          execFile(taskkill, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, env, timeout: 10_000 }, () => { try { child.kill('SIGKILL') } catch { /* exited */ } done() })
        })
        : Promise.resolve().then(() => { try { process.kill(-pid, 'SIGKILL') } catch { try { child.kill('SIGKILL') } catch { /* exited */ } } })
    }
    const fail = (error: Error): void => { failure ??= error; watch.stop(); terminate() }
    const abort = (): void => fail(new AgentExecutionError('Agent cancelled', 'aborted'))
    const notify = (event: CliLimitEvent): void => { try { options.onLimitEvent?.(event) } catch { /* observer */ } }
    // Both limits count awake time: a suspended machine neither idles nor spends the budget.
    const watch = new AwakeWatch({
      clock: options.clock, totalLimitMs: options.timeoutMs, idleLimitMs,
      onResume: resume => notify({ type: 'suspended_resume', gapMs: Math.round(resume.gapMs), suspendedMs: Math.round(resume.suspendedMs), suspensions: resume.suspensions }),
      onLimit: limit => {
        const facts = { limitMs: limit.limitMs, awakeMs: Math.round(limit.awakeMs), silentMs: Math.round(limit.silentSinceActivityMs), suspendedMs: Math.round(limit.suspendedMs), suspensions: limit.suspensions }
        if (limit.kind === 'total') { fail(new AgentLimitError(`Agent reached the total execution limit (${options.timeoutMs} ms)${suspendNote(limit)}`, 'timeout', { reason: 'total_timeout', ...facts })); return }
        const inTool = toolInFlight && toolLimitMs > 0
        fail(new AgentLimitError(`Agent produced no output for ${limit.limitMs} ms${inTool ? ' while a tool call was in flight' : ''} (idle timeout)${suspendNote(limit)}`, 'idle_timeout', { reason: inTool ? 'tool_idle_timeout' : 'idle_timeout', ...facts, afterResume: limit.afterResume, toolInFlight: inTool }))
      },
    })
    const setTool = (inFlight: boolean): void => {
      if (toolInFlight === inFlight) return
      toolInFlight = inFlight
      if (toolLimitMs > idleLimitMs) watch.setIdleLimit(inFlight ? toolLimitMs : idleLimitMs)
    }
    const activity = (): void => { if (!failure) watch.activity() }
    const outputLimit = (reason: 'output_limit' | 'stream_limit', message: string, limitBytes: number): void => {
      const state = watch.snapshot()
      fail(new AgentLimitError(message, 'output_limit', { reason, limitBytes, awakeMs: Math.round(state.awakeMs), suspendedMs: Math.round(state.suspendedMs), suspensions: state.suspensions }))
    }
    /** Keeps the first whole lines and a rolling tail of whole lines within the cap. False: one line alone exceeds it. */
    const truncate = (): boolean => {
      if (!truncated) {
        const cut = stdout.lastIndexOf('\n', CLI_OUTPUT_HEAD_BYTES)
        // Cut by characters: the head is about one mebibyte of whole lines, and the tail budget below is what is left of the cap.
        head = cut < 0 ? '' : stdout.slice(0, cut + 1)
        stdout = stdout.slice(head.length)
        truncated = true
        notify({ type: 'output_truncated', limitBytes: CLI_OUTPUT_LIMIT_BYTES })
      }
      const headBytes = Buffer.byteLength(head)
      // Trim with slack, so the tail is measured once per slack of input and not per chunk.
      const budget = CLI_OUTPUT_LIMIT_BYTES - headBytes, target = Math.max(0, budget - CLI_OUTPUT_HEAD_BYTES)
      let tailBytes = Buffer.byteLength(stdout)
      while (tailBytes > target) {
        const newline = stdout.indexOf('\n', Math.min(stdout.length - 1, Math.max(0, tailBytes - target - 1)))
        if (newline < 0 || newline === stdout.length - 1) break
        stdout = stdout.slice(newline + 1)
        const left = Buffer.byteLength(stdout)
        droppedBytes += tailBytes - left
        tailBytes = left
      }
      stdoutBytes = headBytes + tailBytes
      return stdoutBytes <= CLI_OUTPUT_LIMIT_BYTES
    }
    /** Adds what the caller keeps of a complete line to the result. False: the kept output passed the cap. */
    const keep = (line: string, rawLine: string): boolean => {
      let kept: string
      try { kept = retain!(line) } catch (error) { fail(error instanceof Error ? error : new Error('CLI stream observer failed')); return false }
      // An untouched line keeps its own line ending; a shortened one gets a plain newline.
      const text = kept === line ? rawLine : kept + '\n'
      stdout += text; stdoutBytes += Buffer.byteLength(text)
      if (stdoutBytes <= CLI_OUTPUT_LIMIT_BYTES) return true
      if (!truncating) { outputLimit('output_limit', 'CLI output exceeded 8 MiB', CLI_OUTPUT_LIMIT_BYTES); return false }
      if (!truncate()) { outputLimit('output_limit', 'CLI output exceeded 8 MiB in a single line', CLI_OUTPUT_LIMIT_BYTES); return false }
      return true
    }
    watch.start()
    options.signal?.addEventListener('abort', abort, { once: true })
    if (options.signal?.aborted) abort()
    child.stdout?.on('data', (chunk: Buffer) => {
      if (failure) return
      activity()
      const text = decoder.write(chunk)
      pending += text
      streamedBytes += chunk.length
      // With `retain` the result is built line by line below, from what the caller keeps of each.
      if (!retain) { stdout += text; stdoutBytes += chunk.length }
      else {
        if (streamedBytes > CLI_STREAM_LIMIT_BYTES) { outputLimit('stream_limit', `CLI output exceeded ${CLI_STREAM_LIMIT_BYTES / (1024 * 1024)} MiB in one turn and was stopped`, CLI_STREAM_LIMIT_BYTES); return }
        if (pending.length > CLI_LINE_LIMIT_BYTES) { outputLimit('output_limit', `CLI output exceeded ${CLI_LINE_LIMIT_BYTES / (1024 * 1024)} MiB in a single line`, CLI_LINE_LIMIT_BYTES); return }
      }
      if (stdoutBytes > CLI_OUTPUT_LIMIT_BYTES) {
        if (!truncating) { outputLimit('output_limit', 'CLI output exceeded 8 MiB', CLI_OUTPUT_LIMIT_BYTES); return }
        if (streamedBytes > CLI_STREAM_LIMIT_BYTES) { outputLimit('stream_limit', `CLI output exceeded ${CLI_STREAM_LIMIT_BYTES / (1024 * 1024)} MiB in one turn and was stopped`, CLI_STREAM_LIMIT_BYTES); return }
        if (!truncate()) { outputLimit('output_limit', 'CLI output exceeded 8 MiB in a single line', CLI_OUTPUT_LIMIT_BYTES); return }
      }
      for (;;) {
        const newline = pending.indexOf('\n')
        if (newline < 0) break
        const rawLine = pending.slice(0, newline + 1)
        const line = pending.slice(0, newline).replace(/\r$/, ''); pending = pending.slice(newline + 1)
        if (retain && !keep(line, rawLine)) return
        // Any line after a tool start means the tool returned or the model moved on.
        if (line) setTool(false)
        try { options.onLine?.(line) } catch (error) { fail(error instanceof Error ? error : new Error('CLI stream observer failed')) }
      }
    })
    child.stderr?.on('data', (chunk: Buffer) => { activity(); stderr = (stderr + chunk.toString('utf8')).slice(-32_768) })
    child.stdin?.on('error', () => { /* EPIPE is resolved by the process close result. */ })
    child.once('error', error => { failure ??= new AgentExecutionError(`Cannot launch ${raw.command}: ${error.message}`, 'provider_spawn_error') })
    child.once('close', (code) => {
      const state = watch.snapshot()
      watch.stop(); options.signal?.removeEventListener('abort', abort)
      void (termination ?? Promise.resolve()).then(() => {
        if (failure) { reject(failure); return }
        // A last line with no newline: kept as the caller keeps any other.
        if (retain && pending) { try { stdout += retain(pending) } catch { stdout += pending } }
        try { if (pending) options.onLine?.(pending) } catch (error) { reject(error); return }
        resolve({
          stdout: head + stdout, stderr, exitCode: completed ? 0 : code ?? -1,
          ...(truncated ? { stdoutTruncated: true as const, stdoutDroppedBytes: droppedBytes } : {}),
          ...(state.suspensions ? { suspendedMs: Math.round(state.suspendedMs), suspensions: state.suspensions } : {}),
        })
      })
    })
    if (options.liveness) {
      try { options.liveness({ toolStarted: () => { if (!failure) setTool(true) }, activity }) } catch (error) { fail(error instanceof Error ? error : new Error('Liveness initialization failed')) }
    }
    if (options.duplex) {
      try {
        options.duplex({ send: line => { if (!failure && !completed) child.stdin?.write(line + '\n', 'utf8') }, complete: () => { completed = true; terminate() } })
      } catch (error) { fail(error instanceof Error ? error : new Error('Duplex initialization failed')) }
    } else child.stdin?.end(invocation.stdin ?? '', 'utf8')
  })
}

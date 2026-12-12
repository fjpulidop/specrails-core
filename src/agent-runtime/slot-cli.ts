import crossSpawn from 'cross-spawn'
import type { ChildProcess } from 'node:child_process'
import os from 'node:os'
import { isatty } from 'node:tty'
import { signalProcessTree } from './cli-process.js'
import {
  MACHINE_SLOT_SCOPE, SLOT_LABEL_ENV, SlotUsageError, SlotWaitTimeoutError, acquireSlots, releaseStaleSlots, slotStatus,
  type SlotHolderInfo, type SlotLease, type SlotQueueEvent, type SlotStatusReport,
} from './execution-slots.js'

/**
 * `specrails-core slot …`: run a command within execution slots, and inspect or
 * clean the slot store. See docs/execution-slots.md.
 */
export const SLOT_EXIT_CODES = {
  /** Bad arguments (sysexits EX_USAGE). */
  usage: 64,
  /** Core itself failed before the command ran (EX_SOFTWARE). */
  internal: 70,
  /** The longest wait passed before every slot was free (EX_TEMPFAIL). */
  maxWait: 75,
  notExecutable: 126,
  notFound: 127,
} as const

const USAGE = [
  'Usage:',
  '  specrails-core slot run <class[,class…]> [--scope <slug|machine>] [--max-wait <seconds>] [--label <text>] -- <command> [args…]',
  '  specrails-core slot status [--json]',
  '  specrails-core slot release --stale [--json]',
  '',
  'run      Take one slot of each class (in sorted order, first come first served), run the command in its own',
  '         process group, forward signals to it and release the slots when it ends. Progress goes to stderr.',
  '         A bare class is looked up in --scope (or SPECRAILS_SLOT_SCOPE), then in "machine"; "<scope>/<class>" names',
  '         one exactly. An undeclared class runs at once with a warning. Inside a command that already holds a class,',
  '         asking for it again passes through.',
  'status   Declared classes, their holders and their queues.',
  'release  --stale removes what dead processes left behind; live holders are never touched.',
  '',
  'Exit status of run: the command\'s own (128+n when signal n ended it), 75 when --max-wait passed,',
  '64 on bad arguments, 126/127 when the command cannot start, 70 on an internal error.',
  '',
].join('\n')

export interface SlotCliIo {
  stdout: (text: string) => void
  stderr: (text: string) => void
  env: NodeJS.ProcessEnv
}

export async function runSlotCli(argv: readonly string[], overrides: Partial<SlotCliIo> = {}): Promise<number> {
  const io: SlotCliIo = {
    stdout: overrides.stdout ?? (text => { process.stdout.write(text) }),
    stderr: overrides.stderr ?? (text => { process.stderr.write(text) }),
    env: overrides.env ?? process.env,
  }
  const [command, ...rest] = argv
  try {
    switch (command) {
      case 'run': return await runCommand(rest, io)
      case 'status': return statusCommand(rest, io)
      case 'release': return releaseCommand(rest, io)
      case undefined: case 'help': case '--help': case '-h':
        io.stdout(USAGE)
        return 0
      default:
        throw new SlotUsageError(`unknown slot command "${command}"`)
    }
  } catch (error) {
    if (error instanceof SlotUsageError) {
      io.stderr(`slot: ${error.message}\n${USAGE}`)
      return SLOT_EXIT_CODES.usage
    }
    io.stderr(`slot: ${(error as Error).message ?? String(error)}\n`)
    return SLOT_EXIT_CODES.internal
  }
}

interface RunArguments { classes: string[]; scope?: string; maxWaitMs?: number; label?: string; command: string[] }

/** Wrapper options come before the command: after `--`, or from the first word after the classes. */
export function parseRunArguments(args: readonly string[]): RunArguments {
  const separator = args.indexOf('--')
  const head = separator >= 0 ? args.slice(0, separator) : [...args]
  let command = separator >= 0 ? args.slice(separator + 1) : []
  let classes: string | undefined
  const parsed: Partial<RunArguments> = {}
  for (let index = 0; index < head.length; index++) {
    const token = head[index]!
    if (token.startsWith('--')) {
      const equals = token.indexOf('=')
      const flag = equals >= 0 ? token.slice(0, equals) : token
      const value = equals >= 0 ? token.slice(equals + 1) : head[++index]
      if (value === undefined) throw new SlotUsageError(`${flag} needs a value`)
      if (flag === '--max-wait') {
        const secondsValue = Number(value)
        if (value.trim() === '' || !Number.isFinite(secondsValue) || secondsValue < 0) throw new SlotUsageError(`--max-wait takes a number of seconds, 0 or more (got "${value}")`)
        parsed.maxWaitMs = Math.round(secondsValue * 1000)
      } else if (flag === '--label') parsed.label = value
      else if (flag === '--scope') parsed.scope = value
      else throw new SlotUsageError(`unknown option ${flag}`)
      continue
    }
    if (classes === undefined) { classes = token; continue }
    if (separator >= 0) throw new SlotUsageError(`unexpected "${token}" before --`)
    command = head.slice(index)
    break
  }
  if (classes === undefined) throw new SlotUsageError('name the slot classes: slot run <class[,class…]> -- <command>')
  const names = classes.split(',').map(name => name.trim())
  if (names.some(name => !name)) throw new SlotUsageError(`empty class name in "${classes}"`)
  if (!command.length) throw new SlotUsageError('name the command to run after --')
  return { ...parsed, classes: names, command }
}

const display = (key: string): string => key.startsWith(`${MACHINE_SLOT_SCOPE}/`) ? key.slice(MACHINE_SLOT_SCOPE.length + 1) : key
const pad = (value: number): string => String(value).padStart(2, '0')

function clock(iso: string): string {
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? iso || 'an unknown time' : `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function elapsed(iso: string, now = Date.now()): string {
  const ms = now - new Date(iso).getTime()
  if (!Number.isFinite(ms) || ms < 0) return ''
  const total = Math.round(ms / 1000)
  const hours = Math.floor(total / 3600), minutes = Math.floor((total % 3600) / 60), secondsLeft = total % 60
  return hours ? `${hours}h ${minutes}m` : minutes ? `${minutes}m ${secondsLeft}s` : `${secondsLeft}s`
}

function since(iso: string): string {
  const duration = elapsed(iso)
  return `since ${clock(iso)}${duration ? ` (${duration})` : ''}`
}

function holderName(holder: { label?: string; pid?: number }): string {
  return holder.label ? holder.label : `pid ${holder.pid ?? '?'}`
}

function holdersText(holders: readonly SlotHolderInfo[]): string {
  if (!holders.length) return 'a slot is being handed over'
  const shown = holders.slice(0, 3).map(holder => `${holderName(holder)} ${since(holder.since)}`)
  return `held by ${shown.join(', ')}${holders.length > shown.length ? ` and ${holders.length - shown.length} more` : ''}`
}

export function queueLine(event: SlotQueueEvent): string {
  return `slot: waiting for ${display(event.class)}: position ${event.position}/${event.waiting}, ${holdersText(event.holders)}\n`
}

function commandLabel(command: readonly string[]): string {
  const text = command.join(' ').replace(/\s+/g, ' ').trim()
  return text.length > 120 ? `${text.slice(0, 119)}…` : text
}

function signalExitCode(signal: NodeJS.Signals | null | undefined): number {
  return 128 + ((signal ? os.constants.signals[signal] : undefined) ?? 15)
}

const FORWARDED_SIGNALS: NodeJS.Signals[] = process.platform === 'win32' ? ['SIGINT', 'SIGBREAK', 'SIGTERM'] : ['SIGINT', 'SIGTERM', 'SIGHUP']

async function runCommand(args: readonly string[], io: SlotCliIo): Promise<number> {
  const parsed = parseRunArguments(args)
  const label = parsed.label?.trim() || io.env[SLOT_LABEL_ENV]?.trim() || commandLabel(parsed.command)
  const controller = new AbortController()
  let child: ChildProcess | undefined
  let pendingSignal: NodeJS.Signals | undefined
  let forwarded = 0
  const onSignal = (signal: NodeJS.Signals): void => {
    if (!child?.pid) { pendingSignal ??= signal; controller.abort(); return }
    forwarded++
    if (process.platform !== 'win32') { void signalProcessTree(child.pid, signal); return }
    // Windows delivers Ctrl+C to every process of the console, the command included: only a repeat forces the tree down.
    if (signal === 'SIGINT' && forwarded === 1) return
    void signalProcessTree(child.pid, 'SIGKILL', { env: io.env })
  }
  const handlers = FORWARDED_SIGNALS.map(signal => { const handler = (): void => onSignal(signal); process.on(signal, handler); return [signal, handler] as const })
  const reported = new Set<string>()
  try {
    let lease: SlotLease
    try {
      lease = await acquireSlots(parsed.classes, {
        env: io.env, signal: controller.signal, label,
        ...(parsed.scope !== undefined ? { scope: parsed.scope } : {}),
        ...(parsed.maxWaitMs !== undefined ? { maxWaitMs: parsed.maxWaitMs } : {}),
        onQueue: event => { reported.add(event.class); io.stderr(queueLine(event)) },
        onWarning: message => io.stderr(`slot: ${message}\n`),
      })
    } catch (error) {
      if (error instanceof SlotWaitTimeoutError) {
        io.stderr(`slot: ${error.message.replace(error.slotClass, display(error.slotClass))}\n`)
        return SLOT_EXIT_CODES.maxWait
      }
      if ((error as Error).name === 'AbortError') return signalExitCode(pendingSignal)
      throw error
    }
    try {
      for (const entry of lease.entries) {
        if (entry.outcome === 'held' && reported.has(entry.class)) io.stderr(`slot: acquired ${display(entry.class)} after ${Math.round(entry.waitedMs / 1000)} s\n`)
      }
      // A signal that arrived while the last slot was being granted: never start the command.
      if (pendingSignal) return signalExitCode(pendingSignal)
      return await runChild(parsed.command, lease, io, started => { child = started })
    } finally {
      lease.release()
    }
  } finally {
    for (const [signal, handler] of handlers) process.off(signal, handler)
  }
}

function runChild(command: readonly string[], lease: SlotLease, io: SlotCliIo, onStart: (child: ChildProcess) => void): Promise<number> {
  const posix = process.platform !== 'win32'
  return new Promise<number>(resolve => {
    let settled = false
    const settle = (code: number): void => { if (!settled) { settled = true; resolve(code) } }
    const cannotStart = (error: Error): void => {
      io.stderr(`slot: cannot start ${command[0]}: ${error.message}\n`)
      settle((error as NodeJS.ErrnoException).code === 'EACCES' ? SLOT_EXIT_CODES.notExecutable : SLOT_EXIT_CODES.notFound)
    }
    let child: ChildProcess
    try {
      child = crossSpawn(command[0]!, command.slice(1), {
        // The command leads its own process group, so the slot stays held while any of it runs.
        // A background group that reads the terminal would be stopped, so a terminal stdin is not passed on.
        stdio: [posix && isatty(0) ? 'ignore' : 'inherit', 'inherit', 'inherit'],
        env: lease.childEnvironment(io.env),
        detached: posix,
        shell: false,
        windowsHide: true,
      })
    } catch (error) { cannotStart(error as Error); return }
    child.once('error', cannotStart)
    child.once('exit', (code, signal) => settle(code ?? signalExitCode(signal)))
    if (child.pid) {
      lease.attachChild(child.pid, { group: posix })
      onStart(child)
    }
  })
}

function parseFlags(args: readonly string[], allowed: readonly string[]): Set<string> {
  const flags = new Set<string>()
  for (const token of args) {
    if (!allowed.includes(token)) throw new SlotUsageError(`unexpected "${token}"`)
    flags.add(token)
  }
  return flags
}

function statusCommand(args: readonly string[], io: SlotCliIo): number {
  const flags = parseFlags(args, ['--json'])
  const report = slotStatus({ env: io.env })
  io.stdout(flags.has('--json') ? JSON.stringify({ type: 'slot-status', ...report }) + '\n' : statusText(report))
  return 0
}

export function statusText(report: SlotStatusReport, now = Date.now()): string {
  if (!report.classes.length) return `No execution slot classes in ${report.root}.\n`
  const lines = [`Execution slots in ${report.root}`]
  for (const entry of report.classes) {
    const name = entry.scope === MACHINE_SLOT_SCOPE ? `${entry.name} (machine)` : entry.key
    const live = entry.holders.filter(holder => holder.state !== 'stale').length
    const waiting = entry.queue.filter(waiter => waiter.state === 'waiting').length
    if (!entry.declared) lines.push(`${name}: not declared${entry.problem ? ` (${entry.problem})` : ''}${live || waiting ? `, ${live} held, ${waiting} waiting` : ''}`)
    else lines.push(`${name}: ${live}/${entry.capacity} held, ${waiting} waiting${entry.maxWaitSec !== undefined ? `, max wait ${entry.maxWaitSec} s` : ''}`)
    const bySlot = new Map(entry.holders.map(holder => [holder.slot, holder]))
    const slots = Math.max(entry.capacity ?? 0, ...entry.holders.map(holder => holder.slot + 1))
    for (let slot = 0; slot < slots; slot++) {
      const holder = bySlot.get(slot)
      if (!holder) { lines.push(`  slot-${slot}  free`); continue }
      if (holder.state === 'pending') { lines.push(`  slot-${slot}  being taken`); continue }
      const who = `pid ${holder.pid}${holder.childPid && holder.childPid !== holder.pid ? `, command pid ${holder.childPid}` : ''}${holder.host && holder.host !== os.hostname() ? ` on ${holder.host}` : ''}`
      const duration = elapsed(holder.since ?? '', now)
      lines.push(`  slot-${slot}  ${holder.state === 'stale' ? 'STALE ' : ''}${holderName(holder)} (${who}) since ${clock(holder.since ?? '')}${duration ? ` (${duration})` : ''}`)
    }
    for (const waiter of entry.queue) {
      const duration = elapsed(waiter.since, now)
      lines.push(`  ${waiter.position === null ? 'stale' : `${waiter.position}.`}  ${holderName(waiter)} (pid ${waiter.pid}) waiting since ${clock(waiter.since)}${duration ? ` (${duration})` : ''}`)
    }
  }
  return lines.join('\n') + '\n'
}

function releaseCommand(args: readonly string[], io: SlotCliIo): number {
  const flags = parseFlags(args, ['--stale', '--json'])
  if (!flags.has('--stale')) throw new SlotUsageError('slot release only removes what dead processes left: pass --stale (a live holder releases its own slots)')
  const result = releaseStaleSlots({ env: io.env })
  if (flags.has('--json')) io.stdout(JSON.stringify({ type: 'slot-release', ...result }) + '\n')
  else if (!result.removed.length) io.stdout('Nothing stale.\n')
  else for (const entry of result.removed) io.stdout(`removed ${entry.kind} ${display(entry.class)}${entry.slot !== undefined ? ` slot-${entry.slot}` : ''}${entry.pid !== undefined ? ` (pid ${entry.pid}${entry.label ? `, ${entry.label}` : ''})` : ''}\n`)
  return 0
}

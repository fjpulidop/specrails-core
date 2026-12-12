import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, watch, writeFileSync, type FSWatcher } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isSessionScopeKey, specrailsHome } from '../shared/specrails-home.js'

/**
 * Execution slots: a small number of turns of a named kind of work, shared by
 * every process on the machine (any project, any host window, any agent).
 *
 * A host declares a class (`<root>/<scope>/<class>/class.json`, capacity 1-16)
 * and a process that is about to start that kind of work takes one of its slots
 * first, waiting in arrival order while all are held. Nothing here knows what a
 * class stands for: the host names the classes and the commands that use them.
 *
 * Layout under the root (`<home>/.specrails/execution-slots`, or
 * `SPECRAILS_SLOTS_ROOT`):
 *
 *   <scope>/<class>/class.json          {name, capacity, scope, maxWaitSec?}, written by the host
 *   <scope>/<class>/slot-<n>/owner.json the holder: {pid, host, since, label?, token, childPid?, pgid?}
 *   <scope>/<class>/queue/<ts>-<pid>-<n>.json  one ticket per waiter, in arrival order
 *   <scope>/<class>/.bell               rewritten in place whenever a slot or a ticket goes away
 *
 * `scope` is a project slug or `machine`.
 *
 * - A slot is a directory created atomically (`mkdir`); its owner file names the
 *   holding process. A waiter takes a slot only when its ticket's position in the
 *   queue is below the number of free slots, so slots go out first come, first
 *   served, whatever the timing of the wake-ups.
 * - Waiters wake through `fs.watch` on the class's bell file, which every release,
 *   reclaim and ticket removal rewrites, and poll every 2 s besides: a crash
 *   changes no file. A file, not the directory: on macOS a watched directory goes
 *   through FSEvents, whose teardown can block a process for seconds (and hold
 *   its exit), while a watched file uses kqueue and costs nothing to close.
 * - A holder is alive while its process lives OR, once it started its command,
 *   while that command's process group lives (Windows: the command or a process it
 *   started directly). A wrapper killed with SIGKILL while its command runs keeps
 *   the slot; the slot is reclaimed when both are gone. A holder on another host
 *   that shares the home directory is never judged.
 * - Several classes are always taken in sorted order (`scope/class`), so two
 *   processes that ask for the same classes in different orders never deadlock.
 * - A process inside a holder of a class passes through instead of waiting for
 *   its own enclosing work: its environment carries the holder's token (set for
 *   every command a lease starts, see `childEnvironment`), or it descends from
 *   the command the holder runs. Descending from the holder process alone is not
 *   enough: a host process that holds a slot in-process also starts unrelated
 *   work, which hands the token on explicitly when it belongs inside.
 * - Release is idempotent, removes only the slot this lease took, and also runs
 *   on process exit; a process that dies without it is reclaimed by liveness.
 */
export const SLOTS_ROOT_ENV = 'SPECRAILS_SLOTS_ROOT'
/** Default scope for unqualified class names (a project slug); `machine` is always searched after it. */
export const SLOT_SCOPE_ENV = 'SPECRAILS_SLOT_SCOPE'
/** Slots the enclosing work holds, `<scope>/<class>@<token>[,…]`; set for the command a lease runs. */
export const SLOT_HELD_ENV = 'SPECRAILS_SLOT_HELD'
/** Default holder label for `slot run` when `--label` is not given. */
export const SLOT_LABEL_ENV = 'SPECRAILS_SLOT_LABEL'
export const MACHINE_SLOT_SCOPE = 'machine'
export const MAX_SLOT_CAPACITY = 16
export const SLOT_POLL_MS = 2_000
export const SLOT_CLASS_FILE = 'class.json'

const OWNER_FILE = 'owner.json'
const QUEUE_DIR = 'queue'
const BELL_FILE = '.bell'
const SLOT_DIR = /^slot-(\d+)$/
const LEFTOVER = /^(?:slot-\d+\.(?:reclaim|release)-.+|\..+\.tmp)$/
const CLASS_NAME = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/
const HELD_ENTRY = /^([a-z0-9-]+\/[a-z0-9-]+)@([a-f0-9]{8,64})$/
/** A slot directory with no owner file yet is being taken; after this long it was abandoned. */
const UNCLAIMED_GRACE_MS = 30_000
/** Temporary files and tombstones a crash left behind. */
const LEFTOVER_GRACE_MS = 60_000
const LABEL_MAX = 200
const RELEASE_RETRIES = 20

export interface SlotClassDeclaration {
  name: string
  /** Slots of the class, 1-16. */
  capacity: number
  /** A project slug or `machine`. */
  scope: string
  /** Default longest wait, in seconds, of an acquisition that names this class. */
  maxWaitSec?: number
}

export interface SlotClassRef { scope: string; name: string }

/** A holder (owner.json) or a waiter (queue ticket). Records written by older Cores carry only pid, host, since and label. */
export interface SlotOwnerRecord {
  pid: number
  host: string
  since: string
  label?: string
  /** Identifies the lease: release and nested pass-through compare it. */
  token?: string
  /** The command the holder started; with `pgid` (POSIX) its process group. */
  childPid?: number
  pgid?: number
}

/** How a process is judged alive. Injectable so every platform branch can be tested anywhere. */
export interface SlotProbes {
  host: string
  platform: NodeJS.Platform
  /** The process exists (a process we may not signal counts). */
  pidAlive(pid: number): boolean
  /** POSIX: some process of the group exists. */
  groupAlive(pgid: number): boolean
  /** Windows: a live process was started by `pid` (which may be gone). */
  descendantsAlive(pid: number): boolean
  /** Ancestors of this process. */
  ancestors(): ReadonlySet<number>
}

export interface SlotHolderInfo { slot: number; pid: number; host: string; since: string; label?: string; childPid?: number; pgid?: number }

export interface SlotQueueEvent {
  /** `<scope>/<class>`. */
  class: string
  /** 1-based position of this waiter among the live tickets. */
  position: number
  /** Live tickets, this one included. */
  waiting: number
  capacity: number
  holders: SlotHolderInfo[]
  waitedMs: number
}

/** A malformed class name, scope or declaration. */
export class SlotUsageError extends Error {
  constructor(message: string) { super(message); this.name = 'SlotUsageError' }
}

/** The acquisition waited for its longest allowed wait. */
export class SlotWaitTimeoutError extends Error {
  readonly code = 'slot_max_wait'
  constructor(public readonly slotClass: string, public readonly waitedMs: number, public readonly maxWaitMs: number) {
    super(`gave up waiting for ${slotClass} after ${seconds(waitedMs)} s (max wait ${seconds(maxWaitMs)} s)`)
    this.name = 'SlotWaitTimeoutError'
  }
}

function seconds(ms: number): string { return String(Math.round(ms / 100) / 10) }

function abortError(message: string): Error {
  const error = new Error(message)
  error.name = 'AbortError'
  return error
}

function errorCode(error: unknown): string | undefined { return (error as NodeJS.ErrnoException | undefined)?.code }

/** Wake the class's waiters: rewritten in place, so a watcher on the file (kqueue, inotify, Windows) keeps seeing it. */
function ringBell(classDir: string): void {
  try { writeFileSync(path.join(classDir, BELL_FILE), String(Date.now())) } catch { /* waiters still poll */ }
}

// ---------------------------------------------------------------------------
// Liveness

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (error) { return errorCode(error) === 'EPERM' }
}

function groupAlive(pgid: number): boolean {
  // -1 would address every process we may signal.
  if (process.platform === 'win32' || !Number.isInteger(pgid) || pgid <= 1) return false
  try { process.kill(-pgid, 0); return true } catch (error) { return errorCode(error) === 'EPERM' }
}

type ProcessTable = Map<number, number>
let tableCache: { at: number; table: ProcessTable | null } | undefined

/** pid → parent pid of every process, from one `ps` (POSIX) or CIM query (Windows); null when unavailable. */
function processTable(maxAgeMs = 5_000): ProcessTable | null {
  if (tableCache && Date.now() - tableCache.at < maxAgeMs) return tableCache.table
  const result = process.platform === 'win32'
    ? spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }'], { encoding: 'utf8', timeout: 20_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 })
    : spawnSync('ps', ['-A', '-o', 'pid=', '-o', 'ppid='], { encoding: 'utf8', timeout: 5_000, maxBuffer: 16 * 1024 * 1024 })
  let table: ProcessTable | null = null
  if (result.status === 0 && typeof result.stdout === 'string') {
    table = new Map()
    for (const line of result.stdout.split(/\r?\n/)) {
      const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line)
      if (match) table.set(Number(match[1]), Number(match[2]))
    }
    if (!table.size) table = null
  }
  tableCache = { at: Date.now(), table }
  return table
}

/** One parent lookup, for systems whose `ps` cannot list every process. */
function parentOf(pid: number): number | null {
  const result = process.platform === 'win32'
    ? spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").ParentProcessId`], { encoding: 'utf8', timeout: 10_000, windowsHide: true })
    : spawnSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8', timeout: 5_000 })
  const parent = Number.parseInt(String(result.stdout ?? '').trim(), 10)
  return result.status === 0 && Number.isInteger(parent) && parent > 0 && parent !== pid ? parent : null
}

let ancestorCache: Set<number> | undefined
/** This process's ancestors, looked up once and only when a holder could be one. */
function ancestorsOfThisProcess(): Set<number> {
  if (ancestorCache) return ancestorCache
  const found = new Set<number>()
  const table = processTable()
  let pid: number | null = process.ppid
  for (let depth = 0; pid !== null && pid > 0 && depth < 64 && !found.has(pid); depth++) {
    found.add(pid)
    const parent: number | null | undefined = table ? table.get(pid) : parentOf(pid)
    pid = parent !== undefined && parent !== null && parent > 0 && parent !== pid ? parent : null
  }
  return (ancestorCache = found)
}

/** Windows keeps a dead parent's pid on its children, so a live child of `pid` is found even after `pid` exited. */
function liveChildOf(pid: number): boolean {
  const table = processTable()
  if (!table) return false
  for (const [child, parent] of table) if (parent === pid && child !== pid) return true
  return false
}

export function defaultSlotProbes(): SlotProbes {
  return {
    host: os.hostname(),
    platform: process.platform,
    pidAlive,
    groupAlive,
    descendantsAlive: pid => process.platform === 'win32' && liveChildOf(pid),
    ancestors: ancestorsOfThisProcess,
  }
}

/**
 * Whether a holder or waiter still holds its place: its own process lives, or the
 * command it started does (POSIX: any process of that command's group; Windows,
 * which has no process groups: the command or a process it started directly).
 * A record from another host is never judged dead.
 */
export function holderAlive(owner: SlotOwnerRecord, probes: SlotProbes = defaultSlotProbes()): boolean {
  if (owner.host !== probes.host) return true
  if (probes.pidAlive(owner.pid)) return true
  if (probes.platform === 'win32') {
    const child = owner.childPid
    return child !== undefined && child !== owner.pid && (probes.pidAlive(child) || probes.descendantsAlive(child))
  }
  if (owner.pgid !== undefined) return probes.groupAlive(owner.pgid)
  return owner.childPid !== undefined && probes.pidAlive(owner.childPid)
}

// ---------------------------------------------------------------------------
// Files

function sleepSync(ms: number): void { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) }

/** Rename, retrying the transient sharing violations Windows reports while another process reads a file inside. */
function renameWithRetry(from: string, to: string, attempts = 5): boolean {
  for (let attempt = 1; ; attempt++) {
    try { renameSync(from, to); return true } catch (error) {
      const code = errorCode(error)
      if (attempt >= attempts || !(code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) return false
      sleepSync(10 * attempt)
    }
  }
}

/** Readers never see a partial file: write beside it, then rename over it. */
function writeJsonAtomic(file: string, value: unknown): void {
  const text = JSON.stringify(value) + '\n'
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`)
  writeFileSync(temporary, text, { mode: 0o600 })
  if (renameWithRetry(temporary, file)) return
  rmSync(temporary, { force: true })
  writeFileSync(file, text, { mode: 0o600 })
}

function positiveInteger(value: unknown): value is number { return typeof value === 'number' && Number.isInteger(value) && value > 0 }

function readRecord(file: string): SlotOwnerRecord | null {
  let value: unknown
  try { value = JSON.parse(readFileSync(file, 'utf8')) } catch { return null }
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  if (!positiveInteger(raw.pid) || typeof raw.host !== 'string') return null
  const record: SlotOwnerRecord = { pid: raw.pid, host: raw.host, since: typeof raw.since === 'string' ? raw.since : String(raw.since ?? '') }
  if (typeof raw.label === 'string') record.label = raw.label
  if (typeof raw.token === 'string') record.token = raw.token
  if (positiveInteger(raw.childPid)) record.childPid = raw.childPid
  if (positiveInteger(raw.pgid)) record.pgid = raw.pgid
  return record
}

function ageMs(file: string): number {
  try { return Date.now() - statSync(file).mtimeMs } catch { return 0 }
}

function sameRecord(a: SlotOwnerRecord | null, b: SlotOwnerRecord | null): boolean {
  if (!a || !b) return a === b
  if (a.token !== undefined || b.token !== undefined) return a.token === b.token
  return a.pid === b.pid && a.host === b.host && a.since === b.since
}

function newToken(): string { return randomBytes(16).toString('hex') }

let ticketSequence = 0
/** Fixed-width fields: name order is arrival order (time, then pid, then this process's sequence). */
function ticketName(pid: number): string {
  ticketSequence = (ticketSequence + 1) % 1_000_000
  return `${String(Date.now()).padStart(15, '0')}-${String(pid).padStart(10, '0')}-${String(ticketSequence).padStart(6, '0')}.json`
}

// ---------------------------------------------------------------------------
// Process-wide bookkeeping: whatever this process holds is released when it exits.

const heldSlots = new Map<string, string>()
const ownTickets = new Set<string>()
let exitHookInstalled = false
function ensureExitHook(): void {
  if (exitHookInstalled) return
  exitHookInstalled = true
  process.once('exit', () => {
    for (const [dir, token] of heldSlots) { try { removeOwnedSlot(dir, token) } catch { /* reclaimed by liveness */ } }
    for (const file of [...ownTickets]) removeTicket(file)
  })
}

function writeTicket(file: string, record: SlotOwnerRecord): void {
  writeJsonAtomic(file, record)
  ownTickets.add(file)
  ensureExitHook()
}

function removeTicket(file: string): void {
  ownTickets.delete(file)
  try { rmSync(file, { force: true }) } catch { return /* reclaimed by liveness */ }
  // Every waiter behind this ticket moved up one place.
  ringBell(path.dirname(path.dirname(file)))
}

/**
 * Take a stale slot away from its dead holder. The directory is first renamed
 * aside, then judged again: when a concurrent reclaimer already replaced it with
 * a live holder, that holder is put back.
 */
function reclaimSlot(dir: string, seen: SlotOwnerRecord | null): boolean {
  const tombstone = `${dir}.reclaim-${process.pid}-${randomBytes(4).toString('hex')}`
  if (!renameWithRetry(dir, tombstone, 2)) return false
  if (sameRecord(readRecord(path.join(tombstone, OWNER_FILE)), seen)) {
    try { rmSync(tombstone, { recursive: true, force: true }) } catch { /* a leftover, cleaned later */ }
    ringBell(path.dirname(dir))
    return true
  }
  if (!renameWithRetry(tombstone, dir)) { try { rmSync(tombstone, { recursive: true, force: true }) } catch { /* a leftover */ } }
  return false
}

/** True when the slot is gone or no longer ours; false when the file system refused (retry later). */
function removeOwnedSlot(dir: string, token: string): boolean {
  const current = readRecord(path.join(dir, OWNER_FILE))
  if (!current || current.token !== token) return true
  const tombstone = `${dir}.release-${process.pid}-${randomBytes(4).toString('hex')}`
  if (renameWithRetry(dir, tombstone)) {
    const moved = readRecord(path.join(tombstone, OWNER_FILE))
    if (moved && moved.token !== token) {
      // Raced with a reclaimer that gave the slot to someone else: theirs now, put it back.
      if (!renameWithRetry(tombstone, dir)) { try { rmSync(tombstone, { recursive: true, force: true }) } catch { /* a leftover */ } }
      return true
    }
    try { rmSync(tombstone, { recursive: true, force: true }) } catch { /* a leftover: the slot itself is free */ }
    ringBell(path.dirname(dir))
    return true
  }
  try { rmSync(dir, { recursive: true, force: true }) } catch { return false }
  ringBell(path.dirname(dir))
  return true
}

/** Release a slot taken by {@link acquireClassSlot}. Idempotent; leaves a slot someone else holds now. */
export function releaseClassSlot(dir: string, token: string, attempt = 1): void {
  if (removeOwnedSlot(dir, token)) { heldSlots.delete(dir); return }
  // Windows refuses to move a directory while another process reads a file in it; retry shortly.
  if (attempt >= RELEASE_RETRIES) return
  const retry = setTimeout(() => releaseClassSlot(dir, token, attempt + 1), 250)
  retry.unref?.()
}

function updateOwner(dir: string, token: string, patch: Partial<SlotOwnerRecord>): boolean {
  const file = path.join(dir, OWNER_FILE)
  const current = readRecord(file)
  if (!current || current.token !== token) return false
  writeJsonAtomic(file, { ...current, ...patch })
  return true
}

function takeSlot(dir: string, record: SlotOwnerRecord): boolean {
  try { mkdirSync(dir, { mode: 0o700 }) } catch (error) {
    if (errorCode(error) === 'EEXIST') return false
    if (errorCode(error) === 'ENOENT') { mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 }); return false }
    throw error
  }
  try {
    writeJsonAtomic(path.join(dir, OWNER_FILE), record)
    return true
  } catch (error) {
    // Moved aside by a reclaimer that judged the empty directory abandoned.
    if (errorCode(error) === 'ENOENT') return false
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* abandoned: reclaimed after the grace */ }
    throw error
  }
}

// ---------------------------------------------------------------------------
// Scans

interface HolderEntry { slot: number; dir: string; owner: SlotOwnerRecord | null; state: 'held' | 'pending' | 'stale' }
interface TicketEntry { name: string; file: string; record: SlotOwnerRecord | null; state: 'waiting' | 'stale' }

export interface RemovedSlotEntry { class: string; kind: 'holder' | 'pending' | 'ticket' | 'leftover'; slot?: number; pid?: number; label?: string; path: string }

interface ScanOptions {
  key: string
  /** Remove what is stale (false: report it). */
  reclaim: boolean
  isAlive: (owner: SlotOwnerRecord) => boolean
  ownToken?: string
  ownTicket?: string
  onRemoved?: (entry: RemovedSlotEntry) => void
}

function listDirectory(dir: string): string[] {
  try { return readdirSync(dir) } catch (error) {
    if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') return []
    throw error
  }
}

function removeLeftover(file: string, options: ScanOptions): void {
  if (ageMs(file) < LEFTOVER_GRACE_MS) return
  try { rmSync(file, { recursive: true, force: true }); options.onRemoved?.({ class: options.key, kind: 'leftover', path: file }) } catch { /* next time */ }
}

function scanHolders(classDir: string, options: ScanOptions): HolderEntry[] {
  const entries: HolderEntry[] = []
  for (const name of listDirectory(classDir)) {
    const full = path.join(classDir, name)
    const match = SLOT_DIR.exec(name)
    if (!match) { if (options.reclaim && LEFTOVER.test(name)) removeLeftover(full, options); continue }
    const slot = Number(match[1])
    const owner = readRecord(path.join(full, OWNER_FILE))
    const state: HolderEntry['state'] = !owner
      ? ageMs(full) > UNCLAIMED_GRACE_MS ? 'stale' : 'pending'
      : (owner.token !== undefined && owner.token === options.ownToken) || options.isAlive(owner) ? 'held' : 'stale'
    if (state === 'stale' && options.reclaim && reclaimSlot(full, owner)) {
      options.onRemoved?.({ class: options.key, kind: owner ? 'holder' : 'pending', slot, path: full, ...(owner ? { pid: owner.pid } : {}), ...(owner?.label ? { label: owner.label } : {}) })
      continue
    }
    // Not reclaimed (another process moved it first, or the file system refused): it counts this pass.
    entries.push({ slot, dir: full, owner, state })
  }
  return entries.sort((a, b) => a.slot - b.slot)
}

function scanQueue(queueDir: string, options: ScanOptions): TicketEntry[] {
  const entries: TicketEntry[] = []
  for (const name of listDirectory(queueDir).sort()) {
    const file = path.join(queueDir, name)
    if (name.startsWith('.')) { if (options.reclaim && LEFTOVER.test(name)) removeLeftover(file, options); continue }
    if (!name.endsWith('.json')) continue
    const record = readRecord(file)
    if (name === options.ownTicket) { entries.push({ name, file, record, state: 'waiting' }); continue }
    const stale = record ? !options.isAlive(record) : ageMs(file) > UNCLAIMED_GRACE_MS
    if (!record && !stale) continue
    if (stale && options.reclaim) {
      try { rmSync(file, { force: true }) } catch { continue }
      ringBell(path.dirname(queueDir))
      options.onRemoved?.({ class: options.key, kind: 'ticket', path: file, ...(record ? { pid: record.pid } : {}), ...(record?.label ? { label: record.label } : {}) })
      continue
    }
    entries.push({ name, file, record, state: stale ? 'stale' : 'waiting' })
  }
  return entries
}

function freeSlots(capacity: number, holders: readonly HolderEntry[]): number[] {
  const taken = new Set(holders.map(holder => holder.slot))
  const count = Math.max(0, capacity - holders.length)
  const free: number[] = []
  for (let slot = 0; slot < capacity && free.length < count; slot++) if (!taken.has(slot)) free.push(slot)
  return free
}

function holderInfo(entry: HolderEntry & { owner: SlotOwnerRecord }): SlotHolderInfo {
  const { pid, host, since, label, childPid, pgid } = entry.owner
  return { slot: entry.slot, pid, host, since, ...(label ? { label } : {}), ...(childPid ? { childPid } : {}), ...(pgid ? { pgid } : {}) }
}

/** Wakes a waiter when a class's bell rings, or when the poll interval passes. */
class Waker {
  private readonly watchers: FSWatcher[] = []
  private dirty = false
  private wake: (() => void) | undefined

  constructor(classDirs: readonly string[]) {
    for (const dir of classDirs) {
      const bell = path.join(dir, BELL_FILE)
      try {
        // Created when missing, never truncated here: a ring only ever rewrites it in place.
        writeFileSync(bell, '', { flag: 'a' })
        const watcher = watch(bell, { persistent: false }, () => this.kick())
        watcher.on('error', () => { try { watcher.close() } catch { /* polling covers it */ } })
        this.watchers.push(watcher)
      } catch { /* unsupported file system: polling covers it */ }
    }
  }

  private kick(): void { this.dirty = true; this.wake?.() }

  wait(ms: number, signal?: AbortSignal): Promise<void> {
    if (this.dirty || signal?.aborted) { this.dirty = false; return Promise.resolve() }
    return new Promise(resolve => {
      const done = (): void => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', done)
        this.wake = undefined
        this.dirty = false
        resolve()
      }
      const timer = setTimeout(done, Math.max(0, ms))
      this.wake = done
      signal?.addEventListener('abort', done, { once: true })
    })
  }

  close(): void {
    for (const watcher of this.watchers) { try { watcher.close() } catch { /* closed */ } }
    this.watchers.length = 0
    this.wake?.()
  }
}

// ---------------------------------------------------------------------------
// One class

export interface ClassSlotRequest {
  /** `<scope>/<class>` (messages and pass-through tokens). */
  key: string
  /** The class directory: slot-<n>/ and queue/ live here. */
  dir: string
  capacity: number
  token?: string
  /** Recorded holder; defaults to this process on this host. */
  owner?: { pid: number; host: string }
  label?: string
  signal?: AbortSignal
  /** Epoch ms after which waiting gives up with {@link SlotWaitTimeoutError}. */
  deadline?: number
  maxWaitMs?: number
  startedAt?: number
  pollMs?: number
  probes?: SlotProbes
  isAlive?: (owner: SlotOwnerRecord) => boolean
  isAncestor?: (owner: SlotOwnerRecord) => boolean
  /**
   * Which recorded process counts as enclosing when it is an ancestor of this one:
   * `command` (default) the command a holder runs; `holder` the holder process too
   * (verification turns, whose holders are the runs that verify).
   */
  ancestry?: 'command' | 'holder'
  /** Tokens of this class the enclosing work holds (from {@link SLOT_HELD_ENV}). */
  heldTokens?: ReadonlySet<string>
  onQueue?: (event: SlotQueueEvent) => void
  abortMessage?: string
}

export type ClassSlotOutcome =
  | { kind: 'held'; slot: number; dir: string; token: string }
  | { kind: 'nested'; token?: string }

/**
 * Take a slot of one class directory, queueing in arrival order while none is
 * free. Resolves `nested` without taking anything when the enclosing work
 * already holds the class.
 */
export async function acquireClassSlot(request: ClassSlotRequest): Promise<ClassSlotOutcome> {
  const probes = request.probes ?? defaultSlotProbes()
  const owner = request.owner ?? { pid: process.pid, host: probes.host }
  const token = request.token ?? newToken()
  const isAlive = request.isAlive ?? ((record: SlotOwnerRecord) => holderAlive(record, probes))
  const isAncestor = request.isAncestor ?? ((record: SlotOwnerRecord) => {
    const candidates = request.ancestry === 'holder' ? [record.pid, record.childPid] : [record.childPid]
    if (!candidates.some(pid => pid !== undefined && pid !== owner.pid)) return false
    const ancestors = probes.ancestors()
    return candidates.some(pid => pid !== undefined && pid !== owner.pid && ancestors.has(pid))
  })
  const capacity = Math.max(1, Math.floor(request.capacity))
  const pollMs = Math.max(10, request.pollMs ?? SLOT_POLL_MS)
  const startedAt = request.startedAt ?? Date.now()
  const abortMessage = request.abortMessage ?? `Cancelled while waiting for a ${request.key} slot`
  if (request.signal?.aborted) throw abortError(abortMessage)
  const queueDir = path.join(request.dir, QUEUE_DIR)
  mkdirSync(queueDir, { recursive: true, mode: 0o700 })
  const record = (): SlotOwnerRecord => ({ pid: owner.pid, host: owner.host, since: new Date().toISOString(), ...(request.label ? { label: request.label.slice(0, LABEL_MAX) } : {}), token })
  const enclosing = (holders: readonly HolderEntry[]): HolderEntry | undefined => holders.find(({ owner: current, state }) => current !== null && state === 'held' && current.host === owner.host && current.token !== token
    && ((current.token !== undefined && request.heldTokens?.has(current.token) === true) || (current.pid !== owner.pid && isAncestor(current))))
  const waker = new Waker([request.dir])
  let ticket: string | undefined
  let lastReport = ''
  try {
    for (;;) {
      if (request.signal?.aborted) throw abortError(abortMessage)
      const scan: ScanOptions = { key: request.key, reclaim: true, isAlive, ownToken: token }
      const holders = scanHolders(request.dir, scan)
      const outer = enclosing(holders)
      if (outer) return { kind: 'nested', ...(outer.owner?.token ? { token: outer.owner.token } : {}) }
      if (!ticket) { ticket = path.join(queueDir, ticketName(owner.pid)); writeTicket(ticket, record()) }
      const ownTicket = path.basename(ticket)
      let queue = scanQueue(queueDir, { ...scan, ownTicket })
      // Removed by an operator's stale sweep or a mistaken judgement: put it back in the same place.
      if (!queue.some(entry => entry.name === ownTicket)) { writeTicket(ticket, record()); queue = scanQueue(queueDir, { ...scan, ownTicket }) }
      const waiting = queue.filter(entry => entry.state === 'waiting')
      const position = waiting.findIndex(entry => entry.name === ownTicket)
      const free = freeSlots(capacity, holders)
      if (position >= 0 && position < free.length) {
        for (const slot of free) {
          const dir = path.join(request.dir, `slot-${slot}`)
          if (!takeSlot(dir, record())) continue
          heldSlots.set(dir, token)
          ensureExitHook()
          removeTicket(ticket)
          ticket = undefined
          return { kind: 'held', slot, dir, token }
        }
        // Another process took the free slots first: look again shortly.
        await waker.wait(25, request.signal)
        continue
      }
      const now = Date.now()
      if (request.deadline !== undefined && now >= request.deadline) throw new SlotWaitTimeoutError(request.key, now - startedAt, request.maxWaitMs ?? request.deadline - startedAt)
      const holding = holders.filter((entry): entry is HolderEntry & { owner: SlotOwnerRecord } => entry.owner !== null).map(holderInfo)
      const report = JSON.stringify([position, waiting.length, holding.map(holder => [holder.slot, holder.pid, holder.since])])
      if (report !== lastReport) {
        lastReport = report
        try { request.onQueue?.({ class: request.key, position: position + 1, waiting: waiting.length, capacity, holders: holding, waitedMs: now - startedAt }) } catch { /* advisory */ }
      }
      await waker.wait(request.deadline === undefined ? pollMs : Math.min(pollMs, Math.max(0, request.deadline - now)), request.signal)
    }
  } finally {
    waker.close()
    if (ticket) removeTicket(ticket)
  }
}

// ---------------------------------------------------------------------------
// Classes

export function executionSlotsRoot(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[SLOTS_ROOT_ENV]?.trim()
  return path.resolve(override || path.join(specrailsHome(env.SPECRAILS_REGISTRY_HOME || undefined), 'execution-slots'))
}

export function isSlotClassName(name: string): boolean { return CLASS_NAME.test(name) }
export function isSlotScope(scope: string): boolean { return isSessionScopeKey(scope) }

/** `class` or `<scope>/class`. */
export function parseSlotClass(token: string): { scope?: string; name: string } {
  const value = token.trim()
  const slash = value.indexOf('/')
  const scope = slash >= 0 ? value.slice(0, slash) : undefined
  const name = slash >= 0 ? value.slice(slash + 1) : value
  if (!isSlotClassName(name)) throw new SlotUsageError(`invalid slot class "${token}": use lowercase letters, digits and "-" (at most 64), optionally after "<scope>/"`)
  if (scope !== undefined && !isSlotScope(scope)) throw new SlotUsageError(`invalid slot scope "${scope}": use a project slug or "${MACHINE_SLOT_SCOPE}"`)
  return scope === undefined ? { name } : { scope, name }
}

/** Why a value is not a valid class declaration for `<scope>/<name>`, or null. */
export function slotClassProblem(value: unknown, expected: Partial<SlotClassRef> = {}): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'must be a JSON object'
  const raw = value as Record<string, unknown>
  if (typeof raw.name !== 'string' || !isSlotClassName(raw.name)) return 'name must use lowercase letters, digits and "-" (at most 64)'
  if (expected.name !== undefined && raw.name !== expected.name) return `name "${raw.name}" does not match its directory "${expected.name}"`
  if (typeof raw.scope !== 'string' || !isSlotScope(raw.scope)) return `scope must be a project slug or "${MACHINE_SLOT_SCOPE}"`
  if (expected.scope !== undefined && raw.scope !== expected.scope) return `scope "${raw.scope}" does not match its directory "${expected.scope}"`
  if (typeof raw.capacity !== 'number' || !Number.isInteger(raw.capacity) || raw.capacity < 1 || raw.capacity > MAX_SLOT_CAPACITY) return `capacity must be an integer from 1 to ${MAX_SLOT_CAPACITY}`
  if (raw.maxWaitSec !== undefined && (typeof raw.maxWaitSec !== 'number' || !Number.isFinite(raw.maxWaitSec) || raw.maxWaitSec < 0)) return 'maxWaitSec must be a number of seconds, 0 or more'
  return null
}

export interface SlotStoreOptions { root?: string; env?: NodeJS.ProcessEnv }

/** Read `<root>/<scope>/<name>/class.json`. No file: neither declaration nor problem. */
export function readSlotClass(scope: string, name: string, options: SlotStoreOptions = {}): { dir: string; declaration?: SlotClassDeclaration; problem?: string } {
  const root = options.root ?? executionSlotsRoot(options.env)
  const dir = path.join(root, scope, name)
  const file = path.join(dir, SLOT_CLASS_FILE)
  let text: string
  try { text = readFileSync(file, 'utf8') } catch (error) {
    if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') return { dir }
    return { dir, problem: `cannot read ${file}: ${(error as Error).message}` }
  }
  let value: unknown
  try { value = JSON.parse(text) } catch { return { dir, problem: `${file} is not valid JSON` } }
  const problem = slotClassProblem(value, { scope, name })
  if (problem) return { dir, problem: `${file}: ${problem}` }
  const raw = value as SlotClassDeclaration
  return { dir, declaration: { name: raw.name, capacity: raw.capacity, scope: raw.scope, ...(raw.maxWaitSec !== undefined ? { maxWaitSec: raw.maxWaitSec } : {}) } }
}

/** Write a class declaration (the host's job; exported for hosts and tests). Returns the class directory. */
export function declareSlotClass(declaration: SlotClassDeclaration, options: SlotStoreOptions = {}): string {
  const problem = slotClassProblem(declaration)
  if (problem) throw new SlotUsageError(`invalid slot class declaration: ${problem}`)
  const root = options.root ?? executionSlotsRoot(options.env)
  const dir = path.join(root, declaration.scope, declaration.name)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeJsonAtomic(path.join(dir, SLOT_CLASS_FILE), { name: declaration.name, capacity: declaration.capacity, scope: declaration.scope, ...(declaration.maxWaitSec !== undefined ? { maxWaitSec: declaration.maxWaitSec } : {}) })
  return dir
}

export interface ResolvedSlotClass { scope: string; name: string; key: string; dir: string; declaration?: SlotClassDeclaration; problem?: string }

/**
 * Find a class: `<scope>/<name>` names it exactly; a bare name is looked up in
 * the given project scope first, then in `machine`. The first scope with a
 * class.json (valid or not) decides.
 */
export function resolveSlotClass(token: string | SlotClassRef, options: SlotStoreOptions & { scope?: string } = {}): ResolvedSlotClass {
  const parsed = typeof token === 'string' ? parseSlotClass(token) : parseSlotClass(`${token.scope}/${token.name}`)
  if (options.scope !== undefined && !isSlotScope(options.scope)) throw new SlotUsageError(`invalid slot scope "${options.scope}": use a project slug or "${MACHINE_SLOT_SCOPE}"`)
  const root = options.root ?? executionSlotsRoot(options.env)
  const scopes = parsed.scope !== undefined ? [parsed.scope] : [...(options.scope && options.scope !== MACHINE_SLOT_SCOPE ? [options.scope] : []), MACHINE_SLOT_SCOPE]
  for (const scope of scopes) {
    const found = readSlotClass(scope, parsed.name, { root })
    if (found.declaration || found.problem) return { scope, name: parsed.name, key: `${scope}/${parsed.name}`, ...found }
  }
  const scope = scopes[0]!
  return { scope, name: parsed.name, key: `${scope}/${parsed.name}`, dir: path.join(root, scope, parsed.name) }
}

/** `<scope>/<class>@<token>,…` → tokens per class. Malformed entries are ignored. */
export function parseHeldSlots(value: string | undefined): Map<string, Set<string>> {
  const held = new Map<string, Set<string>>()
  for (const entry of (value ?? '').split(',')) {
    const match = HELD_ENTRY.exec(entry.trim())
    if (!match) continue
    const tokens = held.get(match[1]!) ?? new Set<string>()
    tokens.add(match[2]!)
    held.set(match[1]!, tokens)
  }
  return held
}

function formatHeldSlots(held: ReadonlyMap<string, ReadonlySet<string>>): string {
  return [...held].flatMap(([key, tokens]) => [...tokens].map(token => `${key}@${token}`)).join(',')
}

export interface AcquireSlotsOptions extends SlotStoreOptions {
  /** Project scope for bare class names (default: `SPECRAILS_SLOT_SCOPE`, then only `machine`). */
  scope?: string
  signal?: AbortSignal
  /** Longest wait for all the classes together; default: the smallest maxWaitSec they declare, else none. */
  maxWaitMs?: number
  label?: string
  onQueue?: (event: SlotQueueEvent) => void
  /** An undeclared or invalid class, or an ignored scope. */
  onWarning?: (message: string) => void
  pollMs?: number
  probes?: SlotProbes
  owner?: { pid: number; host: string }
}

export interface SlotLeaseEntry {
  class: string
  /** held: a slot was taken; nested: the enclosing work holds the class; undeclared: ran without a slot. */
  outcome: 'held' | 'nested' | 'undeclared'
  slot?: number
  waitedMs: number
  /** Why an undeclared class was not used. */
  problem?: string
}

export interface SlotLease {
  readonly token: string
  readonly entries: readonly SlotLeaseEntry[]
  /**
   * Record the command that works within the held slots, so they stay held
   * while it lives even if this process dies first. `group`: the command leads
   * its own process group (POSIX), and the whole group counts.
   */
  attachChild(pid: number, options?: { group?: boolean }): void
  /** `base` plus {@link SLOT_HELD_ENV} naming these slots, so the command's own acquisitions pass through. */
  childEnvironment(base?: NodeJS.ProcessEnv): NodeJS.ProcessEnv
  /** Idempotent. */
  release(): void
}

/**
 * Take one slot of each named class, in sorted order, waiting in each class's
 * queue. Rejects with `AbortError` when `signal` aborts and with
 * {@link SlotWaitTimeoutError} when the longest wait passes; either way nothing
 * stays held.
 */
export async function acquireSlots(classes: readonly (string | SlotClassRef)[], options: AcquireSlotsOptions = {}): Promise<SlotLease> {
  const env = options.env ?? process.env
  const root = options.root ?? executionSlotsRoot(env)
  let scope = options.scope
  if (scope === undefined) {
    const fromEnv = env[SLOT_SCOPE_ENV]?.trim()
    if (fromEnv && isSlotScope(fromEnv)) scope = fromEnv
    else if (fromEnv) options.onWarning?.(`ignoring ${SLOT_SCOPE_ENV}="${fromEnv}": not a project slug`)
  }
  const byKey = new Map<string, ResolvedSlotClass>()
  for (const entry of classes) { const resolved = resolveSlotClass(entry, { root, ...(scope !== undefined ? { scope } : {}) }); byKey.set(resolved.key, resolved) }
  if (!byKey.size) throw new SlotUsageError('name at least one slot class')
  const ordered = [...byKey.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  const probes = options.probes ?? defaultSlotProbes()
  const owner = options.owner ?? { pid: process.pid, host: probes.host }
  const token = newToken()
  const startedAt = Date.now()
  const declaredWaits = ordered.flatMap(entry => entry.declaration?.maxWaitSec !== undefined ? [entry.declaration.maxWaitSec * 1000] : [])
  const maxWaitMs = options.maxWaitMs ?? (declaredWaits.length ? Math.min(...declaredWaits) : undefined)
  const deadline = maxWaitMs === undefined ? undefined : startedAt + Math.max(0, maxWaitMs)
  const inherited = parseHeldSlots(env[SLOT_HELD_ENV])
  const entries: SlotLeaseEntry[] = []
  const held: Array<{ key: string; dir: string }> = []
  const passed = new Map<string, string>()
  let released = false
  const release = (): void => {
    if (released) return
    released = true
    for (const slot of held) releaseClassSlot(slot.dir, token)
  }
  try {
    for (const target of ordered) {
      if (!target.declaration) {
        const problem = target.problem ?? `no ${SLOT_CLASS_FILE} in ${target.dir}`
        options.onWarning?.(target.problem ? `slot class ${target.key} has an invalid declaration (${target.problem}); running without it` : `slot class ${target.name} is not declared (${problem}); running without it`)
        entries.push({ class: target.key, outcome: 'undeclared', waitedMs: 0, problem })
        continue
      }
      const began = Date.now()
      const outcome = await acquireClassSlot({
        key: target.key, dir: target.dir, capacity: target.declaration.capacity, token, owner, probes, startedAt,
        ...(options.label ? { label: options.label } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        ...(deadline !== undefined ? { deadline, maxWaitMs: maxWaitMs! } : {}),
        ...(options.pollMs !== undefined ? { pollMs: options.pollMs } : {}),
        ...(options.onQueue ? { onQueue: options.onQueue } : {}),
        heldTokens: inherited.get(target.key) ?? new Set(),
      })
      if (outcome.kind === 'held') {
        held.push({ key: target.key, dir: outcome.dir })
        entries.push({ class: target.key, outcome: 'held', slot: outcome.slot, waitedMs: Date.now() - began })
      } else {
        if (outcome.token) passed.set(target.key, outcome.token)
        entries.push({ class: target.key, outcome: 'nested', waitedMs: Date.now() - began })
      }
    }
  } catch (error) {
    release()
    throw error
  }
  return {
    token,
    entries,
    attachChild(pid, childOptions = {}) {
      if (!positiveInteger(pid)) return
      const patch: Partial<SlotOwnerRecord> = { childPid: pid, ...(childOptions.group && probes.platform !== 'win32' ? { pgid: pid } : {}) }
      for (const slot of held) updateOwner(slot.dir, token, patch)
    },
    childEnvironment(base = env) {
      const tokens = parseHeldSlots(base[SLOT_HELD_ENV])
      const add = (key: string, value: string): void => { const set = tokens.get(key) ?? new Set<string>(); set.add(value); tokens.set(key, set) }
      for (const slot of held) add(slot.key, token)
      for (const [key, value] of passed) add(key, value)
      const value = formatHeldSlots(tokens)
      return value ? { ...base, [SLOT_HELD_ENV]: value } : { ...base }
    },
    release,
  }
}

// ---------------------------------------------------------------------------
// Status and maintenance

export interface SlotHolderStatus { slot: number; state: 'held' | 'pending' | 'stale'; pid?: number; host?: string; since?: string; label?: string; childPid?: number; pgid?: number }
export interface SlotWaiterStatus { position: number | null; state: 'waiting' | 'stale'; pid: number; host: string; since: string; label?: string }
export interface SlotClassStatus {
  scope: string
  name: string
  key: string
  declared: boolean
  capacity?: number
  maxWaitSec?: number
  problem?: string
  holders: SlotHolderStatus[]
  queue: SlotWaiterStatus[]
}
export interface SlotStatusReport { root: string; classes: SlotClassStatus[] }

function classDirectories(root: string): Array<{ scope: string; name: string; dir: string }> {
  const found: Array<{ scope: string; name: string; dir: string }> = []
  for (const scope of listDirectory(root).filter(isSlotScope).sort()) {
    for (const name of listDirectory(path.join(root, scope)).filter(isSlotClassName).sort()) {
      const dir = path.join(root, scope, name)
      try { if (statSync(dir).isDirectory()) found.push({ scope, name, dir }) } catch { /* removed meanwhile */ }
    }
  }
  return found
}

/** Every class under the root with its holders and queue, judged without changing anything. */
export function slotStatus(options: SlotStoreOptions & { probes?: SlotProbes } = {}): SlotStatusReport {
  const root = options.root ?? executionSlotsRoot(options.env)
  const probes = options.probes ?? defaultSlotProbes()
  const isAlive = (record: SlotOwnerRecord): boolean => holderAlive(record, probes)
  const classes = classDirectories(root).map(({ scope, name, dir }): SlotClassStatus => {
    const key = `${scope}/${name}`
    const found = readSlotClass(scope, name, { root })
    const scan: ScanOptions = { key, reclaim: false, isAlive }
    const holders = scanHolders(dir, scan).map(({ slot, owner, state }): SlotHolderStatus => ({
      slot, state, ...(owner ? { pid: owner.pid, host: owner.host, since: owner.since, ...(owner.label ? { label: owner.label } : {}), ...(owner.childPid ? { childPid: owner.childPid } : {}), ...(owner.pgid ? { pgid: owner.pgid } : {}) } : {}),
    }))
    let position = 0
    const queue = scanQueue(path.join(dir, QUEUE_DIR), scan).flatMap(({ record, state }): SlotWaiterStatus[] => record
      ? [{ position: state === 'waiting' ? ++position : null, state, pid: record.pid, host: record.host, since: record.since, ...(record.label ? { label: record.label } : {}) }]
      : [])
    return {
      scope, name, key, declared: found.declaration !== undefined,
      ...(found.declaration ? { capacity: found.declaration.capacity, ...(found.declaration.maxWaitSec !== undefined ? { maxWaitSec: found.declaration.maxWaitSec } : {}) } : {}),
      ...(found.problem ? { problem: found.problem } : {}),
      holders, queue,
    }
  })
  return { root, classes }
}

/** Remove what dead processes left: stale holders, abandoned slot directories, stale tickets and leftovers. Live work is never touched. */
export function releaseStaleSlots(options: SlotStoreOptions & { probes?: SlotProbes } = {}): { root: string; removed: RemovedSlotEntry[] } {
  const root = options.root ?? executionSlotsRoot(options.env)
  const probes = options.probes ?? defaultSlotProbes()
  const removed: RemovedSlotEntry[] = []
  for (const { scope, name, dir } of classDirectories(root)) {
    const scan: ScanOptions = { key: `${scope}/${name}`, reclaim: true, isAlive: record => holderAlive(record, probes), onRemoved: entry => removed.push(entry) }
    scanHolders(dir, scan)
    scanQueue(path.join(dir, QUEUE_DIR), scan)
  }
  return { root, removed }
}

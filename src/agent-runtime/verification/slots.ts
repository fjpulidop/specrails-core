import os from 'node:os'
import path from 'node:path'
import { specrailsHome } from '../../shared/specrails-home.js'
import { acquireClassSlot, releaseClassSlot } from '../execution-slots.js'

/**
 * Machine-wide verification turns.
 *
 * Every run verifies in its own worktree, but all of them share one machine:
 * a full test suite starts as many workers as there are cores, so several
 * runs verifying at once oversubscribe the CPU and timing-sensitive tests fail
 * although the code is right. A verification therefore takes one of a small
 * number of slots shared by every Core process on the machine (any project,
 * any Desktop window) and waits for a free one; planning, implementing and
 * reviewing stay fully parallel.
 *
 * A slot is a directory created atomically under
 * `<home>/.specrails/verification-slots/`; its owner file names the holding
 * process. A slot whose owner is no longer alive (a crash, a kill) is
 * reclaimed, so a lost process never blocks the machine. Since execution slots
 * (`execution-slots.ts`) these turns are one anonymous class of that primitive
 * on their own root: waiters queue in arrival order under `queue/`, wake on
 * file-system events, and the slot and owner layout stays readable by older
 * Cores that share the machine.
 *
 * A verification nested inside one that holds a turn (the checked project's
 * own tests start Core and verify, as Desktop's suite does) runs within that
 * turn: a holder that is an ancestor of this process never makes it wait.
 *
 * `SPECRAILS_VERIFY_SLOTS` sets the number of slots; `0` or `off` turns the
 * turns off. The default gives one slot per four cores (at least one, at most
 * four): a full suite already uses a few cores, so a single machine-wide slot
 * serialized every parallel rail behind the slowest suite (a 10-core machine
 * with five rails waited minutes per verification), while one per core
 * brought the oversubscription back.
 */
export const VERIFY_SLOTS_ENV = 'SPECRAILS_VERIFY_SLOTS'
const MAX_VERIFY_SLOTS = 64
const CORES_PER_SLOT = 4, MAX_DEFAULT_SLOTS = 4

/** The default slot count for a machine with `cores` logical cores. */
export function defaultVerificationSlots(cores: number = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length): number {
  return Math.max(1, Math.min(MAX_DEFAULT_SLOTS, Math.floor((Number.isFinite(cores) ? cores : 1) / CORES_PER_SLOT)))
}

export function verificationSlotCount(env: NodeJS.ProcessEnv = process.env, cores?: number): number {
  const fallback = defaultVerificationSlots(cores)
  const raw = env[VERIFY_SLOTS_ENV]?.trim().toLowerCase()
  if (raw === undefined || raw === '') return fallback
  if (raw === 'off') return 0
  const value = Number(raw)
  return Number.isInteger(value) && value >= 0 ? Math.min(value, MAX_VERIFY_SLOTS) : fallback
}

export interface VerificationSlotOptions {
  slots?: number
  /** Directory holding the slots; defaults to `<home>/.specrails/verification-slots`. */
  root?: string
  signal?: AbortSignal
  /** Poll interval besides file-system events (default 2 s). */
  pollMs?: number
  /** Called once when every slot is taken and this verification starts waiting. */
  onWait?: (holders: readonly SlotOwner[]) => void
  /** Liveness of a recorded owner (injectable for tests). */
  isAlive?: (owner: SlotOwner) => boolean
  /** Whether a recorded owner is an ancestor of this process (injectable for tests). */
  isAncestor?: (owner: SlotOwner) => boolean
  owner?: Omit<SlotOwner, 'since'>
}

export interface SlotOwner { pid: number; host: string; label?: string; since: string }

export type ReleaseSlot = () => void

/**
 * Take a verification slot, waiting for one when all are held. Resolves with
 * the release function (idempotent); with no slots configured it resolves
 * immediately with a no-op. Rejects with an `AbortError` when `signal` aborts
 * while waiting.
 */
export async function acquireVerificationSlot(options: VerificationSlotOptions = {}): Promise<ReleaseSlot> {
  const slots = options.slots ?? verificationSlotCount()
  if (slots <= 0) return () => {}
  const owner = options.owner ?? { pid: process.pid, host: os.hostname() }
  let waiting = false
  const outcome = await acquireClassSlot({
    key: 'verification',
    dir: options.root ?? path.join(specrailsHome(), 'verification-slots'),
    capacity: slots,
    ancestry: 'holder',
    owner: { pid: owner.pid, host: owner.host },
    ...(owner.label ? { label: owner.label } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.pollMs !== undefined ? { pollMs: options.pollMs } : {}),
    ...(options.isAlive ? { isAlive: options.isAlive } : {}),
    ...(options.isAncestor ? { isAncestor: options.isAncestor } : {}),
    abortMessage: 'Verification was cancelled while waiting for a verification slot',
    onQueue: event => {
      if (waiting) return
      waiting = true
      options.onWait?.(event.holders.map(({ pid, host, since, label }) => ({ pid, host, since, ...(label ? { label } : {}) })))
    },
  })
  if (outcome.kind === 'nested') return () => {}
  let released = false
  return () => {
    if (released) return
    released = true
    releaseClassSlot(outcome.dir, outcome.token)
  }
}

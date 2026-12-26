import { cutText } from '../../../shared/secret-redaction.js'
import { SessionError, isSessionError } from '../domain/errors.js'
import type { SessionEvent, SessionEventBody, SessionEventEnvelope, ToolActivity } from '../domain/events.js'
import { fingerprint } from '../domain/fingerprint.js'
import { buildInterruptionNotice } from '../domain/interruption.js'
import { processFailure, turnFailure } from '../domain/turn-failure.js'
import { capSessionEvent } from '../domain/payload-caps.js'
import { nativeSubagentsAllowed, subagentsActive } from '../domain/policy.js'
import { applyEvent, liveSubagents, type SessionSnapshot } from '../domain/snapshot.js'
import { EMPTY_USAGE, FRESH_PROVIDER_SESSION, type ContextUsage, type DriverDescriptor, type InputDelivery, type LimitKind, type LimitRetirement, type ProviderSessionRequest, type SessionPolicy, type SubagentPhase, type TurnFailure, type Usage } from '../domain/types.js'
import { FRESH_BASELINE, UNKNOWN_BASELINE, computeTurnUsage, withEstimatedCost, type RateCard, type ReportedUsage, type UsageBaseline } from '../domain/usage.js'
import type { Clock, CloseReason, DriverEvent, DriverFactory, DriverInput, DriverSession, Ids, SessionJournal } from '../ports.js'
import { delegatedResult } from './delegated-result.js'
import { OutputBuffer, type OutputLimits } from './output-buffer.js'
import { SessionTimers } from './timers.js'

/** A text that is silent for this long gives its last word: not every provider says where a text ends. */
const QUIET_MS = 1_000

export interface ActiveSessionDeps {
  journal: SessionJournal
  factory: DriverFactory
  clock: Clock
  ids: Ids
  rateCard: (driver: string, model: string) => RateCard | null
  publish: (envelopes: SessionEventEnvelope[]) => void
  /** Called whenever the session's process liveness or recency changes (LRU bookkeeping). */
  touched: (session: ActiveSession) => void
  outputLimits?: OutputLimits
  /** How long `interrupt` waits for the provider before ending the process. */
  interruptGraceMs?: number
  /** Delay before buffered deltas are flushed. */
  flushMs?: number
}

export interface SessionConfig {
  cwd: string
  /** Extra provider environment (`session.open` env). */
  env?: Readonly<Record<string, string>>
  model: string
  effort: string | null
  systemPrompt: string | null
  policy: SessionPolicy
  /** Nobody reads this session while it writes (a delegated sub-agent): each of its texts is one event. */
  wholeTexts?: boolean
}

/** What a stop found: the turn that ran, and the inputs whose turn had not begun. */
export interface Stopped {
  turnId: string | null
  inputIds: string[]
}

/** What `session.update` can change: configuration, and a request for a fresh provider session. */
export interface SessionChanges {
  model?: string
  effort?: string
  systemPrompt?: string
  policy?: SessionPolicy
  providerSession?: ProviderSessionRequest
  /** Prefixed to the first turn of the fresh provider session, whatever starts it. */
  freshSeed?: string
}

/** How work that was running ends when the process goes away. */
interface Teardown {
  turnStatus: 'stopped' | 'interrupted' | 'failed'
  subagentPhase: SubagentPhase
  reason: string
  error?: string
  /** Why the provider's CLI is gone, for the turn it leaves without an end and the inputs it leaves without a turn. */
  failure?: TurnFailure
  /** Inputs that survive the teardown because the application delivers them again. */
  keepInputIds?: ReadonlySet<string>
  /** The cut turn consumed its started inputs: complete them instead of reporting them unseen. */
  completeStarted?: boolean
  /** Set when a background cap retires the process; journaled on `session.process`. */
  limit?: LimitRetirement
  /** The session or the host ends: inputs held for a fresh provider session end too. */
  final?: boolean
}

/** Delegated results the parent never saw: the agent receives them in a system turn. */
function delegatedResultsPrompt(results: Array<{ description: string; status: string; result: string }>): string {
  return [
    '[Specrails session] Sub-agents you delegated have finished. Their results:',
    ...results.map((item, index) => `\n${index + 1}. ${item.description} (${item.status})\n${item.result}`),
    '\nContinue the task with these results, or report back to the user.',
  ].join('\n')
}

const COLLECT_PROMPT = [
  '[Specrails session] Your sub-agents have finished.',
  'Collect their results (for example with your wait/agent tools), then continue the task or report back to the user.',
].join(' ')

/**
 * Coordinates one session: turns driver facts into journaled events, owns the
 * provider process lifecycle, phases, settlement, limits and teardown.
 * All mutation goes through `commit`, which folds before appending, so the
 * journal never holds an event the domain would reject.
 */
export class ActiveSession {
  state: SessionSnapshot
  private driver: DriverSession | null = null
  private opening: Promise<DriverSession> | null = null
  private generation: number
  /** Generation whose events are accepted (the live or opening process); null when none. */
  private liveGeneration: number | null = null
  /** The live process has begun a turn: from then on, one that ends has not failed to start. */
  private hasRunTurn = false
  private closing = false
  private baseline: UsageBaseline
  private readonly timers: SessionTimers
  private readonly output: OutputBuffer
  private readonly descriptor: DriverDescriptor
  /** Inputs held back for drivers without a native input queue. */
  private readonly heldInputs: DriverInput[] = []
  /** Interrupting inputs held for drivers without a native input queue; released before `heldInputs`. */
  private readonly interruptQueue: DriverInput[] = []
  /**
   * The turn an `interrupt` delivery is cutting and the interrupting inputs that
   * have not started yet. Cleared when one of them starts a turn.
   */
  private pendingInterrupt: { turnId: string; inputs: DriverInput[] } | null = null
  /** Inputs the application wrote on its own (policy-driven turns). */
  private readonly systemInputIds = new Set<string>()
  /** Changes `update` deferred; applied (or settled) at the first point nothing would be cut. */
  private pendingDeferred: Record<string, unknown> | null
  private roster: string[] | null = null
  private handoffs = 0
  /**
   * Tool calls that started and have not completed, with their owner: the
   * sub-agent id, or null for the turn's own calls.
   */
  private readonly toolsInFlight = new Map<string, string | null>()
  /** The retirement in progress; writes wait for it instead of reaching a closing process. */
  private retiring: Promise<void> | null = null
  /** Inputs written to the live process whose turn has not started yet (they die with it). */
  private readonly inFlightInputs = new Set<string>()
  /** Of those, the ones that were stopped already: their turn is stopped as soon as it starts. */
  private readonly stoppedInputs = new Set<string>()
  /**
   * The turn's messages, and its text around a tool call, arrive with no
   * whitespace between them. `broken` = text was streamed and a tool call
   * followed, so the next text starts a new paragraph.
   */
  private textSegment: 'none' | 'open' | 'broken' = 'none'
  /** The message the turn's last text belongs to, when the driver tells them apart. */
  private textMessageId: string | undefined
  private finishedSinceLastTurn = new Set<string>()
  /** Finished delegated sub-agents whose results the agent has not received yet. */
  private readonly delegatedResults = new Map<string, { description: string; status: string; result: string }>()
  /** Last user input (accepted or starting a turn); null when Core never saw one. */
  private lastUserTurnAt: number | null
  /** Start of autonomous work: the later of the last user input and the end of the last user turn. */
  private autonomousSince: number | null
  /** USD spent by autonomous turns and delegated sub-agents since the last user input; null until one reports a cost. */
  private backgroundSpentUsd: number | null = null
  /** A background cap was reached while work was running: retire at the next safe point. */
  private softLimit: { kind: LimitKind; graceExpired: boolean } | null = null
  /** A cap retired the process: Core starts no autonomous turn until the user is back. */
  private limitRetired = false
  /**
   * Inputs sent while a fresh provider session is pending. Nothing reaches the
   * current provider session after the request: they wait here, in order
   * (interrupts first), and go to the fresh process once the request applies.
   */
  private readonly freshQueue: DriverInput[] = []
  /** The turn an `interrupt` sent while a fresh provider session was pending is stopping. */
  private freshCutTurnId: string | null = null
  /** A fresh provider session has run no turn yet: Core starts none of its own before the host's. */
  private freshAwaitingTurn = false
  /** Inputs sent before a fresh request are being carried to a new process (interrupt grace). */
  private carryingInputs = false
  /** A seed whose input could not be delivered: the next input to the fresh provider session carries it. */
  private seedFallback: string | null = null
  lastUsedAt: number

  constructor(readonly sessionId: string, snapshot: SessionSnapshot, private config: SessionConfig, private readonly deps: ActiveSessionDeps) {
    this.state = snapshot
    this.descriptor = deps.factory.descriptor
    this.generation = snapshot.process.generation
    this.timers = new SessionTimers(deps.clock)
    this.output = new OutputBuffer(deps.outputLimits, config.wholeTexts)
    this.lastUsedAt = deps.clock.now()
    const ref = snapshot.providerSessionRef
    this.baseline = ref ? deps.journal.baseline(ref) ?? UNKNOWN_BASELINE : FRESH_BASELINE
    // A change deferred before a restart is still owed an outcome.
    this.pendingDeferred = snapshot.pendingUpdate ? { ...snapshot.pendingUpdate } : null
    const lastUserTurn = [...snapshot.turns].reverse().find((turn) => turn.origin === 'user')
    const startedAt = lastUserTurn ? Date.parse(lastUserTurn.startedAt) : Number.NaN
    this.lastUserTurnAt = Number.isFinite(startedAt) ? startedAt : null
    this.autonomousSince = this.lastUserTurnAt
  }

  get processAlive(): boolean { return this.driver !== null || this.opening !== null }
  get isBusy(): boolean { return this.state.openTurn !== null || liveSubagents(this.state).length > 0 }
  get policy(): SessionPolicy { return this.config.policy }

  /**
   * A configuration change restarts the provider process, so it waits while
   * that would cut work: a turn, a native sub-agent, or an input on its way to
   * the provider. Delegated sub-agents are child sessions and do not block it.
   */
  private get configBlocked(): boolean {
    if (this.state.openTurn || this.pendingInterrupt || this.heldInputs.length > 0 || this.interruptQueue.length > 0) return true
    if (liveSubagents(this.state).some((node) => !node.delegated)) return true
    // Inputs already written (queued by the provider, or about to start a turn) would die with the process.
    return this.processAlive && this.inFlightInputs.size > 0
  }

  /**
   * A fresh provider session drops the provider's history, so it also waits
   * for everything that still belongs to the current one: every sub-agent
   * (delegated ones too, whose results this conversation is owed) until the
   * session settles, and inputs sent before the request. Inputs sent after it
   * are held for the fresh process and never block it.
   */
  private get freshBlocked(): boolean {
    if (this.configBlocked || this.carryingInputs) return true
    if (liveSubagents(this.state).length > 0) return true
    // A process that is alive can still report sub-agents until the session settles.
    return this.processAlive && !this.state.settled.settled
  }

  /** A fresh provider session was requested and is not applied yet. */
  private get freshPending(): boolean {
    return this.pendingDeferred?.providerSession === FRESH_PROVIDER_SESSION
  }

  private blockedFor(changes: Record<string, unknown>): boolean {
    return changes.providerSession === FRESH_PROVIDER_SESSION ? this.freshBlocked : this.configBlocked
  }

  /** Something a fresh provider session would discard: a provider session to resume, or a live process. */
  private get hasProviderHistory(): boolean {
    return this.state.providerSessionRef !== null || this.processAlive
  }

  /** The seed the fresh provider session's first turn still has to start with. */
  private get armedSeed(): string | undefined {
    return this.seedFallback ?? this.state.freshSeed
  }

  // ── Use cases ─────────────────────────────────────────────────────────────

  async send(input: { inputId: string; text: string; attachments?: DriverInput['attachments']; delivery: InputDelivery }): Promise<{ inputId: string; state: string }> {
    this.assertOpen()
    const existing = this.state.inputs[input.inputId]
    if (existing) {
      if (existing.fingerprint !== fingerprint(input.text)) {
        throw new SessionError('input_conflict', `Input ${input.inputId} was already sent with different content`, { inputId: input.inputId })
      }
      return { inputId: input.inputId, state: existing.state }
    }
    // The user is back: background caps count from here.
    this.noteUserActivity(true)
    // A change deferred while work ran is in place before this input's turn.
    await this.applyPending()
    // An input held for a fresh provider session reaches a provider that never saw the interrupted work.
    const notice = this.freshPending ? null : buildInterruptionNotice(this.state)
    this.commit([
      { type: 'input.accepted', inputId: input.inputId, delivery: input.delivery, text: input.text, ...(input.attachments ? { attachments: input.attachments } : {}) },
      ...(notice ? [{ type: 'notice.interruption' as const, subagentIds: notice.subagentIds, inputIds: notice.inputIds }] : []),
    ])
    this.touch()
    const text = notice ? `${notice.text}\n\n${input.text}` : input.text
    await this.deliver({ inputId: input.inputId, text, delivery: input.delivery, origin: 'user', ...(input.attachments ? { attachments: input.attachments } : {}) })
    return { inputId: input.inputId, state: this.state.inputs[input.inputId]?.state ?? 'accepted' }
  }

  /**
   * Stop the running turn; the inputs that wait behind it go on. With no turn
   * running, stop the ones already given: what the provider never received ends
   * here, and the turn of the rest is stopped as soon as it starts. A turn that
   * a correction is already cutting is over for whoever stops: what they stop
   * is the correction.
   */
  interrupt(): Stopped {
    this.assertOpen()
    const turn = this.state.openTurn
    if (turn && !this.isBeingCut(turn.turnId)) {
      this.stopTurn()
      return { turnId: turn.turnId, inputIds: [] }
    }
    const inputIds = turn ? this.corrections() : [...new Set([...Object.keys(this.state.inputs).filter((id) => this.waiting(id)), ...this.inFlightInputs])]
    for (const id of inputIds) if (this.inFlightInputs.has(id)) this.stoppedInputs.add(id)
    this.endUnsent(inputIds.filter((id) => !this.inFlightInputs.has(id)))
    if (turn || this.stoppedInputs.size > 0) this.armStopGrace()
    return { turnId: turn?.turnId ?? null, inputIds }
  }

  async stopSubagents(ids?: string[]): Promise<string[]> {
    this.assertOpen()
    // Delegated sub-agents are stopped through their own sessions (DelegationCoordinator).
    const live = liveSubagents(this.state).filter((node) => !node.delegated).map((node) => node.subagentId)
    const targets = ids ? live.filter((id) => ids.includes(id)) : live
    if (targets.length === 0 || !this.driver) return []
    const result = await this.driver.stopSubagents(ids ? targets : undefined)
    if (result === 'process') {
      await this.retire('host_request', { turnStatus: 'stopped', subagentPhase: 'stopped', reason: 'host_request' })
      return targets
    }
    for (const id of result) {
      if (this.state.subagents[id]?.phase === 'running' || this.state.subagents[id]?.phase === 'idle') {
        this.commit([...this.output.drainSubagent(id), { type: 'subagent.phase', subagentId: id, phase: 'stopped', reason: 'host_request' }])
      }
    }
    this.afterSubagentChange()
    return result
  }

  /**
   * Policy says no sub-agents, yet the provider started one (a provider switch
   * can be ignored by a model or CLI version). Stop it and say so: the policy
   * holds whatever the provider's own switch does.
   */
  private async blockSubagent(subagentId: string): Promise<void> {
    this.commit([{ type: 'provider.diagnostic', level: 'warning', code: 'policy.subagent_blocked', message: `The provider started sub-agent ${subagentId} although sub-agents are disabled; it was stopped.` }])
    try {
      const result = this.driver ? await this.driver.stopSubagents([subagentId]) : []
      if (result === 'process') {
        await this.retire('host_request', { turnStatus: 'stopped', subagentPhase: 'stopped', reason: 'policy' })
        return
      }
    } catch (error) {
      this.commit([{ type: 'provider.diagnostic', level: 'warning', code: 'provider.stop_failed', message: `${subagentId}: ${(error as Error).message}` }])
    }
    if (this.state.subagents[subagentId]?.phase === 'running') {
      this.commit([...this.output.drainSubagent(subagentId), { type: 'subagent.phase', subagentId, phase: 'stopped', reason: 'policy' }])
      this.afterSubagentChange()
    }
  }

  /**
   * Apply now when nothing would be cut (together with any change still
   * pending); otherwise defer to the first point where nothing would be.
   * `applied` means the effective configuration is the requested one.
   * `providerSession: 'fresh'` coalesces: a session that has no provider
   * history yet is already fresh, and a pending request absorbs repeats.
   */
  async update(changes: SessionChanges): Promise<'applied' | 'deferred'> {
    this.assertOpen()
    const recorded: Record<string, unknown> = Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== undefined))
    // Hosts re-send their whole configuration before every turn. A change that
    // leaves the effective configuration as it is must not restart the process.
    const wanted = this.differences({ ...(this.pendingDeferred ?? {}), ...recorded })
    const pending = this.pendingDeferred
    if (Object.keys(wanted).length === 0) {
      // A later update reverted what was pending: nothing is left to apply.
      if (pending) {
        this.pendingDeferred = null
        this.commit([{ type: 'session.updated', changes: recorded, outcome: 'superseded', reason: 'reverted' }])
        await this.releaseFreshQueue()
      }
      return 'applied'
    }
    if (!this.blockedFor(wanted)) {
      this.pendingDeferred = null
      await this.applyChanges(wanted)
      return 'applied'
    }
    if (pending && sameValue(pending, wanted)) return 'deferred'
    this.pendingDeferred = wanted
    this.commit([{ type: 'session.updated', changes: recorded, outcome: 'deferred' }])
    return 'deferred'
  }

  async close(reason: string): Promise<void> {
    if (this.state.status === 'closed') return
    if (this.pendingDeferred) {
      const changes = this.pendingDeferred
      this.pendingDeferred = null
      this.commit([{ type: 'session.updated', changes, outcome: 'dropped', reason: 'session_closed' }])
    }
    await this.retire('session_closed', { turnStatus: 'stopped', subagentPhase: 'stopped', reason: 'host_request' })
    // Inputs held for a fresh provider session that never started (no process was left to retire).
    const held = this.freshQueue.splice(0).filter((input) => this.waiting(input.inputId))
    this.commit([
      ...held.map((input) => ({ type: 'input.state' as const, inputId: input.inputId, state: 'interrupted' as const, reason: 'host_request' })),
      { type: 'session.closed', reason },
    ])
    this.timers.cancelAll()
  }

  /**
   * Record work a previous host left running as interrupted. Nothing is
   * restarted: the next user input carries the interruption notice instead.
   */
  recoverAfterHostLoss(reason: 'restart' | 'host_lost'): void {
    const hadProcess = this.state.process.alive
    // Delegated children ran in the host that is gone: they were interrupted too.
    const delegated = this.delegatedLive()
    if (delegated.length > 0) this.commit(delegated.map((subagentId) => ({ type: 'subagent.phase' as const, subagentId, phase: 'interrupted' as const, reason })))
    this.endRunningWork({ turnStatus: 'interrupted', subagentPhase: 'interrupted', reason })
    if (hadProcess) this.commit([{ type: 'session.process', state: 'exited', generation: this.state.process.generation, reason, exitCode: null }])
    // Nothing runs any more: a change deferred before the restart applies now.
    void this.applyPending()
  }

  /**
   * Retire the provider process; running work ends as described by `teardown`.
   * A retirement already in progress is joined, never repeated.
   */
  async retire(reason: CloseReason, teardown: Teardown): Promise<void> {
    if (this.retiring) return this.retiring
    let done!: () => void
    this.retiring = new Promise<void>((resolve) => { done = resolve })
    try {
      await this.retireProcess(reason, teardown)
    } finally {
      this.retiring = null
      done()
    }
  }

  private async retireProcess(reason: CloseReason, teardown: Teardown): Promise<void> {
    this.timers.cancel('idle', 'stall', 'backgroundMax', 'limitGrace', 'turnInactivity', 'settle', 'interruptGrace')
    this.softLimit = null
    const driver = this.driver ?? (this.opening ? await this.opening.catch(() => null) : null)
    if (!driver) return
    this.closing = true
    // The provider session is being replaced: nothing its process still reports
    // (a turn it starts on its own while closing) belongs to the conversation.
    if (reason === 'fresh_session') this.liveGeneration = null
    try {
      await driver.close(reason)
    } finally {
      this.closing = false
      this.driver = null
      this.liveGeneration = null
      this.toolsInFlight.clear()
      this.endRunningWork(reason === 'shutdown' || reason === 'session_closed' ? { ...teardown, final: true } : teardown)
      this.commit([{ type: 'session.process', state: 'retired', generation: this.generation, reason, ...(teardown.limit ? { limit: teardown.limit } : {}) }])
      // Nothing runs any more: a deferred change applies to the next process.
      void this.applyPending()
      this.deps.touched(this)
    }
  }

  // ── Delivery and process lifecycle ────────────────────────────────────────

  private async deliver(input: DriverInput): Promise<void> {
    // After a fresh request nothing new reaches the current provider session.
    if (this.freshPending) return this.holdForFresh(input)
    return this.deliverToProvider(input)
  }

  private async deliverToProvider(input: DriverInput): Promise<void> {
    if (input.delivery === 'interrupt') return this.deliverInterrupt(input)
    const caps = this.descriptor.capabilities
    const turnRunning = this.state.openTurn !== null
    if (!caps.nativeInputQueue && turnRunning && !(input.delivery === 'steer' && caps.steer)) {
      this.heldInputs.push(input)
      return
    }
    await this.write(input)
  }

  /**
   * Cut the running turn and run `input` next. Idle sessions deliver it as a
   * queued input. A driver with a native queue and a native primitive does both
   * in one call; otherwise the application stops the turn and releases the
   * input first when the turn ends (Codex: `turn/interrupt` then `turn/start`).
   * A second interrupt while one is pending does not stop again: it follows the
   * pending input, ahead of queued ones.
   */
  private async deliverInterrupt(input: DriverInput): Promise<void> {
    const turn = this.state.openTurn
    const driver = this.driver
    const pending = this.pendingInterrupt
    if (!pending && (!turn || !driver)) return this.deliverToProvider({ ...input, delivery: 'queue' })
    const caps = this.descriptor.capabilities
    if (pending) pending.inputs.push(input)
    else this.pendingInterrupt = { turnId: turn!.turnId, inputs: [input] }
    if (!caps.nativeInputQueue) {
      this.interruptQueue.push(input)
      // A later interrupt waits behind the pending one; it is released when that one's turn ends.
      if (!pending) await this.stopForInterrupt(driver!, turn!.turnId)
      return
    }
    if (caps.interrupt === 'native') {
      if (!pending) this.armInterruptGrace(turn!.turnId)
      await this.write(input)
      return
    }
    if (!pending) await this.stopForInterrupt(driver!, turn!.turnId)
    await this.write({ ...input, delivery: 'queue' })
  }

  private async stopForInterrupt(driver: DriverSession, turnId: string): Promise<void> {
    this.armInterruptGrace(turnId)
    // The input is held either way: it runs when the turn ends, or after the grace retires the process.
    await this.askToStop(driver)
  }

  /** Ask the provider to end its turn. If it does not take it, the grace that runs ends the process. */
  private async askToStop(driver: DriverSession): Promise<void> {
    try {
      await driver.interrupt()
    } catch (error) {
      if (this.state.status === 'closed') return
      this.commit([{ type: 'provider.diagnostic', level: 'warning', code: 'provider.interrupt_failed', message: (error as Error).message.slice(0, 2_000) }])
    }
  }

  private stopTurn(): void {
    this.armStopGrace()
    if (this.driver) void this.askToStop(this.driver)
  }

  /** The provider has this long to end the turn, or to begin the one that was stopped before it did. */
  private armStopGrace(): void {
    const turnId = this.state.openTurn?.turnId
    this.timers.arm('interruptGrace', this.deps.interruptGraceMs ?? 5_000, () => {
      if (this.stoppedInputs.size > 0 || (turnId !== undefined && this.state.openTurn?.turnId === turnId)) void this.retire('user_stop', { turnStatus: 'stopped', subagentPhase: 'stopped', reason: 'user_stop' })
    })
  }

  /** A newer message is cutting this turn. */
  private isBeingCut(turnId: string): boolean {
    return this.pendingInterrupt?.turnId === turnId || this.freshCutTurnId === turnId
  }

  /** The messages that cut the running turn and have not begun. */
  private corrections(): string[] {
    return [...(this.pendingInterrupt?.inputs ?? []), ...this.freshQueue.filter((input) => input.delivery === 'interrupt')].map((input) => input.inputId).filter((id) => this.waiting(id))
  }

  /** Stopped before the provider received them: they end here, and no queue keeps them. */
  private endUnsent(inputIds: readonly string[]): void {
    if (inputIds.length === 0) return
    for (const queue of [this.heldInputs, this.interruptQueue, this.freshQueue]) queue.splice(0, queue.length, ...queue.filter((input) => !inputIds.includes(input.inputId)))
    this.forgetPendingInterrupt(inputIds)
    if (this.corrections().length === 0) this.freshCutTurnId = null
    this.commit(inputIds.map((inputId) => ({ type: 'input.state' as const, inputId, state: 'interrupted' as const, reason: 'user_stop' })))
  }

  private armInterruptGrace(turnId: string): void {
    this.timers.arm('interruptGrace', this.deps.interruptGraceMs ?? 5_000, () => {
      if (this.state.openTurn?.turnId === turnId) void this.retireForInterrupt()
    })
  }

  /**
   * The provider did not end the cut turn in time: retire the process without
   * losing the interrupting input or the inputs the application still holds,
   * then deliver them to a fresh process (the provider session is resumed).
   */
  private async retireForInterrupt(): Promise<void> {
    const caps = this.descriptor.capabilities
    const held = caps.nativeInputQueue ? (this.pendingInterrupt?.inputs ?? []) : [...this.interruptQueue, ...this.heldInputs]
    const carried = held.filter((input) => this.waiting(input.inputId)).map((input) => ({ ...input, delivery: input.delivery === 'interrupt' ? 'queue' as const : input.delivery }))
    // These inputs were sent before any fresh request: they run before it applies.
    this.carryingInputs = carried.length > 0
    try {
      await this.retire('user_stop', { turnStatus: 'interrupted', subagentPhase: 'interrupted', reason: 'user_interrupt', completeStarted: true, keepInputIds: new Set(carried.map((input) => input.inputId)) })
      if (this.state.status === 'closed') return
      await this.writeInOrder(carried.filter((input) => this.waiting(input.inputId)))
    } finally {
      this.carryingInputs = false
    }
    // Nothing was left to run (every write failed): a pending fresh request applies now.
    void this.applyPending()?.catch(() => undefined)
  }

  /**
   * Deliver inputs to the provider in order: all at once to a native queue,
   * otherwise the first now and the rest as each turn ends.
   */
  private async writeInOrder(inputs: DriverInput[]): Promise<void> {
    if (this.descriptor.capabilities.nativeInputQueue) {
      for (const input of inputs) await this.write(input).catch(() => undefined)
      return
    }
    const [first, ...rest] = inputs
    this.heldInputs.push(...rest)
    for (let next: DriverInput | undefined = first; next;) {
      try {
        await this.write(next)
        return
      } catch {
        // The failed input is recorded interrupted; the next one goes instead.
        next = this.state.openTurn ? undefined : this.heldInputs.shift()
      }
    }
  }

  /**
   * Hold an input for the fresh provider session. An `interrupt` also stops
   * the running turn, which ends `interrupted`, and goes ahead of the held
   * inputs that are not interrupts.
   */
  private async holdForFresh(input: DriverInput): Promise<void> {
    if (input.delivery !== 'interrupt') {
      this.freshQueue.push(input)
      return
    }
    const at = this.freshQueue.findIndex((held) => held.delivery !== 'interrupt')
    this.freshQueue.splice(at === -1 ? this.freshQueue.length : at, 0, input)
    const turn = this.state.openTurn
    const driver = this.driver
    if (!turn || !driver || this.freshCutTurnId === turn.turnId || this.pendingInterrupt?.turnId === turn.turnId) return
    this.freshCutTurnId = turn.turnId
    this.timers.arm('interruptGrace', this.deps.interruptGraceMs ?? 5_000, () => {
      // The provider did not end the turn: retire the process; the held inputs go to the fresh one.
      if (this.state.openTurn?.turnId === turn.turnId) void this.retire('user_stop', { turnStatus: 'interrupted', subagentPhase: 'interrupted', reason: 'user_interrupt', completeStarted: true })
    })
    await this.askToStop(driver)
  }

  /** Deliver, in order, the inputs held while a fresh provider session was pending. */
  private async releaseFreshQueue(): Promise<void> {
    if (this.freshPending || this.freshQueue.length === 0 || this.state.status === 'closed') return
    // Nothing is running in the new provider session: every held input is a queued one now.
    const held = this.freshQueue.splice(0).filter((input) => this.waiting(input.inputId)).map((input) => ({ ...input, delivery: 'queue' as const }))
    if (held.length > 0) await this.writeInOrder(held)
  }

  /** Accepted (or queued by the provider) and not started yet. */
  private waiting(inputId: string): boolean {
    const state = this.state.inputs[inputId]?.state
    return state === 'accepted' || state === 'queued'
  }

  private isOver(inputId: string): boolean {
    return this.state.inputs[inputId] !== undefined && !this.waiting(inputId)
  }

  /** Write one input to the provider; a failed write leaves the input `interrupted`, never half-sent. */
  private async write(input: DriverInput): Promise<void> {
    try {
      for (;;) {
        // Never hand an input to a process that is being retired: wait, then
        // deliver it to the next one unless the teardown ended it.
        if (this.retiring) { await this.retiring; continue }
        if (this.isOver(input.inputId)) return
        const driver = await this.ensureDriver()
        if (this.retiring) continue
        if (this.isOver(input.inputId)) {
          // It was stopped while the process started, which now waits like any idle one.
          if (!this.state.openTurn && this.state.phase === 'idle') this.enterIdle()
          return
        }
        this.inFlightInputs.add(input.inputId)
        await this.sendSeeded(driver, input)
        return
      }
    } catch (error) {
      this.inFlightInputs.delete(input.inputId)
      const current = this.state.inputs[input.inputId]?.state
      if (current === 'accepted' || current === 'queued') {
        const failure = isSessionError(error) ? error.detail?.failure : undefined
        this.commit([{ type: 'input.state', inputId: input.inputId, state: 'interrupted', reason: 'delivery_failed', ...(failure ? { failure } : {}) }])
      }
      this.forgetPendingInterrupt([input.inputId])
      throw isSessionError(error) ? error : new SessionError('internal', `Could not deliver input: ${(error as Error).message}`)
    }
  }

  /**
   * The first input a fresh provider session receives starts its first turn,
   * whatever its origin (the host's, or Core's own for sub-agent results): it
   * carries the seed. A seed whose input fails is kept for the next input.
   */
  private async sendSeeded(driver: DriverSession, input: DriverInput): Promise<void> {
    const seed = this.armedSeed
    if (seed === undefined) return driver.send(input)
    this.seedFallback = null
    this.commit([{ type: 'notice.seed', inputId: input.inputId, chars: seed.length }])
    try {
      await driver.send({ ...input, text: `${seed}\n\n${input.text}` })
    } catch (error) {
      this.seedFallback ??= seed
      throw error
    }
  }

  private async ensureDriver(): Promise<DriverSession> {
    if (this.driver) return this.driver
    if (this.opening) return this.opening
    const generation = this.generation + 1
    this.liveGeneration = generation
    this.hasRunTurn = false
    this.opening = this.deps.factory.open({
      sessionId: this.sessionId,
      generation,
      cwd: this.config.cwd,
      model: this.config.model,
      effort: this.config.effort,
      systemPrompt: this.config.systemPrompt,
      policy: this.config.policy,
      providerSessionRef: this.state.providerSessionRef,
      ...(this.config.env ? { env: this.config.env } : {}),
    }, (event) => this.onDriverEvent(generation, event))
    try {
      const driver = await this.opening
      this.driver = driver
      this.generation = generation
      this.commit([{ type: 'session.process', state: 'started', generation }])
      this.touch()
      return driver
    } catch (error) {
      this.liveGeneration = null
      throw new SessionError('driver_unavailable', `Could not start ${this.descriptor.id}: ${(error as Error).message}`, isSessionError(error) ? error.detail : undefined)
    } finally {
      this.opening = null
    }
  }

  // ── Driver events ─────────────────────────────────────────────────────────

  private onDriverEvent(generation: number, event: DriverEvent): void {
    // Events of a retired process are ignored; a closing process may still report (e.g. stopped tasks).
    if (generation !== this.liveGeneration) return
    if (this.state.status === 'closed') return
    try {
      this.handleDriverEvent(event)
    } catch (error) {
      if (isSessionError(error) && (error.code === 'illegal_transition' || error.code === 'input_conflict')) {
        this.commit([{ type: 'provider.diagnostic', level: 'warning', code: error.code, message: `${event.kind}: ${error.message}` }])
        return
      }
      throw error
    }
    // A cap reached mid-work retires the process at the first safe point.
    this.maybeRetireForLimit()
  }

  private handleDriverEvent(event: DriverEvent): void {
    this.trackToolInFlight(event)
    this.markActivity()
    switch (event.kind) {
      case 'activity':
        return
      case 'process.started':
        if (event.version) this.commit([{ type: 'provider.diagnostic', level: 'info', code: 'provider_version', message: event.version }])
        return
      case 'process.exited':
        if (this.closing) return
        this.driver = null
        this.liveGeneration = null
        this.timers.cancel('idle', 'stall', 'backgroundMax', 'limitGrace', 'turnInactivity', 'settle', 'interruptGrace')
        this.softLimit = null
        this.toolsInFlight.clear()
        this.endRunningWork({
          turnStatus: 'failed', subagentPhase: 'interrupted', reason: 'crashed',
          error: `Provider process exited (code ${event.exitCode ?? 'none'}${event.signal ? `, signal ${event.signal}` : ''})`,
          failure: processFailure(event, this.hasRunTurn),
        })
        this.commit([{ type: 'session.process', state: 'exited', generation: this.generation, exitCode: event.exitCode, reason: 'crashed' }])
        void this.applyPending()
        this.deps.touched(this)
        return
      case 'provider.ref':
        if (event.providerSessionRef !== this.state.providerSessionRef) {
          const known = this.deps.journal.baseline(event.providerSessionRef)
          if (known) this.baseline = known
          this.commit([{ type: 'session.provider-ref', providerSessionRef: event.providerSessionRef }])
        }
        return
      case 'input.receipt': {
        const input = this.state.inputs[event.inputId]
        if (!input || input.state === event.state) return
        if (event.state === 'rejected') this.forgetPendingInterrupt([event.inputId])
        if (event.state === 'completed' || event.state === 'rejected') {
          this.inFlightInputs.delete(event.inputId)
          this.stoppedInputs.delete(event.inputId)
        }
        this.commit([{ type: 'input.state', inputId: event.inputId, state: event.state, ...(this.state.openTurn && event.state !== 'queued' ? { turnId: this.state.openTurn.turnId } : {}), ...(event.reason ? { reason: event.reason } : {}) }])
        // The turn that runs has taken in a message that was stopped before it.
        if (event.state === 'started' && this.state.openTurn && this.stoppedInputs.delete(event.inputId)) this.stopTurn()
        return
      }
      case 'turn.started':
        return this.startTurn(event.trigger, event.inputIds)
      case 'turn.output': {
        const turn = this.requireTurn()
        const { channel, messageId, ended } = event
        const delta = channel === 'text' ? this.separateTextSegment(event.delta, messageId) : event.delta
        this.commitBuffered(this.output.add({ type: 'turn.output', turnId: turn.turnId, channel, delta, ...(messageId === undefined ? {} : { messageId }) }, ended))
        return
      }
      case 'turn.tool-input':
        this.commit([{ type: 'turn.tool-input', turnId: this.requireTurn().turnId, toolUseId: event.toolUseId, name: event.name }])
        return
      case 'turn.tool': {
        const turn = this.requireTurn()
        // A call that ends while a message is being written does not cut the message.
        if (this.textSegment === 'open' && (event.phase === 'started' || this.textMessageId === undefined)) this.textSegment = 'broken'
        const { kind: _kind, ...tool } = event
        this.commit([{ type: 'turn.tool', turnId: turn.turnId, ...tool }])
        return
      }
      case 'turn.image': {
        const turn = this.requireTurn()
        const { kind: _kind, ...image } = event
        this.commit([{ type: 'turn.image', turnId: turn.turnId, ...image, ...(image.prompt ? { prompt: cutText(image.prompt, 4_000) } : {}) }])
        return
      }
      case 'turn.completed':
        return this.completeTurn(event.status, event.text, event.usage, event.error, event.context, event.failure)
      case 'subagent.started':
        this.finishedSinceLastTurn.delete(event.subagentId)
        this.commit([{ type: 'subagent.started', subagentId: event.subagentId, parentId: event.parentId, kind: event.agentKind, description: event.description, ...(event.agentType ? { agentType: event.agentType } : {}), ...(event.prompt ? { prompt: cutText(event.prompt, 8_000) } : {}) }])
        this.afterSubagentChange()
        if (!nativeSubagentsAllowed(this.config.policy)) void this.blockSubagent(event.subagentId)
        return
      case 'subagent.phase':
        // Only work that finished while the agent was not in a turn is news to it (it saw the rest via its own tools).
        if (event.phase !== 'running' && !this.state.openTurn) this.finishedSinceLastTurn.add(event.subagentId)
        this.commit([
          ...(event.phase === 'running' ? [] : this.output.drainSubagent(event.subagentId)),
          { type: 'subagent.phase', subagentId: event.subagentId, phase: event.phase, ...(event.reason ? { reason: event.reason } : {}) },
        ])
        if (event.phase !== 'running') this.forgetTools((owner) => owner === event.subagentId)
        this.afterSubagentChange()
        return
      case 'subagent.output':
        if (event.channel === 'text' && event.delta !== undefined) {
          this.commitBuffered(this.output.add({ type: 'subagent.output', subagentId: event.subagentId, channel: 'text', delta: event.delta }, event.ended))
        } else {
          this.commit([{ type: 'subagent.output', subagentId: event.subagentId, channel: event.channel, ...(event.delta !== undefined ? { delta: event.delta } : {}), ...(event.tool ? { tool: event.tool } : {}) }])
        }
        return
      case 'subagent.usage':
        this.commit([{ type: 'subagent.usage', subagentId: event.subagentId, usage: this.subagentUsage(event.usage), ...(event.toolUses !== undefined ? { toolUses: event.toolUses } : {}), ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}), ...(event.consumed ? { consumed: event.consumed } : {}), ...(event.context ? { context: event.context } : {}) }])
        return
      case 'subagent.result':
        this.commit([{ type: 'subagent.result', subagentId: event.subagentId, summary: cutText(event.summary, 4_096) }])
        return
      case 'roster':
        this.roster = [...event.liveSubagentIds]
        this.afterSubagentChange()
        return
      case 'diagnostic':
        this.commit([{ type: 'provider.diagnostic', level: event.level, code: event.code, message: cutText(event.message, 2_000) }])
        return
      case 'rate-limit':
        // One report per provider request: only a change is news.
        if (this.state.rateLimit && sameValue(this.state.rateLimit, event.rateLimit)) return
        this.commit([{ type: 'provider.rate-limit', rateLimit: event.rateLimit }])
        return
    }
  }

  private startTurn(trigger: 'input' | 'continuation', inputIds: string[]): void {
    if (this.state.openTurn) throw new SessionError('illegal_transition', `Turn ${this.state.openTurn.turnId} is still running`)
    this.hasRunTurn = true
    const system = inputIds.length > 0 && inputIds.every((id) => this.systemInputIds.has(id))
    const origin = trigger === 'continuation' ? 'subagent' : system ? 'system' : 'user'
    const triggeredBy = origin === 'user' ? undefined : [...this.finishedSinceLastTurn]
    if (origin === 'user') {
      this.noteUserActivity(false)
      // The handoff bound is per settle cycle: a user turn starts a new one.
      this.handoffs = 0
    }
    this.finishedSinceLastTurn.clear()
    this.textSegment = 'none'
    this.textMessageId = undefined
    this.freshAwaitingTurn = false
    for (const id of inputIds) this.inFlightInputs.delete(id)
    if (this.pendingInterrupt?.inputs.some((input) => inputIds.includes(input.inputId))) this.pendingInterrupt = null
    this.timers.cancel('idle', 'stall')
    this.commit([
      ...(this.state.phase === 'turn' ? [] : [{ type: 'session.phase' as const, phase: 'turn' as const }]),
      { type: 'turn.started', turnId: this.deps.ids.turn(), origin, inputIds: [...inputIds], ...(triggeredBy && triggeredBy.length > 0 ? { trigger: { subagentIds: triggeredBy } } : {}) },
    ])
    this.armTurnInactivity()
    // Stopped before it began. A turn that also has a message sent after the stop is that message's, and goes on.
    const stopped = inputIds.filter((id) => this.stoppedInputs.delete(id))
    if (stopped.length > 0 && stopped.length === inputIds.length) this.stopTurn()
  }

  private completeTurn(reportedStatus: 'completed' | 'failed' | 'stopped', reportedText: string, reported: ReportedUsage, error?: string, context?: ContextUsage, failure?: TurnFailure): void {
    const turn = this.requireTurn()
    this.timers.cancel('turnInactivity', 'interruptGrace')
    // The turn's own tool calls end with it; background sub-agents' calls go on.
    this.forgetTools((owner) => owner === null || this.state.subagents[owner]?.phase !== 'running')
    // A stop the application asked for to run an interrupting input is an interruption.
    const status = reportedStatus === 'stopped' && this.isBeingCut(turn.turnId) ? 'interrupted' : reportedStatus
    this.freshCutTurnId = null
    // Commit buffered deltas first so a cut turn keeps the partial text it streamed.
    this.commitBuffered(this.output.drainTurn(turn.turnId))
    const text = reportedText || (status === 'interrupted' || status === 'failed' ? this.state.openTurn?.text ?? '' : '')
    const { usage, baselineOption } = this.turnUsage(reported)
    this.commit(
      [
        { type: 'turn.completed', turnId: turn.turnId, status, text, usage, ...(error ? { error } : {}), ...turnFailure(status, error ?? text, failure), ...(context ? { context: { ...context } } : {}) },
        ...this.completeTurnInputs(turn.inputIds, turn.turnId),
      ],
      baselineOption,
    )
    // Inputs this turn consumed are no longer on their way.
    for (const id of [...this.inFlightInputs]) {
      const state = this.state.inputs[id]?.state
      if (state !== 'accepted' && state !== 'queued') this.inFlightInputs.delete(id)
    }
    // What was stopped and has not begun has its own time to do it.
    if (this.stoppedInputs.size > 0) this.armStopGrace()
    // Autonomous work is counted from the end of the user's own turn.
    if (turn.origin === 'user') this.autonomousSince = this.deps.clock.now()
    else this.addBackgroundSpend(usage.costUsd)
    this.settlePhaseAfterTurn()
    void this.releaseHeldInput()
  }

  /**
   * Inputs whose receipts never reported completion are completed with their
   * turn: the ones that opened it and the ones steered into it.
   */
  private completeTurnInputs(inputIds: string[], turnId: string): SessionEventBody[] {
    return Object.values(this.state.inputs)
      .filter((input) => input.state === 'started' && (inputIds.includes(input.inputId) || input.turnId === turnId))
      .map((input) => ({ type: 'input.state' as const, inputId: input.inputId, state: 'completed' as const, turnId }))
  }

  private settlePhaseAfterTurn(): void {
    const live = liveSubagents(this.state).length
    this.commit([{ type: 'session.phase', phase: live > 0 ? 'background' : 'idle' }])
    if (live > 0) this.enterBackground()
    else this.enterIdle()
    // Sub-agents that finished during the turn still need their settle point.
    if (!this.state.settled.settled && !this.timers.isArmed('settle')) this.afterSubagentChange()
    // Delegated results that arrived while the agent was busy are delivered now.
    else if (live === 0) this.maybeDeliverDelegatedResults()
  }

  // ── Sub-agent settlement ──────────────────────────────────────────────────

  private afterSubagentChange(): void {
    const live = this.liveCount()
    if (live > 0) {
      this.timers.cancel('settle', 'idle')
      if (this.state.settled.settled || this.state.settled.live !== live) this.commit([{ type: 'subagents.settled', settled: false, live }])
      if (this.state.phase === 'idle' && !this.state.openTurn) {
        // The provider restarted a sub-agent after the session went idle.
        this.commit([{ type: 'session.phase', phase: 'background' }])
        this.enterBackground()
      }
      return
    }
    if (this.state.settled.settled) return
    this.timers.arm('settle', this.config.policy.limits.settleDebounceMs, () => this.onSettled())
  }

  private onSettled(): void {
    if (this.liveCount() > 0 || this.state.status === 'closed') return
    this.commit([{ type: 'subagents.settled', settled: true, live: 0 }])
    if (this.state.openTurn) return
    if (this.state.phase === 'background') {
      this.commit([{ type: 'session.phase', phase: 'idle' }])
      this.enterIdle()
    } else {
      // Already idle: settling was what a pending fresh request waited for.
      void this.applyPending()?.catch(() => undefined)
    }
    // A fresh request applies first: sub-agent results never start a turn in the provider session it replaces.
    if (!this.maybeDeliverDelegatedResults()) this.maybeResumeAgent()
  }

  /** Live = running in our tree and, when the provider reports a roster, still on it. */
  private liveCount(): number {
    const running = liveSubagents(this.state).map((node) => node.subagentId)
    if (this.roster === null) return running.length
    return new Set([...running, ...this.roster.filter((id) => this.state.subagents[id]?.phase !== 'idle')]).size
  }

  private maybeResumeAgent(): void {
    const policy = this.config.policy
    if (!subagentsActive(policy, this.descriptor) || policy.onSubagentsSettled !== 'resume-agent') return
    if (this.finishedSinceLastTurn.size === 0 || this.handoffs >= policy.limits.maxSettleHandoffs || !this.driver) return
    // A user correction runs first; the next settle point collects the sub-agents.
    if (this.pendingInterrupt) return
    // The sub-agents belong to the provider session a fresh request replaces.
    if (this.freshPending || this.freshAwaitingTurn) return
    if (this.autonomyCapped() || this.retiring) return
    this.handoffs += 1
    const inputId = this.deps.ids.input()
    this.systemInputIds.add(inputId)
    this.commit([{ type: 'input.accepted', inputId, delivery: 'queue', text: COLLECT_PROMPT }])
    void this.deliver({ inputId, text: COLLECT_PROMPT, delivery: 'queue', origin: 'system' }).catch(() => undefined)
  }

  /** Give the agent the results of delegated sub-agents it has not seen. */
  private maybeDeliverDelegatedResults(): boolean {
    if (this.delegatedResults.size === 0 || this.state.openTurn || this.state.status === 'closed' || this.closing || this.retiring) return false
    // A user correction runs first; the results follow at the next settle point.
    if (this.pendingInterrupt) return false
    // Never into the provider session a fresh request replaces. In the fresh one they
    // follow the host's first input; with a seed and no input waiting they may start it.
    if (this.freshPending) return false
    if (this.freshAwaitingTurn && (this.armedSeed === undefined || this.userInputWaiting())) return false
    if (this.handoffs >= this.config.policy.limits.maxSettleHandoffs) return false
    // Past a background cap the results wait for the user's next turn.
    if (this.autonomyCapped()) return false
    const results = [...this.delegatedResults.values()]
    this.delegatedResults.clear()
    this.handoffs += 1
    const inputId = this.deps.ids.input()
    const text = delegatedResultsPrompt(results)
    this.systemInputIds.add(inputId)
    this.commit([{ type: 'input.accepted', inputId, delivery: 'queue', text }])
    void this.deliver({ inputId, text, delivery: 'queue', origin: 'system' }).catch(() => undefined)
    return true
  }

  // ── Delegated sub-agents (child sessions Core launched for this one) ──────

  /** Running sub-agents Core launched for this session. */
  delegatedLive(): string[] {
    return liveSubagents(this.state).filter((node) => node.delegated !== null).map((node) => node.subagentId)
  }

  delegatedStarted(child: { subagentId: string; description: string; agentType: string; prompt: string; driver: string; model: string }): void {
    this.assertOpen()
    this.commit([{ type: 'subagent.started', subagentId: child.subagentId, parentId: null, kind: 'background', agentType: child.agentType, description: child.description, prompt: cutText(child.prompt, 8_000), delegated: { driver: child.driver, model: child.model } }])
    this.afterSubagentChange()
  }

  delegatedOutput(subagentId: string, event: { channel: 'text'; delta: string } | { channel: 'tool'; tool: ToolActivity }): void {
    if (this.state.status === 'closed' || this.state.subagents[subagentId]?.phase !== 'running') return
    // The child's session gives each of its texts whole.
    if (event.channel === 'text') this.commitBuffered(this.output.add({ type: 'subagent.output', subagentId, channel: 'text', delta: event.delta }, true))
    else this.commit([{ type: 'subagent.output', subagentId, channel: 'tool', tool: event.tool }])
  }

  /**
   * A delegated child ended. Its usage is its own provider's spend (billed
   * separately); unless a host already collected the result, the agent gets it
   * when the session next settles.
   */
  delegatedFinished(subagentId: string, outcome: { status: 'completed' | 'failed' | 'stopped' | 'interrupted'; text: string; usage: Usage | null; reason?: string; collected: boolean }): void {
    const node = this.state.subagents[subagentId]
    if (this.state.status === 'closed' || node?.phase !== 'running') return
    const phase: SubagentPhase = outcome.status === 'completed' ? 'idle' : outcome.status === 'failed' ? 'failed' : outcome.status === 'interrupted' ? 'interrupted' : 'stopped'
    const result = outcome.text.trim()
    this.commit([
      ...this.output.drainSubagent(subagentId),
      ...(outcome.usage ? [{ type: 'subagent.usage' as const, subagentId, usage: outcome.usage, billing: 'separate' as const }] : []),
      ...(result ? [{ type: 'subagent.result' as const, subagentId, summary: cutText(result, 4_096) }] : []),
      { type: 'subagent.phase', subagentId, phase, ...(outcome.reason ? { reason: outcome.reason } : {}) },
    ])
    if (!outcome.collected && (result || phase !== 'idle')) {
      this.delegatedResults.set(subagentId, { description: node.description, status: phase === 'idle' ? 'completed' : phase, result: delegatedResult({ ...outcome, status: phase }) })
    }
    // Separately billed spend outside the user's own turn is autonomous work.
    if (this.state.openTurn?.origin !== 'user') this.addBackgroundSpend(outcome.usage?.costUsd ?? null)
    this.afterSubagentChange()
    this.maybeRetireForLimit()
  }

  /** A host received these results through a wait; never inject them again. */
  collectDelegated(subagentIds: readonly string[]): void {
    for (const id of subagentIds) this.delegatedResults.delete(id)
  }

  // ── Phases and limits ─────────────────────────────────────────────────────

  private enterIdle(): void {
    this.timers.cancel('stall', 'backgroundMax')
    // Idle means nothing runs: autonomous work ended on its own, so a cap
    // reached on the way has nothing left to stop.
    this.clearSoftLimit()
    this.toolsInFlight.clear()
    const applying = this.applyPending()
    if (applying) {
      void applying.catch(() => undefined)
      return
    }
    if (this.processAlive) this.timers.arm('idle', this.config.policy.limits.idleMs, () => void this.retire('idle', this.idleTeardown('idle')))
    this.deps.touched(this)
  }

  private enterBackground(): void {
    this.timers.arm('stall', this.config.policy.limits.stallMs, () => void this.retire('stalled', { turnStatus: 'interrupted', subagentPhase: 'interrupted', reason: 'stalled' }))
    this.armBackgroundCap()
  }

  // ── Background caps ───────────────────────────────────────────────────────
  //
  // `backgroundMaxMs` and `backgroundBudgetUsd` bound autonomous work since the
  // last user input. Reaching one never cuts work outright: with no turn and no
  // tool call running the process retires at once; otherwise the cap is soft
  // and the process retires when the turn ends. After `limitGraceMs` Core stops
  // waiting for the turn and retires at the first point no tool call is in
  // flight; a tool call still running `toolInactivityMs` later is cut.

  /**
   * The user sent input or started a turn: autonomous work counts from now.
   * The cap is re-armed only for a session already in the background; a user
   * turn is never capped (it re-arms when it ends).
   */
  private noteUserActivity(rearm: boolean): void {
    const now = this.deps.clock.now()
    this.lastUserTurnAt = now
    this.autonomousSince = now
    this.backgroundSpentUsd = null
    this.limitRetired = false
    this.clearSoftLimit()
    this.timers.cancel('backgroundMax')
    if (rearm && this.state.phase === 'background' && !this.state.openTurn) this.armBackgroundCap()
  }

  /** Deadline from the start of autonomous work; it does not slide with activity. */
  private armBackgroundCap(): void {
    const now = this.deps.clock.now()
    const since = this.autonomousSince ?? (this.autonomousSince = now)
    const remaining = Math.max(0, this.config.policy.limits.backgroundMaxMs - (now - since))
    this.timers.ensure('backgroundMax', remaining, () => {
      this.reachLimit('time')
      this.maybeRetireForLimit()
    })
  }

  private addBackgroundSpend(costUsd: number | null): void {
    if (costUsd === null) return
    this.backgroundSpentUsd = (this.backgroundSpentUsd ?? 0) + costUsd
    if (this.overBudget()) this.reachLimit('budget')
  }

  private overBudget(): boolean {
    const budget = this.config.policy.limits.backgroundBudgetUsd
    return budget !== undefined && this.backgroundSpentUsd !== null && this.backgroundSpentUsd >= budget
  }

  /** Past a cap, Core starts no autonomous turn of its own until the user is back. */
  private autonomyCapped(): boolean {
    return this.limitRetired || this.overBudget()
  }

  /** Mark a cap as reached. The caller's check point retires the process when it is safe. */
  private reachLimit(kind: LimitKind): void {
    if (this.softLimit || this.state.status === 'closed' || !this.processAlive || this.retiring) return
    // A user input on its way restarts the caps when its turn starts: never cut it.
    if (this.userInputWaiting()) return
    this.softLimit = { kind, graceExpired: false }
    if (this.atLimitSafePoint()) return
    const limits = this.config.policy.limits
    const cap = kind === 'time' ? `time limit (${formatMinutes(limits.backgroundMaxMs)})` : `budget (${limits.backgroundBudgetUsd} USD)`
    this.commit([{
      type: 'provider.diagnostic',
      level: 'info',
      code: 'session.limit_reached',
      message: `The background ${cap} was reached while work is running. The process retires when the turn ends, or between tool calls after ${formatMinutes(limits.limitGraceMs)}.`,
    }])
    this.timers.arm('limitGrace', limits.limitGraceMs, () => this.onLimitGrace())
  }

  /** No tool call is in flight, and no turn either unless the grace ran out. */
  private atLimitSafePoint(): boolean {
    if (this.toolsInFlight.size > 0) return false
    return this.state.openTurn === null || this.softLimit?.graceExpired === true
  }

  private onLimitGrace(): void {
    const limit = this.softLimit
    if (!limit || this.state.status === 'closed') return
    if (limit.graceExpired) {
      // Tool calls outlived the grace plus the bound a silent tool call gets.
      void this.retireForLimit()
      return
    }
    limit.graceExpired = true
    if (this.atLimitSafePoint()) {
      void this.retireForLimit()
      return
    }
    this.timers.arm('limitGrace', this.config.policy.limits.toolInactivityMs, () => this.onLimitGrace())
  }

  private maybeRetireForLimit(): void {
    if (this.softLimit && !this.retiring && this.atLimitSafePoint()) void this.retireForLimit()
  }

  private async retireForLimit(): Promise<void> {
    const limit = this.softLimit
    if (!limit || this.retiring || this.state.status === 'closed') return
    if (this.userInputWaiting()) {
      this.clearSoftLimit()
      return
    }
    const limits = this.config.policy.limits
    const turnCut = this.state.openTurn !== null
    const detail: LimitRetirement = {
      kind: limit.kind,
      sinceLastUserTurnMs: this.lastUserTurnAt === null ? null : this.deps.clock.now() - this.lastUserTurnAt,
      spentUsd: this.backgroundSpentUsd,
      ...(limit.kind === 'time' ? { limitMs: limits.backgroundMaxMs } : limits.backgroundBudgetUsd !== undefined ? { budgetUsd: limits.backgroundBudgetUsd } : {}),
      turnCut,
      toolCut: this.toolsInFlight.size > 0,
    }
    this.limitRetired = true
    await this.retire('limit', {
      turnStatus: 'stopped',
      subagentPhase: 'stopped',
      reason: 'limit',
      limit: detail,
      ...(turnCut ? { error: `Stopped at the background ${limit.kind === 'time' ? 'time limit' : 'budget'} after the grace period` } : {}),
    })
  }

  private clearSoftLimit(): void {
    this.softLimit = null
    this.timers.cancel('limitGrace')
  }

  /** A user input accepted and not started yet (system inputs excluded). */
  private userInputWaiting(): boolean {
    return Object.values(this.state.inputs).some((input) => (input.state === 'accepted' || input.state === 'queued') && !this.systemInputIds.has(input.inputId))
  }

  private forgetTools(match: (owner: string | null) => boolean): void {
    for (const [toolUseId, owner] of this.toolsInFlight) if (match(owner)) this.toolsInFlight.delete(toolUseId)
  }

  private idleTeardown(reason: string): Teardown {
    return { turnStatus: 'interrupted', subagentPhase: 'interrupted', reason }
  }

  private separateTextSegment(delta: string, messageId: string | undefined): string {
    if (!delta) return delta
    const apart = this.textSegment === 'broken' || (this.textSegment === 'open' && messageId !== this.textMessageId)
    this.textSegment = 'open'
    this.textMessageId = messageId
    return apart && !/^\s*\n/.test(delta) ? `\n\n${delta}` : delta
  }

  private trackToolInFlight(event: DriverEvent): void {
    const tool = event.kind === 'turn.tool' ? event : event.kind === 'subagent.output' ? event.tool : undefined
    if (!tool?.toolUseId) return
    if (tool.phase === 'started') this.toolsInFlight.set(tool.toolUseId, event.kind === 'subagent.output' ? event.subagentId : null)
    else this.toolsInFlight.delete(tool.toolUseId)
  }

  private armTurnInactivity(): void {
    const limits = this.config.policy.limits
    const waitingOnTool = this.toolsInFlight.size > 0
    const limit = waitingOnTool ? Math.max(limits.turnInactivityMs, limits.toolInactivityMs) : limits.turnInactivityMs
    this.timers.arm('turnInactivity', limit, () => {
      const error = waitingOnTool ? 'A tool call produced no provider activity before the tool inactivity limit' : 'No provider activity before the inactivity limit'
      void this.retire('stalled', { turnStatus: 'failed', subagentPhase: 'interrupted', reason: 'stalled', error })
    })
  }

  private markActivity(): void {
    this.lastUsedAt = this.deps.clock.now()
    if (this.state.openTurn) this.armTurnInactivity()
    if (this.state.phase === 'background') this.timers.arm('stall', this.config.policy.limits.stallMs, () => void this.retire('stalled', { turnStatus: 'interrupted', subagentPhase: 'interrupted', reason: 'stalled' }))
  }

  /**
   * The entries of `changes` that differ from the current configuration. A
   * fresh provider session differs while there is provider history to drop.
   */
  private differences(changes: Record<string, unknown>): Record<string, unknown> {
    const current = this.config as unknown as Record<string, unknown>
    // An already fresh session still takes a new seed for its first turn.
    const seed = changes.freshSeed
    const fresh = changes.providerSession === FRESH_PROVIDER_SESSION
      && (this.hasProviderHistory || (typeof seed === 'string' && seed !== this.armedSeed))
    return Object.fromEntries(Object.entries(changes).filter(([key, value]) => key === 'providerSession' || key === 'freshSeed'
      ? fresh
      : !sameValue(current[key], value)))
  }

  /**
   * Settle the pending change when nothing would be cut: apply what still
   * differs, or record it superseded when nothing does. Returns the apply
   * (which retires a live process), or undefined when nothing was applied.
   */
  private applyPending(): Promise<void> | undefined {
    const pending = this.pendingDeferred
    if (!pending || this.state.status === 'closed' || this.blockedFor(pending)) return undefined
    this.pendingDeferred = null
    const changes = this.differences(pending)
    if (Object.keys(changes).length === 0) {
      this.commit([{ type: 'session.updated', changes: pending, outcome: 'superseded', reason: 'unchanged' }])
      // The session had no provider history left to drop: held inputs go to it as they are.
      return this.freshQueue.length > 0 ? this.releaseFreshQueue() : undefined
    }
    return this.applyChanges(changes)
  }

  private async applyChanges(changes: Record<string, unknown>): Promise<void> {
    const next = changes as SessionChanges
    const fresh = next.providerSession === FRESH_PROVIDER_SESSION
    this.config = {
      ...this.config,
      ...(next.model !== undefined ? { model: next.model } : {}),
      ...(next.effort !== undefined ? { effort: next.effort } : {}),
      ...(next.systemPrompt !== undefined ? { systemPrompt: next.systemPrompt } : {}),
      ...(next.policy !== undefined ? { policy: next.policy } : {}),
    }
    // A fresh request also forgets the provider session to resume (folded from this event).
    this.commit([{ type: 'session.updated', changes, outcome: 'applied' }])
    if (fresh) {
      // A new provider session reports its usage from zero, and its first turn is the host's
      // (or, with a seed, whatever starts it). The applied event armed the latest seed.
      this.baseline = FRESH_BASELINE
      this.freshAwaitingTurn = true
      this.seedFallback = null
      // A process already being retired for another reason belongs to the old provider session too.
      if (this.retiring && this.driver) this.liveGeneration = null
    }
    // Provider flags are fixed at spawn: the next turn starts a new process with the new config.
    const retired = this.processAlive && !this.retiring
    if (retired) await this.retire(fresh ? 'fresh_session' : 'config_change', this.idleTeardown(fresh ? 'fresh_session' : 'config_change'))
    // Inputs sent while the request was pending start the fresh provider session.
    await this.releaseFreshQueue()
    // Results owed to the agent go to the new process (after a fresh request: first only
    // with a seed and no host input waiting, otherwise after the host's first turn).
    if (retired || fresh) this.maybeDeliverDelegatedResults()
  }

  /** Inputs Core held while a turn ran were sent before any fresh request: they go to this provider session. */
  private async releaseHeldInput(): Promise<void> {
    if (this.state.openTurn) return
    const next = this.interruptQueue.shift() ?? this.heldInputs.shift()
    if (next) await this.deliverToProvider(next.delivery === 'interrupt' ? { ...next, delivery: 'queue' } : next).catch(() => undefined)
  }

  private forgetPendingInterrupt(inputIds: readonly string[]): void {
    const pending = this.pendingInterrupt
    if (!pending) return
    pending.inputs = pending.inputs.filter((input) => !inputIds.includes(input.inputId))
    if (pending.inputs.length === 0) this.pendingInterrupt = null
  }

  /** End whatever was running; used by retire and unexpected exits. */
  private endRunningWork(teardown: Teardown): void {
    // Commit buffered deltas first so the closed turn keeps its partial text.
    if (this.state.openTurn) this.commitBuffered(this.output.drainTurn(this.state.openTurn.turnId))
    const bodies: SessionEventBody[] = []
    const turn = this.state.openTurn
    if (turn) {
      bodies.push({ type: 'turn.completed', turnId: turn.turnId, status: teardown.turnStatus, text: turn.text, usage: EMPTY_USAGE, ...(teardown.error ? { error: teardown.error } : {}), ...(teardown.failure ? { failure: teardown.failure } : {}) })
    }
    for (const node of Object.values(this.state.subagents)) {
      // Delegated sub-agents are independent child sessions: they outlive this
      // provider process and end through their own session (or an explicit stop).
      if (node.delegated) continue
      if (node.phase === 'running' || node.phase === 'idle') {
        bodies.push(...this.output.drainSubagent(node.subagentId))
        // Idle sub-agents are finished for the provider; only running ones were cut short.
        if (node.phase === 'running') bodies.push({ type: 'subagent.phase', subagentId: node.subagentId, phase: teardown.subagentPhase, reason: teardown.reason })
      }
    }
    // Inputs held for a fresh provider session never reached this process: they outlive it,
    // unless the session or the host ends.
    const heldForFresh = new Set(teardown.final ? [] : this.freshQueue.map((input) => input.inputId))
    if (teardown.final) this.freshQueue.length = 0
    this.freshCutTurnId = null
    for (const input of Object.values(this.state.inputs)) {
      const wasStopped = this.stoppedInputs.has(input.inputId)
      if ((teardown.keepInputIds?.has(input.inputId) && !wasStopped) || heldForFresh.has(input.inputId)) continue
      if (input.state === 'started' && teardown.completeStarted) {
        bodies.push({ type: 'input.state', inputId: input.inputId, state: 'completed', ...(input.turnId ? { turnId: input.turnId } : {}) })
        continue
      }
      if (input.state === 'accepted' || input.state === 'queued' || input.state === 'started') {
        bodies.push({ type: 'input.state', inputId: input.inputId, state: 'interrupted', reason: wasStopped ? 'user_stop' : teardown.reason, ...(teardown.failure && !wasStopped ? { failure: teardown.failure } : {}) })
      }
    }
    this.heldInputs.length = 0
    this.interruptQueue.length = 0
    this.inFlightInputs.clear()
    this.stoppedInputs.clear()
    this.pendingInterrupt = null
    // With delegated work still running the session stays in the background.
    const nextPhase = this.delegatedLive().length > 0 ? 'background' : 'idle'
    if (this.state.phase !== nextPhase || turn) bodies.push({ type: 'session.phase', phase: nextPhase })
    const delegatedLive = this.delegatedLive().length
    if (delegatedLive === 0 && !this.state.settled.settled) bodies.push({ type: 'subagents.settled', settled: true, live: 0 })
    this.roster = null
    if (bodies.length > 0) this.commit(bodies)
  }

  // ── Usage ─────────────────────────────────────────────────────────────────

  private turnUsage(reported: ReportedUsage): { usage: Usage; baselineOption?: { baseline: { providerRef: string; value: UsageBaseline } } } {
    const result = computeTurnUsage(this.descriptor.capabilities.usage, this.baseline, reported)
    this.baseline = result.baseline
    const usage = withEstimatedCost(result.usage, this.deps.rateCard(this.descriptor.id, result.usage.model ?? this.config.model))
    const ref = this.state.providerSessionRef
    return ref ? { usage, baselineOption: { baseline: { providerRef: ref, value: result.baseline } } } : { usage }
  }

  private subagentUsage(reported: ReportedUsage): Usage {
    const usage: Usage = {
      inputTokens: reported.inputTokens ?? null,
      outputTokens: reported.outputTokens ?? null,
      cacheReadTokens: reported.cacheReadTokens ?? null,
      cacheWriteTokens: reported.cacheWriteTokens ?? null,
      totalTokens: reported.totalTokens ?? null,
      costUsd: reported.costUsd ?? null,
      costEstimated: false,
      model: reported.model ?? null,
    }
    return withEstimatedCost(usage, this.deps.rateCard(this.descriptor.id, usage.model ?? this.config.model))
  }

  // ── Commit ────────────────────────────────────────────────────────────────

  private commitBuffered(ready: SessionEventBody[]): void {
    if (ready.length > 0) this.commit(ready)
    if (this.output.hasPending()) this.timers.ensure('flush', this.deps.flushMs ?? 50, () => this.commit(this.output.flush()))
    else this.timers.cancel('flush')
    if (this.output.isEmpty()) this.timers.cancel('quiet')
    else this.timers.arm('quiet', QUIET_MS, () => this.commit(this.output.release()))
  }

  /**
   * Validate (fold) then append atomically, then publish. Buffered deltas are
   * flushed first so ordering is preserved.
   */
  private commit(bodies: SessionEventBody[], options?: { baseline: { providerRef: string; value: UsageBaseline } }): void {
    const isDelta = (body: SessionEventBody) => body.type === 'turn.output' || (body.type === 'subagent.output' && body.channel === 'text')
    const leading = bodies.some((body) => !isDelta(body)) ? this.output.flush() : []
    if (leading.length > 0) this.timers.cancel('flush')
    const all = [...leading, ...bodies]
    if (all.length === 0) return
    const at = this.deps.clock.iso()
    // Same caps as the journal applies, so the live state equals the stored one.
    const events = all.map((body) => ({ ...capSessionEvent(body), at }) as SessionEvent)
    let next = this.state
    for (const event of events) next = applyEvent(next, event)
    const envelopes = this.deps.journal.append(this.sessionId, events, options)
    this.state = { ...next, lastSeq: envelopes.at(-1)?.seq ?? this.state.lastSeq }
    this.deps.publish(envelopes)
  }

  private requireTurn() {
    const turn = this.state.openTurn
    if (!turn) throw new SessionError('illegal_transition', 'No turn is running')
    return turn
  }

  private assertOpen(): void {
    if (this.state.status === 'closed') throw new SessionError('session_closed', `Session ${this.sessionId} is closed`)
  }

  private touch(): void {
    this.lastUsedAt = this.deps.clock.now()
    this.deps.touched(this)
  }
}

function formatMinutes(ms: number): string {
  const minutes = ms / 60_000
  return minutes >= 120 && minutes % 60 === 0 ? `${minutes / 60} h` : `${Math.round(minutes * 10) / 10} min`
}

/** Structural equality for configuration values (key order does not matter). */
function sameValue(left: unknown, right: unknown): boolean {
  return canonical(left) === canonical(right)
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as Record<string, unknown>).sort().filter((key) => (value as Record<string, unknown>)[key] !== undefined).map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'undefined'
}


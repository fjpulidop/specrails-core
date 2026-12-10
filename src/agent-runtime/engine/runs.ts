import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { Command } from '@langchain/langgraph'
import { pipelineStateDirectory, type PipelineContext } from '../../pipeline/pipeline-state.js'
import { coreRuntimeIdentity } from '../core-host.js'
import type { RuntimeConfig } from '../executor-types.js'
import { sameRuntimeIdentity, type RuntimeIdentity } from '../runtime-identity.js'
import type { ExecutorRegistry } from '../executors.js'
import { appendRunEvent, RunDatabase } from './checkpoint/database.js'
import { interruptLangGraphId, interruptOccurrence, RunLedger } from './checkpoint/ledger.js'
import { leaseLive, leaseOwner, RunLease } from './checkpoint/lease.js'
import { EngineError, type JsonObject, type JsonValue } from './contracts.js'
import { EngineEventStream } from './events.js'
import { initialDefinitionState } from './state.js'
import { preflightDefinition, type DefinitionRunInput, type DefinitionRunRequest } from './preflight.js'
import { observeLedger, projectRunStatus } from './run-status.js'
import { ControlInbox, PAUSE_REASON } from './steering/inbox.js'
import { ledgerBudget } from './invocation-context.js'
import { composeDefinitionRuntime } from './composition.js'
import { createEngineTelemetry } from './otel.js'
import { recordChangeBaseAtStart } from '../change-scope.js'
import { describeDefinition } from './graph-description.js'
import { validateHostTaskResult } from './pieces/host-task.js'
import { offeredOptions } from './question-options.js'
import { applyRouteOverrides, recordedRouteOverrides, routeOverrideRecorded, ROUTE_OVERRIDE_EVENT, type RouteOverrideRequest } from './route-overrides.js'
import { classifyStop, STOP_CODES, type StopCode, type StopRecord, type StopSignals } from '../failure-classification.js'

export const definitionRunDirectory = (context: PipelineContext): string => path.join(pipelineStateDirectory(context), 'agent-workflow')
/** Frozen request shared with the legacy runtime (contracts.md section 9); `workflow.engine` selects the resume engine. */
export const frozenRequestFile = (context: PipelineContext): string => path.join(pipelineStateDirectory(context), 'agent-runtime-request.json')
export interface FrozenWorkflowIdentity { id: string; version: string; source: 'builtin' | 'definition'; definitionHash: string | null; engine: 1 | 2 }
export interface FrozenRunRequest { change?: string; config: RuntimeConfig; runtimeIdentity: RuntimeIdentity; workflow: FrozenWorkflowIdentity }

/** A request without the workflow block predates the contract and belongs to the legacy engine. */
export function frozenRequestEngine(request: unknown): 1 | 2 | undefined {
  const workflow = request && typeof request === 'object' ? (request as { workflow?: unknown }).workflow : undefined
  const engine = workflow && typeof workflow === 'object' ? (workflow as { engine?: unknown }).engine : undefined
  return engine === 1 || engine === 2 ? engine : undefined
}

/** Same no-overwrite discipline as the legacy writer: identical bytes are idempotent, anything else is another run. */
function freezeRequest(file: string, request: FrozenRunRequest): void {
  const serialized = JSON.stringify(request, null, 2) + '\n'
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  try { writeFileSync(file, serialized, { flag: 'wx', mode: 0o600 }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    if (readFileSync(file, 'utf8') !== serialized) throw new EngineError('run_exists', 'A different frozen request already uses this run ID; choose a new run ID')
  }
}

/** Materializes the frozen request of an existing definition run (fork destinations) so hosts recognize a programmatic run. */
export async function freezeRunRequest(directory: string): Promise<string> {
  const database = await RunDatabase.open(path.join(directory, 'run.sqlite'), { readOnly: true })
  try {
    const row = observeLedger(database).run(), request = JSON.parse(String(row.request_json)) as DefinitionRunRequest
    const file = frozenRequestFile(request.context)
    freezeRequest(file, { ...(request.change ? { change: request.change } : {}), config: request.config, runtimeIdentity: JSON.parse(String(row.runtime_identity_json)) as RuntimeIdentity,
      workflow: { id: String(row.workflow_id), version: String(row.definition_hash), source: 'definition', definitionHash: String(row.definition_hash), engine: 2 } })
    return file
  } finally { database.close() }
}
export interface RunObservers { signal?: AbortSignal; onEvent?: (value: JsonObject) => void; afterEvent?: number }
export interface ResumeDefinitionOptions extends RunObservers {
  registry?: ExecutorRegistry
  answers?: Record<string, JsonValue>
  recover?: string[]
  /** Optional frozen host context assertion prevents attaching another project's run. */
  context?: PipelineContext
  /** Capability `routeOverrides`: move roles to another provider/model/effort for the rest of the run. */
  routeOverride?: RouteOverrideRequest
}
type Admitted = Awaited<ReturnType<typeof preflightDefinition>>
type RunStatus = ReturnType<typeof projectRunStatus>
/** Facts only the stopping process knows; everything else of a stop record is read from the ledger. */
type StopHint = NonNullable<StopSignals['hint']>
/** The engine's own duration budget stopped the run: a budget stop, not a role turn's time limit. */
const DURATION_BUDGET_STOP = { stop: 'budget_exhausted' } as const

/**
 * The typed stop record of a projected run (capability `stopRecord`): why it is not running.
 * `error` is the run-level error of the process that stopped it, when there is one.
 */
export function runStop(status: Pick<RunStatus, 'state' | 'completion'>, options: { error?: unknown; hint?: StopHint } = {}): StopRecord | undefined {
  const state = status.state as RunStatus['state'] & { status?: string; pause?: { reason?: unknown } }
  return classifyStop({ status: String(state.status ?? ''), error: options.error, steps: state.steps, recentFailures: state.recentFailures as StopSignals['recentFailures'],
    nextStep: state.nextStep, completion: status.completion as StopSignals['completion'], pendingInterrupts: state.pendingInterrupts, pause: state.pause ?? null, ...(options.hint ? { hint: options.hint } : {}) })
}

/** The stop record the stopping process wrote on the run's last terminal event, when it is still the run's last word. */
function recordedStop(database: RunDatabase, runId: string): StopRecord | undefined {
  const row = database.sqlite.prepare("SELECT type,payload_json FROM events WHERE run_id=? AND type LIKE 'workflow_%' ORDER BY sequence DESC LIMIT 1").get(runId)
  if (!row || !['workflow_failed', 'workflow_cancelled'].includes(String(row.type))) return undefined
  try {
    const stop = (JSON.parse(String(row.payload_json)) as { payload?: { stop?: unknown } }).payload?.stop as Partial<StopRecord> | undefined
    return stop && typeof stop === 'object' && (STOP_CODES as readonly string[]).includes(String(stop.code)) && typeof stop.retryable === 'boolean' && typeof stop.actor === 'string' ? stop as StopRecord : undefined
  } catch { return undefined }
}

/**
 * `state.stop` of a run read from its ledger: the record its stopping process wrote, else the
 * one its durable rows give. A later reader (`runtime status`) reports the same record as the
 * process that stopped the run.
 */
function withStop<T extends RunStatus>(database: RunDatabase, status: T, options: { error?: unknown; hint?: StopHint } = {}): T & { state: T['state'] & { stop?: StopRecord } } {
  const runId = String((status.state as { runId?: unknown }).runId ?? observeLedger(database).runId)
  const cancelled = (status.state as { status?: string }).status === 'cancelled'
  // A cancellation someone asked for through the inbox stays recorded there, consumed or not.
  const hint = options.hint ?? (cancelled && database.sqlite.prepare("SELECT 1 FROM control_inbox WHERE run_id=? AND kind='cancel'").get(runId) ? { cancelledBy: 'person' as const } : undefined)
  const stop = (options.error === undefined && !options.hint ? recordedStop(database, runId) : undefined) ?? runStop(status, { ...options, ...(hint ? { hint } : {}) })
  return { ...status, state: { ...status.state, ...(stop ? { stop } : {}) } }
}

/** `runtime status` with the typed stop record (`state.stop`); read-only like `statusRun`. */
export async function stopOfRun(directory: string): Promise<StopRecord | undefined> {
  const database = await RunDatabase.open(path.join(directory, 'run.sqlite'), { readOnly: true })
  try { return withStop(database, projectRunStatus(observeLedger(database))).state.stop } finally { database.close() }
}

export async function createRun(input: DefinitionRunInput & RunObservers) {
  const admitted = await preflightDefinition(input)
  // The request is frozen before the database exists so a crash between the two leaves a
  // request that a repeated identical `run` completes and a different one cannot reuse.
  freezeRequest(frozenRequestFile(admitted.request.context), { ...(admitted.request.change ? { change: admitted.request.change } : {}), config: admitted.request.config, runtimeIdentity: coreRuntimeIdentity(),
    workflow: { id: admitted.definition.id, version: admitted.definition.version, source: 'definition', definitionHash: admitted.definition.version, engine: 2 } })
  const database = await RunDatabase.open(path.join(definitionRunDirectory(admitted.request.context), 'run.sqlite'), { create: true })
  try {
    RunLedger.initialize(database, { runId: admitted.request.context.runId, workflowId: admitted.definition.id,
      definitionHash: admitted.definition.version, definition: admitted.definition, request: admitted.request,
      runtimeIdentity: coreRuntimeIdentity(), source: 'definition', budget: admitted.budget })
    // The base every later node measures the change against, recorded before any node can write:
    // a base first recorded mid-run would list the run's own new files as present before it.
    try { recordChangeBaseAtStart(admitted.request.context) } catch { /* not a git checkout: the change stays unmeasured */ }
    const result = await execute(database, admitted, { ...input, context: admitted.request.context }, false)
    return { ...withStop(database, projectRunStatus(observeLedger(database)), stopOptions(result)), ...('error' in result ? { error: result.error } : {}) }
  } finally { database.close() }
}

export async function resumeRun(directory: string, options: ResumeDefinitionOptions = {}) {
  const database = await RunDatabase.open(path.join(directory, 'run.sqlite'))
  try {
    const view = observeLedger(database), row = view.run()
    if (!sameRuntimeIdentity(JSON.parse(String(row.runtime_identity_json)) as RuntimeIdentity, coreRuntimeIdentity())) throw new EngineError('resume_incompatible', 'Resume requires the retained original Core package')
    const request = JSON.parse(String(row.request_json)) as DefinitionRunRequest
    if (options.answers && Object.keys(options.answers).length) validateAnswers(view, options.answers)
    if (options.context && JSON.stringify(options.context) !== JSON.stringify(request.context)) {
      const { contentDigest } = await import('./canonical-json.js')
      if (contentDigest(options.context) !== contentDigest(request.context)) throw new EngineError('scope_mismatch', 'Host context differs from the frozen run')
    }
    if ((row.completion_json || row.status === 'cancelled') && options.routeOverride) throw new EngineError('invalid_route_override', 'A finished run cannot change its routes')
    if (row.completion_json || row.status === 'cancelled') {
      new EngineEventStream(cursor => view.events(cursor), options.onEvent ?? (() => {})).send(describeDefinition(view.runId, JSON.parse(String(row.definition_json))))
      return withStop(database, projectRunStatus(view))
    }
    // Route overrides: the frozen request stays as written; accepted overrides apply on top, in order.
    const recorded = recordedRouteOverrides(database)
    const routeOverride = options.routeOverride && !routeOverrideRecorded(recorded, options.routeOverride) ? options.routeOverride : undefined
    const overrides = routeOverride ? [...recorded, routeOverride] : recorded
    const config = overrides.length ? applyRouteOverrides(request.config, overrides) : request.config
    // The run was admitted when it started: only the roles a new override moves are a fresh effort choice.
    const admitted = await preflightDefinition({ ...request, config, definition: JSON.parse(String(row.definition_json)), registry: options.registry,
      admittedEfforts: { exceptRoles: routeOverride ? Object.keys(routeOverride.routes) : [] } })
    const result = await execute(database, admitted, { ...options, routeOverride }, true)
    return { ...withStop(database, projectRunStatus(observeLedger(database)), stopOptions(result)), ...('error' in result ? { error: result.error } : {}) }
  } finally { database.close() }
}

/** What `execute` learned about the stop that the ledger does not hold. */
function stopOptions(result: object): { error?: unknown; hint?: StopHint } {
  const { error, stopHint } = result as { error?: unknown; stopHint?: StopHint }
  return { ...(error !== undefined ? { error } : {}), ...(stopHint ? { hint: stopHint } : {}) }
}

/** Every effect runs under one lease and cancellation domain; the saver owns settlement. */
async function execute(database: RunDatabase, admitted: Admitted, options: ResumeDefinitionOptions, resume: boolean) {
  const runId = admitted.request.context.runId, lease = new RunLease(database, runId), token = lease.acquire(leaseOwner())
  const ledger = new RunLedger(database, token, { maxTransitions: admitted.definition.maxTransitions, failFast: admitted.definition.policies?.failFast })
  const controller = new AbortController(), abort = () => controller.abort(options.signal?.reason ?? new EngineError('aborted', 'Execution cancelled'))
  if (options.signal?.aborted) abort()
  options.signal?.addEventListener('abort', abort, { once: true })
  const stopHeartbeat = lease.heartbeat(token, error => controller.abort(error)), inbox = new ControlInbox(database, runId)
  const telemetry = createEngineTelemetry()
  const stream = new EngineEventStream(cursor => ledger.events(cursor), options.onEvent ?? (() => {}), options.afterEvent, undefined, event => telemetry?.observe(event))
  let runtime: Awaited<ReturnType<typeof composeDefinitionRuntime>> | undefined
  const config = { configurable: { thread_id: String(ledger.run().checkpoint_thread_id) }, durability: 'sync' as const,
    recursionLimit: admitted.definition.maxTransitions * 4 + 20 }
  const controlTimer = setInterval(() => {
    try {
      if (inbox.cancellationRequested()) controller.abort(new EngineError('aborted', 'Cancellation requested'))
      const limit = ledgerBudget(ledger).maxDurationMs
      if (limit !== undefined && ledger.activeDurationMs() >= limit) controller.abort(new EngineError('timeout', 'Workflow active-duration budget exhausted', DURATION_BUDGET_STOP))
    } catch (error) { controller.abort(error) }
  }, 250)
  controlTimer.unref()
  try {
    ledger.settleAbandonedInvocations()
    stream.send(describeDefinition(runId, admitted.definition))
    runtime = await composeDefinitionRuntime(database, ledger, admitted, stream, controller.signal)
    const { graph, saver, deps } = runtime
    deps.initializeCandidate()
    if (options.answers && Object.keys(options.answers).length) {
      validateAnswers(ledger, options.answers)
      ledger.answerInterrupts(options.answers)
    }
    for (const target of options.recover ?? []) {
      const rows = database.sqlite.prepare("SELECT a.attempt_id FROM attempts a JOIN visits v ON a.visit_id=v.visit_id JOIN steps s ON s.last_attempt_id=a.attempt_id WHERE a.run_id=? AND (a.attempt_id=? OR a.node_path=?) AND a.terminal_digest IS NULL AND a.status IN ('running','interrupted') AND v.effect='write'").all(runId, target, target)
      if (rows.length !== 1) throw new EngineError('recovery_ambiguous', 'Recovery must identify exactly one interrupted write attempt')
      ledger.authorizeRecovery(String(rows[0].attempt_id))
    }
    if (resume) database.transaction('workflow-resumed', () => {
      lease.assert(token)
      // An explicit resume supersedes pause requests that arrived before it.
      inbox.consumePauses()
      if (options.routeOverride) appendRunEvent(database, runId, ROUTE_OVERRIDE_EVENT, JSON.parse(JSON.stringify(options.routeOverride)) as JsonValue)
      appendRunEvent(database, runId, 'workflow_resumed', {})
    })
    stream.flush()
    const snapshot = await graph.getState(config, { subgraphs: true })
    const activeInterrupts = new Set(snapshot.tasks.flatMap(task => task.interrupts).map(value => value.id))
    // Resume each active LangGraph interrupt with the answer of its latest durable occurrence, and only when
    // that occurrence is answered: LangGraph appends it to the task's earlier answers (a later decision round).
    const latest = new Map<string, ReturnType<RunLedger['interrupts']>[number]>()
    for (const value of ledger.interrupts()) {
      const id = interruptLangGraphId(value.id), seen = latest.get(id)
      if (activeInterrupts.has(id) && (!seen || interruptOccurrence(value.id) > interruptOccurrence(seen.id))) latest.set(id, value)
    }
    const answers = Object.fromEntries([...latest].filter(([, value]) => value.answer !== undefined).map(([id, value]) => [id, value.answer!]))
    const checkpoint = await saver.getTuple(config)
    const hasInterrupts = snapshot.tasks.some(task => task.interrupts.length > 0)
    if (hasInterrupts && !Object.keys(answers).length) return projectRunStatus(ledger)
    await graph.invoke(!checkpoint ? initialDefinitionState(admitted.request.change ? { changeId: admitted.request.change } : {}) : Object.keys(answers).length && hasInterrupts ? new Command({ resume: answers }) : null,
      { ...config, signal: controller.signal })
    ledger.settlePause()
    const row = ledger.run()
    if (!row.completion_json && !ledger.pendingInterrupts().length && !['interrupted', 'failed', 'blocked'].includes(String(row.status))) {
      throw new EngineError('completion_missing', 'Graph stopped without a durable completion or pending interruption')
    }
    return projectRunStatus(ledger)
  } catch (error) {
    // A lost owner may observe, but can never settle effects after a newer epoch.
    if (controller.signal.reason instanceof EngineError && controller.signal.reason.code === 'lease_lost') throw controller.signal.reason
    const reason = controller.signal.aborted ? controller.signal.reason : error
    const pause = controller.signal.aborted ? undefined : pauseOf(error)
    const code = pause ? 'paused' : reason instanceof EngineError || reason && typeof reason === 'object' && 'code' in reason ? String((reason as { code: unknown }).code) : 'execution_failed'
    const message = reason instanceof Error ? reason.message : String(reason)
    // The typed cause of the stop: who cancelled, or the engine limit that ended the run.
    const stopHint: StopHint | undefined = code === 'aborted' ? { cancelledBy: inbox.cancellationRequested() ? 'person' : 'signal' }
      : reason instanceof EngineError && reason.details === DURATION_BUDGET_STOP ? { code: DURATION_BUDGET_STOP.stop satisfies StopCode } : undefined
    let settled: string | undefined
    database.transaction('execution-stopped', () => {
      lease.assert(token)
      const row = ledger.run()
      if (row.completion_json) return
      const status = code === 'aborted' ? 'cancelled' : pause ? 'paused' : row.status === 'interrupted' || code === 'recover_required' ? 'interrupted' : 'failed'
      settled = status
      database.put('runs', { ...row, status, active_duration_ms: ledger.activeDurationMs(), active_started_at: null, updated_at: new Date().toISOString() })
      if (pause) {
        inbox.consumePauses()
        appendRunEvent(database, runId, 'workflow_paused', { requestId: pause.requestId, reason: pause.reason })
      } else {
        // The stop record is written with the terminal event, so the ledger alone answers "why".
        let stop: StopRecord | undefined
        try { stop = runStop(projectRunStatus(ledger), { error: { code, message }, ...(stopHint ? { hint: stopHint } : {}) }) } catch { /* The record is evidence; settlement never depends on it. */ }
        appendRunEvent(database, runId, status === 'cancelled' ? 'workflow_cancelled' : 'workflow_failed', { error: { code, message }, ...(stop ? { stop: JSON.parse(JSON.stringify(stop)) as JsonValue } : {}) })
      }
    })
    if (inbox.cancellationRequested()) inbox.acknowledgeCancellation(token)
    const status = projectRunStatus(ledger)
    // A requested pause is a resumable stop, not a failure.
    return settled === 'paused' ? status : { ...status, error: { code, message }, ...(stopHint ? { stopHint } : {}) }
  } finally {
    clearInterval(controlTimer); stopHeartbeat(); options.signal?.removeEventListener('abort', abort)
    runtime?.close(); stream.flush(); lease.release(token); await telemetry?.close()
  }
}

/** The pause request carried by an admission refusal, also when several branches refused together. */
function pauseOf(error: unknown): { requestId: string; reason: string } | undefined {
  const errors = error instanceof AggregateError ? error.errors : [error]
  for (const value of errors) {
    if (value instanceof EngineError && value.code === 'paused' && value.details && typeof value.details === 'object' && !Array.isArray(value.details)) {
      const details = value.details as { requestId?: unknown; reason?: unknown }
      if (typeof details.requestId === 'string' && typeof details.reason === 'string') return { requestId: details.requestId, reason: details.reason }
    }
  }
  return undefined
}

function validateAnswers(ledger: RunLedger, answers: Record<string, JsonValue>): void {
  const known = new Map(ledger.interrupts().map(value => [value.id, value]))
  for (const [id, value] of Object.entries(answers)) {
    const request = known.get(id)
    if (!request) throw new EngineError('interrupt_not_found', 'Unknown interrupt ID')
    if (request.kind === 'host-task') {
      const payload = request.value && typeof request.value === 'object' && !Array.isArray(request.value) ? request.value : {}
      const outcomes = Array.isArray(payload.outcomes) ? payload.outcomes.filter((item): item is string => typeof item === 'string') : []
      validateHostTaskResult(value, outcomes)
      continue
    }
    const object = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
    if (request.kind === 'question') {
      if (typeof object.answer !== 'string' || !object.answer.trim()) throw new EngineError('invalid_resume', 'Resume requires a matching nonempty answer or explicit approval')
      // questionOptions: an answer may name one offered choice by id.
      if (object.optionId !== undefined && (typeof object.optionId !== 'string' || !offeredOptions(request.value).some(option => option.id === object.optionId))) throw new EngineError('invalid_resume', 'The chosen option is not one the question offered')
      continue
    }
    // questionOptions: an approval (never a gate) may be rejected with the person's reason.
    const rejected = request.kind === 'approval' && object.approved === false && typeof object.reason === 'string' && !!object.reason.trim()
    if (object.approved !== true && !rejected) throw new EngineError('invalid_resume', 'Resume requires a matching nonempty answer or explicit approval')
  }
}

export async function signalRun(directory: string, text: string, requestId?: string) {
  const database = await RunDatabase.open(path.join(directory, 'run.sqlite'))
  try { return new ControlInbox(database, observeLedger(database).runId).append(text, { requestId }) } finally { database.close() }
}

export async function cancelRun(directory: string, requestId?: string) {
  const database = await RunDatabase.open(path.join(directory, 'run.sqlite'))
  try {
    const runId = observeLedger(database).runId, inbox = new ControlInbox(database, runId), accepted = inbox.cancel(requestId)
    const lease = new RunLease(database, runId)
    if (leaseLive(lease.current())) return accepted
    const token = lease.acquire(leaseOwner())
    try {
      const ledger = new RunLedger(database, token, { maxTransitions: 1 })
      database.transaction('workflow-cancelled', () => {
        lease.assert(token)
        const run = ledger.run()
        // An idempotent retry or a run finishing between inbox admission and
        // lease acquisition must not rewrite terminal truth or duplicate it.
        if (run.status === 'cancelled' || run.status === 'succeeded' || run.completion_json) return
        database.put('runs', { ...run, status: 'cancelled', active_duration_ms: ledger.activeDurationMs(), active_started_at: null })
        // No process owned the run: the cancellation is the request itself (`runtime cancel`).
        let stop: StopRecord | undefined
        try { stop = runStop(projectRunStatus(ledger), { hint: { cancelledBy: 'person' } }) } catch { /* The record is evidence; settlement never depends on it. */ }
        appendRunEvent(database, runId, 'workflow_cancelled', stop ? { stop: JSON.parse(JSON.stringify(stop)) as JsonValue } : {})
      })
      inbox.acknowledgeCancellation(token)
    } finally { lease.release(token) }
    return accepted
  } finally { database.close() }
}

export const PAUSE_OUTCOMES = ['requested', 'paused', 'already-paused', 'not-running', 'terminal'] as const
export type PauseOutcome = typeof PAUSE_OUTCOMES[number]
export interface PauseResult { runId: string; requestId: string; reason: string; outcome: PauseOutcome; status: string; createdAt?: string }

/**
 * Cooperative pause. A run executing under a live lease receives an idempotent
 * inbox request: its in-flight attempts finish and commit, the next admission is
 * refused, and the owner settles `paused` with the reason and releases its lease.
 * A run whose owner is gone while still marked running is settled `paused`
 * directly. Terminal, already paused or otherwise stopped runs are left
 * unchanged and reported as such. `runtime resume` continues every paused run.
 */
export async function pauseRun(directory: string, options: { requestId?: string; reason?: string } = {}): Promise<PauseResult> {
  const reason = options.reason ?? 'requested', requestId = options.requestId ?? randomUUID()
  if (!PAUSE_REASON.test(reason)) throw new EngineError('invalid_arguments', 'Pause reason must be a lowercase token of 1–64 characters (for example requested or budget)')
  if (!requestId || requestId.length > 256) throw new EngineError('invalid_arguments', 'Control request ID must contain 1–256 characters')
  const database = await RunDatabase.open(path.join(directory, 'run.sqlite'))
  try {
    const view = observeLedger(database), runId = view.runId
    const result = (outcome: PauseOutcome, createdAt?: string): PauseResult => ({ runId, requestId, reason, outcome, status: String(view.run().status), ...(createdAt ? { createdAt } : {}) })
    const terminal = () => { const row = view.run(); return !!row.completion_json || row.status === 'succeeded' || row.status === 'cancelled' }
    if (terminal()) return result('terminal')
    // Only this exact package can resume the run, so only it may pause it.
    if (!sameRuntimeIdentity(JSON.parse(String(view.run().runtime_identity_json)) as RuntimeIdentity, coreRuntimeIdentity())) throw new EngineError('resume_incompatible', 'Pause requires the retained original Core package')
    const lease = new RunLease(database, runId)
    if (leaseLive(lease.current())) {
      database.upgradeSchema()
      const accepted = new ControlInbox(database, runId).pause(reason, requestId)
      return result('requested', accepted.createdAt)
    }
    if (view.run().status === 'paused') return result('already-paused')
    if (view.run().status !== 'running') return result('not-running')
    const token = lease.acquire(leaseOwner())
    let outcome: PauseOutcome = 'paused'
    try {
      const ledger = new RunLedger(database, token, { maxTransitions: 1 })
      database.transaction('workflow-paused', () => {
        lease.assert(token)
        const run = ledger.run()
        // The owner may have settled between the observation and the lease.
        if (run.completion_json || run.status !== 'running') { outcome = run.status === 'paused' ? 'already-paused' : run.completion_json || run.status === 'succeeded' || run.status === 'cancelled' ? 'terminal' : 'not-running'; return }
        database.put('runs', { ...run, status: 'paused', active_duration_ms: ledger.activeDurationMs(), active_started_at: null, updated_at: new Date().toISOString() })
        appendRunEvent(database, runId, 'workflow_paused', { requestId, reason })
      })
    } finally { lease.release(token) }
    return result(outcome)
  } finally { database.close() }
}

import { RunDatabase } from './checkpoint/database.js'
import { leaseLive } from './checkpoint/lease.js'
import { RunLedger } from './checkpoint/ledger.js'
import { EngineError, type DurableEngineEvent } from './contracts.js'
import type { WriteTurnContinuation } from './write-turn.js'
import type { WorkflowDefinition } from './definition-types.js'
import { ledgerWorkflowState } from './invocation-context.js'
import { runtimeEfficiency } from '../efficiency.js'
import path from 'node:path'
import { definitionEfficiencySummary } from './efficiency-summary.js'
import { ControlInbox } from './steering/inbox.js'

/** An observer has no valid execution token; every attempted mutation remains fenced. */
export function observeLedger(database: RunDatabase): RunLedger {
  const row = database.sqlite.prepare('SELECT run_id,definition_json FROM runs').get()
  if (!row) throw new EngineError('run_not_found', 'Run does not exist')
  const definition = JSON.parse(String(row.definition_json)) as WorkflowDefinition
  return new RunLedger(database, { runId: String(row.run_id), owner: 'read-only-observer', epoch: -1, expiresAt: 0 }, { maxTransitions: definition.maxTransitions })
}

export function projectRunStatus(ledger: RunLedger, compact = true) {
  const row = ledger.run(), definition = JSON.parse(String(row.definition_json)) as WorkflowDefinition
  const base = ledgerWorkflowState(ledger, definition, '*'), pending = ledger.pendingInterrupts()
  const steps = ledger.db.sqlite.prepare(`SELECT s.*, a.output_json, a.terminal_digest FROM steps s
    LEFT JOIN attempts a ON a.attempt_id=s.last_attempt_id AND a.run_id=s.run_id
    WHERE s.run_id=? ORDER BY s.node_path,s.scope_id`).all(ledger.runId)
  const failures = ledger.db.sqlite.prepare("SELECT node_path,scope_id,branch,status,attempt,visit,ended_at,error_code,error_message FROM attempts WHERE run_id=? AND status IN ('failed','interrupted','blocked') ORDER BY started_at DESC LIMIT 8").all(ledger.runId)
  // Write-turn recovery: each attempt that continued an interrupted one, from its durable event.
  const continued = ledger.db.sqlite.prepare("SELECT payload_json,inherited FROM events WHERE run_id=? AND type='step_continued' ORDER BY sequence").all(ledger.runId).map(row => {
    const event = JSON.parse(String(row.payload_json)) as DurableEngineEvent & { payload: WriteTurnContinuation }
    return { inherited: row.inherited === 1, nodePath: String(event.nodePath), scopeId: String(event.scopeId), ...(event.branchId ? { branch: event.branchId } : {}), visit: Number(event.visit), attempt: Number(event.attempt),
      previousAttempt: event.payload.previousAttempt, code: event.payload.code, treeChanged: event.payload.treeChanged, at: event.timestamp }
  })
  // A fork's inherited attempts were continued too, but only this run's own continuations are its history.
  const continuations = continued.filter(value => !value.inherited).map(({ inherited: _inherited, ...value }) => value)
  const lease = ledger.lease.current()
  const recoverable = ledger.db.sqlite.prepare("SELECT a.node_path,a.scope_id,a.attempt_id,a.status,v.effect FROM attempts a JOIN visits v ON a.visit_id=v.visit_id JOIN steps s ON s.last_attempt_id=a.attempt_id WHERE a.run_id=? AND a.terminal_digest IS NULL AND a.status IN ('running','interrupted') AND v.effect='write'").all(ledger.runId)
  // A requested pause (runtime pause) records its reason on the workflow_paused event.
  const pauseEvent = row.status === 'paused' && !pending.length
    ? ledger.db.sqlite.prepare("SELECT at,payload_json FROM events WHERE run_id=? AND type='workflow_paused' ORDER BY sequence DESC LIMIT 1").get(ledger.runId) : undefined
  const pausePayload = pauseEvent ? (JSON.parse(String(pauseEvent.payload_json)) as { payload?: { requestId?: unknown; reason?: unknown } }).payload : undefined
  const pause = pausePayload && typeof pausePayload.reason === 'string' && typeof pausePayload.requestId === 'string'
    ? { requestId: pausePayload.requestId, reason: pausePayload.reason, at: String(pauseEvent!.at) } : undefined
  const next = pending[0]?.nodePath ?? (row.status === 'succeeded' || row.status === 'cancelled' ? null : base.nextStep)
  const state = { ...(compact ? { runId: base.runId, traceId: base.traceId, status: base.status, updatedAt: base.updatedAt, usage: base.usage,
    ...(base.pendingApproval ? { pendingApproval: base.pendingApproval } : {}), ...(base.pendingQuestion ? { pendingQuestion: base.pendingQuestion } : {}) } : base),
    nextNodePath: next, nextStep: next, ...(pause ? { pause } : {}),
    steps: Object.fromEntries(steps.map(step => [String(step.node_path), { kind: String(step.kind), status: String(step.status), visits: Number(step.visits) }])),
    scopes: steps.map(step => {
      // Read only the current committed attempt. A previous successful visit is
      // not evidence for a later pending/failed visit of the same node.
      const result = !compact && step.terminal_digest && step.output_json
        ? JSON.parse(String(step.output_json)) as { output?: unknown } : undefined
      return { nodePath: String(step.node_path), scopeId: String(step.scope_id), branch: step.branch_id,
        kind: String(step.kind), status: String(step.status), visits: Number(step.visits),
        attemptId: step.last_attempt_id === null ? null : String(step.last_attempt_id),
        ...(result && Object.hasOwn(result, 'output') ? { output: result.output } : {}) }
    }),
    lease: lease ? { owner: lease.owner, epoch: lease.epoch, expiresAt: lease.expiresAt, active: leaseLive(lease) } : null,
    recoverableSteps: recoverable.map(value => ({ nodePath: String(value.node_path), scopeId: String(value.scope_id), attemptId: String(value.attempt_id), status: String(value.status), effect: 'write' as const })),
    steering: new ControlInbox(ledger.db, ledger.runId).status(),
    ...(continuations.length ? { continuations: continuations.slice(-8) } : {}),
    reservations: ledger.reservationStatus(), pendingInterrupts: pending, recentFailures: failures.map(failure => ({ nodePath: failure.node_path, scopeId: failure.scope_id, branch: failure.branch,
      status: failure.status, attempt: failure.attempt, visit: failure.visit, at: failure.ended_at, error: { code: failure.error_code, message: String(failure.error_message ?? '').slice(-6000) },
      // The turn went on after this attempt: history, not why the run stopped.
      ...(continued.some(value => value.nodePath === failure.node_path && value.scopeId === failure.scope_id && value.visit === failure.visit && value.previousAttempt === failure.attempt) ? { continued: true } : {}) })),
  }
  return { type: 'runtime-status' as const, engineVersion: 2, state,
    workflow: { id: definition.id, version: definition.version, source: String(row.source) },
    completion: row.completion_json ? JSON.parse(String(row.completion_json)) : null,
    ...(row.fork_of ? { forkOf: String(row.fork_of) } : {}),
    metrics: runtimeEfficiency(base), efficiencySummary: definitionEfficiencySummary(ledger, base), revision: ledger.db.revision, eventCursor: Number(row.next_event_sequence) - 1,
  }
}

/** Status never fingerprints a repository, changes ACLs or acquires an execution lease. */
export async function statusRun(directory: string, compact = true) {
  const database = await RunDatabase.open(path.join(directory, 'run.sqlite'), { readOnly: true })
  try { return projectRunStatus(observeLedger(database), compact) } finally { database.close() }
}

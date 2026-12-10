import { archivedOpenSpecChange, archiveOpenSpecChange } from '../../graph/artifacts.js'
import { describeArchivePreflight, previewOpenSpecArchive } from '../../graph/archive-preflight.js'
import { OpenSpecCommandError, resolveOpenSpecCli, runOpenSpec } from '../../openspec.js'
import { EngineError, type JsonValue, type Piece, type PieceResult } from '../contracts.js'
import { CARRY_MODES, type CarryMode, type CarryOutcome, type ReceiptCarryPort } from '../receipt-carry.js'
import type { PieceDependencies, PieceDependencyProvider } from './ports.js'
import { boundedText, json, paramsSchema, text } from './shared.js'

const schema = paramsSchema({ change: { type: 'string', minLength: 1, maxLength: 128 }, allowArchived: { type: 'boolean' }, repositoryId: { type: 'string', minLength: 1, maxLength: 128 } }, ['change'])
export function changeId(value: string): string {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value) || value.length > 64) throw new EngineError('invalid_arguments', 'Invalid OpenSpec change identifier')
  return value
}

export type OpenSpecCheck = { ok: true; output: JsonValue } | { ok: false; kind: 'validate' | 'archive-preflight'; output: JsonValue; note: string }
/**
 * `openspec validate --strict` through the pinned CLI, then a dry-run archive on a
 * disposable copy. A failure carries the bounded note a planning role repairs from.
 */
export async function checkOpenSpecChange(root: string, change: string, signal?: AbortSignal): Promise<OpenSpecCheck> {
  let stdout: string, exited = true
  try { stdout = await runOpenSpec(resolveOpenSpecCli(), root, ['validate', change, '--strict', '--json'], signal) }
  catch (error) {
    if (!(error instanceof OpenSpecCommandError) || error.exitCode === undefined || error.exitCode < 1) throw error
    stdout = error.stdout
    exited = false
  }
  let report: { items?: Array<{ id?: string; type?: string; valid?: boolean; issues?: Array<{ level?: string; path?: string; message?: string }> }> }
  try { report = JSON.parse(stdout) as typeof report }
  catch { throw new EngineError('openspec_invalid_output', 'OpenSpec did not return its validation report') }
  const item = report.items?.find(entry => entry.id === change && entry.type === 'change')
  if (!item || typeof item.valid !== 'boolean') throw new EngineError('openspec_invalid_output', 'OpenSpec validation did not report the requested change')
  if (!exited || !item.valid) {
    const issues = (item.issues ?? []).filter(issue => issue.level === 'ERROR').slice(0, 20).map(issue => `- ${issue.path ? issue.path + ': ' : ''}${issue.message ?? 'invalid'}`)
    return { ok: false, kind: 'validate', output: json(report), note: [`OpenSpec validation failed for change ${change}.`, ...issues].join('\n') }
  }
  const preflight = await previewOpenSpecArchive(root, change, signal)
  if (!preflight.valid) return { ok: false, kind: 'archive-preflight', output: json({ ...report, archivePreflight: preflight }), note: describeArchivePreflight(change, preflight) }
  return { ok: true, output: json(report) }
}

export function openSpecPieces(bindings: PieceDependencyProvider): Piece[] {
  return [{
    descriptor: { kind: 'openspec-validate', paramsSchema: schema, outcomes: ['pass', 'fail', 'failed'], effect: 'read', requiresAI: false },
    async execute(params, context): Promise<PieceResult> {
      const deps = bindings()
      if (params.repositoryId !== undefined && params.repositoryId !== deps.context.artifactRepositoryId) throw new EngineError('artifact_scope_mismatch', 'OpenSpec repository must match the frozen artifact repository')
      const change = changeId(text(params.change))
      const archived = params.allowArchived === true ? archivedOpenSpecChange(deps.context, change) : undefined
      if (archived) return { outcome: 'pass', output: { change, archived, skipped: true } }
      const checked = await checkOpenSpecChange(deps.context.artifactRoot, change, context.signal)
      // The planning role only learns why it was sent back through history.
      if (!checked.ok) return { outcome: 'fail', output: checked.output, history: [{ id: context.frame.attemptId + ':' + checked.kind, transition: context.frame.transition, attempt: context.frame.attempt, ordinal: 0, nodePath: context.frame.nodePath, text: boundedText(checked.note) }] }
      return { outcome: 'pass', output: checked.output }
    },
  }, {
    descriptor: { kind: 'openspec-archive', paramsSchema: { ...schema, properties: { ...(schema.properties as import('../contracts.js').JsonObject), requiresVerified: { type: 'boolean' }, reviewedCandidate: { type: 'string' }, approvedCandidate: { type: 'string' },
      // receiptCarry: opt-in; `off` (the default) is the behaviour of a Core without the parameter.
      carryReceipt: { enum: [...CARRY_MODES] } } }, outcomes: ['next', 'failed'], effect: 'write', requiresAI: false },
    async execute(params, context): Promise<PieceResult> {
      const deps = bindings()
      if (params.repositoryId !== undefined && params.repositoryId !== deps.context.artifactRepositoryId) throw new EngineError('artifact_scope_mismatch', 'OpenSpec repository must match the frozen artifact repository')
      const change = changeId(text(params.change))
      const mode: CarryMode = params.carryReceipt === 'compare' || params.carryReceipt === 'trusted' ? params.carryReceipt : 'off'
      const port = receiptCarryPort(deps)
      const carry = mode === 'off' ? undefined : port
      const snapshot = deps.executionSnapshot(context)
      const verified = snapshot.verified ?? deps.verifiedBeforeWrite?.(context)
      /** The node's own conditions on the candidate it archives: verified, and the one the review and the approval bound. */
      const refusal = (): PieceResult | undefined => {
        if (params.requiresVerified && (!snapshot.candidate || !verified || verified.candidateHash !== snapshot.candidate.hash)) return { outcome: 'failed', output: { reason: 'unverified' } }
        if ([params.reviewedCandidate, params.approvedCandidate].some(hash => hash !== undefined && hash !== snapshot.candidate?.hash)) return { outcome: 'failed', output: { reason: 'candidate_changed' } }
        return undefined
      }
      // An archive that already happened is its own success: a retried or resumed archive finds the
      // candidate moved by its own earlier write, so the conditions above (which that earlier attempt
      // passed) can no longer hold. That is only true while nothing else moved. The manifest this node
      // recorded behind its conditions, before it wrote, is the proof: when every difference since
      // lies in the artifact tree the archive is skipped without judging the hashes again. Without
      // that proof (another run, a fork, an edit during the pause) the conditions are judged on the
      // current candidate, exactly as before the skip existed, so a changed candidate is verified,
      // reviewed and approved again. Nothing is certified here either way.
      const archived = params.allowArchived === true ? archivedOpenSpecChange(deps.context, change) : undefined
      if (archived) {
        const proven = port?.archiveBaselineHolds?.(context) === true
        const refused = proven ? undefined : refusal()
        if (refused) return refused
        const outcome = carry && mode !== 'off' ? carry.completeReceiptCarry(context, mode) : undefined
        // Judged again and passed: the current candidate is the one the review and the approval bound.
        const bound = !proven && (params.reviewedCandidate !== undefined || params.approvedCandidate !== undefined) ? snapshot.candidate?.hash : undefined
        return { outcome: 'next', output: { change, archived, skipped: true, ...carryOutput(outcome, bound) }, ...(outcome?.receipt ? { receipt: outcome.receipt } : {}) }
      }
      const refused = refusal()
      if (refused) return refused
      const initial = snapshot.candidate?.hash
      // The candidate's manifest is durable before anything moves, so a crash between the move and
      // the terminal commit can still prove what the archive changed (for the skip above and the carry).
      ;(carry ?? (params.allowArchived === true ? port : undefined))?.beginReceiptCarry(context)
      try {
        await archiveOpenSpecChange(deps.context, change, { directory: deps.artifactDirectory(context), beforePublish: () => {
          if (initial !== deps.executionSnapshot(context).candidate?.hash) throw new EngineError('candidate_changed', 'Candidate changed while preparing the OpenSpec archive')
        } }, context.signal)
      } catch (error) {
        if (!(error instanceof OpenSpecCommandError) || error.exitCode === undefined || error.exitCode < 1) throw error
        return { outcome: 'failed', status: 'failed', error: { code: 'openspec_command_failed', message: boundedText(error.message, 4000) },
          output: { change, exitCode: error.exitCode, stdout: boundedText(error.stdout) } }
      }
      const outcome = carry && mode !== 'off' ? carry.completeReceiptCarry(context, mode) : undefined
      return { outcome: 'next', output: { change, archived: true, ...carryOutput(outcome) }, ...(outcome?.receipt ? { receipt: outcome.receipt } : {}),
        history: [{ id: context.frame.attemptId + ':archive', transition: context.frame.transition, attempt: context.frame.attempt, ordinal: 0, nodePath: context.frame.nodePath, text: boundedText('Archived OpenSpec change ' + change) }] }
    },
  }]
}

/** The engine-owned carry operations, when the host of these pieces provides them. */
function receiptCarryPort(deps: PieceDependencies): ReceiptCarryPort | undefined {
  const port = deps as PieceDependencies & Partial<ReceiptCarryPort>
  return typeof port.beginReceiptCarry === 'function' && typeof port.completeReceiptCarry === 'function' ? port as PieceDependencies & ReceiptCarryPort : undefined
}

/**
 * Carry fields of the archive output (absent with `carryReceipt: 'off'`).
 * `carried` is true only for a trusted carry: the one case a recipe may skip its
 * post-archive verification. `candidateHash` is the archived candidate an `end`
 * node can bind to (`archiveFrom`): it is published when the baseline this node
 * recorded behind its verified/reviewed/approved checks proves that nothing outside
 * the artifact tree moved since (a first attempt, a retry and a later visit alike),
 * or, for an archive found already done without that proof, when the current
 * candidate passed the node's reviewed/approved conditions again (`bound`).
 */
function carryOutput(outcome: CarryOutcome | undefined, bound?: string): Record<string, JsonValue> {
  if (!outcome) return {}
  const candidateHash = outcome.candidateHash !== null && outcome.confinedToArtifactTree ? outcome.candidateHash : bound
  return { carried: outcome.summary.mode === 'trusted' && outcome.receipt !== undefined, carry: json(outcome.summary), ...(candidateHash !== undefined ? { candidateHash } : {}) }
}

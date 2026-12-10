import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { baselineInputIdentity, candidateChangedReceipt, candidateContentIdentity, candidateManifest, candidateManifestHash, fingerprintCandidate, persistCheckEvidence, readCandidateScope, pipelineStateDirectory,
  type CandidateManifest, type CandidateScope, type PipelineContext, type VerificationEvidencePort, type VerificationReceipt } from '../../pipeline/pipeline-state.js'
import { resolveRoleDescriptor } from '../config.js'
import type { RuntimeConfig } from '../executor-types.js'
import type { ExecutorRegistry } from '../executors.js'
import { prepareOpenSpec, roleOpenSpecContext, type OpenSpecRoleContext } from '../openspec.js'
import type { ProviderInvocation } from '../efficiency-types.js'
import type { RoleExecutionState, RoleStatePort } from '../role-state.js'
import { contentDigest } from './canonical-json.js'
import { EngineError, type AttemptFrame, type CandidateState, type EngineEffect, type JsonValue, type PieceExecutionContext, type PieceResult } from './contracts.js'
import type { RunLedger } from './checkpoint/ledger.js'
import type { WorkflowDefinition } from './definition-types.js'
import { definitionNodeAt, invocationStepContext, roleAt } from './invocation-context.js'
import type { PieceDependencies, PieceStatePort } from './pieces/ports.js'

import type { ProjectMemory, SqliteProjectStore } from './store/sqlite-store.js'
import { deriveImplementationBinding, type ImplementationBinding } from './pieces/implementation-binding.js'
import { carriedEvidence, carriedReceipt, carrySummary, compareWithVerification, confinedToArtifactTree, evaluateCarry, withdrawCarriedOutput,
  type CarriedVerification, type CarryComparison, type CarryDecision, type CarryMode, type CarryOutcome, type CarryScanLimits, type ReceiptCarryPort } from './receipt-carry.js'
import { receiptPlanHash } from './receipt-carry.js'
import { artifactDigest, type WriteTurnContinuation } from './write-turn.js'

const json = (value: unknown): JsonValue => JSON.parse(JSON.stringify(value)) as JsonValue

/** Adapters are bound to one frozen project, definition and execution lease. */
export class RunPieceDependencies implements PieceDependencies, ReceiptCarryPort {
  readonly policies: PieceDependencies['policies']
  /** Bounds of the receipt-carry reference scan; a test may tighten them, production never widens them. */
  carryScanLimits?: CarryScanLimits
  constructor(readonly context: PipelineContext, readonly config: RuntimeConfig, readonly registry: ExecutorRegistry,
    private readonly definition: WorkflowDefinition, private readonly ledger: RunLedger, private readonly directory: string,
    readonly change?: string, private readonly projectMemory?: SqliteProjectStore) { this.policies = definition.policies }

  memory(context: PieceExecutionContext): ProjectMemory {
    if (!this.projectMemory) throw new EngineError('memory_unavailable', 'Project memory is not bound to this execution')
    const kind = this.ledger.db.get('visits', { visit_id: context.frame.visitId })?.kind
    const prefixes = kind === 'verify' ? [['verification', 'known-commands']] : kind === 'role-turn' ? [['roles', roleAt(this.definition, context.frame.nodePath), 'sessions'], ['review', 'notes']] : []
    return this.projectMemory.forAccess(prefixes.length ? 'write' : 'none', { namespacePrefixes: prefixes })
  }

  private implementationBindings(): ImplementationBinding[] {
    return this.ledger.db.sqlite.prepare("SELECT value_json FROM piece_state WHERE run_id=? AND key='binding:implementation'").all(this.ledger.runId)
      .map(row => JSON.parse(String(row.value_json)) as ImplementationBinding)
      .filter(binding => binding.parentRunId === this.context.runId)
  }

  bindImplementation(context: PieceExecutionContext, change: string, shared = false): ImplementationBinding {
    const scoped = shared ? { ...context, frame: { ...context.frame, nodePath: context.frame.scope.nodePathPrefix } } : context
    const binding = deriveImplementationBinding(this.context, scoped, change)
    if (shared) binding.shared = true
    const previous = shared ? this.ledger.readScopedPieceState(context.frame, binding.nodePath, 'binding:implementation') : this.ledger.readPieceState(context.frame, 'binding:implementation')
    if (previous !== undefined && contentDigest(previous) !== contentDigest(binding)) throw new EngineError('scope_mismatch', 'Implementation binding changed within a frozen run')
    if (previous === undefined) {
      if (shared) this.ledger.writeScopedPieceState(context.frame, binding.nodePath, 'binding:implementation', json(binding))
      else this.ledger.writePieceState(context.frame, 'binding:implementation', json(binding))
    }
    return binding
  }

  private candidateScope(): CandidateScope {
    const row = this.ledger.run()
    const inherited = row.fork_of && row.candidate_json ? (JSON.parse(String(row.candidate_json)) as CandidateState).scope : undefined
    const base: CandidateScope = this.definition.journal === 'implementation' && existsSync(path.join(pipelineStateDirectory(this.context), 'state.json'))
      ? readCandidateScope(this.context)
      : inherited ? this.inheritedCandidateScope(inherited)
        : { context: this.context, scopeHash: contentDigest(this.context), artifactExclusions: this.change ? ['openspec/changes/' + this.change] : [] }
    if (inherited && this.change) base.artifactExclusions = [...new Set([...base.artifactExclusions, 'openspec/changes/' + this.change])]
    const bindings = this.implementationBindings(), repositoryExclusions: Record<string, string[]> = Object.fromEntries(Object.entries(base.repositoryExclusions ?? {}).map(([id, paths]) => [id, [...paths]]))
    for (const binding of bindings) {
      const exclusions = existsSync(path.join(binding.directory, 'state.json')) ? readCandidateScope(binding.context).artifactExclusions : ['openspec/changes/' + binding.change]
      const repository = this.context.repositories.find(item => item.id === binding.context.artifactRepositoryId)!
      const prefix = path.relative(repository.path, binding.context.artifactRoot).split(path.sep).join('/')
      const paths = exclusions.map(relative => prefix ? prefix + '/' + relative : relative)
      repositoryExclusions[repository.id] = [...new Set([...(repositoryExclusions[repository.id] ?? []), ...paths])]
    }
    return { ...base, runtimeExclusions: [...new Set([...(base.runtimeExclusions ?? []), pipelineStateDirectory(this.context), ...bindings.map(binding => binding.directory), ...(this.projectMemory ? ['', '-wal', '-shm'].map(suffix => this.projectMemory!.filename + suffix) : [])])], repositoryExclusions }
  }

  private inheritedCandidateScope(value: NonNullable<CandidateState['scope']>): CandidateScope {
    const strings = (items: unknown): items is string[] => Array.isArray(items) && items.every(item => typeof item === 'string')
    if (typeof value.scopeHash !== 'string' || !strings(value.artifactExclusions) || !strings(value.runtimeExclusions)
      || !value.repositoryExclusions || typeof value.repositoryExclusions !== 'object' || Array.isArray(value.repositoryExclusions)
      || !Object.values(value.repositoryExclusions).every(strings)) throw new EngineError('storage_corrupt', 'Inherited candidate scope is malformed')
    return { context: this.context, scopeHash: value.scopeHash, artifactExclusions: value.artifactExclusions,
      runtimeExclusions: value.runtimeExclusions, repositoryExclusions: value.repositoryExclusions as Record<string, string[]> }
  }

  private candidate(transition: number, revision: number): CandidateState {
    const scope = this.candidateScope()
    return { hash: fingerprintCandidate(scope), atTransition: transition, revision,
      scope: { scopeHash: scope.scopeHash, artifactExclusions: [...scope.artifactExclusions],
        runtimeExclusions: [...(scope.runtimeExclusions ?? [])],
        repositoryExclusions: Object.fromEntries(Object.entries(scope.repositoryExclusions ?? {}).map(([id, paths]) => [id, [...paths]])) } }
  }

  implementationExclusions(_context: PieceExecutionContext) {
    const scope = this.candidateScope()
    return { runtimeExclusions: [pipelineStateDirectory(this.context), ...(scope.runtimeExclusions ?? [])], repositoryExclusions: scope.repositoryExclusions ?? {} }
  }

  fingerprint(): string { return fingerprintCandidate(this.candidateScope()) }

  initializeCandidate(): void {
    if (this.ledger.run().candidate_json) return
    const candidate = this.candidate(0, 1)
    this.ledger.db.transaction('candidate-initialized', () => {
      this.ledger.lease.assert(this.ledger.token)
      this.ledger.db.put('runs', { ...this.ledger.run(), candidate_json: JSON.stringify(candidate), candidate_revision: candidate.revision })
    })
  }

  candidateContent(_context: PieceExecutionContext): { candidateHash: string; contentHash: string; inputsHash: string | null } | null {
    const scope = this.candidateScope(), manifest = candidateManifest(scope), contentHash = candidateContentIdentity(scope, manifest)
    return contentHash ? { candidateHash: candidateManifestHash(manifest), contentHash, inputsHash: baselineInputIdentity(scope, manifest) } : null
  }

  executionSnapshot(context: PieceExecutionContext) {
    const snapshot = this.ledger.scopeSnapshot(context.frame.scope.id), hash = this.fingerprint()
    const candidate = snapshot.candidate?.hash === hash ? snapshot.candidate : this.candidate(context.frame.transition, Number(this.ledger.run().candidate_revision) + 1)
    return { candidate, verified: snapshot.verified?.candidateHash === hash ? snapshot.verified : null }
  }

  /** Write admission revokes certification; the archive may check its immutable pre-write checkpoint against a real receipt. */
  verifiedBeforeWrite(context: PieceExecutionContext) {
    const verified = context.state.$verified
    if (!verified || verified.candidateHash !== this.fingerprint()) return null
    return this.fullReceipt(verified.receiptId, verified.candidateHash) ? verified : null
  }

  /** A valid full verification receipt of this run for exactly that candidate, re-read from the ledger. */
  private fullReceipt(receiptId: string, candidateHash: string): VerificationReceipt | null {
    const receipt = this.ledger.db.get('receipts', { receipt_id: receiptId })
    if (!receipt || receipt.run_id !== this.ledger.runId || receipt.valid !== 1 || receipt.candidate_hash !== candidateHash) return null
    const stored = JSON.parse(String(receipt.receipt_json)) as { scope?: string; evidence?: VerificationReceipt }
    return stored.scope === 'full' && stored.evidence && typeof stored.evidence === 'object' ? stored.evidence : null
  }

  private carryBaselineFile(context: PieceExecutionContext): string {
    return path.join(this.directory, 'receipt-carry', contentDigest({ scope: context.frame.scope.id, node: context.frame.nodePath }) + '.json')
  }

  /**
   * receiptCarry: the candidate as it stood when the archive's own checks passed,
   * recorded before the archive writes. The manifest is self-authenticating (its
   * hash is the candidate hash the ledger row names), so a retry after a crash
   * between the move and the terminal commit decides from the same facts.
   */
  beginReceiptCarry(context: PieceExecutionContext): void {
    const manifest = candidateManifest(this.candidateScope()), candidateHash = candidateManifestHash(manifest)
    const verified = context.state.$verified
    const receiptId = verified && verified.candidateHash === candidateHash && this.fullReceipt(verified.receiptId, candidateHash) ? verified.receiptId : null
    const file = this.carryBaselineFile(context)
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    writeFileSync(file + '.tmp', JSON.stringify(manifest), { mode: 0o600 })
    renameSync(file + '.tmp', file)
    this.ledger.writePieceState(context.frame, 'carry:baseline', { visitId: context.frame.visitId, candidateHash, scopeHash: manifest.scopeHash, receiptId })
  }

  /** The manifest this node last recorded before an archive write, with whether the current visit recorded it. */
  private carryBaseline(context: PieceExecutionContext): { manifest: CandidateManifest; receiptId: string | null; sameVisit: boolean } | null {
    const record = this.ledger.readPieceState(context.frame, 'carry:baseline')
    if (!record || typeof record !== 'object' || Array.isArray(record) || typeof record.visitId !== 'string' || typeof record.candidateHash !== 'string') return null
    try {
      const manifest = JSON.parse(readFileSync(this.carryBaselineFile(context), 'utf8')) as CandidateManifest
      if (manifest?.schemaVersion !== 1 || !Array.isArray(manifest.repositories) || manifest.scopeHash !== record.scopeHash || candidateManifestHash(manifest) !== record.candidateHash) return null
      return { manifest, receiptId: typeof record.receiptId === 'string' ? record.receiptId : null, sameVisit: record.visitId === context.frame.visitId }
    } catch { return null }
  }

  /**
   * archiveAlreadyDoneFirst: the self-authenticating manifest this node recorded behind its own
   * conditions (any visit of it in this run) against the candidate as it is now. True only when
   * every difference lies in the artifact tree: the archive moved, nothing else did.
   */
  archiveBaselineHolds(context: PieceExecutionContext): boolean {
    const baseline = this.carryBaseline(context)
    return baseline !== null && confinedToArtifactTree(this.context, baseline.manifest, candidateManifest(this.candidateScope()))
  }

  completeReceiptCarry(context: PieceExecutionContext, mode: Exclude<CarryMode, 'off'>): CarryOutcome {
    const refused = (reason: CarryDecision['reason']): CarryDecision => ({ eligible: false, reason, changes: [], changeCount: 0 })
    const baseline = this.carryBaseline(context)
    if (!baseline) { const decision = refused('no_verified_candidate'); return { decision, candidateHash: null, confinedToArtifactTree: false, summary: carrySummary(mode, decision) } }
    const after = candidateManifest(this.candidateScope()), candidateHash = candidateManifestHash(after)
    // `confined` (the hash an `end` may bind to) holds for a baseline of any visit of this node; a
    // receipt is only carried across the move of the very visit that recorded the baseline.
    const confined = confinedToArtifactTree(this.context, baseline.manifest, after)
    const fromCandidateHash = candidateManifestHash(baseline.manifest)
    const original = baseline.sameVisit && baseline.receiptId ? this.fullReceipt(baseline.receiptId, fromCandidateHash) : null
    const decision = original ? evaluateCarry({ context: this.context, before: baseline.manifest, after, receipt: original, ...(this.carryScanLimits ? { limits: this.carryScanLimits } : {}) }) : refused('no_verified_candidate')
    if (!decision.eligible || !original || !baseline.receiptId || !decision.tree) return { decision, candidateHash, confinedToArtifactTree: confined, summary: carrySummary(mode, decision) }
    const planHash = original.planHash ?? receiptPlanHash(this.context, original)
    const configured = (original as { configuredPlanHash?: unknown }).configuredPlanHash
    const configuredPlanHash = typeof configured === 'string' && /^[0-9a-f]{16,}$/.test(configured) ? configured : undefined
    const receipt = carriedReceipt('carried-' + contentDigest({ carriedFrom: baseline.receiptId, candidateHash, visit: context.frame.visitId, mode }).slice(0, 40), {
      kind: 'carried', schemaVersion: 1, mode, carriedFrom: baseline.receiptId, fromCandidateHash, candidateHash, planHash, ...(configuredPlanHash ? { configuredPlanHash } : {}),
      reason: decision.reason, tree: decision.tree, changes: decision.changes, changeCount: decision.changeCount, ...(decision.scan ? { scan: decision.scan } : {}), completedAt: new Date().toISOString() })
    return { decision, receipt, candidateHash, confinedToArtifactTree: confined, summary: carrySummary(mode, decision, receipt) }
  }

  /** The tree as write-turn recovery compares it: the candidate, plus the artifact paths its hash leaves out (the OpenSpec change). No git write. */
  private writeTurnCheckpoint(): { candidateHash: string; artifactsHash: string } {
    const scope = this.candidateScope(), repositories = new Map(this.context.repositories.map(repository => [repository.id, repository.path]))
    const artifactRepository = repositories.get(this.context.artifactRepositoryId)!
    const roots = [...(this.change ? [path.join(this.context.artifactRoot, 'openspec', 'changes', this.change)] : []),
      ...scope.artifactExclusions.map(relative => path.join(artifactRepository, relative)),
      ...Object.entries(scope.repositoryExclusions ?? {}).flatMap(([id, paths]) => repositories.has(id) ? paths.map(relative => path.join(repositories.get(id)!, relative)) : [])]
    return { candidateHash: fingerprintCandidate(scope), artifactsHash: artifactDigest(roots) }
  }

  /**
   * writeTurnRecovery: the visit's first attempt records the tree it starts from; a later attempt of the
   * same visit is told which attempt it continues and whether anything changed since. Decided once per
   * attempt, so a replay after a question reads the same answer. A lost checkpoint counts as a changed tree.
   */
  beginWriteTurn(frame: AttemptFrame): WriteTurnContinuation | null {
    const key = (name: string): string => 'memo:' + frame.visitId + ':write-turn:' + name
    const decided = this.ledger.readPieceState(frame, key('attempt:' + frame.attempt)) as { continuation: WriteTurnContinuation | null } | undefined
    if (decided) return decided.continuation
    const checkpoint = this.writeTurnCheckpoint(), saved = this.ledger.readPieceState(frame, key('checkpoint'))
    if (saved === undefined) this.ledger.writePieceState(frame, key('checkpoint'), checkpoint)
    const previous = this.ledger.previousAttempt(frame)
    const continuation: WriteTurnContinuation | null = previous ? { previousAttempt: previous.attempt, code: previous.code, treeChanged: saved === undefined || contentDigest(saved) !== contentDigest(checkpoint) } : null
    this.ledger.recordWriteTurn(frame, key('attempt:' + frame.attempt), json({ continuation }), continuation ? json(continuation) : undefined)
    return continuation
  }

  private receiptRows(candidateHash?: string): Array<{ id: string; attemptId: string; valid: boolean; candidateHash: string; scope: string; stored: { evidence: JsonValue } }> {
    const rows = candidateHash === undefined
      ? this.ledger.db.sqlite.prepare('SELECT receipt_id,attempt_id,valid,candidate_hash,receipt_json FROM receipts WHERE run_id=? ORDER BY created_at DESC, rowid DESC').all(this.ledger.runId)
      : this.ledger.db.sqlite.prepare('SELECT receipt_id,attempt_id,valid,candidate_hash,receipt_json FROM receipts WHERE run_id=? AND candidate_hash=? ORDER BY created_at DESC, rowid DESC').all(this.ledger.runId, candidateHash)
    return rows.map(row => {
      const stored = JSON.parse(String(row.receipt_json)) as { scope?: string; evidence: JsonValue }
      return { id: String(row.receipt_id), attemptId: String(row.attempt_id), valid: row.valid === 1, candidateHash: String(row.candidate_hash), scope: String(stored.scope), stored }
    })
  }

  /**
   * receiptCarry: the only way a carried receipt certifies anything. Everything is
   * re-read from the ledger at the moment of use: a trusted carried receipt this
   * run's own archive node committed for exactly the current candidate, standing
   * on a still-valid full receipt of the candidate it names, and not contradicted
   * by any invalid receipt of the same candidate. A receipt inherited through a
   * fork is not honoured: the forked run verifies its own candidate.
   */
  carriedVerification(_context: PieceExecutionContext): CarriedVerification | null {
    const hash = this.fingerprint(), rows = this.receiptRows(hash)
    if (rows.some(row => !row.valid)) return null
    for (const row of rows) {
      const evidence = carriedEvidence(row.stored)
      if (!evidence || evidence.mode !== 'trusted' || evidence.candidateHash !== hash || row.scope !== 'scoped') continue
      // A carried receipt that does not name its plan cannot be bound to one: it certifies nothing.
      if (typeof evidence.planHash !== 'string' || !evidence.planHash) continue
      const attempt = this.ledger.db.get('attempts', { attempt_id: row.attemptId })
      if (!attempt || attempt.run_id !== this.ledger.runId || Number(attempt.inherited) === 1 || attempt.status !== 'succeeded') continue
      if (this.ledger.db.get('visits', { visit_id: attempt.visit_id })?.kind !== 'openspec-archive') continue
      if (!this.fullReceipt(evidence.carriedFrom, evidence.fromCandidateHash)) continue
      return { receiptId: row.id, carriedFrom: evidence.carriedFrom, fromCandidateHash: evidence.fromCandidateHash, candidateHash: hash, planHash: evidence.planHash,
        ...(typeof evidence.configuredPlanHash === 'string' && evidence.configuredPlanHash ? { configuredPlanHash: evidence.configuredPlanHash } : {}), changeCount: evidence.changeCount }
    }
    return null
  }

  /**
   * receiptCarry audit: the run's latest carried receipt against every full
   * verification of the same candidate. One failing command is a disagreement
   * even when a later repetition passed, so a host never promotes on a flake.
   */
  carryComparison(_context: PieceExecutionContext): CarryComparison | null {
    const carried = this.receiptRows().find(row => row.valid && carriedEvidence(row.stored))
    const evidence = carried ? carriedEvidence(carried.stored) : undefined
    if (!carried || !evidence) return null
    const comparisons = this.receiptRows(evidence.candidateHash).filter(row => row.id !== carried.id && row.scope === 'full' && !carriedEvidence(row.stored))
      .map(row => compareWithVerification({ id: carried.id, evidence }, { id: row.id, valid: row.valid, scope: row.scope, evidence: (row.stored.evidence ?? {}) as unknown as VerificationReceipt }, this.context))
    return comparisons.find(value => value.result === 'disagreed') ?? comparisons.find(value => value.result === 'agreed') ?? comparisons[0] ?? null
  }

  /** Only the execution owner proposes protected candidate/receipt channels. */
  finalize(frame: AttemptFrame, result: PieceResult, effect: EngineEffect): PieceResult {
    const hash = this.fingerprint(), snapshot = this.ledger.scopeSnapshot(frame.scope.id)
    const candidate = effect === 'write' ? this.candidate(frame.transition, Number(this.ledger.run().candidate_revision) + 1)
      : snapshot.candidate ?? this.candidate(frame.transition, 1)
    const binding = this.implementationBindings().find(value => (frame.scope.id === value.scopeId || frame.scope.id.startsWith(value.scopeId + '/')) && (frame.nodePath === value.nodePath || frame.nodePath.startsWith(value.nodePath + '/')))
    const scoped = binding && binding.context.runId !== this.context.runId
    const node = definitionNodeAt(this.definition, frame.nodePath)
    const kind = node?.kind ?? this.ledger.db.get('visits', { visit_id: frame.visitId })?.kind
    // receiptCarry: a carried receipt never installs `$verified` and is never re-bound to another
    // hash. Only an archive node may commit one, and only for the candidate it was computed for;
    // otherwise it is withdrawn (kept as invalid evidence) and the archive's own outcome stands.
    const carried = carriedEvidence(result.receipt)
    if (carried && result.receipt) {
      const stands = result.receipt.valid && String(kind) === 'openspec-archive' && !scoped && result.receipt.candidateHash === hash && carried.candidateHash === hash
      result = stands ? { ...result, verified: null } : { ...result, verified: null, output: withdrawCarriedOutput(result.output),
        receipt: { ...result.receipt, valid: false, evidence: json({ ...carried, valid: false, reason: 'Candidate changed before terminal commit' }) } }
    } else if (scoped && result.receipt) result = { ...result, receipt: { ...result.receipt, candidateHash: hash, scope: 'scoped' }, verified: null }
    const receipt = result.receipt
    const evidence = receipt?.evidence as { commands?: unknown[]; unverifiedRepositories?: unknown[] } | undefined
    const certifies = result.verified !== null && ['verify', 'implementation', 'implementation-step'].includes(String(kind)) && receipt?.valid && receipt.scope === 'full' && !!evidence?.commands?.length && !evidence.unverifiedRepositories?.length
    if (receipt?.valid && receipt.candidateHash !== hash) return { ...result, outcome: 'fail',
      ...(effect === 'write' ? { candidate } : {}), verified: null,
      receipt: { ...receipt, valid: false, evidence: json({ ...(receipt.evidence as Record<string, unknown>), valid: false, reason: 'Candidate changed before terminal commit' }) },
      output: { receiptId: receipt.id, valid: false, reason: 'Candidate changed before terminal commit' },
    }
    return { ...result, ...(effect === 'write' ? { candidate } : {}),
      ...(certifies ? { verified: { receiptId: receipt.id, candidateHash: hash, atTransition: frame.transition, revision: candidate.revision } }
        : effect === 'write' || snapshot.verified?.candidateHash !== hash ? { verified: null } : {}),
    }
  }

  operationState(context: PieceExecutionContext): JsonValue | undefined {
    return [...this.ledger.scopeSnapshot(context.frame.scope.id).attempts].reverse()
      .find(attempt => attempt.result?.childUpdate?.operationState !== undefined)?.result?.childUpdate
  }

  artifactContracts(context: PieceExecutionContext): PieceStatePort {
    const owner = context.frame.scope.nodePathPrefix
    const keyOf = (key: string) => 'contract:artifacts:' + key
    return { get: key => this.ledger.readScopedPieceState(context.frame, owner, keyOf(key)),
      set: (key, value) => this.ledger.writeScopedPieceState(context.frame, owner, keyOf(key), value) }
  }

  memo(context: PieceExecutionContext): PieceStatePort {
    const keyOf = (key: string) => 'memo:' + context.frame.visitId + ':' + key
    return { get: key => this.ledger.readPieceState(context.frame, keyOf(key)), set: (key, value) => this.ledger.writePieceState(context.frame, keyOf(key), value) }
  }

  roleState(context: PieceExecutionContext): RoleStatePort {
    return {
      read: () => {
        const value = this.ledger.readScopedPieceState(context.frame, context.frame.scope.nodePathPrefix, 'session:roles')
        if (value === undefined) return { sessions: {}, routes: {} }
        if (!value || typeof value !== 'object' || Array.isArray(value) || !value.sessions || !value.routes) throw new EngineError('storage_corrupt', 'Scoped role state is malformed')
        return structuredClone(value) as unknown as RoleExecutionState
      },
      write: value => this.ledger.writeScopedPieceState(context.frame, context.frame.scope.nodePathPrefix, 'session:roles', json(value)),
    }
  }

  stepContext(context: PieceExecutionContext) {
    const step = invocationStepContext(this.ledger, this.definition, context)
    if (definitionNodeAt(this.definition, context.frame.nodePath)?.kind !== 'implementation-step') return step
    const phase = (path: string) => {
      const node = definitionNodeAt(this.definition, path)
      return node?.kind === 'implementation-step' ? String(node.params.phase) : path
    }
    const checkpoint = step.checkpoint
    return { ...step, checkpoint: { ...checkpoint,
      nextStep: checkpoint.nextStep ? phase(checkpoint.nextStep) : null,
      steps: Object.fromEntries(Object.entries(checkpoint.steps).map(([key, value]) => [phase(key), { ...value, id: phase(key) }])),
      history: checkpoint.history.map(value => ({ ...value, stepId: phase(value.stepId) })),
      events: checkpoint.events.map(value => ({ ...value, ...(value.stepId ? { stepId: phase(value.stepId) } : {}) })),
      ...(checkpoint.pendingApproval ? { pendingApproval: { ...checkpoint.pendingApproval, stepId: phase(checkpoint.pendingApproval.stepId) } } : {}),
      ...(checkpoint.pendingQuestion ? { pendingQuestion: { ...checkpoint.pendingQuestion, stepId: phase(checkpoint.pendingQuestion.stepId) } } : {}),
    } }
  }

  settleResult(context: PieceExecutionContext, key: string, value: JsonValue, invocation: ProviderInvocation): void {
    if (!invocation.invocationId) throw new EngineError('invocation_mismatch', 'A response memo requires its durable invocation ID')
    this.ledger.settleInvocation(context.frame, { ...invocation, invocationId: invocation.invocationId }, { key: 'memo:' + context.frame.visitId + ':' + key, value })
  }

  artifactDirectory(context: PieceExecutionContext): string {
    const target = path.join(this.directory, 'artifacts', contentDigest({ scope: context.frame.scope.id, node: context.frame.nodePath }))
    mkdirSync(target, { recursive: true, mode: 0o700 })
    return target
  }

  openspec(context: PieceExecutionContext): Record<string, OpenSpecRoleContext> {
    const roles = this.definition.roles.map(role => resolveRoleDescriptor(this.config, role)).filter(role => role.openspecSkill)
    if (!roles.length) return {}
    if (!this.change) throw new EngineError('invalid_arguments', 'OpenSpec roles require a frozen change name')
    const directory = this.artifactDirectory(context), prepared = prepareOpenSpec(this.context.artifactRoot, this.change, directory)
    return Object.fromEntries(roles.map(role => {
      const provider = this.config.providers.find(item => item.id === role.provider)
      return [role.id, roleOpenSpecContext(prepared, this.context.artifactRoot, this.change!, directory, role, provider?.kind === 'cli' ? provider.cli : 'claude')]
    }))
  }

  verification(context: PieceExecutionContext): VerificationEvidencePort {
    const scope = this.candidateScope(), manifest = candidateManifest(scope), candidateHash = candidateManifestHash(manifest)
    // receiptCarry: a carried receipt is not a verification, so it is never offered as the previous receipt to reuse from.
    const previous = this.ledger.db.sqlite.prepare("SELECT receipt_json FROM receipts WHERE run_id=? AND valid=1 AND candidate_hash=? ORDER BY created_at DESC").all(this.ledger.runId, candidateHash)
      .map(row => JSON.parse(String(row.receipt_json)) as { evidence: VerificationReceipt }).find(stored => !carriedEvidence(stored as never))?.evidence
    return {
      candidateHash, candidateManifest: manifest, currentManifest: () => candidateManifest(this.candidateScope()), scopeHash: scope.scopeHash, ...(previous ? { previous } : {}),
      isCurrent: () => { this.ledger.lease.assert(this.ledger.token); return this.fingerprint() === candidateHash },
      persistCheck: (result, planHash, candidate) => {
        this.ledger.lease.assert(this.ledger.token)
        // Retain the existing bounded evidence format and paginated CLI reader.
        // These are diagnostic artifacts; only the SQLite terminal transaction
        // can certify this candidate and advance the workflow.
        persistCheckEvidence(this.context, result, planHash, candidate)
        this.ledger.writePieceState(context.frame, 'evidence:check:' + result.evidenceId, json({ ...result, planHash, candidateHash: candidate }))
      },
      commitReceipt: receipt => {
        this.ledger.lease.assert(this.ledger.token)
        const result = this.fingerprint() === candidateHash ? receipt : candidateChangedReceipt(receipt, manifest, () => candidateManifest(this.candidateScope()))
        this.ledger.writePieceState(context.frame, 'evidence:receipt:' + receipt.id, json(result))
        return result
      },
    }
  }
}

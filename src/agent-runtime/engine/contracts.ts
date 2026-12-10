import type { JsonValue, WorkflowBudget } from '../workflow-types.js'
import type { WriteTurnContinuation } from './write-turn.js'

export type { JsonValue, WorkflowBudget }
export type JsonObject = { [key: string]: JsonValue }
export type EngineEffect = 'read' | 'write'
export type EngineStepStatus = 'running' | 'succeeded' | 'failed' | 'blocked' | 'paused' | 'interrupted'
export type EngineRunStatus = EngineStepStatus | 'cancelled'

/** Stable public LangGraph execution metadata; never parse private namespace keys. */
export interface TaskIdentity {
  checkpointThreadId: string
  checkpointId: string
  taskCheckpointNs: string
  taskId: string
}

export interface ExecutionScope {
  id: string
  nodePathPrefix: string
  branchId?: string
  /** Nested map limits; the run coordinator acquires them only around physical AI work. */
  limits?: Array<{ id: string; concurrency: number }>
}

export interface ExecutionLease {
  runId: string
  owner: string
  epoch: number
  expiresAt: number
}

export interface AttemptFrame {
  runId: string
  nodePath: string
  scope: ExecutionScope
  task: TaskIdentity
  visitId: string
  visit: number
  transition: number
  attemptId: string
  attempt: number
  leaseEpoch: number
}

export interface NodeRetryPolicy {
  maxAttempts: number
  retrySafe?: boolean
  initialIntervalMs?: number
  /** Write-turn recovery: an attempt the provider refused on its usage limit never spends this visit's attempts. */
  continuesWrites?: boolean
}

export interface NodeAdmission {
  nodePath: string
  kind: string
  effect: EngineEffect
  requiresAI: boolean
  acceptsSteering?: boolean
  scope: ExecutionScope
  task: TaskIdentity
  retry: NodeRetryPolicy
}

export interface HistoryEntry {
  id: string
  transition: number
  attempt: number
  ordinal: number
  nodePath: string
  text: string
  truncated?: boolean
}

/** Aggregate revision comes from the ledger; checkpoints cannot double-count it. */
export interface EngineUsage {
  revision: number
  invocations: number
  costUsd: number | null
  inputTokens: number | null
  outputTokens: number | null
  knownCostUsd: number
  knownInputTokens: number
  knownOutputTokens: number
}

export interface CandidateState {
  hash: string
  atTransition: number
  revision: number
  /** Logical scope and exact metadata exclusions travel with a historical fork. */
  scope?: JsonObject
}

export interface VerifiedState {
  receiptId: string
  candidateHash: string
  atTransition: number
  revision: number
}

/** Evidence stays JSON; the verification adapter owns the legacy receipt format. */
export interface ReceiptEvidence {
  id: string
  candidateHash: string
  valid: boolean
  scope: 'full' | 'scoped'
  evidence: JsonValue
}

/**
 * A failure only the host can repair, reported structurally so hosts render the
 * action instead of parsing prose. `cwd` is relative to the checkout. `scope`
 * is reserved for a correction role that diagnoses the cause outside the change.
 */
export interface HostBlocker {
  /** `nondeterministic-output`: verification rewrites candidate files differently on every run (error code `verification_nondeterministic_output`). */
  kind: 'network' | 'credential' | 'environment-variable' | 'toolchain' | 'setup' | 'environment' | 'scope' | 'nondeterministic-output'
  reason: string
  command: string
  args: string[]
  cwd: string
  requiredAction: string
  evidenceId?: string
  /**
   * The exact machine-wide install that would provide the missing tool (for example
   * `brew install terraform`, `rustup target add wasm32-unknown-unknown`), when one is
   * known (capability `machineInstalls`). Core never runs it; a host may ask the person
   * once and run it outside the run.
   */
  install?: string
  /** The tool `install` provides, for the person's question. */
  tool?: string
}

export interface EngineCompletion {
  ok: boolean
  reasons: string[]
  verified: boolean
  /** Copied by an `end` piece from the node named in `blockerFrom`, when that output carries one. */
  blocker?: HostBlocker
  /**
   * Shortcuts this completion stands on, each one named (absent when there is none):
   * `carried_receipt`, `carry_compare_agreed`, `carry_compare_disagreed`, `carry_compare_inconclusive`
   * (capability `receiptCarry`).
   */
  evidenceFlags?: string[]
  /** The carried receipt the completion stands on and/or its comparison with a real verification (capability `receiptCarry`). */
  receiptCarry?: { carried?: JsonObject; comparison?: JsonObject }
  /** The typed reason the recipe gave its `end` node (`stopCode` param, capability `endStopCode`); read by the stop record. */
  stopCode?: string
}

export interface EngineAnswer {
  id: string
  transition: number
  attempt: number
  ordinal: number
  nodePath: string
  value: JsonValue
  /** A question the person answered (a question node or a role decision): what was asked and the answer as the asker reads it. Later role turns are given these. */
  asked?: { question: string; answer: string }
}

export interface BranchResult {
  id: string
  transition: number
  attempt: number
  ordinal: number
  index: number
  outcome: string
  output: JsonValue
}

export interface BranchState {
  total: number
  results: BranchResult[]
  visitId?: string
  transition?: number
  done?: number
}

export interface MapPlan {
  frame: AttemptFrame
  items: JsonValue[]
}

export interface ComponentExit {
  outcome: string
  transition: number
  completion: EngineCompletion
  status: 'succeeded' | 'failed' | 'blocked' | 'interrupted'
  error?: { code: string; message: string }
}

export interface CoreDefinitionState {
  $outputs: Record<string, JsonValue>
  $vars: Record<string, JsonValue>
  $history: HistoryEntry[]
  $sessions: Record<string, { sessionId: string; identity: string }>
  $usage: EngineUsage
  $attempts: Record<string, number>
  $consecutiveFailures: { revision: number; count: number }
  $candidate: CandidateState | null
  $verified: VerifiedState | null
  $answers: EngineAnswer[]
  $branches: Record<string, BranchState>
  $maps: Record<string, MapPlan>
  $transitions: number
  $lastOutcome: Record<string, string>
  $item: { index: number; value: JsonValue } | null
  $scope: ExecutionScope
  $exit: ComponentExit | null
  $commit?: TerminalCommit
}

/** Domain pieces propose results; only the execution adapter can settle them. */
export interface PieceResult {
  /** Native child-graph update, committed with its terminal marker; never a public output field. */
  childUpdate?: JsonObject
  outcome: string
  status?: 'succeeded' | 'failed' | 'blocked' | 'interrupted'
  output?: JsonValue
  history?: HistoryEntry[]
  vars?: Record<string, JsonValue>
  session?: { sessionId: string; identity: string }
  answers?: EngineAnswer[]
  branches?: Record<string, BranchState>
  usage?: EngineUsage
  candidate?: CandidateState
  verified?: VerifiedState | null
  receipt?: ReceiptEvidence
  completion?: EngineCompletion
  /** Compiler-owned: a local component completion must never settle the parent run. */
  completesRun?: boolean
  error?: { code: string; message: string }
}

/** This engine-owned channel is persisted with the matching task's pending writes. */
export interface TerminalCommit {
  schemaVersion: 1
  frame: AttemptFrame
  result: PieceResult
  digest: string
}

export interface TransientEngineEvent {
  type: 'agent-event' | 'verification-output' | 'span' | 'runtime-efficiency-event'
  payload: JsonValue
}

export interface HumanInterrupt {
  kind: 'approval' | 'question' | 'gate'
  /** Self-contained text: the question, why and the choices in plain words (what an older host shows). */
  prompt: string
  nodePath: string
  scopeId: string
  attemptId: string
  /** Structured choices a host may render as buttons (capabilities `machineInstalls`, `questionOptions`).
   *  An install question is answered with plain text (`installed`); a questionOptions answer may name the chosen `optionId`. */
  options?: InterruptOption[]
  /** Typed facts behind the question (`kind` names its vocabulary, e.g. `machine-install`). */
  data?: JsonObject
  /** questionOptions (see question-options.ts): the bare question, who asks (a role id), why it matters,
   *  the recommended option id, the option ids that end the run, and a verbatim detail (e.g. a command). */
  text?: string
  asker?: string
  why?: string
  recommended?: string
  endsRun?: string[]
  detail?: string
  /** An approval this Core lets the person reject with a reason (`runtime resume --reject`). */
  rejectable?: boolean
}

/** One structured answer to a question interrupt. */
export interface InterruptOption {
  id: string
  label: string
  /** What choosing it does, in one sentence (may be empty when the asker gave none). */
  meaning: string
  /** questionOptions: a verbatim detail of this choice (for example the exact command it runs). */
  detail?: string
}

/**
 * A machine interrupt (contract 5.11, capability `hostTasks`): the definition asks
 * the host for an effect Core cannot perform. The host resolves it on its own and
 * resumes with `runtime resume --host-result <file> --interrupt-id <id>`; it is
 * never presented as waiting for a person.
 */
export interface HostTaskInterrupt {
  kind: 'host-task'
  task: string
  input: JsonObject
  outcomes: string[]
  effect: EngineEffect
  timeoutMs?: number
  /** Core's attestation at interrupt time; the host never computes Core's fingerprint. */
  candidate: { hash: string | null; verified: boolean; receiptId?: string }
  nodePath: string
  scopeId: string
  attemptId: string
}

/** The host's answer to a `host-task` interrupt. */
export interface HostTaskResult {
  outcome: string
  output?: JsonValue
}

export type EngineInterrupt = HumanInterrupt | HostTaskInterrupt

export interface PieceExecutionContext {
  state: CoreDefinitionState
  frame: AttemptFrame
  signal: AbortSignal
  progress(event: TransientEngineEvent): void
  interrupt(request: EngineInterrupt): JsonValue
  /** Present only on a write role-turn that opted into recovery (`retry.writes: 'continue'`): records the visit's checkpoint before any write and tells a later attempt what it continues. */
  writeTurn?(): WriteTurnContinuation | null
}

export interface PieceDescriptor {
  kind: string
  paramsSchema: JsonObject
  outcomes: readonly string[]
  effect: EngineEffect | 'derived'
  requiresAI: boolean
  storeAccess?: 'none' | 'read' | 'write'
}

export interface Piece {
  descriptor: PieceDescriptor
  /** Exact labels can depend on sentinel mode, structured role output or component parameters. */
  getOutcomes?(params: JsonObject): readonly string[]
  getEffect?(params: JsonObject, roles: Readonly<Record<string, { access: EngineEffect }>>): EngineEffect
  execute(params: JsonObject, context: PieceExecutionContext): Promise<PieceResult>
}

/** Runtime coordination port; SQL, provider processes and locks stay out of compilation. */
export interface NodeExecutionPort {
  enter(input: NodeAdmission): Promise<AttemptFrame>
  execute(frame: AttemptFrame, effect: EngineEffect, operation: (signal: AbortSignal) => Promise<PieceResult>): Promise<PieceResult>
  terminal(frame: AttemptFrame, result: PieceResult): TerminalCommit
  interrupted(frame: AttemptFrame, error: unknown): Promise<void>
  /** Only an approved retry settles here; final failure stays running until its marker commits. */
  failed(frame: AttemptFrame, error: unknown, options: { retry: boolean; continueWrite?: boolean }): Promise<{ retryable: boolean }>
  /** Capability `writeTurnRecovery`; called inside the write's effect window, before the piece does anything. */
  writeTurn?(frame: AttemptFrame): WriteTurnContinuation | null
  /** Write-turn recovery: the attempts of this visit that count against its bound, this one included. */
  spentAttempts?(frame: AttemptFrame): number
  /** Write-turn recovery: every question of this visit the person has answered, oldest first, from durable storage. */
  answeredQuestions?(frame: AttemptFrame): Array<{ request: JsonValue; answer: JsonValue }>
  progress(event: TransientEngineEvent): void
}

export interface DurableEngineEvent {
  sequence: number
  runId: string
  type: string
  timestamp: string
  nodePath?: string
  scopeId?: string
  branchId?: string
  visit?: number
  attempt?: number
  attemptId?: string
  payload: JsonValue
}

/** Shared typed failure without leaking SQLite or LangGraph error objects into JSONL. */
export class EngineError extends Error {
  constructor(public readonly code: string, message: string, public readonly details?: JsonValue) {
    super(message)
    this.name = 'EngineError'
  }
}

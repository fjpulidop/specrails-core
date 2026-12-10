import type { PipelineContext, VerificationEvidencePort } from '../../../pipeline/pipeline-state.js'
import type { RuntimeConfig } from '../../executor-types.js'
import type { ExecutorRegistry } from '../../executors.js'
import type { ProviderInvocation } from '../../efficiency-types.js'
import type { OpenSpecRoleContext } from '../../openspec.js'
import type { RoleStatePort } from '../../role-state.js'
import type { WorkflowStepContext } from '../../workflow-types.js'
import type { CandidateState, JsonValue, PieceExecutionContext, VerifiedState } from '../contracts.js'
import type { ProjectMemory } from '../store/sqlite-store.js'
import type { ImplementationBinding } from './implementation-binding.js'
import type { ReceiptCarryPort } from '../receipt-carry.js'

/** One physical attempt's durable notes; never a cache shared between providers or runs. */
export interface PieceStatePort {
  get(key: string): JsonValue | undefined
  set(key: string, value: JsonValue): void
}

/** The receipt-carry methods are optional: a host of pieces that predates them (or a test double) simply never carries. */
export interface PieceDependencies extends Partial<ReceiptCarryPort> {
  context: PipelineContext
  readonly change?: string
  config: RuntimeConfig
  registry: ExecutorRegistry
  stepContext(context: PieceExecutionContext): WorkflowStepContext
  roleState(context: PieceExecutionContext): RoleStatePort
  artifactContracts?(context: PieceExecutionContext): PieceStatePort
  memo(context: PieceExecutionContext): PieceStatePort
  /** Narrow project memory is restricted by the declared piece and namespace capability. */
  memory(context: PieceExecutionContext): ProjectMemory
  /** Provider settlement and the response needed for interrupt replay share one transaction. */
  settleResult(context: PieceExecutionContext, key: string, value: JsonValue, invocation: ProviderInvocation): void
  verifiedBeforeWrite?(context: PieceExecutionContext): VerifiedState | null
  executionSnapshot(context: PieceExecutionContext): { candidate: CandidateState | null; verified: VerifiedState | null }
  /**
   * The candidate hash of this checkout together with the checkout-independent identity of the same
   * content (`candidateContentIdentity`) and the identity a baseline is kept under
   * (`baselineInputIdentity`: that content plus the git-ignored local files and submodule state the
   * checks can read), all read from one manifest. Null when the content identity cannot be computed;
   * `inputsHash` is null or absent when the local inputs cannot be established. A host that does not
   * provide both gets no baseline cache.
   */
  candidateContent?(context: PieceExecutionContext): { candidateHash: string; contentHash: string; inputsHash?: string | null } | null
  verification(context: PieceExecutionContext): VerificationEvidencePort
  /** A scoped adapter directory for recoverable OpenSpec write sets, never state.json. */
  artifactDirectory(context: PieceExecutionContext): string
  /** Registers parent-owned scoped journals for candidate inspection, recovery and fork. */
  bindImplementation(context: PieceExecutionContext, change: string, shared?: boolean): ImplementationBinding
  /** Current union of declared implementation artifacts and journals, including the parent run. */
  implementationExclusions?(context: PieceExecutionContext): { runtimeExclusions: readonly string[]; repositoryExclusions: Readonly<Record<string, readonly string[]>> }
  openspec?(context: PieceExecutionContext): Record<string, OpenSpecRoleContext>
  /** Committed private operation state, inaccessible to workflow variables or fork patches. */
  operationState?(context: PieceExecutionContext): JsonValue | undefined
  policies?: { historyMaxChars?: number; noProgress?: number }
}
/** Evaluated only at execution; catalog listing and validation are effect-free. */
export type PieceDependencyProvider = () => PieceDependencies

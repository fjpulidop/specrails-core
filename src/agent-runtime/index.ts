/** Hosts define graph state with LangGraph's Annotation without a direct LangGraph dependency. */
export { Annotation } from '@langchain/langgraph'
export * from './executor-types.js'
export * from './efficiency.js'
export * from './config.js'
export * from './capabilities.js'
export * from './runtime-identity.js'
export * from './executors.js'
export * from './workflow.js'
export * from './core-host.js'
export * from './graph/state.js'
export { coreNodes, developerRecord, buildAcceptanceReport, MAX_DEEPEN_PASSES, type CoreNodeDeps } from './graph/nodes.js'
export { DEFAULT_REVIEW_POLICY, REVIEW_ASPECTS, evaluateReview, resolveReviewPolicy, type ReviewAspect, type ReviewPolicy } from './graph/review-policy.js'
export { REVIEW_BRIEF_RISK_LIMIT, REVIEW_BRIEF_SCHEMA, REVIEW_BRIEF_SCHEMA_VERSION, parseReviewBrief, type ReviewBrief, type ReviewRisk } from './graph/review-brief.js'
export { REVIEW_BRIEF_FILE, readReviewBriefRecord, reviewBriefPath, type ReviewBriefRecord } from './graph/review-brief-record.js'
export { BASELINE_BLOCKER, BASELINE_FILE, BASELINE_SCHEMA_VERSION, baselinePath, blastRadiusFiles, detectBaseline, readBaselineRecord, type BaselineDetection, type BaselineRecord } from './graph/baseline.js'
export { CAPABILITY_MAP_PATH, CAPABILITY_MAP_SCHEMA_VERSION, readCapabilityMap, type CapabilityMap } from './graph/capability-map.js'
export { SPEC_TRACE_FILE, SPEC_TRACE_SCHEMA_VERSION, requirementSlug, requirementId, traceSpecs, touchedRequirements, type SpecTraceReport, type SpecTraceInput } from '../pipeline/spec-trace.js'
export { readSpecTraceReport, specTracePath, type SpecTraceSummary } from './graph/spec-trace-record.js'
export { CLARIFICATIONS_FILE, CLARIFICATIONS_SCHEMA, CLARIFICATIONS_SCHEMA_VERSION, CLARIFICATION_POLICIES, blockingClarifications, designSection, parseClarifications, readClarificationsRecord, clarificationsPath, type Clarification, type ClarificationPolicy, type ClarificationsRecord } from './graph/clarifications.js'
export { createRoleInvoker, type Accept, type InvokeOptions, type InvokeOutcome, type RoleInvoker, type RoleInvokerDeps } from './graph/roles.js'
export { parseAgentObject } from './graph/artifacts.js'
export { FileCheckpointSaver, type GraphStoreIO, type SerializedGraphStore } from './graph-checkpointer.js'
export {
  ARCHITECT_OUTPUT_SCHEMA, DEVELOPER_OUTPUT_SCHEMA, REVIEW_OUTPUT_SCHEMA, ROLE_INSTRUCTIONS_VERSION,
  rolePromptDefaults, correctionInstructions, deepenInstructions, repairInstructions, roleInstructions, type AdoptedOutput, type FrozenCriterion, type RoleFeedback, type RoleInstructionOptions,
} from './prompts.js'

export { OPENSPEC_VERSION, ROLE_SKILLS, type OpenSpecRoleContext } from './openspec.js'

export * from './efficiency-summary.js'
export { readVerificationEvidence, type CandidateFileChange, type VerificationEvidenceQuery, type VerificationSelfMutation } from '../pipeline/pipeline-state.js'
export { NONDETERMINISTIC_OUTPUT_CODE } from './verification-repair.js'
export { runRecovery, recoveryRequestSchema, type RecoveryRequest } from './recovery.js'
export {
  MACHINE_SLOT_SCOPE, MAX_SLOT_CAPACITY, SLOTS_ROOT_ENV, SLOT_CLASS_FILE, SLOT_HELD_ENV, SLOT_LABEL_ENV, SLOT_SCOPE_ENV, SlotUsageError, SlotWaitTimeoutError,
  acquireSlots, declareSlotClass, executionSlotsRoot, holderAlive, readSlotClass, releaseStaleSlots, resolveSlotClass, slotClassProblem, slotStatus,
  type AcquireSlotsOptions, type SlotClassDeclaration, type SlotClassStatus, type SlotHolderInfo, type SlotLease, type SlotLeaseEntry, type SlotOwnerRecord, type SlotProbes,
  type SlotQueueEvent, type SlotStatusReport,
} from './execution-slots.js'

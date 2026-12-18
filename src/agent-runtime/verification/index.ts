/**
 * Verification a host calls directly, without the recipe engine.
 * See host-verification.ts.
 */
export { HOST_VERIFICATION_API_VERSION, hostCandidateHash, hostContext, measureHostBaseline, verifyOnHost,
  type FlakeHistoryPort, type HostBaselineOutcome, type HostCheckClass, type HostCheckKind, type HostCheckResult, type HostEnvironmentReport, type HostRepository,
  type HostVerificationOutcome, type HostVerificationRequest, type HostVerificationResult, type HostVerificationState, type HostVerificationStatus, type HostWorkspace } from './host-verification.js'
export { baselineCacheable, type BaselineClass, type BaselineCommandFact, type BaselineFacts } from '../verification-baseline.js'
export type { FlakeHistory, FlakyRecord } from '../verification-flake.js'
export type { HostBlocker } from '../verification-repair.js'
export type { GuardrailSettings } from '../guardrails.js'
export type { CandidateFileChange, VerificationCommand } from '../../pipeline/pipeline-state.js'

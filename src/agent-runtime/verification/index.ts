/**
 * Verification a host calls directly: one function, one result.
 * See host-verification.ts.
 */
export { HOST_VERIFICATION_API_VERSION, hostCandidateHash, hostContext, measureHostBaseline, verifyOnHost,
  type FlakeHistoryPort, type HostBaselineOutcome, type HostCheckClass, type HostCheckKind, type HostCheckResult, type HostEnvironmentReport, type HostRepository,
  type HostVerificationOutcome, type HostVerificationRequest, type HostVerificationResult, type HostVerificationState, type HostVerificationStatus, type HostWorkspace } from './host-verification.js'
export { baselineCacheable, type BaselineClass, type BaselineCommandFact, type BaselineFacts } from './baseline.js'
export type { FlakeHistory, FlakyRecord } from './flake.js'
export type { HostBlocker } from './repair.js'
export type { GuardrailSettings } from './guardrails.js'
export type { CandidateFileChange, VerificationCommand } from './checks.js'

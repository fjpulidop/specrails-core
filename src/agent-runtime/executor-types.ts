import type { VerificationCommand } from '../pipeline/pipeline-state.js'
import type { CacheTokenUsage } from './efficiency-types.js'
import type { GuardrailSettings } from './guardrails.js'

export const DEFAULT_AGENT_TIMEOUT_MS = 60 * 60_000
export const DEFAULT_AGENT_IDLE_TIMEOUT_MS = 15 * 60_000

export const BUILTIN_ROLES = ['architect', 'developer', 'reviewer'] as const
export type BuiltinAgentRole = typeof BUILTIN_ROLES[number]
export type AgentRole = string
export type AgentAccess = 'read' | 'write'
/**
 * `test-evidence` (granted per turn by a role-turn node, never by a role) writes only tasks.md and
 * design.md, and never their task lines, checkboxes or headings: the evidence and file notes around them.
 */
export type ArtifactAccess = 'none' | 'tasks-checkboxes' | 'test-evidence' | 'all'
export type OpenSpecSkill = 'openspec-ff-change' | 'openspec-apply-change' | 'openspec-verify-change'
export const ROLE_ID = /^[a-z][a-z0-9-]{0,63}$/
export function isBuiltinRole(role: string): role is BuiltinAgentRole { return (BUILTIN_ROLES as readonly string[]).includes(role) }
export const BUILTIN_ROLE_POLICY = {
  architect: { access: 'read', artifacts: 'all', openspecSkill: 'openspec-ff-change' },
  developer: { access: 'write', artifacts: 'tasks-checkboxes', openspecSkill: 'openspec-apply-change' },
  reviewer: { access: 'read', artifacts: 'none', openspecSkill: 'openspec-verify-change' },
} as const
/**
 * Engine-only built-in roles. Core owns their policy and their instructions
 * (prompts.ts); they take the architect's provider assignment, are not legacy
 * pipeline phases and cannot be redefined as custom roles.
 */
export const ENGINE_ROLES = ['deriver'] as const
export type EngineRole = typeof ENGINE_ROLES[number]
export function isEngineRole(role: string): role is EngineRole { return (ENGINE_ROLES as readonly string[]).includes(role) }
export const ENGINE_ROLE_POLICY = {
  deriver: { access: 'read', artifacts: 'all', openspecSkill: 'openspec-ff-change' },
} as const
/** Who an observer sees acting: a pipeline role, or the FIXER stance the developer step takes on a correction round. */
export type AgentEventRole = AgentRole | 'fixer'
export type CliProvider = 'claude' | 'codex' | 'gemini' | 'kimi'
export type RuntimeProviderConfig =
  | { id: string; kind: 'cli'; cli: CliProvider }
  | { id: string; kind: 'openai-compatible'; baseUrl: string; apiKeyEnv?: string
      /** `compact` (default) runs host-driven pipelines of small structured calls for small local models; `free` keeps one agentic loop per role. */
      agentLoop?: 'compact' | 'free'
      /** The endpoint honours the OpenAI `reasoning_effort` request field (low|medium|high). */
      supportsReasoningEffort?: boolean
      /** Context window the compaction budget is measured against (chars/4 estimate). Default 32768. */
      contextWindowTokens?: number
      /** Output budget (`max_tokens`) of one tool turn; a turn cut off by it is retried once at twice this. Always bounded by what still fits in the context window. Default 8192. */
      maxOutputTokens?: number }
/**
 * How a requested effort is treated when the transport cannot confirm it.
 * `required` (the default: an explicit choice) refuses the run at admission, before any spend.
 * `preference` (a host default, capability `effortPreference`) never fails anything: the role
 * runs at the provider default and its invocation records what was applied.
 */
export type EffortMode = 'preference' | 'required'
export const EFFORT_MODES: readonly EffortMode[] = ['preference', 'required']
export interface RuntimeAgentConfig {
  provider: string
  model?: string
  maxTurns?: number
  effort?: string
  /** Applies to `effort` and to `escalation.effort`. Unset ⇒ `required`. */
  effortMode?: EffortMode
  /** OpenAI-compatible engines only: whether the model may think privately (`chat_template_kwargs.enable_thinking`). Default `off` — hidden reasoning spends the output budget and minutes per turn in a host-driven loop. */
  thinking?: 'on' | 'off'
  escalation?: { model: string; effort?: string }
}
export interface RuntimeRoleConfig extends RuntimeAgentConfig {
  access: AgentAccess
  artifacts: ArtifactAccess
  prompt?: string
  openspecSkill?: OpenSpecSkill
}
export interface RoleDescriptor extends RuntimeRoleConfig { id: AgentRole }
export interface EfficiencyPolicy {
  schemaVersion: 1
  contextMode?: 'full' | 'incremental'
  reviewMode?: 'full' | 'incremental'
  planning?: 'full' | 'proportional'
  acceptDeveloperChecks?: boolean
  verification?: { maxConcurrency?: number }
}
export interface ExecutorCapabilities {
  transport: string
  continuation: 'supported' | 'unsupported' | 'unknown'
  /** Some native transports may start fresh when a session disappears; send complete instructions. */
  resumeRequiresFullContext?: boolean
  effortSupport: 'supported' | 'unsupported' | 'unknown'
  supportedEfforts: string[] | null
  observedModel: boolean
  observedEffort: boolean
  /** Capability `schemaOnResume`: the Codex CLI accepts `--output-schema` on `exec resume`, so a resumed turn's final reply is schema-constrained too. */
  schemaOnResume?: boolean
  /**
   * What `usage.costUsd` of a RESUMED invocation means. `session-cumulative`: the session's total so
   * far, every earlier invocation included (Claude `-p --resume`), so the caller that resumed it turns
   * it into this invocation's own cost. Absent: the invocation's own cost.
   */
  costOnResume?: 'session-cumulative'
}
export type ReviewAspectName = 'type_correctness' | 'pattern_adherence' | 'test_coverage' | 'security' | 'architectural_alignment'
export interface RuntimeConfig {
  schemaVersion: 1
  rolePrompts?: Partial<Record<AgentRole | 'fixer', string>>
  efficiency?: EfficiencyPolicy
  enabled: boolean
  providers: RuntimeProviderConfig[]
  agents: Record<BuiltinAgentRole, RuntimeAgentConfig>
  roles?: Record<AgentRole, RuntimeRoleConfig>
  /** Optional engine for correction rounds (after a failed verification or a rejected review); unset ⇒ the developer corrects. */
  fixer?: RuntimeAgentConfig
  limits?: { maxAttempts?: number; maxTokens?: number; maxCostUsd?: number; timeoutMs?: number; idleTimeoutMs?: number }
  verification: VerificationCommand[]
  /** Idempotent commands the `verify` piece runs sequentially before each verification plan (same shape as `verification`; `policy` is ignored). */
  setup?: VerificationCommand[]
  approvalBeforeArchive?: boolean
  /** Characterize uncovered modules before changing them: a Baseline task group whose tests must pass on the base code (default false). */
  baselineOnTouch?: boolean
  /** Review gate thresholds (0–100); unset fields keep Core's defaults. */
  review?: { minScore?: number; aspects?: Partial<Record<ReviewAspectName, number>> }
  /** What to do when the architect still reports low confidence after investigating: ask the requester (default) or proceed on stated assumptions. */
  architect?: {
    onLowConfidence?: 'ask' | 'proceed'
    /** `ask-on-high` (default): a high-impact clarification without a safe default pauses the run; `always-proceed`: plan on stated assumptions. */
    clarifications?: 'ask-on-high' | 'always-proceed'
  }
  /** Compact-runtime guardrails switched OFF by the project (`{ id: false }`); unset = every guardrail on. */
  guardrails?: GuardrailSettings
  /**
   * Opt-in recovery behaviours of a role turn; every switch is off when unset, which is the
   * behaviour of a Core that predates it. A host sends a switch only when `runtime api`
   * advertises the capability of the same name.
   */
  resilience?: ResiliencePolicy
}
export interface ResiliencePolicy {
  /** Capability `launchRetry`: a CLI invocation whose provider process died before any work is re-run (15 s, 45 s) before it fails as `launch_failed`. */
  launchRetry?: boolean
  /** Capability `structuredReemit`: a structured reply still invalid after its repair turn gets one fresh read-only re-emit turn before it is declared invalid. */
  structuredReemit?: boolean
  /** Capability `toolIdleWindow`: while a tool call is in flight a CLI role may stay silent for the longest configured verification command plus a margin (ceiling 60 min), instead of the plain idle limit. */
  toolIdleWindow?: boolean
}
/** Null means unavailable, including when a CLI never reports billing. */
export interface AgentUsage extends CacheTokenUsage { inputTokens: number | null; outputTokens: number | null; costUsd: number | null }
export interface AgentEvent {
  kind: 'text' | 'tool-start' | 'tool-end' | 'usage' | 'session' | 'rate-limit'
  /** Provider-issued identifier, persisted before further work can be interrupted. */
  sessionId?: string
  text?: string
  tool?: string
  /** Short human-readable tool target, such as a file path or command. Never a complete transcript. */
  detail?: string
  /** Untruncated tool paths for repository attribution; never file contents. */
  targetPaths?: string[]
  cwd?: string
  usage?: AgentUsage
  /** `rate-limit`: the provider CLI whose account reported it (`claude`, `codex`, …). */
  provider?: string
  /** `rate-limit`: the provider account's usage-limit state as reported during the invocation. */
  rateLimit?: import('./session/domain/types.js').RateLimitInfo
}
export interface AgentRequest {
  openspec?: import('./openspec.js').OpenSpecRoleContext
  role: AgentRole
  /** Optional only for backward-compatible built-in requests. Custom roles require explicit policy. */
  access?: AgentAccess
  artifacts?: ArtifactAccess
  instructions?: 'role' | 'none'
  nativeCommand?: { id: string; args?: string }
  prompt: string
  cwd: string
  allowedRoots: string[]
  model?: string
  effort?: string
  /** Unset ⇒ `required`: an effort the transport cannot confirm refuses the invocation. */
  effortMode?: EffortMode
  /**
   * The run's admission already confirmed this `required` effort (every engine role turn runs
   * after one). A later probe that cannot answer no longer refuses the invocation: it would fail
   * a run that has already spent. See `settleEffort`.
   */
  effortAdmitted?: boolean
  /** Told once per invocation that requested an effort: what the provider is really asked for. */
  onEffortSettled?: (settlement: import('./capabilities.js').EffortSettlement) => void
  /** Set by `settleRequestEffort`: `effort` is already the settled level, so a wrapped executor sends it as is. */
  effortSettled?: boolean
  /** Local engines: private thinking on/off for this invocation (see RuntimeAgentConfig.thinking). */
  thinking?: 'on' | 'off'
  maxTurns?: number
  /** Total invocation limit; zero disables this timer without disabling cancellation or run budgets. */
  timeoutMs?: number
  /** Maximum silence from the provider; zero disables the idle timer. */
  idleTimeoutMs?: number
  /** Silence allowed while a tool call is in flight (CLI transports; capability `toolIdleWindow`). Unset: the plain idle limit, as before. */
  toolIdleTimeoutMs?: number
  maxTokens?: number
  maxCostUsd?: number
  /** Only send a partial follow-up when capabilities guarantee restored history before inference. */
  resumeSessionId?: string
  /** JSON Schema for the final structured reply. Executors with native structured output enforce it; the prompt remains authoritative elsewhere. */
  outputSchema?: Record<string, unknown>
  signal?: AbortSignal
  onEvent?: (event: AgentEvent) => void
  /** Project guardrail switches for the compact runtime (see guardrails.ts). */
  guardrails?: GuardrailSettings
  /** `fixer`: this developer invocation is a correction round on the fixer engine (fixer stance, no plan dump). */
  stance?: 'fixer'
}
export interface AgentResult {
  text: string
  usage: AgentUsage
  sessionId?: string
  structured?: Record<string, unknown>
  /** Distinct structured results the provider's turn submitted (Claude `StructuredOutput` calls); more than one is ambiguous. */
  structuredResults?: number
}
export type AgentLimits = Pick<AgentRequest, 'maxTokens' | 'maxCostUsd'>
export interface AgentExecutor {
  capabilities?(model?: string): ExecutorCapabilities | Promise<ExecutorCapabilities>
  /** Side-effect-free preflight. Custom executors own their limit capabilities. */
  validateOpenSpec?(context: import('./openspec.js').OpenSpecRoleContext): Promise<void>
  validateLimits?(limits: AgentLimits): void
  execute(request: AgentRequest): Promise<AgentResult>
}

export class AgentExecutionError extends Error {
  constructor(message: string, public readonly code: string, public readonly usage: AgentUsage = unknownUsage(), public readonly sessionId?: string) {
    super(message)
    this.name = 'AgentExecutionError'
  }
  get interrupted(): boolean { return ['timeout', 'idle_timeout', 'aborted'].includes(this.code) }
}
export function unknownUsage(): AgentUsage { return { inputTokens: null, outputTokens: null, costUsd: null } }
export function validateAgentRequest(request: AgentRequest): void {
  if (typeof request.role !== 'string' || !ROLE_ID.test(request.role) || typeof request.prompt !== 'string' || request.prompt.includes('\0') || (!request.nativeCommand && !request.prompt.trim())) throw new AgentExecutionError('Invalid role request', 'invalid_request')
  const policy = requestPolicy(request)
  if (request.nativeCommand !== undefined) {
    const command = request.nativeCommand
    if (!command || typeof command !== 'object' || Array.isArray(command) || Object.keys(command).some(key => !['id', 'args'].includes(key)) || typeof command.id !== 'string' || !/^[a-z][a-z0-9:_-]{0,63}$/.test(command.id) || (command.args !== undefined && (typeof command.args !== 'string' || command.args.includes('\0'))) || request.prompt.trim() || policy.instructions !== 'none' || request.openspec) throw new AgentExecutionError('Invalid native command request', 'invalid_request')
  }
  if (policy.instructions === 'none' && request.openspec) throw new AgentExecutionError('Free prompts cannot bind role instructions', 'invalid_request')
  if (request.model !== undefined && (typeof request.model !== 'string' || !request.model.trim() || request.model.length > 256 || /^-/.test(request.model) || /[\0\r\n]/.test(request.model))) throw new AgentExecutionError('Invalid model identifier', 'invalid_model')
  for (const key of ['maxTurns', 'timeoutMs', 'idleTimeoutMs', 'toolIdleTimeoutMs', 'maxTokens', 'maxCostUsd'] as const) {
    const value = request[key]
    if (value !== undefined && (!Number.isFinite(value) || (value < 0 || (value === 0 && key !== 'timeoutMs' && key !== 'idleTimeoutMs' && key !== 'toolIdleTimeoutMs')) || (key !== 'maxCostUsd' && !Number.isSafeInteger(value)))) throw new AgentExecutionError(`Invalid ${key}`, 'invalid_limit')
  }
  if (request.resumeSessionId !== undefined && (typeof request.resumeSessionId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(request.resumeSessionId))) throw new AgentExecutionError('Invalid session identifier', 'invalid_request')
  if (request.outputSchema !== undefined && (!request.outputSchema || typeof request.outputSchema !== 'object' || Array.isArray(request.outputSchema))) throw new AgentExecutionError('Invalid output schema', 'invalid_request')
  if (request.signal?.aborted) throw new AgentExecutionError('Agent cancelled', 'aborted')
}

/** Resolve compatible defaults without changing the caller's frozen request. */
export function requestPolicy(request: Pick<AgentRequest, 'role' | 'access' | 'artifacts' | 'instructions'>): { access: AgentAccess; artifacts: ArtifactAccess; instructions: 'role' | 'none' } {
  const legacy = isBuiltinRole(request.role) ? BUILTIN_ROLE_POLICY[request.role] : undefined
  const access = request.access ?? legacy?.access
  const artifacts = request.artifacts ?? legacy?.artifacts
  const instructions = request.instructions ?? (legacy ? 'role' : undefined)
  if ((access !== 'read' && access !== 'write') || (artifacts !== 'none' && artifacts !== 'tasks-checkboxes' && artifacts !== 'test-evidence' && artifacts !== 'all') || (instructions !== 'role' && instructions !== 'none')) throw new AgentExecutionError('Explicit access, artifacts and instructions are required', 'invalid_request')
  return { access, artifacts, instructions }
}
export function normalizeAgentRequest(request: AgentRequest): AgentRequest & ReturnType<typeof requestPolicy> {
  validateAgentRequest(request)
  const policy = requestPolicy(request)
  const legacy = isBuiltinRole(request.role) ? BUILTIN_ROLE_POLICY[request.role] : undefined
  const unchangedBinding = request.openspec && request.openspec.role === request.role && request.openspec.access === undefined && request.openspec.artifacts === undefined && policy.access === legacy?.access && policy.artifacts === legacy?.artifacts
  return { ...request, ...policy, ...(request.openspec && !unchangedBinding ? { openspec: { ...request.openspec, access: policy.access, artifacts: policy.artifacts } } : {}) }
}

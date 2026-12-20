import type { RateLimitInfo } from './session/domain/types.js'

/**
 * The batch executor contract: one request runs one provider invocation and
 * returns one result. The session runtime adapts it for providers without a
 * resident process (Gemini, Kimi, OpenAI-compatible endpoints); the project
 * rules inventory uses it for its one classification call.
 */
export type AgentRole = string
export type AgentAccess = 'read' | 'write'
export const ROLE_ID = /^[a-z][a-z0-9-]{0,63}$/
export type CliProvider = 'claude' | 'codex' | 'gemini' | 'kimi'
export const CLI_PROVIDERS: readonly CliProvider[] = ['claude', 'codex', 'gemini', 'kimi']
export type RuntimeProviderConfig =
  | { id: string; kind: 'cli'; cli: CliProvider }
  | { id: string; kind: 'openai-compatible'; baseUrl: string; apiKeyEnv?: string
      /** The endpoint honours the OpenAI `reasoning_effort` request field (low|medium|high). */
      supportsReasoningEffort?: boolean
      /** Context window the compaction budget is measured against (chars/4 estimate). Default 32768. */
      contextWindowTokens?: number
      /** Output budget (`max_tokens`) of one tool turn; a turn cut off by it is retried once at twice this. Always bounded by what still fits in the context window. Default 8192. */
      maxOutputTokens?: number }
/**
 * How a requested effort is treated when the transport cannot confirm it.
 * `required` (the default: an explicit choice) refuses the invocation before any spend.
 * `preference` never fails anything: it runs at the provider default.
 */
export type EffortMode = 'preference' | 'required'
export interface ExecutorCapabilities {
  transport: string
  continuation: 'supported' | 'unsupported' | 'unknown'
  /** Some native transports may start fresh when a session disappears; send complete instructions. */
  resumeRequiresFullContext?: boolean
  effortSupport: 'supported' | 'unsupported' | 'unknown'
  supportedEfforts: string[] | null
  observedModel: boolean
  observedEffort: boolean
  /** The Codex CLI accepts `--output-schema` on `exec resume`, so a resumed turn's final reply is schema-constrained too. */
  schemaOnResume?: boolean
  /**
   * What `usage.costUsd` of a RESUMED invocation means. `session-cumulative`: the session's total so
   * far, every earlier invocation included (Claude `-p --resume`), so the caller that resumed it turns
   * it into this invocation's own cost. Absent: the invocation's own cost.
   */
  costOnResume?: 'session-cumulative'
}
/** Prompt-cache token counts, when the provider reports them. */
export interface CacheTokenUsage {
  uncachedInputTokens?: number | null
  cacheReadInputTokens?: number | null
  cacheWriteInputTokens?: number | null
}
export const CACHE_TOKEN_KEYS = ['uncachedInputTokens', 'cacheReadInputTokens', 'cacheWriteInputTokens'] as const
export function sumCacheUsage(values: CacheTokenUsage[]): CacheTokenUsage {
  if (!values.some(value => CACHE_TOKEN_KEYS.some(key => value[key] !== undefined))) return {}
  return Object.fromEntries(CACHE_TOKEN_KEYS.map(key => [key, values.some(value => value[key] == null)
    ? null : values.reduce((sum, value) => sum + (value[key] ?? 0), 0)]))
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
  rateLimit?: RateLimitInfo
}
export interface AgentRequest {
  /** A label for messages and scratch files (`session`, `prompt`, …). */
  role: AgentRole
  /** `read` runs inside each CLI's native read-only boundary; `write` may edit and run commands. */
  access: AgentAccess
  prompt: string
  cwd: string
  allowedRoots: string[]
  model?: string
  effort?: string
  /** Unset ⇒ `required`: an effort the transport cannot confirm refuses the invocation. */
  effortMode?: EffortMode
  /** An earlier admission already confirmed this `required` effort: a later probe that cannot answer no longer refuses it. */
  effortAdmitted?: boolean
  /** Told once per invocation that requested an effort: what the provider is really asked for. */
  onEffortSettled?: (settlement: import('./capabilities.js').EffortSettlement) => void
  /** Set by `settleRequestEffort`: `effort` is already the settled level, so a wrapped executor sends it as is. */
  effortSettled?: boolean
  /** OpenAI-compatible endpoints: private thinking on/off for this invocation (`chat_template_kwargs.enable_thinking`). Default `off`. */
  thinking?: 'on' | 'off'
  maxTurns?: number
  /** Total invocation limit; zero disables this timer without disabling cancellation. */
  timeoutMs?: number
  /** Maximum silence from the provider; zero disables the idle timer. */
  idleTimeoutMs?: number
  /** Silence allowed while a tool call is in flight (CLI transports). Unset: the plain idle limit. */
  toolIdleTimeoutMs?: number
  maxTokens?: number
  maxCostUsd?: number
  /** Only send a partial follow-up when capabilities guarantee restored history before inference. */
  resumeSessionId?: string
  /** JSON Schema for the final structured reply. Executors with native structured output enforce it; the prompt remains authoritative elsewhere. */
  outputSchema?: Record<string, unknown>
  /** Extra environment of the provider process, over the inherited one (a session's `env`). */
  env?: Readonly<Record<string, string>>
  signal?: AbortSignal
  onEvent?: (event: AgentEvent) => void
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
  if (typeof request.role !== 'string' || !ROLE_ID.test(request.role) || typeof request.prompt !== 'string' || request.prompt.includes('\0') || !request.prompt.trim()) throw new AgentExecutionError('Invalid agent request', 'invalid_request')
  if (request.access !== 'read' && request.access !== 'write') throw new AgentExecutionError('An agent request needs access read or write', 'invalid_request')
  if (request.model !== undefined && (typeof request.model !== 'string' || !request.model.trim() || request.model.length > 256 || /^-/.test(request.model) || /[\0\r\n]/.test(request.model))) throw new AgentExecutionError('Invalid model identifier', 'invalid_model')
  for (const key of ['maxTurns', 'timeoutMs', 'idleTimeoutMs', 'toolIdleTimeoutMs', 'maxTokens', 'maxCostUsd'] as const) {
    const value = request[key]
    if (value !== undefined && (!Number.isFinite(value) || (value < 0 || (value === 0 && key !== 'timeoutMs' && key !== 'idleTimeoutMs' && key !== 'toolIdleTimeoutMs')) || (key !== 'maxCostUsd' && !Number.isSafeInteger(value)))) throw new AgentExecutionError(`Invalid ${key}`, 'invalid_limit')
  }
  if (request.resumeSessionId !== undefined && (typeof request.resumeSessionId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(request.resumeSessionId))) throw new AgentExecutionError('Invalid session identifier', 'invalid_request')
  if (request.outputSchema !== undefined && (!request.outputSchema || typeof request.outputSchema !== 'object' || Array.isArray(request.outputSchema))) throw new AgentExecutionError('Invalid output schema', 'invalid_request')
  if (request.signal?.aborted) throw new AgentExecutionError('Agent cancelled', 'aborted')
}
/** Validates a request and returns it unchanged. */
export function normalizeAgentRequest(request: AgentRequest): AgentRequest {
  validateAgentRequest(request)
  return request
}

/** Validates one provider entry (`{ id, kind: 'cli', cli }` or an OpenAI-compatible endpoint). */
export function validateProviderConfig(input: unknown, field = 'provider'): RuntimeProviderConfig {
  const fail = (at: string, message: string): never => { throw new Error(`${at}: ${message}`) }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return fail(field, 'expected an object')
  const provider = input as Record<string, unknown>
  const allowed = (keys: string[]): void => { for (const key of Object.keys(provider)) if (!keys.includes(key)) fail(`${field}.${key}`, 'unknown field') }
  const id = provider.id
  if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) return fail(`${field}.id`, 'expected a safe provider identifier')
  if (provider.kind === 'cli') {
    allowed(['id', 'kind', 'cli'])
    if (!(CLI_PROVIDERS as readonly unknown[]).includes(provider.cli)) fail(`${field}.cli`, 'unsupported CLI')
    return { id, kind: 'cli', cli: provider.cli as CliProvider }
  }
  if (provider.kind !== 'openai-compatible') return fail(`${field}.kind`, 'unsupported executor kind')
  allowed(['id', 'kind', 'baseUrl', 'apiKeyEnv', 'contextWindowTokens', 'maxOutputTokens', 'supportsReasoningEffort'])
  if (typeof provider.baseUrl !== 'string' || !provider.baseUrl.trim()) fail(`${field}.baseUrl`, 'expected a URL')
  const positive = (value: unknown, at: string, min: number): void => { if (!Number.isSafeInteger(value) || (value as number) < min) fail(at, `expected an integer of at least ${min}`) }
  if (provider.apiKeyEnv !== undefined && (typeof provider.apiKeyEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(provider.apiKeyEnv))) fail(`${field}.apiKeyEnv`, 'expected an environment variable name, never a credential value')
  if (provider.contextWindowTokens !== undefined) positive(provider.contextWindowTokens, `${field}.contextWindowTokens`, 4096)
  if (provider.maxOutputTokens !== undefined) positive(provider.maxOutputTokens, `${field}.maxOutputTokens`, 1024)
  if (provider.supportsReasoningEffort !== undefined && typeof provider.supportsReasoningEffort !== 'boolean') fail(`${field}.supportsReasoningEffort`, 'expected a boolean')
  return { id, kind: 'openai-compatible', baseUrl: provider.baseUrl as string, ...(provider.apiKeyEnv === undefined ? {} : { apiKeyEnv: provider.apiKeyEnv as string }),
    ...(provider.contextWindowTokens === undefined ? {} : { contextWindowTokens: provider.contextWindowTokens as number }),
    ...(provider.maxOutputTokens === undefined ? {} : { maxOutputTokens: provider.maxOutputTokens as number }),
    ...(provider.supportsReasoningEffort === undefined ? {} : { supportsReasoningEffort: provider.supportsReasoningEffort as boolean }) }
}

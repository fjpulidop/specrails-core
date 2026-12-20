import { settleRequestEffort, unknownCapabilities } from './capabilities.js'
import { AwakeWatch, suspendNote, type LivenessClock } from './liveness-clock.js'
import { AgentLimitError, type LimitStop } from './limit-stop.js'
import { AgentExecutionError, unknownUsage, normalizeAgentRequest, type AgentExecutor, type AgentLimits, type AgentRequest, type AgentEvent, type AgentResult, type RuntimeProviderConfig } from './executor-types.js'
import { WorkspaceTools } from './workspace-tools.js'
import { ChatClient, record, type ChatMessage } from './openai-chat-client.js'
import { DEFAULT_CONTEXT_WINDOW_TOKENS, runToolLoop } from './openai-tool-loop.js'

type ApiProvider = Extract<RuntimeProviderConfig, { kind: 'openai-compatible' }>
export interface OpenAICompatibleOptions { fetch?: typeof globalThis.fetch; env?: NodeJS.ProcessEnv; /** Test seams: the total budget used when the request carries none, and the idle bound. */ defaultTimeoutMs?: number; idleTimeoutMs?: number; /** Time source of both bounds. */ clock?: LivenessClock; /** Test seam: the awake-time bounds this invocation runs under (0 = none). */ onLimits?: (limits: { totalLimitMs: number; idleLimitMs: number }) => void }
export function parseStructuredText(text: string): Record<string, unknown> | undefined {
  try { return record(JSON.parse(text.trim().replace(/^```(?:json)?\s*\n/, '').replace(/\n```$/, ''))) } catch { return undefined }
}
/** The OpenAI `reasoning_effort` tiers a compatible endpoint accepts. */
const OPENAI_EFFORTS = ['low', 'medium', 'high'] as const
/** Abort when NOTHING happens for this long (no tool call, reply or usage) once an idle bound applies. A non-streaming 16k reply at 20 tok/s is ~13 min, hence the margin. */
const IDLE_TIMEOUT_MS = 20 * 60_000
function resolveContextWindow(provider: ApiProvider): number { return provider.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS }
/** The per-turn output budget the connection declares; undefined keeps the loop's default. */
function resolveOutputBudget(provider: ApiProvider): number | undefined { return provider.maxOutputTokens }

/** No SDK, gateway, tracing backend, paid probe, or mandatory key. */
export class OpenAICompatibleExecutor implements AgentExecutor {
  constructor(private readonly provider: ApiProvider, private readonly options: OpenAICompatibleOptions = {}) {}
  capabilities() { return { ...unknownCapabilities('openai-compatible'), continuation: 'unsupported' as const, ...(this.provider.supportsReasoningEffort ? { effortSupport: 'supported' as const, supportedEfforts: [...OPENAI_EFFORTS] } : { effortSupport: 'unsupported' as const, supportedEfforts: [] }), contextWindowTokens: resolveContextWindow(this.provider) } }
  validateLimits(limits: AgentLimits): void {
    if (limits.maxCostUsd !== undefined) throw new AgentExecutionError('A strict USD cap requires an executor with a native spending limit; OpenAI-compatible endpoints do not provide one. Use a token cap or an executor with native cost enforcement.', 'cost_limit_unsupported')
  }
  async execute(request: AgentRequest): Promise<AgentResult> {
    request = normalizeAgentRequest(request)
    request = (await settleRequestEffort(request, () => this.capabilities())).request
    this.validateLimits(request)
    if (!request.model?.trim()) throw new AgentExecutionError('OpenAI-compatible execution requires a model', 'invalid_model')
    const controller = new AbortController()
    const toolset = new WorkspaceTools(request.cwd, request.allowedRoots, request.access)
    // Unset maxTurns means no turn limit; timeouts and cost budgets still bound the run.
    if (request.maxTurns !== undefined && (!Number.isSafeInteger(request.maxTurns) || request.maxTurns < 1)) throw new AgentExecutionError('maxTurns must be a positive integer', 'invalid_limit')
    const timeoutMs = request.timeoutMs ?? this.options.defaultTimeoutMs ?? 15 * 60_000
    const idleTimeoutMs = request.idleTimeoutMs ?? this.options.idleTimeoutMs ?? IDLE_TIMEOUT_MS
    for (const value of [timeoutMs, idleTimeoutMs]) {
      if (!Number.isSafeInteger(value) || value < 0 || value > 2_147_483_647) throw new AgentExecutionError('Timeouts must be nonnegative timer integers', 'invalid_limit')
    }
    const env = this.options.env ?? process.env
    const key = this.provider.apiKeyEnv ? env[this.provider.apiKeyEnv] : undefined
    if (this.provider.apiKeyEnv && !key) throw new AgentExecutionError(`Credential environment variable ${this.provider.apiKeyEnv} is not set`, 'missing_credential')
    const endpoint = new URL(this.provider.baseUrl.replace(/\/+$/, '') + '/chat/completions')
    if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.hash || endpoint.search) throw new AgentExecutionError('Invalid OpenAI-compatible endpoint', 'invalid_endpoint')
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (key) headers.Authorization = `Bearer ${key}`
    const abort = (): void => controller.abort(request.signal?.reason)
    request.signal?.addEventListener('abort', abort, { once: true })
    if (request.signal?.aborted) abort()
    // Both bounds count awake time (`AwakeWatch`): a suspended machine neither idles nor spends the budget.
    const idleLimitMs = request.idleTimeoutMs !== undefined && idleTimeoutMs > 0 ? idleTimeoutMs : 0
    let limitStop: LimitStop | undefined
    this.options.onLimits?.({ totalLimitMs: timeoutMs, idleLimitMs })
    const watch = new AwakeWatch({
      clock: this.options.clock, totalLimitMs: timeoutMs, idleLimitMs, unref: true,
      onResume: resume => { try { request.onEvent?.({ kind: 'text', text: `\nThe machine was suspended for about ${Math.max(1, Math.round(resume.gapMs / 1000))} s; that time is not counted against this invocation's limits.\n` }) } catch { /* observer */ } },
      onLimit: limit => {
        limitStop = { reason: limit.kind === 'idle' ? 'idle_timeout' : 'total_timeout', limitMs: limit.limitMs, awakeMs: Math.round(limit.awakeMs), silentMs: Math.round(limit.silentSinceActivityMs), suspendedMs: Math.round(limit.suspendedMs), suspensions: limit.suspensions, ...(limit.kind === 'idle' ? { afterResume: limit.afterResume } : {}) }
        controller.abort(new Error(limit.kind === 'idle' ? 'Agent idle timeout' : 'Agent timeout'))
      },
    })
    const onEvent = request.onEvent || idleLimitMs ? (event: AgentEvent): void => { watch.activity(); request.onEvent?.(event) } : undefined
    const client = new ChatClient({ endpoint, headers, fetch: this.options.fetch ?? globalThis.fetch, signal: controller.signal, model: request.model, maxTokens: request.maxTokens, maxCostUsd: request.maxCostUsd, onEvent, thinking: request.thinking ?? 'off', ...(this.provider.supportsReasoningEffort && request.effort ? { reasoningEffort: request.effort } : {}), effortSupported: this.provider.supportsReasoningEffort === true })
    const contextWindowTokens = resolveContextWindow(this.provider)
    const maxOutputTokens = resolveOutputBudget(this.provider)
    try {
      watch.start()
      const messages: ChatMessage[] = [{ role: 'user', content: request.prompt }]
      const { text } = await runToolLoop({
        client, messages, tools: toolset.definitions(), maxTurns: request.maxTurns ?? Number.POSITIVE_INFINITY, contextWindowTokens, ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }), onEvent, signal: controller.signal,
        // A host tool that returns is a sign of life as much as the model's next reply.
        execute: async (name, args) => { try { return await toolset.execute(name, args) } finally { watch.activity() } },
      })
      request.onEvent?.({ kind: 'text', text })
      return { text, usage: client.usage, structured: parseStructuredText(text) }
    } catch (error) {
      if (error instanceof AgentExecutionError) throw error
      if (controller.signal.aborted) {
        const stopped = request.signal?.aborted ? undefined : limitStop
        const idled = stopped?.reason === 'idle_timeout'
        const usage = client.responses ? client.usage : unknownUsage()
        if (!stopped) throw new AgentExecutionError(request.signal?.aborted ? 'Agent cancelled' : `Agent timed out after ${Math.round(timeoutMs / 60_000)} minutes`, request.signal?.aborted ? 'aborted' : 'timeout', usage)
        throw new AgentLimitError((idled ? `Agent idle timeout: no tool call, reply or usage for ${Math.round(idleTimeoutMs / 60_000)} minutes` : `Agent timed out after ${Math.round(timeoutMs / 60_000)} minutes`) + suspendNote(stopped), 'timeout', stopped, usage)
      }
      // Do not persist provider response bodies, URLs or credentials echoed by errors.
      const code = (error as { cause?: { code?: unknown } }).cause?.code
      const diagnostic = typeof code === 'string' && /^(?:E[A-Z_]+|UND_ERR_[A-Z_]+)$/.test(code) ? ` (${code})` : ''
      throw new AgentExecutionError('OpenAI-compatible request failed' + diagnostic, 'provider_request_error', client.responses ? client.usage : unknownUsage())
    } finally { watch.stop(); request.signal?.removeEventListener('abort', abort) }
  }
}

import { codexOutputSchema, restoreOptionalFields } from './codex-schema.js'
import { memoizedCliCapabilities, settleRequestEffort } from './capabilities.js'
import { providerDiagnostic } from './provider-diagnostic.js'
import { isDeterministicProviderFailure, isProviderAuthError, isProviderConfigurationError, isProviderLimitError, isProviderUnavailableError, outageRetriesSpentNote } from './failure-classification.js'
import { AgentLimitError, limitStopOf } from './limit-stop.js'
import { claudeRateLimit, describeRateLimit, isRejected } from './provider-rate-limits.js'
import type { RateLimitInfo } from './session/domain/types.js'
import { toolEvent } from './tool-event.js'
import { openSpecPrompt, openSpecPolicy, writeOpenSpecBridge } from './openspec.js'
import { existsSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { sumCacheUsage, type CacheTokenUsage } from './efficiency-types.js'
import { normalizeKimiCliModel } from './kimi-model.js'
import { AgentExecutionError, unknownUsage, normalizeAgentRequest, requestPolicy, isBuiltinRole, type AgentEvent, type AgentExecutor, type AgentLimits, type AgentRequest, type AgentResult, type AgentUsage, type CliProvider } from './executor-types.js'
import { runCliProcess, type CliInvocation, type CliLivenessControl, type CliProcessRunner } from './cli-process.js'
import { canonicalWorkspace } from './workspace-tools.js'
import { parseStructuredText } from './openai-executor.js'
import { executeKimiReadonlyAcp } from './kimi-acp.js'
import { assertGeminiAdminPolicyAvailable, GEMINI_READONLY_POLICY } from './gemini-policy.js'

/** Claude's print-mode answer to `--resume <id>` when no transcript exists for that ID in this project. */
const CLAUDE_SESSION_MISSING = /No conversation found with session ID/i


/** An invocation without `timeoutMs` has no total time limit; the idle timeout still stops one that goes silent. */
const NO_TOTAL_TIME_LIMIT = 0
export interface CliExecutorOptions {
  runProcess?: CliProcessRunner
  env?: NodeJS.ProcessEnv
  /** Waits before re-running an invocation that failed before any work (tests shorten them). */
  transientRetryDelaysMs?: readonly number[]
  /** `true` also re-runs an invocation whose provider process died at launch (opt-in: `resilience.launchRetry`, capability `launchRetry`). Unset or `false` keeps only the outage retry, as before the capability. */
  launchRetry?: boolean
}
/**
 * THE launch retry (capability `launchRetry`). An invocation that failed before the provider
 * did any work is re-run after these waits, for every role and node, read or write:
 *
 * - a provider outage that refuses the turn (Codex's account routing discovery, a dropped
 *   connection, a 5xx), which usually clears within a minute;
 * - a provider process that died at launch without reporting a failure in its own protocol
 *   (a failed MCP bridge handshake, an exit with no diagnostic).
 *
 * "No work" is read from the invocation's own record, never from the error text: no model
 * turn, no tool call started, no reply text and no output token (`launchRecord`). Such an
 * invocation cannot have changed the candidate, so re-running it is safe for a write role too.
 * A turn that did any work is never re-run here, and neither is a deterministic failure
 * (sign-in, configuration, a usage limit): it would fail the same way after the waits.
 *
 * This layer owns the retry. When it is exhausted the error is typed `launch_failed`, or
 * `provider_unavailable` with the sentence of `outageRetriesSpentNote` for an outage, and the
 * engine's node retry does not retry either again (`nodeRetryAllowed`), so one failure is never
 * waited for by two layers. An outage that cut a turn after it did work is not retried here
 * (it carries no such sentence): a read node that opts in may run that turn again.
 */
export const TRANSIENT_RETRY_DELAYS_MS: readonly number[] = [15_000, 45_000]

/** What one invocation did, as its stream showed it. */
export interface LaunchRecord { exitCode: number; turns: number; toolCalls: number; replyChunks: number; outputTokens: number | null; reportedFailure: boolean; terminal: boolean }
/** The invocation ended in failure and its record shows the provider did no work at all. */
export function failedBeforeWork(record: LaunchRecord): boolean {
  return record.exitCode !== 0 && record.turns === 0 && record.toolCalls === 0 && record.replyChunks === 0 && !record.outputTokens
}
/** The provider process died without saying why in its own protocol: no failure event and no terminal result. */
export function diedAtLaunch(record: LaunchRecord): boolean {
  return failedBeforeWork(record) && !record.reportedFailure && !record.terminal
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new AgentExecutionError('Execution cancelled', 'aborted')); return }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, ms)
    const onAbort = (): void => { clearTimeout(timer); reject(new AgentExecutionError('Execution cancelled', 'aborted')) }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
interface CliInvocationOptions { kimiAgentFile?: string; geminiPolicyFile?: string; codexSchemaFile?: string; openspecBridge?: { command: string; args: string[] }; mcpConfigFile?: string }
/** Tools a Claude developer may not use: nested agents and platform skills would start a second, unobserved workflow. */
const CLAUDE_DEVELOPER_DISALLOWED = 'Agent,Task,Skill'

/**
 * Build the exact argv for one role. Read-only roles use each CLI's native
 * read-only boundary. The developer role gets the same autonomy the legacy
 * Implement step had (edits and shell inside the CLI's own sandbox), because a
 * developer that cannot run tests iterates blind and fails verification.
 */
export function buildCliInvocation(provider: CliProvider, request: AgentRequest, options: CliInvocationOptions = {}): CliInvocation {
  if (!isBuiltinRole(request.role) || request.access !== undefined || request.nativeCommand) request = normalizeAgentRequest(request)
  if (request.nativeCommand) {
    if (provider === 'kimi') throw new AgentExecutionError('Kimi commands require skill rendering before invocation', 'native_command_unsupported')
    request = { ...request, prompt: renderNativeCommand(provider, request.nativeCommand) }
  }
  const readOnly = requestPolicy(request).access === 'read'
  // Pin the product alias; explicit IDs remain reproducible across releases.
  const claudeModelIds: Readonly<Record<string, string>> = { opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-5', haiku: 'claude-haiku-5-5', fable: 'claude-fable-5-1' }
  const modelId = provider === 'claude' && request.model ? claudeModelIds[request.model] ?? request.model : request.model
  const model = modelId ? ['--model', modelId] : []
  const extraRoots = request.allowedRoots.filter(root => root !== request.cwd)
  const resume = request.resumeSessionId
  switch (provider) {
    case 'claude': return { command: 'claude', ...(request.nativeCommand ? {} : { stdin: request.prompt }), args: [
      '-p', ...(request.nativeCommand ? [request.prompt] : []), '--output-format', 'stream-json', '--verbose', ...(request.maxTurns === undefined ? [] : ['--max-turns', String(request.maxTurns)]), ...model,
      ...(request.effort === undefined ? [] : ['--effort', request.effort]),
      // Project instructions and rules stay visible; the user's global config,
      // memory and plugins never leak into an autonomous role.
      '--setting-sources', 'project,local',
      ...(readOnly
        ? ['--tools', request.nativeCommand ? 'Read,Grep,Glob,Skill' : options.mcpConfigFile ? 'Read,Grep,Glob,ToolSearch' : 'Read,Grep,Glob', '--permission-mode', options.mcpConfigFile ? 'dontAsk' : 'plan', '--strict-mcp-config', ...(options.mcpConfigFile ? ['--allowedTools', 'Read,Grep,Glob,ToolSearch,mcp__specrails_openspec__workflow,mcp__specrails_openspec__read_verification_evidence'] : [])]
        : ['--tools', 'default', '--disallowedTools', request.nativeCommand ? 'Agent,Task' : CLAUDE_DEVELOPER_DISALLOWED, '--dangerously-skip-permissions']),
      ...(options.mcpConfigFile ? ['--mcp-config', options.mcpConfigFile] : []),
      ...(request.outputSchema ? ['--json-schema', JSON.stringify(request.outputSchema)] : []),
      ...(request.maxCostUsd === undefined ? [] : ['--max-budget-usd', String(request.maxCostUsd)]),
      ...extraRoots.flatMap(root => ['--add-dir', root]),
      ...(resume ? ['--resume', resume] : []),
    ] }
    case 'codex': {
      // Writers run without Codex's OS sandbox, like the Claude developer
      // (--dangerously-skip-permissions) and Desktop's legacy rail runs: the
      // workspace-write seatbelt denies what real verification needs (a
      // localhost listen, Chromium's Mach bootstrap registration, the browser
      // cache). Read-only roles keep the read-only sandbox.
      const sandbox = readOnly ? 'read-only' : 'danger-full-access'
      const common = ['--json', '--skip-git-repo-check', '-c', 'approval_policy="never"', ...model,
        ...(request.effort === undefined ? [] : ['-c', 'model_reasoning_effort=' + JSON.stringify(request.effort)]),
        ...(options.openspecBridge ? ['-c', 'mcp_servers.specrails_openspec.command=' + JSON.stringify(options.openspecBridge.command), '-c', 'mcp_servers.specrails_openspec.args=' + JSON.stringify(options.openspecBridge.args), '-c', 'mcp_servers.specrails_openspec.default_tools_approval_mode="approve"', '-c', 'mcp_servers.specrails_openspec.required=true'] : []),
      ]
      // `codex exec resume` has no --sandbox flag; the same policy travels as a config override.
      // The schema file is passed on resume only when the installed CLI lists the flag (capability `schemaOnResume`).
      if (resume) return { command: 'codex', stdin: request.prompt, args: ['exec', 'resume', ...common, '-c', `sandbox_mode="${sandbox}"`, ...(readOnly ? ['-c', 'sandbox_workspace_write.writable_roots=[]'] : []),
        ...(options.codexSchemaFile ? ['--output-schema', options.codexSchemaFile] : []), resume, '-'] }
      return { command: 'codex', stdin: request.prompt, args: [
        'exec', ...common, '--sandbox', sandbox,
        ...(options.codexSchemaFile ? ['--output-schema', options.codexSchemaFile] : []),
        ...extraRoots.flatMap(root => ['--add-dir', root]), '-',
      ] }
    }
    case 'gemini': {
      if (readOnly && !options.geminiPolicyFile) throw new AgentExecutionError('Gemini architect/reviewer roles require --admin-policy support for an enforced read-only tool allowlist. Upgrade Gemini CLI or select another provider for this role.', 'provider_capability_unsupported')
      return { command: 'gemini', ...(request.nativeCommand ? {} : { stdin: request.prompt }), args: [
        '-p', request.nativeCommand ? request.prompt : 'Execute the task supplied on stdin.', '--output-format', 'stream-json', ...model,
        // Headless Gemini cannot answer shell approvals; the developer runs with
        // auto-approval exactly as the legacy Implement step did.
        ...(readOnly ? ['--approval-mode', 'plan'] : ['--yolo']),
        ...(options.geminiPolicyFile ? ['--admin-policy', options.geminiPolicyFile] : []),
        ...extraRoots.flatMap(root => ['--include-directories', root]),
        ...(resume ? ['--resume', resume] : []),
      ] }
    }
    case 'kimi': {
      if (readOnly && !options.kimiAgentFile) throw new AgentExecutionError('Kimi read-only print mode requires --agent-file and enforced tool allowlists. Use CliExecutor to select the ACP read-only transport on older CLIs.', 'provider_capability_unsupported')
      return { command: 'kimi', args: [
        ...(request.model ? ['-m', normalizeKimiCliModel(request.model)] : []),
        ...(resume ? [`--session=${resume}`] : []),
        '-p', request.prompt, '--output-format', 'stream-json',
        ...(options.kimiAgentFile ? ['--agent-file', options.kimiAgentFile] : []),
        ...extraRoots.flatMap(root => ['--add-dir', root]),
      ] }
    }
  }
}
/** Native commands are data rendered for the selected provider; never shell text. */
export function renderNativeCommand(provider: Exclude<CliProvider, 'kimi'>, command: NonNullable<AgentRequest['nativeCommand']>): string {
  return (provider === 'codex' ? '$' : '/') + command.id + (command.args ? ' ' + command.args : '')
}
export function kimiNativeSkill(id: string): string {
  const openspec: Record<string, string> = { 'opsx:ff': 'openspec-ff-change', 'opsx:apply': 'openspec-apply-change', 'opsx:verify': 'openspec-verify-change' }
  const skill = openspec[id] ?? (id.startsWith('specrails:') ? id.replace('specrails:', 'specrails-') : id)
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(skill)) throw new AgentExecutionError('Kimi native command is unsupported', 'native_command_unsupported')
  return skill
}
async function renderKimiRequest(request: AgentRequest, options: CliExecutorOptions): Promise<AgentRequest> {
  const skill = kimiNativeSkill(request.nativeCommand!.id)
  const runnerPath = path.join(request.cwd, '.kimi-code', 'specrails', 'run-skill.mjs')
  if (!existsSync(runnerPath)) throw new AgentExecutionError('Kimi managed skill runner is not installed', 'native_command_unsupported')
  const result = await (options.runProcess ?? runCliProcess)({ command: process.execPath, args: [runnerPath, '--skill', skill, '--model', request.model ?? 'kimi-for-coding', '--args', request.nativeCommand!.args ?? '', ...(request.resumeSessionId ? ['--session', request.resumeSessionId] : []), '--render-only'] }, { cwd: request.cwd, signal: request.signal, timeoutMs: 10000, env: options.env })
  if (result.exitCode !== 0) throw new AgentExecutionError('Kimi native skill cannot be rendered', 'native_command_unsupported')
  let prompt: unknown
  try { prompt = JSON.parse(result.stdout).prompt } catch { /* Invalid runner output cannot become a provider prompt. */ }
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.includes('\0') || Buffer.byteLength(prompt) > 1_048_576) throw new AgentExecutionError('Invalid Kimi native skill prompt', 'native_command_unsupported')
  return { ...request, prompt, nativeCommand: undefined }
}
function object(value: unknown): Record<string, unknown> { return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {} }
function number(value: unknown): number | null { return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null }
function textBlocks(value: unknown): string {
  return Array.isArray(value) ? value.map(raw => object(raw)).filter(block => block.type === 'text' && typeof block.text === 'string').map(block => block.text).join('') : ''
}
function claudeCacheUsage(reported: Record<string, unknown>): CacheTokenUsage {
  if (reported.cache_read_input_tokens === undefined && reported.cache_creation_input_tokens === undefined) return {}
  return { uncachedInputTokens: number(reported.input_tokens), cacheReadInputTokens: number(reported.cache_read_input_tokens), cacheWriteInputTokens: number(reported.cache_creation_input_tokens) }
}
function inclusiveCacheUsage(reported: Record<string, unknown>): CacheTokenUsage {
  const cached = number(reported.cached_input_tokens), input = number(reported.input_tokens)
  if (reported.cached_input_tokens === undefined) return {}
  return { cacheReadInputTokens: cached !== null && input !== null && cached <= input ? cached : null, uncachedInputTokens: cached !== null && input !== null && cached <= input ? input - cached : null, cacheWriteInputTokens: null }
}
interface ParsedCliResult extends AgentResult { terminal: boolean; failed: boolean; turns: number; failureKind?: 'max_turns' | 'cost_budget' | 'structured_output_retries' }
/** The tool Claude's --json-schema mode submits a structured result through. */
const CLAUDE_STRUCTURED_TOOL = 'StructuredOutput'
/** A stream line shorter than this is kept as it is, unread. */
export const TOOL_PAYLOAD_LINE_BYTES = 64 * 1024
/** The longest string a tool's result keeps in the turn's record. */
export const TOOL_PAYLOAD_STRING_CHARS = 8 * 1024
/** Whether a stream event carries what a tool returned to the model (never the model's own words, nor the turn's result). */
function isToolResultEvent(provider: CliProvider, event: Record<string, unknown>): boolean {
  if (provider === 'claude') return event.type === 'user'
  if (provider === 'codex') return (event.type === 'item.completed' || event.type === 'item.updated') && object(event.item).type !== 'agent_message'
  if (provider === 'gemini') return event.type === 'tool_result'
  return event.role === 'tool'
}
function shortenStrings(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return value.length > TOOL_PAYLOAD_STRING_CHARS ? `${value.slice(0, 256)}… [${value.length} characters not kept in the turn record]` : value
  if (depth > 12 || value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(item => shortenStrings(item, depth + 1))
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, shortenStrings(item, depth + 1)]))
}
/**
 * What the turn's record keeps of one stream line. The model reads a tool's result whole from its
 * provider; this record needs only that the result happened (its ids and error flag), so a long
 * payload in it (the bytes of an image the agent opened, a huge file) is cut to its first characters
 * and its size. Every other line, and every short one, is kept as it came.
 */
export function retainedStreamLine(provider: CliProvider, line: string): string {
  if (line.length < TOOL_PAYLOAD_LINE_BYTES) return line
  let event: Record<string, unknown>
  try { event = object(JSON.parse(line)) } catch { return line }
  return isToolResultEvent(provider, event) ? JSON.stringify(shortenStrings(event)) : line
}

export function parseCliOutput(provider: CliProvider, stdout: string): ParsedCliResult {
  let text = '', terminal = false, failed = false, sessionId: string | undefined, turns = 0
  let usage = unknownUsage()
  let failureKind: ParsedCliResult['failureKind']
  let structured: Record<string, unknown> | undefined
  const claudeMessages = new Map<string, AgentUsage>()
  // A model can submit several structured results in one turn (seen: a placeholder next to the real one,
  // in parallel); the CLI keeps one of them, so the caller must know the result is ambiguous.
  const submitted = new Map<string, string>()
  for (const line of stdout.split(/\r?\n/)) {
    let event: Record<string, unknown>
    try { event = object(JSON.parse(line)) } catch { continue }
    if (typeof event.session_id === 'string') sessionId = event.session_id
    if (typeof event.thread_id === 'string') sessionId = event.thread_id
    if (['error', 'turn.failed', 'system.error'].includes(String(event.type))) failed = true
    if (provider === 'claude') {
      if (event.type === 'assistant') {
        const message = object(event.message), reported = object(message.usage)
        const messageText = textBlocks(message.content)
        if (messageText) text = messageText
        if (Array.isArray(message.content)) for (const block of message.content.map(object)) if (block.type === 'tool_use' && block.name === CLAUDE_STRUCTURED_TOOL) submitted.set(String(block.id ?? submitted.size), JSON.stringify(block.input ?? null))
        const id = typeof message.id === 'string' ? message.id : `anonymous-${claudeMessages.size}`
        const input = number(reported.input_tokens)
        claudeMessages.set(id, { inputTokens: input === null ? null : input + (number(reported.cache_read_input_tokens) ?? 0) + (number(reported.cache_creation_input_tokens) ?? 0), outputTokens: number(reported.output_tokens), costUsd: null, ...claudeCacheUsage(reported) })
        turns = claudeMessages.size
      }
      // A submission the CLI refused (schema validation) is a retry, not a second result.
      if (event.type === 'user') {
        const content = object(event.message).content
        if (Array.isArray(content)) for (const block of content.map(object)) if (block.type === 'tool_result' && block.is_error === true) submitted.delete(String(block.tool_use_id))
      }
      if (event.type === 'result' && object(event.origin).kind !== 'task-notification') {
        terminal = true
        failed ||= event.is_error === true || (typeof event.subtype === 'string' && event.subtype !== 'success')
        if (event.subtype === 'error_max_turns') failureKind = 'max_turns'
        if (event.subtype === 'error_max_budget_usd') failureKind = 'cost_budget'
        if (event.subtype === 'error_max_structured_output_retries') failureKind = 'structured_output_retries'
        if (typeof event.result === 'string') text = event.result
        // --json-schema returns the validated object separately from the text.
        if (event.structured_output && typeof event.structured_output === 'object' && !Array.isArray(event.structured_output)) structured = event.structured_output as Record<string, unknown>
        const reported = object(event.usage), input = number(reported.input_tokens)
        usage = { inputTokens: input === null ? null : input + (number(reported.cache_read_input_tokens) ?? 0) + (number(reported.cache_creation_input_tokens) ?? 0), outputTokens: number(reported.output_tokens), costUsd: number(event.total_cost_usd), ...claudeCacheUsage(reported) }
      }
    } else if (provider === 'codex') {
      if (event.type === 'turn.failed' || event.type === 'error') failed = true
      if (event.type === 'item.completed') {
        const item = object(event.item)
        if (item.type === 'agent_message' && typeof item.text === 'string') text = item.text
        if (item.type === 'agent_message' || ['command_execution', 'mcp_tool_call', 'function_call', 'local_shell_call'].includes(String(item.type))) turns++
      }
      if (event.type === 'turn.completed') { terminal = true; failed = false; const reported = object(event.usage); usage = { inputTokens: number(reported.input_tokens), outputTokens: number(reported.output_tokens), costUsd: null, ...inclusiveCacheUsage(reported) } }
    } else if (provider === 'gemini') {
      if (event.type === 'message' && event.role === 'assistant' && typeof event.content === 'string') { text += event.content; if (!event.delta) turns++ }
      // Assistant deltas before a tool belong to an intermediate turn. Keep
      // streaming them to observers, but return only the final response.
      if (event.type === 'tool_use') { turns++; text = '' }
      if (event.type === 'result') {
        terminal = true; failed ||= event.status !== 'success'
        const reported = object(event.stats); usage = { inputTokens: number(reported.input_tokens), outputTokens: number(reported.output_tokens), costUsd: null }
      }
    } else {
      if (event.role === 'assistant') { turns++; const content = typeof event.content === 'string' ? event.content : textBlocks(event.content); if (content) text = content }
      if (event.type === 'session.resume_hint') terminal = true
    }
  }
  if (provider === 'claude' && !terminal && claudeMessages.size) {
    const messages = [...claudeMessages.values()]
    usage = { inputTokens: messages.some(message => message.inputTokens === null) ? null : messages.reduce((sum, message) => sum + (message.inputTokens ?? 0), 0), outputTokens: messages.some(message => message.outputTokens === null) ? null : messages.reduce((sum, message) => sum + (message.outputTokens ?? 0), 0), costUsd: null, ...sumCacheUsage(messages) }
  }
  if (structured && !text.trim()) text = JSON.stringify(structured)
  return { text, terminal, failed, turns, usage, sessionId, structured: structured ?? parseStructuredText(text), ...(submitted.size ? { structuredResults: new Set(submitted.values()).size } : {}), ...(failureKind ? { failureKind } : {}) }
}
/** Live tool activity for one streamed JSON line, or undefined when the line carries none. */
export function cliToolEvents(provider: CliProvider, event: Record<string, unknown>): AgentEvent[] {
  if (provider === 'claude' && event.type === 'assistant') {
    const content = object(event.message).content
    return Array.isArray(content) ? content.map(object).filter(block => block.type === 'tool_use' && typeof block.name === 'string').map(block => toolEvent(String(block.name), block.input)) : []
  }
  if (provider === 'codex' && event.type === 'item.started') {
    const item = object(event.item)
    if (['command_execution', 'local_shell_call'].includes(String(item.type))) return [toolEvent('shell', { command: item.command, cwd: item.cwd })]
    if (['mcp_tool_call', 'function_call'].includes(String(item.type))) return [toolEvent(typeof item.name === 'string' ? item.name : 'tool', item.arguments)]
    if (item.type === 'file_change') return [toolEvent('edit', { paths: Array.isArray(item.changes) ? item.changes.map(change => object(change).path) : [] })]
    return []
  }
  if (provider === 'gemini' && event.type === 'tool_use') return [toolEvent(typeof event.tool_name === 'string' ? event.tool_name : 'tool', event.parameters)]
  if (provider === 'kimi' && event.role === 'assistant' && Array.isArray(event.tool_calls)) {
    return event.tool_calls.map(object).map(call => { const fn = object(call.function); let input: unknown; try { input = typeof fn.arguments === 'string' ? JSON.parse(fn.arguments) : fn.arguments } catch { input = undefined } return toolEvent(typeof fn.name === 'string' ? fn.name : 'tool', input) })
  }
  return []
}
export class CliExecutor implements AgentExecutor {
  constructor(private readonly provider: CliProvider, private readonly options: CliExecutorOptions = {}) {}
  capabilities(model?: string) { return memoizedCliCapabilities(this.provider, model, this.options) }
  private readonly capabilityChecks = new Map<string, Promise<void>>()
  async validateOpenSpec(context: import('./openspec.js').OpenSpecRoleContext): Promise<void> {
    const key = openSpecPolicy(context).access
    let checked = this.capabilityChecks.get(key)
    if (!checked) {
      checked = (async () => {
        if (this.provider === 'gemini' && key === 'read') assertGeminiAdminPolicyAvailable()
        const help = await (this.options.runProcess ?? runCliProcess)({ command: this.provider, args: this.provider === 'kimi' ? ['acp', '--help'] : ['--help'] }, { cwd: context.root, timeoutMs: 10000, env: this.options.env })
        const flags = this.provider === 'claude' ? ['--mcp-config', '--allowedTools'] : this.provider === 'codex' ? ['--config'] : this.provider === 'gemini' && key === 'read' ? ['--admin-policy'] : []
        if (help.exitCode !== 0 || flags.some(flag => !help.stdout.includes(flag))) throw new AgentExecutionError(`The installed ${this.provider} CLI lacks the required OpenSpec transport. Upgrade this CLI or select another provider.`, 'provider_capability_unsupported')
      })()
      this.capabilityChecks.set(key, checked)
    }
    await checked
  }
  /** Whether the installed Codex accepts `--output-schema` on `exec resume` (probed, memoised; unknown means no). */
  private async schemaOnResume(model?: string): Promise<boolean> {
    try { return (await this.capabilities(model)).schemaOnResume === true } catch { return false }
  }
  validateLimits(limits: AgentLimits): void {
    if (limits.maxCostUsd !== undefined && this.provider !== 'claude') throw new AgentExecutionError(`A strict USD cap is unsupported by the ${this.provider} CLI. Use Claude's native cap or remove the dollar cap.`, 'cost_limit_unsupported')
    if (limits.maxTokens !== undefined && this.provider === 'kimi') throw new AgentExecutionError('Kimi does not report authoritative token usage. Remove the token cap or select another provider for this role.', 'usage_unavailable')
  }
  async execute(request: AgentRequest): Promise<AgentResult> {
    request = normalizeAgentRequest(request)
    request = (await settleRequestEffort(request, () => this.capabilities(request.model))).request
    this.validateLimits(request)
    const scope = canonicalWorkspace(request.cwd, request.allowedRoots)
    if (this.provider === 'kimi' && request.nativeCommand) request = await renderKimiRequest(request, this.options)
    const normalized = { ...request, prompt: (request.openspec ? openSpecPrompt(request.openspec, 'mcp') : '') + request.prompt, cwd: scope.cwd, allowedRoots: scope.roots }
    const runner = this.options.runProcess ?? runCliProcess
    // The account's last reported usage-limit state: a refusal explains a failed invocation.
    let rateLimit: RateLimitInfo | undefined
    let temporary: string | undefined, kimiAgentFile: string | undefined, geminiPolicyFile: string | undefined, codexSchemaFile: string | undefined, stream = '', turns = 0, toolCalls = 0, replyChunks = 0, observedSession: string | undefined
    // Whether the failure that ended the last invocation was a launch failure (see TRANSIENT_RETRY_DELAYS_MS).
    let launchFailure = false
    // How many of this layer's own waits an outage already used up (0: it was never waited for here).
    let outageRetries = 0
    const assistantIds = new Set<string>()
    const scratch = (): string => temporary ??= mkdtempSync(path.join(tmpdir(), 'specrails-' + this.provider + '-role-'))
    try {
      const openspecBridge = request.openspec ? writeOpenSpecBridge(request.openspec, scratch()) : undefined
      let mcpConfigFile: string | undefined
      let executionEnv = this.options.env
      if (openspecBridge) {
        mcpConfigFile = path.join(scratch(), 'mcp.json')
        writeFileSync(mcpConfigFile, JSON.stringify({ mcpServers: { specrails_openspec: openspecBridge } }), { mode: 0o600 })
        if (this.provider === 'gemini') {
          const env = this.options.env ?? process.env
          const systemPath = env.GEMINI_CLI_SYSTEM_SETTINGS_PATH ?? (process.platform === 'darwin' ? '/Library/Application Support/GeminiCli/settings.json' : process.platform === 'win32' ? 'C:\\ProgramData\\gemini-cli\\settings.json' : '/etc/gemini-cli/settings.json')
          const settings = existsSync(systemPath) ? JSON.parse(readFileSync(systemPath, 'utf8')) : {}
          if (settings.mcp?.allowed || settings.mcp?.excluded || settings.admin?.mcp?.enabled === false) throw new AgentExecutionError('Gemini administrator MCP restrictions require explicit OpenSpec server admission', 'provider_capability_unsupported')
          writeFileSync(mcpConfigFile, JSON.stringify({ ...settings, mcpServers: { ...settings.mcpServers, specrails_openspec: { ...openspecBridge, trust: true, includeTools: ['workflow', 'read_verification_evidence'] } } }), { mode: 0o600 })
          executionEnv = { ...env, GEMINI_CLI_SYSTEM_SETTINGS_PATH: mcpConfigFile }
        }
        if (this.provider === 'kimi') return await executeKimiReadonlyAcp(normalized, { ...this.options, openspecBridge })
      }
      if (this.provider === 'gemini' && requestPolicy(request).access === 'read') {
        assertGeminiAdminPolicyAvailable()
        const help = await runner({ command: 'gemini', args: ['--help'] }, { cwd: scope.cwd, signal: request.signal, timeoutMs: 10_000, env: this.options.env })
        if (help.exitCode !== 0 || !help.stdout.includes('--admin-policy')) throw new AgentExecutionError('Gemini architect/reviewer roles require --admin-policy support for an enforced read-only tool allowlist. Upgrade Gemini CLI or select another provider for this role.', 'provider_capability_unsupported')
        geminiPolicyFile = path.join(scratch(), 'readonly.toml')
        writeFileSync(geminiPolicyFile, (openspecBridge ? '[[rule]]\nmcpName = "specrails_openspec"\ntoolName = "workflow"\ndecision = "allow"\npriority = 1000\n\n[[rule]]\nmcpName = "specrails_openspec"\ntoolName = "read_verification_evidence"\ndecision = "allow"\npriority = 1000\n\n' : '') + GEMINI_READONLY_POLICY, { mode: 0o600 })
      }
      if (this.provider === 'kimi' && requestPolicy(request).access === 'read') {
        const help = await runner({ command: 'kimi', args: ['--help'] }, { cwd: scope.cwd, signal: request.signal, timeoutMs: 10_000, env: this.options.env })
        if (help.exitCode !== 0) throw new AgentExecutionError('Cannot detect Kimi CLI capabilities', 'provider_capability_unsupported')
        if (!help.stdout.includes('--agent-file')) return await executeKimiReadonlyAcp(request, this.options)
        kimiAgentFile = path.join(scratch(), 'readonly.md')
        writeFileSync(kimiAgentFile, '---\nname: specrails-readonly\ndescription: Execute one read-only Specrails role\ntools:\n  - Read\n  - Grep\n  - Glob\nsubagents: []\n---\nExecute the supplied task and return its complete result. All instructions are supplied in the task.\n', { mode: 0o600 })
      }
      // A resumed Codex turn is schema-constrained too when the installed CLI accepts the flag
      // on `exec resume`; an older CLI resumes unconstrained, exactly as before, and the host's
      // own validation (and its repair and re-emit turns) still decides.
      if (this.provider === 'codex' && request.outputSchema && (!request.resumeSessionId || await this.schemaOnResume(request.model))) {
        codexSchemaFile = path.join(scratch(), 'output-schema.json')
        writeFileSync(codexSchemaFile, JSON.stringify(codexOutputSchema(request.outputSchema)), { mode: 0o600 })
      }
      const delays = this.options.transientRetryDelaysMs ?? TRANSIENT_RETRY_DELAYS_MS
      let result: Awaited<ReturnType<typeof runner>>
      let live: CliLivenessControl | undefined
      for (let retry = 0; ; retry++) {
      stream = ''; turns = 0; toolCalls = 0; replyChunks = 0; rateLimit = undefined; launchFailure = false
      result = await runner(buildCliInvocation(this.provider, normalized, { kimiAgentFile, geminiPolicyFile, codexSchemaFile, openspecBridge, mcpConfigFile }), {
        cwd: scope.cwd, signal: request.signal, timeoutMs: request.timeoutMs ?? NO_TOTAL_TIME_LIMIT, idleTimeoutMs: request.idleTimeoutMs ?? 15 * 60_000, env: executionEnv,
        // Capability `toolIdleWindow` (opt-in per request): a tool call in flight may stay silent for
        // the tool window. Without it no liveness control is installed and the idle limit is as before.
        ...(request.toolIdleTimeoutMs ? { toolIdleTimeoutMs: request.toolIdleTimeoutMs, liveness: (control: CliLivenessControl) => { live = control } } : {}),
        // A resume after machine sleep is a fact of the run, not a failure: it is said in the role's log.
        onLimitEvent: event => { if (event.type === 'suspended_resume') request.onEvent?.({ kind: 'text', text: `\nThe machine was suspended for about ${Math.max(1, Math.round(event.gapMs / 60_000))} min; that time is not counted against this turn's limits.\n` }) },
        retain: (line: string) => retainedStreamLine(this.provider, line),
        onLine: line => {
          stream += retainedStreamLine(this.provider, line) + '\n'
          let event: Record<string, unknown>
          try { event = object(JSON.parse(line)) } catch { return }
          const sessionId = typeof event.thread_id === 'string' ? event.thread_id : event.session_id
          if (typeof sessionId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(sessionId) && sessionId !== observedSession) {
            observedSession = sessionId
            request.onEvent?.({ kind: 'session', sessionId })
          }
          if (this.provider === 'claude' && event.type === 'rate_limit_event') {
            const reported = claudeRateLimit(event.rate_limit_info)
            if (reported) { rateLimit = reported; request.onEvent?.({ kind: 'rate-limit', provider: this.provider, rateLimit: reported }) }
            return
          }
          let delta = ''
          if (this.provider === 'claude' && event.type === 'assistant') {
            const message = object(event.message)
            const id = typeof message.id === 'string' ? message.id : `anonymous-${turns}`
            if (!assistantIds.has(id)) { assistantIds.add(id); turns++ }
            delta = textBlocks(message.content)
          } else if (this.provider === 'codex' && event.type === 'item.completed') {
            const item = object(event.item)
            if (item.type === 'agent_message' || ['command_execution', 'mcp_tool_call', 'function_call', 'local_shell_call'].includes(String(item.type))) turns++
            if (item.type === 'agent_message' && typeof item.text === 'string') delta = item.text
          } else if (this.provider === 'gemini') {
            if (event.type === 'tool_use') turns++
            if (event.type === 'message' && event.role === 'assistant' && typeof event.content === 'string') delta = event.content
          } else if (this.provider === 'kimi' && event.role === 'assistant') { turns++; delta = typeof event.content === 'string' ? event.content : textBlocks(event.content) }
          if (request.maxTurns !== undefined && turns > request.maxTurns) throw new AgentExecutionError('CLI exceeded its configured turn/tool limit', 'max_turns', parseCliOutput(this.provider, stream).usage)
          for (const tool of cliToolEvents(this.provider, event)) { toolCalls++; if (tool.kind === 'tool-start') live?.toolStarted(); request.onEvent?.(tool) }
          if (delta) { replyChunks++; request.onEvent?.({ kind: 'text', text: delta }) }
        },
      })
      // The invocation failed before the provider did any work: wait and run it again (the launch retry).
      if (result.exitCode !== 0 && turns === 0 && !(rateLimit && isRejected(rateLimit))) {
        const attempt = parseCliOutput(this.provider, result.stdout)
        const record: LaunchRecord = { exitCode: result.exitCode, turns, toolCalls, replyChunks, outputTokens: attempt.usage.outputTokens, reportedFailure: attempt.failed || attempt.failureKind !== undefined, terminal: attempt.terminal }
        const diagnostic = providerDiagnostic(result.stdout, result.stderr, { ...process.env, ...this.options.env })
        const failure = `${this.provider} execution failed. ${diagnostic}`
        const outage = isProviderUnavailableError('provider_execution_error', failure)
        const sessionMissing = this.provider === 'claude' && !!request.resumeSessionId && CLAUDE_SESSION_MISSING.test(result.stdout + '\n' + result.stderr)
        // A sign-in, configuration or usage-limit failure repeats itself: never waited for.
        const deterministic = sessionMissing || isProviderLimitError('provider_execution_error', failure) || isDeterministicProviderFailure('provider_execution_error', failure)
        launchFailure = !deterministic && !outage && this.options.launchRetry === true && diedAtLaunch(record)
        // An outage keeps its earlier rule (no model turn), and never re-runs a turn whose tool call had started.
        if (!deterministic && (outage ? toolCalls === 0 : launchFailure) && retry < delays.length) {
          request.onEvent?.({ kind: 'text', text: outage
            ? `\n${this.provider} service unavailable (${diagnostic.slice(0, 200)}); retrying in ${Math.round(delays[retry]! / 1000)} s.\n`
            : `\n${this.provider} stopped before doing any work (exit ${result.exitCode}${diagnostic ? `: ${diagnostic.slice(0, 200)}` : ', no diagnostic'}); launch retry ${retry + 1} of ${delays.length} in ${Math.round(delays[retry]! / 1000)} s.\n` })
          await abortableDelay(delays[retry]!, request.signal)
          continue
        }
        outageRetries = !deterministic && outage && toolCalls === 0 ? retry : 0
      }
      break
      }
      const parsed = parseCliOutput(this.provider, result.stdout)
      request.onEvent?.({ kind: 'usage', usage: parsed.usage })
      if (parsed.failureKind) {
        const message = parsed.failureKind === 'max_turns'
          ? `${this.provider} reached ${request.maxTurns === undefined ? 'its own turn limit' : `the configured limit of ${request.maxTurns} turns`} for ${request.role}. ${request.maxTurns === undefined ? `Core sets no limit for role ${request.role}; check the provider's own configuration` : `Raise or remove maxTurns for role ${request.role}`} and start a new run; partial changes stay in the worktree for inspection.`
          : parsed.failureKind === 'cost_budget' ? `${this.provider} reached its configured cost budget.` : `${this.provider} exhausted structured output retries.`
        throw new AgentExecutionError(message, parsed.failureKind, parsed.usage)
      }
      if (result.exitCode !== 0 || parsed.failed) {
        // A resumed Claude session whose transcript is gone fails before any
        // inference; the role layer then starts a fresh full turn.
        if (this.provider === 'claude' && request.resumeSessionId && CLAUDE_SESSION_MISSING.test(result.stdout + '\n' + result.stderr)) {
          throw new AgentExecutionError('claude has no stored conversation for the resumed session', 'session_not_found', parsed.usage)
        }
        const diagnostic = providerDiagnostic(result.stdout, result.stderr, { ...process.env, ...this.options.env })
        // The provider refused the request on the account's usage limit: a typed, schedulable cause.
        if (rateLimit && isRejected(rateLimit)) {
          throw new AgentExecutionError(`${this.provider} usage limit reached (${describeRateLimit(rateLimit)}).${diagnostic ? ' ' + diagnostic : ''}`, 'provider_limit', parsed.usage)
        }
        const failed = `${this.provider} execution failed${result.exitCode !== 0 ? ` (exit ${result.exitCode})` : ''}.${diagnostic ? ' ' + diagnostic : ' The provider did not report a diagnostic.'}`
        const failure = failed + (outageRetries > 0 && isProviderUnavailableError('provider_execution_error', failed) ? outageRetriesSpentNote(outageRetries) : '')
        // The cause is typed where Core can tell it, so no reader has to guess from the sentence:
        // a transient outage (`provider_unavailable`, not a crash), a limit the provider only
        // words (the code stays `provider_execution_error`: `isProviderLimitError` reads it), a
        // signed-out CLI, a configuration problem, a launch that kept failing, else the plain error.
        const code = isProviderUnavailableError('provider_execution_error', failure) ? 'provider_unavailable'
          : isProviderLimitError('provider_execution_error', failure) ? 'provider_execution_error'
            : isProviderAuthError('provider_execution_error', failure) ? 'provider_auth'
              : isProviderConfigurationError('provider_execution_error', failure) ? 'provider_configuration'
                : launchFailure ? 'launch_failed' : 'provider_execution_error'
        throw new AgentExecutionError(failure, code, parsed.usage)
      }
      if (!parsed.terminal || !parsed.text.trim()) throw new AgentExecutionError(`${this.provider} exited without a successful final result`, 'incomplete_response', parsed.usage)
      if (request.maxTokens !== undefined) {
        if (parsed.usage.inputTokens === null || parsed.usage.outputTokens === null) throw new AgentExecutionError(`${this.provider} did not report usage needed for the token limit`, 'usage_unavailable', parsed.usage)
        if (parsed.usage.inputTokens + parsed.usage.outputTokens > request.maxTokens) throw new AgentExecutionError('Agent token budget exceeded', 'token_budget', parsed.usage)
      }
      // The final text was already streamed as it arrived; re-emitting it would
      // print every summary twice in host logs.
      if (this.provider === 'codex' && request.outputSchema && parsed.structured) {
        parsed.structured = restoreOptionalFields(parsed.structured, request.outputSchema) as Record<string, unknown>
        parsed.text = JSON.stringify(parsed.structured)
      }
      return { text: parsed.text, usage: parsed.usage, sessionId: parsed.sessionId, structured: parsed.structured, ...(parsed.structuredResults ? { structuredResults: parsed.structuredResults } : {}) }
    } catch (error) {
      if (error instanceof AgentExecutionError) {
        const partial = parseCliOutput(this.provider, stream)
        const usage = { ...partial.usage, ...Object.fromEntries(Object.entries(error.usage).filter(([, value]) => value !== null)) }
        // A limit keeps its typed cause (which limit, awake time, suspension) through the re-throw.
        const limit = limitStopOf(error)
        if (limit) throw new AgentLimitError(error.message, error.code, limit, usage, error.sessionId ?? observedSession ?? partial.sessionId)
        throw new AgentExecutionError(error.message, error.code, usage, error.sessionId ?? observedSession ?? partial.sessionId)
      }
      throw error
    } finally { if (temporary) rmSync(temporary, { recursive: true, force: true }) }
  }
}

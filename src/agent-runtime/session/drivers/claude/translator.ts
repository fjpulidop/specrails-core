import { cutText } from '../../../../shared/secret-redaction.js'
import { failureOf } from '../../domain/turn-failure.js'
import type { ContextUsage, SubagentPhase, TokenCounts, TurnFailure } from '../../domain/types.js'
import type { DriverEvent } from '../../ports.js'
import { claudeRateLimit } from '../../../provider-rate-limits.js'
import { StreamedText } from './streamed-text.js'

/**
 * Anti-corruption layer for Claude Code `--output-format stream-json`.
 * Deterministic and free of I/O: one wire frame in, normalized events out.
 * Behaviour pinned by the recorded transcripts (Claude Code 2.1.285, and 2.1.356 for `stream_event`):
 * - `command_lifecycle` = per-input receipts; the CLI serializes turns itself;
 * - a turn runs from `system/init` to `result`; turns without a started input
 *   are the CLI's own continuations (result `origin.kind = task-notification`);
 * - sub-agents and their shells are `task_*` frames; their messages carry
 *   `parent_tool_use_id`; the same task id restarts after reporting completion;
 * - `stream_event` frames carry the main agent's messages while they are
 *   written. Only its text and the start of its calls are taken from them:
 *   notes, calls, usage and sub-agents come from the whole messages;
 * - when the API gives no answer the CLI writes its own sentence as a message
 *   of the model `<synthetic>`, typed (`error`), and again as the `result`. It is
 *   the turn's error, never something that the agent said.
 */
type Frame = Record<string, unknown>

const TASK_PHASE: Readonly<Record<string, SubagentPhase>> = Object.freeze({
  completed: 'idle',
  failed: 'failed',
  stopped: 'stopped',
  killed: 'killed',
})

/** System subtypes that carry nothing the session model needs. */
const IGNORED_SYSTEM = new Set(['thinking_tokens', 'task_summary', 'post_turn_summary', 'status', 'hook_response', 'hook_started'])
// `control_response` acknowledges our interrupt (`still_queued` lists commands that survive it).
const IGNORED_TYPES = new Set(['keep_alive', 'control_response'])

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** Claude Code's model id suffix for the 1M-token context variant. */
const ONE_MILLION_SUFFIX = '[1m]'

/**
 * Context window of the main model from `result.modelUsage`: the key equal to
 * the `system/init` model first (it carries a `[1m]` variant), then the key of
 * the assistant message model, then the largest window reported.
 */
function contextWindow(modelUsage: Frame | undefined, initModel: string | null, messageModel: string | null): { windowTokens: number | null; model: string | null } {
  const entries = Object.entries(modelUsage ?? {}).map(([key, value]) => [key, num((value as Frame | undefined)?.contextWindow)] as const)
  const pick = (key: string | null) => (key ? entries.find(([name, window]) => name === key && window !== undefined) : undefined)
  const largest = entries.filter(([, window]) => window !== undefined).sort((a, b) => b[1]! - a[1]!)[0]
  const found = pick(initModel) ?? pick(messageModel) ?? largest
  if (found) return { windowTokens: found[1]!, model: found[0] }
  const model = initModel ?? messageModel
  return { windowTokens: model?.endsWith(ONE_MILLION_SUFFIX) ? 1_000_000 : null, model }
}

/** The CLI's own message about the request that failed, in the place of the agent's. */
function isOwnError(frame: Frame): boolean {
  return frame.is_api_error_message === true || (str(frame.error) !== undefined && (frame.message as Frame | undefined)?.model === '<synthetic>')
}

/**
 * What the CLI types of a turn that failed: the category of its own message (`error`; the
 * SDK's `authentication_failed`, `billing_error`, `rate_limit`, `server_error`…) and, since
 * 2.1.356, the API's answer in the `result`. Older ones leave it to the sentence.
 */
function typedFailure(result: Frame, category: string | undefined, sentence: string): TurnFailure | undefined {
  const status = num(result.api_error_status)
  const type = str(result.api_error_type)
  if (result.stop_reason === 'refusal') return { kind: 'refused' }
  // Signed in, and without the right to what it asks for.
  if (type === 'permission_error') return undefined
  if (category === 'authentication_failed' || status === 401) return { kind: 'signed_out' }
  if (category === 'billing_error' || category === 'rate_limit' || status === 429) return { kind: 'limit' }
  if (result.api_error === 'connection_failed') return { kind: 'provider_unavailable', network: true }
  if (category === 'server_error' || category === 'overloaded' || (status ?? 0) >= 500) return failureOf(sentence) ?? { kind: 'provider_unavailable', network: false }
  return undefined
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map((part) => (part && typeof part === 'object' && (part as Frame).type === 'text' ? String((part as Frame).text ?? '') : '')).join('')
  return ''
}

export class ClaudeTranslator {
  private sessionRef: string | null = null
  private turnOpen = false
  private interruptRequested = false
  private readonly written = new Set<string>()
  /** Inputs the CLI reported started; a later `cancelled` only echoes their interrupted turn. */
  private readonly started = new Set<string>()
  private startedInputs: string[] = []
  /** tool_use id → task id of the agent that issued it (null = main agent). */
  private readonly toolOwner = new Map<string, string | null>()
  private readonly toolName = new Map<string, string>()
  /** Agent/Task tool_use id → task id it became. */
  private readonly taskByToolUse = new Map<string, string>()
  private readonly taskPhase = new Map<string, SubagentPhase>()
  private readonly reportedUnknown = new Set<string>()
  /** Per turn: the `system/init` model and the newest main-agent request size. */
  private initModel: string | null = null
  private messageModel: string | null = null
  private contextTokens: number | null = null
  private compacted = false
  /**
   * Per sub-agent, the prompt side of each of its provider requests, by message
   * id: the CLI repeats a message once per content block, so a request counts once.
   */
  private readonly subagentRequests = new Map<string, Map<string, { input: number; cacheRead: number; cacheWrite: number }>>()
  private readonly subagentModel = new Map<string, string>()
  /** Context window per model, from every `result.modelUsage` seen. */
  private readonly modelWindows = new Map<string, number>()
  private readonly text = new StreamedText()
  /** Content blocks seen of each main-agent message of the turn. */
  private readonly blocks = new Map<string, number>()
  /** The category of the CLI's own error in this turn. */
  private errorCategory: string | undefined

  /** The driver wrote this input; its receipts and replays belong to us. */
  noteInput(inputId: string): void { this.written.add(inputId) }
  noteInterrupt(): void { if (this.turnOpen) this.interruptRequested = true }
  /** A turn is running and no stop was requested for it yet. */
  get interruptible(): boolean { return this.turnOpen && !this.interruptRequested }

  translate(frame: Frame): DriverEvent[] {
    const type = str(frame.type)
    switch (type) {
      case 'system': return this.system(frame)
      case 'command_lifecycle': return this.lifecycle(frame)
      case 'assistant': return this.assistant(frame)
      case 'stream_event': {
        const events = this.streamed(frame)
        return events.length > 0 ? events : [{ kind: 'activity' }]
      }
      case 'user': return this.user(frame)
      case 'result': return this.result(frame)
      case 'rate_limit_event': {
        // The account's usage limits, reported with each request (snapshot, not delta).
        const rateLimit = claudeRateLimit(frame.rate_limit_info)
        return rateLimit ? [{ kind: 'rate-limit', rateLimit }] : this.unknown('rate_limit_event:malformed')
      }
      default:
        if (type && IGNORED_TYPES.has(type)) return []
        return this.unknown(`type:${type ?? '<missing>'}`)
    }
  }

  private system(frame: Frame): DriverEvent[] {
    const subtype = str(frame.subtype) ?? ''
    switch (subtype) {
      case 'init': {
        const events: DriverEvent[] = []
        const ref = str(frame.session_id)
        if (ref && ref !== this.sessionRef) { this.sessionRef = ref; events.push({ kind: 'provider.ref', providerSessionRef: ref }) }
        if (!this.turnOpen) {
          this.contextTokens = null
          this.messageModel = null
          this.compacted = false
          this.text.reset()
          this.blocks.clear()
          this.errorCategory = undefined
        }
        this.initModel = str(frame.model) ?? this.initModel
        if (!this.turnOpen) {
          this.turnOpen = true
          const inputIds = this.startedInputs
          this.startedInputs = []
          events.push({ kind: 'turn.started', trigger: inputIds.length > 0 ? 'input' : 'continuation', inputIds })
        }
        return events
      }
      case 'compact_boundary':
        // The conversation was summarized: the last measured request no longer describes the window.
        this.contextTokens = null
        this.compacted = true
        return []
      case 'api_retry': {
        // The CLI retries a failed API request on its own: `attempt` of `max_retries`, after
        // `retry_delay_ms`. No HTTP status means no response at all (DNS, refused, timed out).
        const status = num(frame.error_status)
        const category = str(frame.error)
        const cause = status !== undefined && status !== null ? `HTTP ${status}${category && category !== 'unknown' ? ` ${category}` : ''}` : 'no HTTP response'
        const attempt = num(frame.attempt)
        const max = num(frame.max_retries)
        const delay = num(frame.retry_delay_ms)
        const retry = attempt !== undefined ? `; retry ${attempt}${max !== undefined ? ` of ${max}` : ''}${delay !== undefined ? ` in ${Math.max(1, Math.round(delay / 1000))} s` : ''}` : ''
        return [{ kind: 'diagnostic', level: 'warning', code: 'provider.retrying', message: `Provider API request failed (${cause})${retry}` }]
      }
      case 'task_started': return this.taskStarted(frame)
      case 'task_progress': {
        const taskId = str(frame.task_id)
        const usage = frame.usage as Frame | undefined
        if (!taskId || !this.taskPhase.has(taskId)) return []
        return [this.subagentUsage(taskId, usage)]
      }
      case 'task_updated': {
        const taskId = str(frame.task_id)
        const status = str((frame.patch as Frame | undefined)?.status)
        return taskId && status ? this.phase(taskId, status) : []
      }
      case 'task_notification': {
        const taskId = str(frame.task_id)
        const status = str(frame.status)
        if (!taskId || !this.taskPhase.has(taskId)) return []
        const usage = frame.usage as Frame | undefined
        const summary = str(frame.summary)
        return [
          ...(usage ? [this.subagentUsage(taskId, usage)] : []),
          ...(status === 'completed' && summary ? [{ kind: 'subagent.result' as const, subagentId: taskId, summary }] : []),
          ...(status ? this.phase(taskId, status) : []),
        ]
      }
      case 'background_tasks_changed': {
        const tasks = Array.isArray(frame.tasks) ? frame.tasks as Frame[] : null
        if (!tasks) return []
        return [{ kind: 'roster', liveSubagentIds: tasks.filter((task) => task?.ambient !== true).map((task) => str(task?.task_id)).filter((id): id is string => !!id) }]
      }
      default:
        return IGNORED_SYSTEM.has(subtype) ? [] : this.unknown(`system:${subtype}`)
    }
  }

  private taskStarted(frame: Frame): DriverEvent[] {
    const taskId = str(frame.task_id)
    if (!taskId) return []
    const toolUseId = str(frame.tool_use_id)
    if (toolUseId) this.taskByToolUse.set(toolUseId, taskId)
    const restarted = this.taskPhase.has(taskId)
    this.taskPhase.set(taskId, 'running')
    const isShell = frame.task_type === 'local_bash'
    const parentId = toolUseId ? this.toolOwner.get(toolUseId) ?? null : null
    const prompt = str(frame.prompt)
    return [{
      kind: 'subagent.started',
      subagentId: taskId,
      parentId,
      agentKind: frame.is_backgrounded === true ? 'background' : 'foreground',
      agentType: isShell ? 'shell' : str(frame.subagent_type) ?? 'agent',
      description: str(frame.description) ?? (isShell ? 'Background command' : 'Sub-agent'),
      ...(prompt && !restarted ? { prompt } : {}),
    }]
  }

  /**
   * A sub-agent's progress: the CLI's `total_tokens` (the size of its
   * conversation so far, which is also how full its own context window is) plus
   * what its streamed requests itemize (5.26). Streamed messages carry their
   * final prompt usage but a partial output count, so output stays unreported
   * per sub-agent; the turn's `allAgents` holds the exact total.
   */
  private subagentUsage(taskId: string, usage: Frame | undefined): DriverEvent {
    const totalTokens = num(usage?.total_tokens) ?? null
    const requests = this.subagentRequests.get(taskId)
    let consumed: TokenCounts | undefined
    if (requests && requests.size > 0) {
      let input = 0, cacheRead = 0, cacheWrite = 0
      for (const request of requests.values()) { input += request.input; cacheRead += request.cacheRead; cacheWrite += request.cacheWrite }
      consumed = { inputTokens: input, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, outputTokens: null }
    }
    const model = this.subagentModel.get(taskId) ?? null
    const windowTokens = model ? this.windowOf(model) : null
    const context: ContextUsage | undefined = totalTokens !== null && totalTokens > 0 ? { usedTokens: totalTokens, windowTokens, model } : undefined
    return {
      kind: 'subagent.usage',
      subagentId: taskId,
      usage: { totalTokens },
      ...(num(usage?.tool_uses) !== undefined ? { toolUses: num(usage?.tool_uses)! } : {}),
      ...(num(usage?.duration_ms) !== undefined ? { durationMs: num(usage?.duration_ms)! } : {}),
      ...(consumed ? { consumed } : {}),
      ...(context ? { context } : {}),
    }
  }

  /** A model's context window: as `modelUsage` reported it, else the `[1m]` variant's 1M, else unknown. */
  private windowOf(model: string): number | null {
    const known = this.modelWindows.get(model)
    if (known !== undefined) return known
    if (model.endsWith(ONE_MILLION_SUFFIX)) return 1_000_000
    // The `[1m]` main model is reported under its plain id in assistant messages.
    if (this.initModel?.endsWith(ONE_MILLION_SUFFIX) && this.initModel.slice(0, -ONE_MILLION_SUFFIX.length) === model) return 1_000_000
    return null
  }

  /** The prompt side of one streamed sub-agent request (repeated messages count once). */
  private noteSubagentRequest(taskId: string, message: Frame | undefined): void {
    const usage = message?.usage as Frame | undefined
    const id = str(message?.id)
    if (!usage || !id) return
    const input = num(usage.input_tokens) ?? 0
    const cacheRead = num(usage.cache_read_input_tokens) ?? 0
    const cacheWrite = num(usage.cache_creation_input_tokens) ?? 0
    if (input + cacheRead + cacheWrite <= 0) return
    const model = str(message?.model)
    if (model) this.subagentModel.set(taskId, model)
    let requests = this.subagentRequests.get(taskId)
    if (!requests) { requests = new Map(); this.subagentRequests.set(taskId, requests) }
    const seen = requests.get(id)
    requests.set(id, seen
      ? { input: Math.max(seen.input, input), cacheRead: Math.max(seen.cacheRead, cacheRead), cacheWrite: Math.max(seen.cacheWrite, cacheWrite) }
      : { input, cacheRead, cacheWrite })
  }

  private phase(taskId: string, status: string): DriverEvent[] {
    const phase = TASK_PHASE[status]
    if (!phase || !this.taskPhase.has(taskId) || this.taskPhase.get(taskId) === phase) return []
    this.taskPhase.set(taskId, phase)
    return [{ kind: 'subagent.phase', subagentId: taskId, phase }]
  }

  private lifecycle(frame: Frame): DriverEvent[] {
    const inputId = str(frame.command_uuid)
    const state = str(frame.state)
    if (!inputId || !this.written.has(inputId)) return []
    if (state === 'started') {
      this.started.add(inputId)
      if (!this.turnOpen) this.startedInputs.push(inputId)
    }
    if (state === 'completed') this.started.delete(inputId)
    // After an interrupt the CLI reports the cut turn's input `cancelled`; the turn result already settled it.
    if (state === 'cancelled' && this.started.has(inputId)) return []
    if (state === 'queued' || state === 'started' || state === 'completed') return [{ kind: 'input.receipt', inputId, state }]
    if (state === 'failed' || state === 'rejected' || state === 'cancelled') return [{ kind: 'input.receipt', inputId, state: 'rejected', reason: state }]
    return []
  }

  private ownerOf(frame: Frame): string | null | undefined {
    const parent = str(frame.parent_tool_use_id)
    if (!parent) return null
    return this.taskByToolUse.get(parent)
  }

  /** A piece of the message the main agent is writing. */
  private streamed(frame: Frame): DriverEvent[] {
    if (!this.turnOpen || str(frame.parent_tool_use_id)) return []
    const event = (frame.event ?? {}) as Frame
    if (event.type === 'message_start') {
      this.text.begin(str((event.message as Frame | undefined)?.id) ?? str(frame.uuid) ?? 'message')
      return []
    }
    const block = event.content_block as Frame | undefined
    if (event.type === 'content_block_start' && block?.type === 'tool_use') {
      const toolUseId = str(block.id)
      if (!toolUseId || this.toolName.has(toolUseId)) return []
      const name = str(block.name) ?? 'tool'
      this.toolName.set(toolUseId, name)
      return [...this.text.settle(), { kind: 'turn.tool-input', toolUseId, name }]
    }
    const piece = event.type === 'content_block_start' ? block : event.type === 'content_block_delta' ? event.delta as Frame | undefined : undefined
    const text = piece?.type === 'text' || piece?.type === 'text_delta' ? str(piece.text) : undefined
    return text ? this.text.grow(text) : []
  }

  private assistant(frame: Frame): DriverEvent[] {
    const owner = this.ownerOf(frame)
    if (owner === undefined) return this.unknown('assistant:unattributed-parent')
    const message = frame.message as Frame | undefined
    if (owner === null && isOwnError(frame)) {
      this.errorCategory = str(frame.error)
      // The `result` says it. A text that was cut before it stays as it is.
      return this.text.settle(str(message?.id) ?? 'error')
    }
    if (owner === null && frame.isSidechain !== true) this.noteContext(message)
    else if (owner !== null) this.noteSubagentRequest(owner, message)
    const messageId = str(message?.id) ?? str(frame.uuid) ?? 'message'
    const content = (message?.content ?? []) as Frame[]
    // The CLI also gives what there was of a text when the person stopped it, or when it stopped asking for the rest.
    const ended = frame.aborted === true ? 'cut' : true
    const events: DriverEvent[] = []
    for (const block of Array.isArray(content) ? content : []) {
      const position = this.blocks.get(messageId) ?? 0
      if (owner === null) this.blocks.set(messageId, position + 1)
      if (block.type === 'text' && typeof block.text === 'string' && block.text) {
        if (owner === null) events.push(...this.text.whole(messageId, block.text, ended))
        else events.push({ kind: 'subagent.output', subagentId: owner, channel: 'text', delta: block.text, ended })
      } else if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking && owner === null) {
        // Its place in the message tells a note from the one before it, even with nothing between them.
        events.push(...this.text.settle(messageId), { kind: 'turn.output', channel: 'thinking', delta: block.thinking, messageId: `${messageId}:${position}`, ended })
      } else if (block.type === 'tool_use') {
        const id = str(block.id)
        const name = str(block.name) ?? 'tool'
        if (!id) continue
        this.toolOwner.set(id, owner)
        this.toolName.set(id, name)
        const tool = { toolUseId: id, name, phase: 'started' as const, input: block.input }
        if (owner === null) events.push(...this.text.settle(messageId), { kind: 'turn.tool', ...tool })
        else events.push({ kind: 'subagent.output', subagentId: owner, channel: 'tool', tool })
      }
    }
    return events
  }

  /**
   * The newest main-agent request with usage defines how full the window is:
   * its prompt (fresh + cache write + cache read), never output and never a sum
   * across requests. All-zero usage (partial stream frames) is skipped.
   */
  private noteContext(message: Frame | undefined): void {
    const usage = message?.usage as Frame | undefined
    if (!usage) return
    const used = (num(usage.input_tokens) ?? 0) + (num(usage.cache_creation_input_tokens) ?? 0) + (num(usage.cache_read_input_tokens) ?? 0)
    if (used <= 0) return
    this.contextTokens = used
    this.compacted = false
    this.messageModel = str(message?.model) ?? this.messageModel
  }

  private context(modelUsage: Frame | undefined): ContextUsage | undefined {
    const { windowTokens, model } = contextWindow(modelUsage, this.initModel, this.messageModel)
    if (this.contextTokens === null && windowTokens === null && !this.compacted) return undefined
    return { usedTokens: this.contextTokens, windowTokens, model, ...(this.compacted ? { compacted: true } : {}) }
  }

  private user(frame: Frame): DriverEvent[] {
    const uuid = str(frame.uuid)
    if (uuid && this.written.has(uuid)) return [] // replay of our own input
    const owner = this.ownerOf(frame)
    const content = (frame.message as Frame | undefined)?.content
    if (!Array.isArray(content)) return []
    const events: DriverEvent[] = []
    for (const block of content as Frame[]) {
      if (block.type !== 'tool_result') continue
      const id = str(block.tool_use_id)
      if (!id) continue
      const issuer = this.toolOwner.has(id) ? this.toolOwner.get(id)! : owner ?? null
      const tool = { toolUseId: id, name: this.toolName.get(id) ?? 'tool', phase: 'completed' as const, output: cutText(textOf(block.content), 16_384), ...(block.is_error === true ? { isError: true } : {}) }
      events.push(issuer === null ? { kind: 'turn.tool', ...tool } : { kind: 'subagent.output', subagentId: issuer, channel: 'tool', tool })
    }
    return events
  }

  private result(frame: Frame): DriverEvent[] {
    const origin = (frame.origin as Frame | undefined)?.kind
    const text = str(frame.result) ?? ''
    if (!this.turnOpen) {
      // An orphan notification on resume (num_turns 0, empty) carries nothing.
      if (origin === 'task-notification') return []
      return this.unknown('result:without-turn')
    }
    this.turnOpen = false
    const interrupted = this.interruptRequested
    this.interruptRequested = false
    const failed = frame.is_error === true || (str(frame.subtype) !== undefined && frame.subtype !== 'success')
    const error = failed && !interrupted ? text || str(frame.subtype) || 'Provider reported an error' : undefined
    const failure = error === undefined ? undefined : typedFailure(frame, this.errorCategory, error)
    const usage = frame.usage as Frame | undefined
    const modelUsage = frame.modelUsage as Frame | undefined
    const context = this.context(modelUsage)
    const allAgents = this.allAgents(modelUsage)
    // The turn's model is the main agent's (the init model), not whichever key `modelUsage` lists
    // first: the CLI also bills auxiliary calls (a small model for titles, hooks or summaries).
    const mainModel = modelUsage ? contextWindow(modelUsage, this.initModel, this.messageModel).model ?? Object.keys(modelUsage)[0] ?? null : null
    return [{
      kind: 'turn.completed',
      status: interrupted ? 'stopped' : failed ? 'failed' : 'completed',
      // What fails has no answer: the CLI repeats its error there.
      text: error === undefined ? text : '',
      ...(error === undefined ? {} : { error }),
      ...(failure ? { failure } : {}),
      usage: {
        costUsd: num(frame.total_cost_usd) ?? null,
        inputTokens: num(usage?.input_tokens) ?? null,
        outputTokens: num(usage?.output_tokens) ?? null,
        cacheReadTokens: num(usage?.cache_read_input_tokens) ?? null,
        cacheWriteTokens: num(usage?.cache_creation_input_tokens) ?? null,
        model: mainModel,
        ...(allAgents ? { allAgents } : {}),
      },
      ...(context ? { context } : {}),
    }]
  }

  /**
   * `modelUsage` is the session's cumulative usage per model — the main agent,
   * its sub-agents and the CLI's auxiliary calls, across `--resume` — so its sum
   * is the session-cumulative total of every agent (Core turns it into a delta).
   * Also remembers each model's context window for the sub-agents.
   */
  private allAgents(modelUsage: Frame | undefined): TokenCounts | null {
    const entries = Object.entries(modelUsage ?? {}).filter(([, value]) => value && typeof value === 'object') as Array<[string, Frame]>
    if (entries.length === 0) return null
    const totals = { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }
    const seen = { inputTokens: false, cacheReadTokens: false, cacheWriteTokens: false, outputTokens: false }
    const add = (key: keyof typeof totals, value: unknown) => {
      const n = num(value)
      if (n === undefined || n < 0) return
      totals[key] += n
      seen[key] = true
    }
    for (const [model, value] of entries) {
      const window = num(value.contextWindow)
      if (window !== undefined && window > 0) this.modelWindows.set(model, window)
      add('inputTokens', value.inputTokens)
      add('cacheReadTokens', value.cacheReadInputTokens)
      add('cacheWriteTokens', value.cacheCreationInputTokens)
      add('outputTokens', value.outputTokens)
    }
    if (!Object.values(seen).some(Boolean)) return null
    return {
      inputTokens: seen.inputTokens ? totals.inputTokens : null,
      cacheReadTokens: seen.cacheReadTokens ? totals.cacheReadTokens : null,
      cacheWriteTokens: seen.cacheWriteTokens ? totals.cacheWriteTokens : null,
      outputTokens: seen.outputTokens ? totals.outputTokens : null,
    }
  }

  private unknown(code: string): DriverEvent[] {
    if (this.reportedUnknown.has(code)) return []
    this.reportedUnknown.add(code)
    return [{ kind: 'diagnostic', level: 'info', code: 'provider.unknown', message: `Unrecognised Claude frame (${code})` }]
  }
}

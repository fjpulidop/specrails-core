import { cutText } from '../../../../shared/secret-redaction.js'
import { failureOf } from '../../domain/turn-failure.js'
import type { ContextUsage, SubagentPhase, TokenCounts, TurnFailure } from '../../domain/types.js'
import type { ToolActivity } from '../../domain/events.js'
import type { DriverEvent } from '../../ports.js'
import type { ReportedUsage } from '../../domain/usage.js'
import { codexRateLimit } from '../../../provider-rate-limits.js'

/**
 * Anti-corruption layer for `codex app-server` notifications (codex-cli 0.153.4
 * and 0.160.1). Deterministic and free of I/O. Pinned by the recorded transcripts:
 * - the session is one root thread; sub-agents are child threads. 0.153 announces
 *   them with a `collabAgentToolCall` (`spawnAgent`, `receiverThreadIds`); 0.160
 *   with a `subAgentActivity` item (`kind: started`, `agentThreadId`, `agentPath`)
 *   and no prompt, so the description comes from the agent's path name;
 * - every thread streams its own turn/item/tokenUsage notifications, interleaved;
 * - children keep running after the parent's turn completes; the parent never
 *   continues on its own (it collects them with `wait`).
 */
type Json = Record<string, unknown>

const TOOL_ITEMS = new Set(['commandExecution', 'mcpToolCall', 'fileChange', 'dynamicToolCall', 'collabAgentToolCall', 'webSearch'])

const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)
const obj = (value: unknown): Json => (value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {})
const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null)

function preview(value: unknown, limit = 16_384): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '')
  return text.length > limit ? `${cutText(text, limit)}…` : text
}

function toolName(item: Json): string {
  const type = str(item.type) ?? 'tool'
  if (type === 'mcpToolCall') return `${str(item.server) ?? 'mcp'}.${str(item.tool) ?? 'tool'}`
  if (type === 'collabAgentToolCall') return `agent.${str(item.tool) ?? 'call'}`
  return type
}

function imageMimeType(path: string): string {
  const ext = path.toLowerCase().split('.').pop()
  return ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'webp' ? 'image/webp' : ext === 'gif' ? 'image/gif' : 'image/png'
}

function toolFailed(item: Json): boolean {
  return ['failed', 'declined'].includes(str(item.status) ?? '') || item.success === false || (typeof item.exitCode === 'number' && item.exitCode !== 0) || !!item.error
}

/** `/root/run_tests` → `run tests` (0.160 sub-agents are named, not described). */
function describeAgentPath(agentPath: string | undefined): string {
  const name = agentPath?.split('/').filter(Boolean).pop() ?? ''
  return name.replace(/[_-]+/g, ' ').trim().slice(0, 200)
}

function tokens(usage: Json): ReportedUsage {
  return {
    inputTokens: num(usage.inputTokens),
    outputTokens: num(usage.outputTokens),
    cacheReadTokens: num(usage.cachedInputTokens),
    cacheWriteTokens: num(usage.cacheWriteInputTokens),
    totalTokens: num(usage.totalTokens),
  }
}

/**
 * Codex counts cached input inside `inputTokens`; the common meaning (5.26) is
 * fresh input only, so the cached part is taken out.
 */
function tokenCounts(usage: Json): TokenCounts | null {
  const input = num(usage.inputTokens)
  const cached = num(usage.cachedInputTokens)
  const output = num(usage.outputTokens)
  if (input === null && cached === null && output === null) return null
  return {
    inputTokens: input === null ? null : Math.max(0, input - (cached ?? 0)),
    cacheReadTokens: cached,
    cacheWriteTokens: num(usage.cacheWriteInputTokens),
    outputTokens: output,
  }
}

/** Its own moderation says it only in the sentence when the API does not name the policy. */
const FLAGGED = /\bflagged (?:as|for) (?:possibl|potential)/i

/**
 * What Codex types of a turn that failed (`codexErrorInfo`, codex-cli 0.177.4): a name, or an
 * object with one key and the HTTP status of the answer. What it has no name for is `other`.
 */
function typedFailure(error: Json, sentence: string): TurnFailure | undefined {
  const info = error.codexErrorInfo
  const [name, detail] = typeof info === 'string' ? [info, null] : Object.entries(obj(info))[0] ?? []
  const status = num(obj(detail).httpStatusCode)
  if (name === 'unauthorized' || status === 401) return { kind: 'signed_out' }
  if (name === 'usageLimitExceeded' || name === 'rateLimitExceeded' || status === 429) return { kind: 'limit' }
  if (name === 'cyberPolicy' || FLAGGED.test(sentence)) return { kind: 'refused' }
  if (name === 'serverOverloaded' || name === 'internalServerError' || (status !== null && status >= 500)) return failureOf(sentence) ?? { kind: 'provider_unavailable', network: false }
  return undefined
}

export class CodexTranslator {
  private rootThread: string | null = null
  private isRootReported = false
  private rootTurn: string | null = null
  /** Inputs whose `turn/start` was acknowledged, waiting for the turn notification. */
  private pendingInputs: string[] = []
  private rootText = ''
  private rootFinal: string | null = null
  private readonly streamed = new Map<string, string>()
  private readonly startedTools = new Set<string>()
  private readonly completedItems = new Set<string>()
  /** child thread → owner (null = root agent, else the owning child thread). */
  private readonly children = new Map<string, string | null>()
  private readonly childTurn = new Map<string, string | null>()
  private readonly childPhase = new Map<string, SubagentPhase>()
  private readonly childLastText = new Map<string, string>()
  private rootUsage: Json | null = null
  /** Root thread's last request size and window, from this turn's `tokenUsage` (`last`, not cumulative `total`). */
  private rootContext: { usedTokens: number | null; windowTokens: number | null } | null = null
  private model: string | null = null
  private interruptRequested = false
  /** `turn/plan/updated` notifications seen, for their synthetic tool ids. */
  private planUpdates = 0

  setRoot(threadId: string, model: string | null): void { this.rootThread = threadId; this.model = model }
  get activeTurnId(): string | null { return this.rootTurn }
  noteTurnRequested(inputId: string): void { this.pendingInputs.push(inputId) }
  noteInterrupt(): void { if (this.rootTurn) this.interruptRequested = true }
  /** Child threads with a turn in progress. */
  liveChildren(): Array<{ threadId: string; turnId: string }> {
    return [...this.childTurn.entries()].filter((entry): entry is [string, string] => entry[1] !== null).map(([threadId, turnId]) => ({ threadId, turnId }))
  }

  /** A registered child thread (live or not). */
  isChild(threadId: string): boolean { return this.children.has(threadId) }
  /** The turn a child is running, if any. */
  childTurnOf(threadId: string): string | null { return this.childTurn.get(threadId) ?? null }

  notification(method: string, params: Json): DriverEvent[] {
    const threadId = str(params.threadId)
    if (method === 'error') {
      const message = str(obj(params.error).message) ?? 'Codex reported an error'
      return [{ kind: 'diagnostic', level: 'warning', code: params.willRetry === true ? 'provider.retrying' : 'provider.error', message: cutText(message, 2_000) }]
    }
    // Account-wide, not per thread: the plan's usage windows.
    if (method === 'account/rateLimits/updated') {
      const rateLimit = codexRateLimit(params.rateLimits)
      return rateLimit ? [{ kind: 'rate-limit', rateLimit }] : []
    }
    if (!threadId) return []
    if (threadId === this.rootThread) return this.root(method, params)
    if (this.children.has(threadId)) return this.child(threadId, method, params)
    return []
  }

  // ── root thread ───────────────────────────────────────────────────────────

  private root(method: string, params: Json): DriverEvent[] {
    switch (method) {
      case 'turn/started': {
        const turnId = str(obj(params.turn).id)
        if (!turnId || this.rootTurn === turnId) return []
        this.rootTurn = turnId
        this.rootText = ''
        this.rootFinal = null
        this.rootContext = null
        const inputIds = this.pendingInputs
        this.pendingInputs = []
        const started: DriverEvent = { kind: 'turn.started', trigger: inputIds.length > 0 ? 'input' : 'continuation', inputIds }
        if (this.isRootReported) return [started]
        // Codex writes a thread down with its first turn: one without turns cannot be resumed.
        this.isRootReported = true
        return [{ kind: 'provider.ref', providerSessionRef: this.rootThread! }, started]
      }
      case 'item/agentMessage/delta': {
        const delta = str(params.delta)
        const itemId = str(params.itemId)
        if (!delta || !itemId || this.completedItems.has(itemId)) return []
        this.streamed.set(itemId, (this.streamed.get(itemId) ?? '') + delta)
        return [{ kind: 'turn.output', channel: 'text', delta, messageId: itemId }]
      }
      case 'item/started':
      case 'item/completed':
        return this.item(null, obj(params.item), method === 'item/completed')
      case 'turn/plan/updated': {
        // The agent's own plan (`update_plan`), as the tool call it is: hosts
        // mirror it live, step by step, like Claude's todo tools.
        const plan = Array.isArray(params.plan) ? params.plan : null
        if (!plan) return []
        const toolUseId = `plan:${str(params.turnId) ?? this.rootTurn ?? 'turn'}:${++this.planUpdates}`
        const input = { plan, ...(str(params.explanation) ? { explanation: str(params.explanation) } : {}) }
        return [
          { kind: 'turn.tool', toolUseId, name: 'update_plan', phase: 'started', input },
          { kind: 'turn.tool', toolUseId, name: 'update_plan', phase: 'completed', output: 'Plan updated' },
        ]
      }
      case 'thread/tokenUsage/updated': {
        const tokenUsage = obj(params.tokenUsage)
        this.rootUsage = obj(tokenUsage.total)
        const usedTokens = num(obj(tokenUsage.last).totalTokens)
        const windowTokens = num(tokenUsage.modelContextWindow)
        if (usedTokens !== null || windowTokens !== null) this.rootContext = { usedTokens, windowTokens }
        return []
      }
      case 'turn/completed': {
        const turn = obj(params.turn)
        if (!this.rootTurn || str(turn.id) !== this.rootTurn) return []
        const events: DriverEvent[] = []
        for (const item of Array.isArray(turn.items) ? turn.items as Json[] : []) events.push(...this.item(null, item, true))
        const status = str(turn.status)
        const interrupted = this.interruptRequested || status === 'interrupted'
        this.interruptRequested = false
        this.rootTurn = null
        const context: ContextUsage | undefined = this.rootContext ? { ...this.rootContext, model: this.model } : undefined
        this.rootContext = null
        const error = status === 'failed' && !interrupted ? str(obj(turn.error).message) ?? 'Codex turn failed' : undefined
        const failure = error === undefined ? undefined : typedFailure(obj(turn.error), error)
        events.push({
          kind: 'turn.completed',
          status: interrupted ? 'stopped' : status === 'failed' ? 'failed' : 'completed',
          text: this.rootFinal ?? this.rootText,
          ...(error === undefined ? {} : { error }),
          ...(failure ? { failure } : {}),
          usage: { ...(this.rootUsage ? tokens(this.rootUsage) : {}), model: this.model },
          ...(context ? { context } : {}),
        })
        return events
      }
      default:
        return []
    }
  }

  // ── child threads (sub-agents) ────────────────────────────────────────────

  private child(threadId: string, method: string, params: Json): DriverEvent[] {
    switch (method) {
      case 'turn/started': {
        const turnId = str(obj(params.turn).id) ?? null
        this.childTurn.set(threadId, turnId)
        const events: DriverEvent[] = []
        if (this.childPhase.get(threadId) !== 'running') {
          // Re-entry (the parent sent it more work): restart under the same id.
          if (this.childPhase.has(threadId)) events.push({ kind: 'subagent.started', subagentId: threadId, parentId: this.children.get(threadId) ?? null, agentKind: 'background', agentType: 'codex-agent', description: 'Sub-agent' })
          this.childPhase.set(threadId, 'running')
        }
        events.push(this.roster())
        return events
      }
      case 'item/agentMessage/delta': {
        const delta = str(params.delta)
        const itemId = str(params.itemId)
        if (!delta || !itemId || this.completedItems.has(itemId)) return []
        this.streamed.set(itemId, (this.streamed.get(itemId) ?? '') + delta)
        return [{ kind: 'subagent.output', subagentId: threadId, channel: 'text', delta }]
      }
      case 'item/started':
      case 'item/completed':
        return this.item(threadId, obj(params.item), method === 'item/completed')
      case 'thread/tokenUsage/updated': {
        // A child thread's totals are cumulative and its own: they are its consumption as is.
        const tokenUsage = obj(params.tokenUsage)
        const consumed = tokenCounts(obj(tokenUsage.total))
        const usedTokens = num(obj(tokenUsage.last).totalTokens)
        const windowTokens = num(tokenUsage.modelContextWindow)
        const context: ContextUsage | null = usedTokens !== null || windowTokens !== null ? { usedTokens, windowTokens, model: null } : null
        return [{ kind: 'subagent.usage', subagentId: threadId, usage: tokens(obj(tokenUsage.total)), ...(consumed ? { consumed } : {}), ...(context ? { context } : {}) }]
      }
      case 'turn/completed': {
        const turn = obj(params.turn)
        this.childTurn.set(threadId, null)
        const status = str(turn.status)
        const phase: SubagentPhase = status === 'failed' ? 'failed' : status === 'interrupted' ? 'stopped' : 'idle'
        const events: DriverEvent[] = []
        for (const item of Array.isArray(turn.items) ? turn.items as Json[] : []) events.push(...this.item(threadId, item, true))
        const summary = this.childLastText.get(threadId)
        if (phase === 'idle' && summary) events.push({ kind: 'subagent.result', subagentId: threadId, summary })
        if (this.childPhase.get(threadId) !== phase) {
          this.childPhase.set(threadId, phase)
          events.push({ kind: 'subagent.phase', subagentId: threadId, phase })
        }
        events.push(this.roster())
        return events
      }
      default:
        return []
    }
  }

  // ── items ─────────────────────────────────────────────────────────────────

  private item(owner: string | null, item: Json, completed: boolean): DriverEvent[] {
    const id = str(item.id)
    const type = str(item.type)
    if (!id || !type || this.completedItems.has(id)) return []
    const events: DriverEvent[] = []
    if (type === 'agentMessage') {
      if (!completed) return []
      const text = str(item.text) ?? ''
      const already = this.streamed.get(id) ?? ''
      const rest = text.startsWith(already) ? text.slice(already.length) : ''
      if (text || already) events.push(owner === null ? { kind: 'turn.output', channel: 'text', delta: rest, messageId: id, ended: true } : { kind: 'subagent.output', subagentId: owner, channel: 'text', delta: rest, ended: true })
      if (owner === null) {
        this.rootText = this.rootText ? `${this.rootText}\n\n${text}` : text
        if (item.phase === 'final_answer') this.rootFinal = text
      }
      else if (text) this.childLastText.set(owner, text)
    } else if (type === 'subAgentActivity') {
      // Child turns carry progress, results and phase; only the start registers.
      if (str(item.kind) === 'started') events.push(...this.registerChild(owner, str(item.agentThreadId), describeAgentPath(str(item.agentPath))))
    } else if (type === 'imageGeneration') {
      events.push(...this.imageGeneration(owner, id, item, completed))
    } else if (TOOL_ITEMS.has(type)) {
      const name = toolName(item)
      if (!this.startedTools.has(id)) {
        this.startedTools.add(id)
        const tool = { toolUseId: id, name, phase: 'started' as const, input: item.command ?? item.arguments ?? item.changes ?? item.prompt ?? item.query ?? null }
        events.push(owner === null ? { kind: 'turn.tool', ...tool } : { kind: 'subagent.output', subagentId: owner, channel: 'tool', tool })
      }
      if (completed) {
        if (type === 'collabAgentToolCall') events.push(...this.collab(owner, item))
        const tool = { toolUseId: id, name, phase: 'completed' as const, output: preview(item.aggregatedOutput ?? item.result ?? item.error ?? item.agentsStates ?? { status: item.status }), ...(toolFailed(item) ? { isError: true } : {}) }
        events.push(owner === null ? { kind: 'turn.tool', ...tool } : { kind: 'subagent.output', subagentId: owner, channel: 'tool', tool })
      }
    }
    if (completed) this.completedItems.add(id)
    return events
  }

  /**
   * `imageGeneration` items (codex-cli 0.160): the image is written to `savedPath`
   * and also inlined as base64 in `result`. The base64 never enters the journal:
   * the activity shows a tool call, and the root thread's image is reported by
   * path so the host can attach it to the reply. A child thread's image stays a
   * tool result of that sub-agent.
   */
  private imageGeneration(owner: string | null, id: string, item: Json, completed: boolean): DriverEvent[] {
    const events: DriverEvent[] = []
    const prompt = str(item.revisedPrompt)
    const emit = (tool: ToolActivity) => events.push(owner === null ? { kind: 'turn.tool', ...tool } : { kind: 'subagent.output', subagentId: owner, channel: 'tool', tool })
    if (!this.startedTools.has(id)) {
      this.startedTools.add(id)
      emit({ toolUseId: id, name: 'imageGeneration', phase: 'started', input: prompt ?? null })
    }
    if (!completed) return events
    const savedPath = str(item.savedPath)
    const failed = toolFailed(item) || !!item.failure || !savedPath
    emit({ toolUseId: id, name: 'imageGeneration', phase: 'completed', output: preview(failed ? (item.failure ?? item.error ?? { status: item.status }) : savedPath), ...(failed ? { isError: true } : {}) })
    if (!failed && owner === null) events.push({ kind: 'turn.image', imageId: id, path: savedPath!, mimeType: imageMimeType(savedPath!), ...(prompt ? { prompt } : {}) })
    return events
  }

  private collab(owner: string | null, item: Json): DriverEvent[] {
    const events: DriverEvent[] = []
    if (str(item.tool) === 'spawnAgent') {
      const prompt = str(item.prompt) ?? ''
      for (const childId of Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds as unknown[] : []) {
        if (typeof childId === 'string') events.push(...this.registerChild(owner, childId, (prompt.split('\n')[0] ?? '').slice(0, 200), prompt))
      }
    }
    // `wait` reports the final message of finished children.
    for (const [childId, state] of Object.entries(obj(item.agentsStates))) {
      const message = str(obj(state).message)
      if (this.children.has(childId) && obj(state).status === 'completed' && message && message !== this.childLastText.get(childId)) {
        this.childLastText.set(childId, message)
        events.push({ kind: 'subagent.result', subagentId: childId, summary: message })
      }
    }
    return events
  }

  private registerChild(owner: string | null, childId: string | undefined, description: string, prompt = ''): DriverEvent[] {
    if (!childId || this.children.has(childId)) return []
    this.children.set(childId, owner)
    this.childPhase.set(childId, 'running')
    this.childTurn.set(childId, this.childTurn.get(childId) ?? null)
    return [{
      kind: 'subagent.started',
      subagentId: childId,
      parentId: owner,
      agentKind: 'background',
      agentType: 'codex-agent',
      description: description || 'Sub-agent',
      ...(prompt ? { prompt } : {}),
    }]
  }

  private roster(): DriverEvent {
    return { kind: 'roster', liveSubagentIds: this.liveChildren().map((child) => child.threadId) }
  }
}

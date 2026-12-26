/**
 * Provider-neutral session vocabulary. Every type here is plain data so it can
 * cross the protocol boundary, be journaled and be folded by pure reducers.
 * Provider wire formats never appear in this module (see drivers/).
 */

export type SessionPhase = 'idle' | 'turn' | 'background'
export type SessionStatus = 'open' | 'closed'
export type TurnOrigin = 'user' | 'subagent' | 'system'
export type TurnStatus = 'running' | 'completed' | 'failed' | 'stopped' | 'interrupted'
/**
 * `queue`: run as a later turn. `steer`: deliver into the running turn.
 * `interrupt`: cut the running turn and run this input next (like `queue` when idle).
 */
export type InputDelivery = 'queue' | 'steer' | 'interrupt'
/**
 * `session.update { providerSession: 'fresh' }`: the next turn starts a new
 * provider session, without resume and without the provider's history. It is
 * a request, not configuration: hosts send it only when they want the reset.
 */
export type ProviderSessionRequest = 'fresh'
export const FRESH_PROVIDER_SESSION: ProviderSessionRequest = 'fresh'
export type InputState = 'accepted' | 'queued' | 'started' | 'completed' | 'rejected' | 'interrupted'
export type SubagentKind = 'foreground' | 'background'
export type SubagentPhase = 'running' | 'idle' | 'failed' | 'stopped' | 'killed' | 'interrupted'
export type OutputChannel = 'text' | 'thinking'

/** Usage for one turn or one sub-agent. `null` means "not reported", never zero. */
export interface Usage {
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  /** Provider total when it reports no breakdown (e.g. Claude sub-agent progress). */
  totalTokens: number | null
  /** Per-turn delta in USD. Sub-agent usage is a breakdown and is never added on top. */
  costUsd: number | null
  /** True when the cost was derived from a rate card instead of billed by the provider. */
  costEstimated: boolean
  model: string | null
  /**
   * Every request the provider process made during the turn — the main agent,
   * its native sub-agents and the CLI's auxiliary calls — when the provider
   * reports that total (contract 5.26; Claude: the delta of `result.modelUsage`).
   * Absent when not reported, never estimated.
   */
  allAgents?: TokenCounts
}

/**
 * Tokens by kind, in one meaning for every provider (contract 5.26):
 * `inputTokens` is fresh input only (it never includes cache reads or cache
 * writes); output includes reasoning. `null` means "not reported", never zero.
 */
export interface TokenCounts {
  inputTokens: number | null
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  outputTokens: number | null
}

export const EMPTY_TOKEN_COUNTS: TokenCounts = Object.freeze({
  inputTokens: null,
  cacheReadTokens: null,
  cacheWriteTokens: null,
  outputTokens: null,
})

export const EMPTY_USAGE: Usage = Object.freeze({
  inputTokens: null,
  outputTokens: null,
  cacheReadTokens: null,
  cacheWriteTokens: null,
  totalTokens: null,
  costUsd: null,
  costEstimated: false,
  model: null,
})

/**
 * Why a turn failed, when Core can tell: from what the provider types of its own error, from
 * its CLI's own failure sentence, or from what became of the CLI's process. All but the first
 * since contract 6.1.
 * - `provider_unavailable` (5.25): the provider's service, or the network to it, failed for a
 *   moment and the CLI's own retries are spent; nothing about the work is wrong. `network` is
 *   true when the API could not be reached or the connection dropped, false when the service
 *   answered with an error (5xx, overloaded).
 * - `signed_out`: the provider asks the person to sign in, or does not take their key.
 * - `limit`: the account has no usage left until its limit resets, or no credit.
 * - `refused`: the provider declined to answer this.
 * - `not_installed`: the provider's CLI is not there.
 * - `not_started`: its process could not be opened, or ended before its first turn.
 * - `exited`: its process ended in the middle of its work.
 */
export type TurnFailure = (
  | { kind: 'provider_unavailable'; network: boolean }
  | { kind: 'signed_out' | 'limit' | 'refused' | 'not_installed' | 'not_started' | 'exited' }
) & {
  /** What the CLI wrote last outside its protocol, when it was its process that ended. An error of the provider is the turn's `error`. */
  said?: string
}

/**
 * How full the main agent's context window was at the end of a turn: a
 * snapshot, not a delta. `null` means "not reported", never zero.
 */
export interface ContextUsage {
  /** Tokens of the last main-agent request (prompt incl. cache, never output summed across requests). */
  usedTokens: number | null
  /** The model's context window size. */
  windowTokens: number | null
  model: string | null
  /** The provider compacted the conversation after the last measured request, so `usedTokens` is unknown. */
  compacted?: boolean
}

export interface McpServerSpec {
  name: string
  /** stdio server */
  command?: string
  args?: string[]
  env?: Record<string, string>
  /** http server */
  url?: string
  headers?: Record<string, string>
  /**
   * The host authorizes every call of this server itself (e.g. a capability-bound
   * bridge), so the provider must not ask for per-call approval. Without it,
   * providers that gate MCP tools refuse them under a non-interactive policy.
   */
  autoApprove?: boolean
}

export interface SessionLimits {
  /** Retire a resident process after this long in `idle`. */
  idleMs: number
  /** In `background`, retire when no provider frame arrives for this long. */
  stallMs: number
  /**
   * Cap on autonomous work (continuation and system turns, background
   * sub-agents) since the last user input. Reaching it never cuts a turn or a
   * tool call outright: see `limitGraceMs`.
   */
  backgroundMaxMs: number
  /**
   * When a background cap is reached while a turn or a tool call runs, how long
   * the turn may still finish before Core stops waiting for it. After it, the
   * process retires at the first point where no tool call is in flight.
   */
  limitGraceMs: number
  /**
   * Optional cap on the USD spent by autonomous work since the last user input
   * (billed or rate-card estimated). Absent: no budget cap.
   */
  backgroundBudgetUsd?: number
  /** Fail a running turn when no provider frame (including sub-agent frames) arrives for this long. */
  turnInactivityMs: number
  /**
   * Replaces `turnInactivityMs` while a tool call (the turn's or a sub-agent's)
   * has started and not completed: a long build or test run is silent until
   * it returns, so it gets a wider bound instead of failing the turn.
   */
  toolInactivityMs: number
  /** Maximum policy-driven `resume-agent` turns per settle cycle. */
  maxSettleHandoffs: number
  /** Debounce before an empty sub-agent roster counts as settled. */
  settleDebounceMs: number
  /**
   * Finished sub-agents the snapshot keeps (the most recently finished);
   * running ones are always kept. The journal keeps every event.
   */
  subagentHistory: number
}

/** Which background cap retired a process. */
export type LimitKind = 'time' | 'budget'

/**
 * Why a process was retired at a background cap (`session.process` retired,
 * reason `limit`): what a host needs to decide on and word an automatic resume.
 */
export interface LimitRetirement {
  kind: LimitKind
  /** Time from the last user input to the retirement; null when Core never saw one. */
  sinceLastUserTurnMs: number | null
  /** USD spent by autonomous work since the last user input; null when no cost was reported. */
  spentUsd: number | null
  /** The cap that was reached: `backgroundMaxMs` for `time`, `backgroundBudgetUsd` for `budget`. */
  limitMs?: number
  budgetUsd?: number
  /** A running turn was ended (the grace ran out); false when the process retired between turns. */
  turnCut: boolean
  /** A tool call was still in flight (it outlived the grace plus `toolInactivityMs`). */
  toolCut: boolean
}

/**
 * Who launches sub-agents. `native`: the provider's own tool, optionally with a
 * model/effort override. `delegated`: Core launches each one as a child session
 * on `driver` (the provider's own tool is then disabled).
 */
export type SubagentRuntime =
  | { mode: 'native'; model?: string; effort?: string }
  | { mode: 'delegated'; driver: string; model: string; effort?: string; maxConcurrent: number }

export interface SessionPolicy {
  subagents: 'enabled' | 'disabled'
  subagentRuntime: SubagentRuntime
  onSubagentsSettled: 'provider-native' | 'resume-agent' | 'notify-only'
  tools: { mode: 'default' | 'read-only' | 'none'; allow?: string[]; deny?: string[] }
  permissions: 'bypass' | 'workspace-write' | 'read-only'
  mcp: { servers: McpServerSpec[]; inheritUserScope: boolean }
  limits: SessionLimits
}

/** Usage semantics a driver declares; the domain computes deltas from them. */
export interface UsageSemantics {
  /** How the provider reports USD. */
  costUsd: 'session-cumulative' | 'per-turn' | 'none'
  /** How the provider reports tokens for a turn. */
  tokens: 'per-turn' | 'cumulative' | 'none'
}

export interface DriverCapabilities {
  /** Multi-turn on one long-lived provider process. */
  resident: boolean
  /** The provider serializes turns itself and reports per-input receipts. */
  nativeInputQueue: boolean
  subagents: 'unsupported' | 'supported'
  /** `policy.subagents = 'disabled'` can be enforced natively. */
  subagentDisable: boolean
  /** Native sub-agents can run on a model other than the parent's. */
  subagentModel: boolean
  /** Native sub-agents can run at a reasoning effort other than the parent's. */
  subagentEffort: boolean
  /** The provider starts a turn by itself when a background sub-agent finishes. */
  autonomousContinuation: boolean
  /** Input can be delivered into a running turn. */
  steer: boolean
  /** The tool set can be restricted (`policy.tools` other than the default). */
  toolFiltering: boolean
  /**
   * How `delivery: 'interrupt'` cuts a running turn. `native`: the provider's own
   * stop primitive, keeping its session. `emulated`: the runtime stops the turn
   * as `session.interrupt` does, then runs the input next. Absent on older Cores.
   */
  interrupt?: 'native' | 'emulated'
  /**
   * MCP tools are deferred: the provider sends only their names and loads a
   * tool's schema when the model searches for it (Claude Code tool search), so
   * connectors cost almost no context until used. Absent on older Cores.
   */
  deferredMcpTools?: boolean
  /**
   * The driver reports the provider account's usage limits as
   * `provider.rate-limit` events (Claude `rate_limit_event`, Codex
   * `account/rateLimits/updated`). Absent on older Cores.
   */
  reportsRateLimits?: boolean
  usage: UsageSemantics
}

export interface DriverDescriptor {
  id: string
  displayName: string
  capabilities: DriverCapabilities
  /** CLI versions the recorded fixtures cover, informative. */
  testedVersions?: string[]
}

export interface Attachment {
  kind: 'image' | 'file'
  path: string
  mimeType?: string
}

/**
 * How the provider answered against the account's usage limit:
 * `allowed`, `allowed_warning` (allowed, close to the limit) or `rejected`
 * (requests are refused until the window resets).
 */
export type RateLimitStatus = 'allowed' | 'allowed_warning' | 'rejected'

/** One usage window of the account (provider id such as `five_hour`, `seven_day`, `codex:primary`). */
export interface RateLimitWindow {
  /** Fraction used, 0..1 (may exceed 1 when the provider reports overuse); null when unreported. */
  utilization: number | null
  /** ISO-8601 time the window resets; null when unreported. */
  resetsAt: string | null
  /** Length of the window in minutes, when the provider states it. */
  windowMinutes?: number
}

/**
 * The provider account's usage-limit state as last reported (session protocol
 * `provider.rate-limit`, runtime `agent-event` kind `rate-limit`). A snapshot,
 * not a delta: each report replaces the previous one. Window ids are the
 * provider's own and opaque to Core.
 */
export interface RateLimitInfo {
  status: RateLimitStatus
  /** Window the status refers to (the binding one); null when unreported. */
  rateLimitType: string | null
  /** ISO-8601 reset of that window; null when unreported. */
  resetsAt: string | null
  /** Utilization (0..1) of that window, when reported. */
  utilization: number | null
  windows: Record<string, RateLimitWindow>
  /** Pay-as-you-go overage beyond the plan, when the provider reports it. */
  overage: { status: RateLimitStatus | null; inUse: boolean; disabledReason: string | null; resetsAt: string | null } | null
}

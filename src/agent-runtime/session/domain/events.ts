import type {
  Attachment,
  ContextUsage,
  InputDelivery,
  LimitRetirement,
  OutputChannel,
  RateLimitInfo,
  SessionPhase,
  SessionPolicy,
  SubagentKind,
  SubagentPhase,
  TokenCounts,
  TurnFailure,
  TurnOrigin,
  Usage,
} from './types.js'

/**
 * The journaled, provider-neutral event vocabulary (session protocol v1).
 * Events are the source of truth: snapshots and projections are folds over them.
 * Adding a type is non-breaking; changing a payload's meaning needs a new
 * protocol version (docs/agent-sessions/protocol.md).
 */

export type UpdateOutcome = 'applied' | 'deferred' | 'superseded' | 'dropped'

/** Closed list of `session.updated` outcomes (mirrored into integration-contract.json). */
export const SESSION_UPDATE_OUTCOMES = Object.freeze(['applied', 'deferred', 'superseded', 'dropped'] as const satisfies readonly UpdateOutcome[])

export interface ToolActivity {
  toolUseId: string
  name: string
  phase: 'started' | 'completed'
  input?: unknown
  output?: string
  isError?: boolean
}

export type SessionEventBody =
  | { type: 'session.opened'; driver: string; model: string; effort?: string; systemPrompt?: string; policy: SessionPolicy; resumed: boolean; providerSessionRef: string | null }
  | { type: 'session.phase'; phase: SessionPhase }
  /** `limit` is set when a background cap retired the process (reason `limit`). */
  | { type: 'session.process'; state: 'started' | 'retired' | 'exited'; generation: number; reason?: string; exitCode?: number | null; limit?: LimitRetirement }
  | { type: 'session.provider-ref'; providerSessionRef: string }
  /**
   * A configuration change. `deferred` is always followed, for the pending change
   * as a whole, by exactly one `applied`, `superseded` (a later update made it a
   * no-op) or `dropped` (`reason`, e.g. the session closed first).
   * `changes.providerSession: 'fresh'` applied = the provider session to resume
   * is forgotten; the next turn starts a new one, prefixed with `changes.freshSeed`
   * when there is one (`notice.seed` records the input that carried it).
   */
  | { type: 'session.updated'; changes: Record<string, unknown>; outcome: UpdateOutcome; reason?: string }
  | { type: 'session.closed'; reason: string }
  | { type: 'input.accepted'; inputId: string; delivery: InputDelivery; text: string; attachments?: Attachment[] }
  /** `failure` (contract 6.1): why, when it is `interrupted` because the provider's CLI is gone or could not be started. */
  | { type: 'input.state'; inputId: string; state: 'queued' | 'started' | 'completed' | 'rejected' | 'interrupted'; turnId?: string; reason?: string; failure?: TurnFailure }
  | { type: 'turn.started'; turnId: string; origin: TurnOrigin; inputIds: string[]; trigger?: { subagentIds: string[] } }
  /**
   * `messageId` (contract 6.1): the provider's message the text belongs to. Deltas with the same one join as they are;
   * another one is another message. Absent for sub-agents and for drivers that do not tell their messages apart.
   */
  | { type: 'turn.output'; turnId: string; channel: OutputChannel; delta: string; messageId?: string }
  /** The agent is writing a tool call (contract 6.1): its `turn.tool` follows when the input is whole. Said once per call. */
  | { type: 'turn.tool-input'; turnId: string; toolUseId: string; name: string }
  | ({ type: 'turn.tool'; turnId: string } & ToolActivity)
  /** An image the provider generated during the turn, saved by the provider at `path` (absolute, local). */
  | { type: 'turn.image'; turnId: string; imageId: string; path: string; mimeType: string; prompt?: string }
  /** `text` is what the agent said, never the provider's own error, which is `error`. `failure` (contract 5.25, failed turns only) types the cause when it is known. */
  | { type: 'turn.completed'; turnId: string; status: 'completed' | 'failed' | 'stopped' | 'interrupted'; text: string; error?: string; failure?: TurnFailure; usage: Usage; context?: ContextUsage }
  | { type: 'subagent.started'; subagentId: string; parentId: string | null; kind: SubagentKind; agentType?: string; description: string; prompt?: string; delegated?: { driver: string; model: string } }
  | { type: 'subagent.phase'; subagentId: string; phase: SubagentPhase; reason?: string }
  | { type: 'subagent.output'; subagentId: string; channel: 'text' | 'tool'; delta?: string; tool?: ToolActivity }
  /**
   * `usage`: what the provider reported in this update (Claude: progress totals; Codex: thread totals).
   * `consumed` (5.26): cumulative tokens the sub-agent itself processed, by kind, as far as the provider
   * itemizes them. `context` (5.26): how full the sub-agent's own context window is.
   */
  | { type: 'subagent.usage'; subagentId: string; usage: Usage; toolUses?: number; durationMs?: number; billing?: 'included' | 'separate'; consumed?: TokenCounts; context?: ContextUsage }
  | { type: 'subagent.result'; subagentId: string; summary: string }
  | { type: 'subagents.settled'; settled: boolean; live: number }
  | { type: 'output.truncated'; scope: { turnId: string } | { subagentId: string }; droppedEvents: number; droppedBytes: number }
  | { type: 'notice.interruption'; subagentIds: string[]; inputIds: string[] }
  /** The fresh provider session's seed (`session.update.freshSeed`, `chars` long) was prefixed to this input, the one that starts its first turn. */
  | { type: 'notice.seed'; inputId: string; chars: number }
  | { type: 'provider.diagnostic'; level: 'info' | 'warning'; code: string; message: string }
  /** The provider account's usage-limit state, as last reported (replaces the previous one). */
  | { type: 'provider.rate-limit'; rateLimit: RateLimitInfo }

export type SessionEventType = SessionEventBody['type']

/** A committed event: body plus journal coordinates. */
export type SessionEvent = SessionEventBody & { at: string }

export interface SessionEventEnvelope {
  sessionId: string
  seq: number
  event: SessionEvent
}

/** Closed list of event types (mirrored into integration-contract.json). */
export const SESSION_EVENT_TYPES = Object.freeze([
  'session.opened',
  'session.phase',
  'session.process',
  'session.provider-ref',
  'session.updated',
  'session.closed',
  'input.accepted',
  'input.state',
  'turn.started',
  'turn.output',
  'turn.tool-input',
  'turn.tool',
  'turn.image',
  'turn.completed',
  'subagent.started',
  'subagent.phase',
  'subagent.output',
  'subagent.usage',
  'subagent.result',
  'subagents.settled',
  'output.truncated',
  'notice.interruption',
  'notice.seed',
  'provider.diagnostic',
  'provider.rate-limit',
] as const satisfies readonly SessionEventType[])

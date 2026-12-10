import { AgentExecutionError, type AgentUsage } from './executor-types.js'

/**
 * Which limit ended a role turn. `AgentExecutionError.code` keeps the values
 * hosts already map (`timeout`, `idle_timeout`, `output_limit`); the reason is
 * the finer, typed cause for retry classification:
 *
 * - `idle_timeout`: no sign of life for the idle limit, in awake time.
 * - `tool_idle_timeout`: the same while a tool call was in flight, against the longer tool window.
 * - `total_timeout`: the total execution limit, in awake time.
 * - `output_limit`: the transport's buffered output reached its cap (or one line alone did).
 * - `stream_limit`: output kept arriving past the hard ceiling of a truncating transport.
 */
export const LIMIT_REASONS = ['idle_timeout', 'tool_idle_timeout', 'total_timeout', 'output_limit', 'stream_limit'] as const
export type LimitReason = typeof LIMIT_REASONS[number]

export interface LimitStop {
  reason: LimitReason
  /** The limit reached, in awake milliseconds (time limits). */
  limitMs?: number
  /** The limit reached, in bytes (output limits). */
  limitBytes?: number
  /** Awake time the turn ran, and its awake silence, when the limit fired. */
  awakeMs?: number
  silentMs?: number
  /** Machine suspend detected during the turn and not counted. */
  suspendedMs: number
  suspensions: number
  /** The idle limit fired after a resume had restarted its window (the turn spanned a machine sleep). */
  afterResume?: boolean
  /** A tool call had started and no later output had arrived. */
  toolInFlight?: boolean
}

/** An `AgentExecutionError` raised by a time or output limit, with its typed cause. */
export class AgentLimitError extends AgentExecutionError {
  constructor(message: string, code: string, public readonly limit: LimitStop, usage?: AgentUsage, sessionId?: string) {
    super(message, code, usage, sessionId)
  }
}

/** The typed limit of an error, when a limit raised it. */
export function limitStopOf(error: unknown): LimitStop | undefined {
  if (error instanceof AgentLimitError) return error.limit
  const limit = (error as { limit?: unknown } | null | undefined)?.limit
  return limit && typeof limit === 'object' && (LIMIT_REASONS as readonly string[]).includes((limit as { reason?: unknown }).reason as string) ? limit as LimitStop : undefined
}

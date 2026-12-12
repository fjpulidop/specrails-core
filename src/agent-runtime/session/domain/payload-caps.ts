import type { SessionEventBody, ToolActivity } from './events.js'

/**
 * Size caps applied where events are committed (docs/agent-sessions/journal.md).
 * Tool outputs are already capped by the drivers (16 KiB); these bound what
 * was not: tool call inputs (a file write carries the whole file) and
 * sub-agent descriptions. A capped value keeps its type and structure; the
 * cut text ends with a marker that states the original size. Capping is
 * idempotent, so applying it at the commit and again at the journal is safe.
 */

/** Longest serialized tool input kept (JSON characters), like the drivers' tool output cap. */
export const TOOL_INPUT_CAP = 16_384
/** Longest sub-agent description kept (characters), like the sub-agent result cap. */
export const SUBAGENT_DESCRIPTION_CAP = 4_096
/** Strings inside a capped tool input are never cut below this (room for the marker and some text). */
const MIN_STRING_CAP = 64

/** Text of at most `cap` characters; a longer one is cut and ends with `…[truncated from N chars]`. */
export function truncateText(text: string, cap: number): string {
  if (text.length <= cap) return text
  const marker = `…[truncated from ${text.length} chars]`
  let end = Math.max(0, cap - marker.length)
  // Never split a surrogate pair.
  const code = text.charCodeAt(end - 1)
  if (end > 0 && code >= 0xd800 && code <= 0xdbff) end -= 1
  return `${text.slice(0, end)}${marker}`
}

/**
 * A tool input whose JSON is at most `budget` characters. Object keys, numbers,
 * booleans and array lengths are kept; the longest strings are cut to a common
 * length (never below 64 characters) until it fits.
 */
export function capToolInput(input: unknown, budget = TOOL_INPUT_CAP): unknown {
  const size = JSON.stringify(input)?.length ?? 0
  if (size <= budget) return input
  const lengths: number[] = []
  collectStrings(input, lengths)
  if (lengths.length === 0) return input
  const overhead = size - lengths.reduce((sum, length) => sum + length, 0)
  let cap = Math.max(MIN_STRING_CAP, waterLevel(lengths, budget - overhead))
  for (;;) {
    const capped = visitStrings(input, (text) => truncateText(text, cap))
    if ((JSON.stringify(capped)?.length ?? 0) <= budget || cap === MIN_STRING_CAP) return capped
    cap = Math.max(MIN_STRING_CAP, Math.floor(cap / 2))
  }
}

/** The caps that apply to one event; every other event is returned as it is (same object). */
export function capSessionEvent<T extends SessionEventBody>(event: T): T {
  return capBody(event) as T
}

function capBody(event: SessionEventBody): SessionEventBody {
  switch (event.type) {
    case 'turn.tool':
      return event.input === undefined ? event : withToolInput(event, event.input)
    case 'subagent.output':
      return event.tool?.input === undefined ? event : { ...event, tool: withToolInput(event.tool, event.tool.input) }
    case 'subagent.started': {
      const description = truncateText(event.description, SUBAGENT_DESCRIPTION_CAP)
      return description === event.description ? event : { ...event, description }
    }
    default:
      return event
  }
}

function withToolInput<T extends Pick<ToolActivity, 'input'>>(tool: T, input: unknown): T {
  const capped = capToolInput(input)
  return capped === input ? tool : { ...tool, input: capped }
}

/** Largest common length `c` with Σ min(length, c) ≤ room. */
function waterLevel(lengths: number[], room: number): number {
  const sorted = [...lengths].sort((a, b) => a - b)
  let remaining = Math.max(0, room)
  for (let index = 0; index < sorted.length; index++) {
    const left = sorted.length - index
    if (sorted[index]! * left > remaining) return Math.floor(remaining / left)
    remaining -= sorted[index]!
  }
  return sorted.at(-1)! - 1
}

function collectStrings(value: unknown, lengths: number[]): void {
  if (typeof value === 'string') lengths.push(value.length)
  else if (Array.isArray(value)) for (const item of value) collectStrings(item, lengths)
  else if (value && typeof value === 'object') for (const item of Object.values(value as Record<string, unknown>)) collectStrings(item, lengths)
}

/** Copy of `value` with every string value (not object keys) mapped. */
function visitStrings(value: unknown, map: (text: string) => string): unknown {
  if (typeof value === 'string') return map(value)
  if (Array.isArray(value)) return value.map((item) => visitStrings(item, map))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, visitStrings(item, map)]))
  }
  return value
}

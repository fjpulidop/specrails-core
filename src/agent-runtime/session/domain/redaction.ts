import { redactCutText, redactSecrets, redactSecretsDeep } from '../../../shared/secret-redaction.js'
import type { SessionEvent, ToolActivity } from './events.js'
import type { SessionSnapshot } from './snapshot.js'
import type { TurnFailure } from './types.js'

/**
 * Secret redaction at the journal boundary (docs/agent-sessions/journal.md).
 *
 * Only free text and tool I/O are redacted. Identifiers, sequence numbers,
 * phases, usage numbers and host-supplied configuration (`systemPrompt`,
 * `session.updated.changes`, `policy`) are kept as they are: configuration is
 * read back from the snapshot to resume a session, so changing it would change
 * what the provider receives. Event shapes never change: a redacted field keeps
 * its type and an absent field stays absent.
 */
export function redactSessionEvent(event: SessionEvent): SessionEvent {
  switch (event.type) {
    case 'input.accepted':
      return { ...event, text: redactSecrets(event.text) }
    case 'turn.output':
      return { ...event, delta: redactSecrets(event.delta) }
    case 'turn.tool':
      return { ...event, ...redactTool(event) }
    case 'turn.image':
      return event.prompt === undefined ? event : { ...event, prompt: redactSecrets(event.prompt) }
    case 'turn.completed':
      return { ...event, text: event.status === 'completed' ? redactSecrets(event.text) : redactCutText(event.text), ...(event.error === undefined ? {} : { error: redactSecrets(event.error) }), ...redactFailure(event) }
    case 'subagent.started':
      return { ...event, description: redactSecrets(event.description), ...(event.prompt === undefined ? {} : { prompt: redactSecrets(event.prompt) }) }
    case 'subagent.output':
      return {
        ...event,
        ...(event.delta === undefined ? {} : { delta: redactSecrets(event.delta) }),
        ...(event.tool === undefined ? {} : { tool: { ...event.tool, ...redactTool(event.tool) } }),
      }
    case 'subagent.result':
      return { ...event, summary: redactSecrets(event.summary) }
    case 'input.state':
      return { ...event, ...(event.reason === undefined ? {} : { reason: redactSecrets(event.reason) }), ...redactFailure(event) }
    case 'subagent.phase':
    case 'session.process':
      return event.reason === undefined ? event : { ...event, reason: redactSecrets(event.reason) }
    case 'session.closed':
      return { ...event, reason: redactSecrets(event.reason) }
    case 'provider.diagnostic':
      return { ...event, message: redactSecrets(event.message) }
    default:
      return event
  }
}

function redactFailure({ failure }: { failure?: TurnFailure }): { failure?: TurnFailure } {
  return failure?.said === undefined ? {} : { failure: { ...failure, said: redactSecrets(failure.said) } }
}

function redactTool(tool: ToolActivity): Partial<ToolActivity> {
  return {
    ...(tool.input === undefined ? {} : { input: redactSecretsDeep(tool.input) }),
    ...(tool.output === undefined ? {} : { output: redactSecrets(tool.output) }),
  }
}

/**
 * Redact the free text a snapshot carries (open turn text, sub-agent
 * descriptions, reasons and results). Input fingerprints, configuration and
 * usage are untouched.
 *
 * `redactedBase` is the redacted snapshot `snapshot` was folded from. The fold
 * keeps every part an event did not change as the same object, so a sub-agent
 * node or open turn identical (`===`) to the base's is already redacted and is
 * reused: a commit costs what it changed, not the size of the session. The
 * result equals a full redaction because redaction is idempotent.
 */
export function redactSessionSnapshot(snapshot: SessionSnapshot, redactedBase?: SessionSnapshot): SessionSnapshot {
  const subagents: SessionSnapshot['subagents'] = {}
  for (const [id, node] of Object.entries(snapshot.subagents)) {
    subagents[id] = redactedBase?.subagents[id] === node ? node : {
      ...node,
      description: redactSecrets(node.description),
      reason: node.reason === null ? null : redactSecrets(node.reason),
      resultSummary: node.resultSummary === null ? null : redactSecrets(node.resultSummary),
    }
  }
  const openTurn = snapshot.openTurn === null || redactedBase?.openTurn === snapshot.openTurn
    ? snapshot.openTurn
    : { ...snapshot.openTurn, text: redactSecrets(snapshot.openTurn.text) }
  return {
    ...snapshot,
    openTurn,
    subagents,
    closedReason: snapshot.closedReason === null ? null : redactSecrets(snapshot.closedReason),
  }
}

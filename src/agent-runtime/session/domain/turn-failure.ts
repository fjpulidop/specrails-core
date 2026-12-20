import { providerOutage } from '../../../shared/provider-outage.js'
import type { TurnFailure } from './types.js'

/**
 * The typed cause of a failed turn (contract 5.25), as a spread for `turn.completed`:
 * `{ failure }` when the provider CLI's own failure sentence names an outage of its
 * service or of the network to it, nothing otherwise. Every driver reports its CLI's
 * sentence as the turn's error (or its text), so the rule is the same for all of them.
 */
export function turnFailure(status: string, message: string | undefined): { failure?: TurnFailure } {
  if (status !== 'failed' || !message) return {}
  const outage = providerOutage(message)
  return outage ? { failure: { kind: 'provider_unavailable', network: outage.network } } : {}
}

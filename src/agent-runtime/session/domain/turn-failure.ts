import { PROVIDER_AUTH_TEXT, PROVIDER_LIMIT_TEXT } from '../../../shared/provider-account.js'
import { providerOutage } from '../../../shared/provider-outage.js'
import type { TurnFailure } from './types.js'

/** What a provider CLI's own failure sentence says of why, or undefined when it says something else. The same for every driver. */
export function failureOf(sentence: string): TurnFailure | undefined {
  if (PROVIDER_LIMIT_TEXT.test(sentence)) return { kind: 'limit' }
  if (PROVIDER_AUTH_TEXT.test(sentence)) return { kind: 'signed_out' }
  const outage = providerOutage(sentence)
  return outage ? { kind: 'provider_unavailable', network: outage.network } : undefined
}

/**
 * The typed cause of a failed turn, as a spread for `turn.completed`: what the driver
 * typed, else what the sentence says (every driver reports its CLI's as the turn's
 * error), nothing otherwise.
 */
export function turnFailure(status: string, sentence: string | undefined, typed?: TurnFailure): { failure?: TurnFailure } {
  const failure = status === 'failed' ? typed ?? (sentence ? failureOf(sentence) : undefined) : undefined
  return failure ? { failure } : {}
}

/** Why the provider's CLI is gone, or never was: what it said last tells it better than how far it came. */
export function processFailure({ missing, said }: { missing?: boolean; said?: string }, hasRunTurn: boolean): TurnFailure {
  if (missing) return { kind: 'not_installed' }
  if (!said) return { kind: hasRunTurn ? 'exited' : 'not_started' }
  return { ...(failureOf(said) ?? { kind: hasRunTurn ? 'exited' : 'not_started' }), said }
}

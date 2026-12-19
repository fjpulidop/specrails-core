/**
 * What a provider failure is, read from the words its CLI printed: an outage that clears
 * by itself, a usage limit, a signed-out CLI, a configuration problem, or a failure that
 * repeats on every attempt. The CLI executor types its errors with these.
 */
import { PROVIDER_UNAVAILABLE_TEXT } from '../shared/provider-outage.js'

const PROVIDER_LIMIT = /\byou(?:'|’)?ve (?:hit|reached) your (?:session|usage|weekly|daily|monthly|plan)?\s*limit\b|\berror type rate_limit\b|\bHTTP 429\b|\b429 Too Many Requests\b|\brate[ _-]?limit(?:ed|s)? (?:exceeded|reached|hit)\b|\brate_limit_error\b|\binsufficient_quota\b|\busage limit (?:reached|exceeded)\b|\bRESOURCE_EXHAUSTED\b|\bquota (?:exceeded|exhausted)\b/i
/**
 * A provider refused the turn on its usage limit (typed `provider_limit`, or
 * the provider's own sentence on an execution failure). Nothing about the
 * work is wrong: the same invocation can run again after the reset.
 */
export function isProviderLimitError(code: string, message: string): boolean {
  return code === 'provider_limit' || (code === 'provider_execution_error' && PROVIDER_LIMIT.test(message))
}
/**
 * The provider's service, or the network to it, failed for a moment (contract 5.17;
 * an unreachable API since 5.25): Codex's account routing discovery, a dropped
 * stream, a 5xx, an overloaded API, the CLI's own "can't reach the API server".
 * Only the provider CLI's own failure sentence is read, never verification output
 * (see `shared/provider-outage.ts`). Nothing about the work is wrong; the same invocation
 * can run again after a short wait.
 */
export { PROVIDER_UNAVAILABLE_TEXT }
/** A provider CLI's failure the executor treats as a transient outage. */
export function isProviderUnavailableError(code: string, message: string): boolean {
  if (code === 'provider_unavailable') return true
  if (isProviderLimitError(code, message) || PROVIDER_AUTH_TEXT.test(message)) return false
  return (code === 'provider_execution_error' || /\bexecution failed\b/.test(message)) && PROVIDER_UNAVAILABLE_TEXT.test(message)
}
/**
 * The sentence the CLI executor adds to an outage it already waited for (its own bounded
 * retries are spent), so a caller never waits for the same outage a second time; an outage
 * that cut a turn mid-work carries no such sentence.
 */
export function outageRetriesSpentNote(retries: number): string { return ` The provider stayed unavailable through ${retries} ${retries === 1 ? 'retry' : 'retries'}.` }
const OUTAGE_RETRIES_SPENT = /\bThe provider stayed unavailable through \d+ retr(?:y|ies)\./
export function outageRetriesSpent(code: string, message: string): boolean {
  return code === 'provider_unavailable' && OUTAGE_RETRIES_SPENT.test(message)
}
/** The provider CLI is signed out or its credentials expired: the person must sign in again; retrying cannot help. */
const PROVIDER_AUTH_TEXT = /Failed to authenticate|workspace routing discovery unauthorized|workspace routing requires a ChatGPT account|Run `?claude auth login|Please run \/login|Invalid API key|authentication_error|OAuth token (?:has )?expired|Not logged in|codex login/i
/** Error codes that are deterministic: the same invocation fails the same way until a person changes something. */
const DETERMINISTIC_PROVIDER_CODES = new Set(['provider_auth', 'provider_configuration', 'provider_spawn_error', 'missing_credential', 'provider_capability_unsupported',
  'cost_limit_unsupported', 'usage_unavailable', 'native_command_unsupported', 'invalid_limit', 'invalid_request', 'max_turns', 'cost_budget', 'token_budget', 'budget_exhausted'])
/**
 * LAST RESORT (text): a provider CLI reports its configuration problems only as a sentence.
 * Codex prints `warning: Untrusted project-local configuration is disabled` on every start of
 * a project with a local configuration, also when something else failed; only the sentence that
 * is not a warning is the cause.
 */
const PROVIDER_CONFIGURATION_TEXT = /(?<!warning:\s{0,3})Untrusted project-local configuration is disabled|\b[A-Z][A-Z0-9_]*(?:_KEY|_TOKEN|_SECRET)\b (?:is )?(?:not set|missing|required|undefined)|\bCredential environment variable \S+ is not set|\b(?:Missing|No) API key\b|\bAPI key (?:is )?(?:missing|required|not (?:set|found|configured))|\b(?:unknown|invalid|unsupported) model\b|\bmodel \S+ (?:does not exist|was not found|is not supported)/i

/** The provider CLI is signed out or its credentials expired (text, last resort: no CLI types it). */
export function isProviderAuthError(code: string, message: string): boolean {
  return code === 'provider_auth' || (code !== 'provider_limit' && PROVIDER_AUTH_TEXT.test(message))
}
/** A deterministic provider configuration failure (typed code first; the CLI's own sentence as last resort). */
export function isProviderConfigurationError(code: string, message: string): boolean {
  if (code === 'provider_configuration') return true
  if (DETERMINISTIC_PROVIDER_CODES.has(code)) return code !== 'provider_auth' && code !== 'max_turns' && code !== 'cost_budget' && code !== 'token_budget' && code !== 'budget_exhausted'
  return (code === 'provider_execution_error' || code === 'launch_failed' || code === '') && PROVIDER_CONFIGURATION_TEXT.test(message)
}
/**
 * The same invocation would fail the same way again: sign-in, configuration, an unsupported
 * capability or a spent limit. No layer retries these; a retry only makes them slower.
 */
export function isDeterministicProviderFailure(code: string, message: string): boolean {
  return DETERMINISTIC_PROVIDER_CODES.has(code) || isProviderAuthError(code, message) || isProviderConfigurationError(code, message)
}

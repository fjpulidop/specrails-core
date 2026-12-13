/**
 * A provider's service, or the network to it, failing for a moment: nothing about
 * the work is wrong and the same turn or step can run again once it is back.
 * Shared by the run failure classifier (`agent-runtime/failure-classification.ts`,
 * `provider_unavailable`, contract 5.17) and the agent session runtime
 * (`turn.completed` failure, contract 5.25).
 *
 * Only a provider CLI's own failure sentence is read, never verification or tool
 * output. Network codes such as ENOTFOUND or ECONNREFUSED therefore count only
 * inside the CLI's API error wording ("API Error: … ENOTFOUND", "Can't reach the
 * API server"): the same codes from a local test server or a package registry
 * are the work's own failures.
 */

/** The service answered with an error: a 5xx, an overloaded API, account routing discovery. */
const SERVICE_ERROR = String.raw`\bworkspace routing discovery (?:failed|timed out|cancelled)\b|\bexceeded retry limit, last status: 5\d\d\b|\b(?:500 Internal Server Error|502 Bad Gateway|503 Service Unavailable|504 Gateway Time-?out)\b|\boverloaded_error\b|\bAPI Error: 5\d\d\b`

/**
 * The API could not be reached or the connection to it dropped. The first group
 * is the CLI's own API error sentence (Claude Code, Gemini CLI: "API Error: …";
 * OpenAI-compatible SDKs: APIConnectionError, APITimeoutError); the rest are the
 * connection failures Core already treated as an outage.
 */
const NETWORK_ERROR = String.raw`\bCan(?:no|['’])t reach the API server\b|\bAPI ?Error\b:?[^\n]{0,200}?(?:\bCan(?:no|['’])t reach the API server\b|\bConnection error\b|\bRequest timed out\b|\bfetch failed\b|\b(?:ENOTFOUND|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ENETDOWN|EAI_AGAIN|ETIMEDOUT|ECONNRESET)\b)|\bAPI(?:Connection|Timeout)Error\b|\bstream disconnected before completion\b|\berror sending request for url\b|\bConnection (?:reset|closed) by (?:peer|remote)\b|\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN)\b`

/** Any provider outage, in the provider CLI's own failure sentence. */
export const PROVIDER_UNAVAILABLE_TEXT = new RegExp(`${NETWORK_ERROR}|${SERVICE_ERROR}`, 'i')
const PROVIDER_NETWORK_TEXT = new RegExp(NETWORK_ERROR, 'i')

export interface ProviderOutage {
  /** True when the API could not be reached or the connection dropped (a network outage), false when the service answered with an error. */
  network: boolean
}

/** The outage a provider CLI's failure sentence reports, or null when it reports something else. */
export function providerOutage(message: string): ProviderOutage | null {
  if (!PROVIDER_UNAVAILABLE_TEXT.test(message)) return null
  return { network: PROVIDER_NETWORK_TEXT.test(message) }
}

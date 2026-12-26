/**
 * What a provider CLI's own failure sentence says of the person's account: it has reached
 * its limit, or its session is over. Nothing about the work is wrong.
 * Shared, like `provider-outage.ts`, by the provider failure classifier
 * (`agent-runtime/failure-classification.ts`) and the agent session runtime (`turn.completed` failure).
 */

/** The account has no usage left until its limit resets, or no credit. */
export const PROVIDER_LIMIT_TEXT = /\byou(?:'|’)?ve (?:hit|reached) your (?:session|usage|weekly|daily|monthly|plan)?\s*limit\b|\berror type rate_limit\b|\bHTTP 429\b|\b429 Too Many Requests\b|\brate[ _-]?limit(?:ed|s)? (?:exceeded|reached|hit)\b|\brate_limit_error\b|\binsufficient_quota\b|\busage limit (?:reached|exceeded)\b|\bRESOURCE_EXHAUSTED\b|\bquota (?:exceeded|exhausted)\b/i

/** The provider CLI is signed out or its credentials expired: the person must sign in again; retrying cannot help. */
export const PROVIDER_AUTH_TEXT = /Failed to authenticate|workspace routing discovery unauthorized|workspace routing requires a ChatGPT account|Run `?claude auth login|Please run \/login|Invalid API key|authentication_error|OAuth token (?:has )?expired|Not logged in|codex login/i

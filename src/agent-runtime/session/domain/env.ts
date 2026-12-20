import { SessionError } from './errors.js'

/**
 * Extra environment a host may give a session's provider process: the port block and the
 * browser tool of the checkout the session works in. Nothing else passes; credentials and
 * configuration reach providers only through the host's own environment.
 */
export const SESSION_ENV_KEYS: readonly string[] = Object.freeze(['PORT', 'SPECRAILS_RUN_PORT', 'SPECRAILS_RUN_PORT_RANGE_START', 'SPECRAILS_RUN_PORT_RANGE_END', 'SPECRAILS_BROWSE', 'SPECRAILS_BROWSE_EVIDENCE'])
export const SESSION_ENV_VALUE_LIMIT = 4096

/** The accepted `env` of `session.open`, or an `invalid_params` error that names the offending key. */
export function validateSessionEnv(raw: unknown): Record<string, string> {
  if (raw === undefined) return {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new SessionError('invalid_params', 'env must be an object of strings', { path: 'env' })
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!SESSION_ENV_KEYS.includes(key)) throw new SessionError('invalid_params', `env key ${key} is not accepted; allowed: ${SESSION_ENV_KEYS.join(', ')}`, { path: `env.${key}` })
    if (typeof value !== 'string' || value.length > SESSION_ENV_VALUE_LIMIT || /[\0\r\n]/.test(value)) {
      throw new SessionError('invalid_params', `env.${key} must be a string of at most ${SESSION_ENV_VALUE_LIMIT} characters without NUL or line breaks`, { path: `env.${key}` })
    }
    env[key] = value
  }
  return env
}

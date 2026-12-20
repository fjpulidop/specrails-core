/**
 * Host verification switches a project may turn off (`guardrails: { <id>: false }`
 * in a verification request). Every one is on unless it says `false` explicitly.
 *
 * - `environment-repair`: a check that failed because something is missing on the
 *   machine gets the project's own install run once, then runs again.
 * - `lockfile-repair`: that install may refresh a lockfile that no longer matches.
 * - `verify-idle-timeout`: a check silent for too long is stopped.
 * - `verification-output-adoption`: files the checks regenerate themselves are
 *   adopted into the content instead of failing it.
 */
export const GUARDRAIL_IDS = ['environment-repair', 'lockfile-repair', 'verify-idle-timeout', 'verification-output-adoption'] as const
export type GuardrailId = (typeof GUARDRAIL_IDS)[number]
export type GuardrailSettings = Partial<Record<GuardrailId, boolean>>

/** A guardrail is on unless the settings say `false` explicitly. */
export function guardrailEnabled(settings: GuardrailSettings | undefined, id: GuardrailId): boolean {
  return settings?.[id] !== false
}

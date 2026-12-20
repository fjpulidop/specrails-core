import { describe, expect, it } from 'vitest'
import { isDeterministicProviderFailure, isProviderAuthError, isProviderConfigurationError, isProviderLimitError, isProviderUnavailableError, outageRetriesSpent, outageRetriesSpentNote } from './failure-classification.js'

describe('provider failure classification', () => {
  it('treats the Codex project-configuration sentence as the cause only when it is not a warning', () => {
    // Codex prints the warning on every start of a project with a local configuration; a real failure follows it.
    expect(isProviderConfigurationError('provider_execution_error', 'codex execution failed (exit 1). warning: Untrusted project-local configuration is disabled. Run `codex exec --trust`')).toBe(false)
    expect(isProviderConfigurationError('provider_execution_error', 'codex execution failed (exit 1). Untrusted project-local configuration is disabled. Run `codex exec --trust`')).toBe(true)
    expect(isDeterministicProviderFailure('provider_execution_error', 'claude execution failed (exit 1). Invalid API key')).toBe(true)
    expect(isDeterministicProviderFailure('provider_execution_error', 'claude execution failed (exit 1). The provider did not report a diagnostic.')).toBe(false)
    expect(isDeterministicProviderFailure('missing_credential', 'Credential environment variable LOCAL_KEY is not set')).toBe(true)
    expect(isDeterministicProviderFailure('provider_unavailable', 'codex execution failed (exit 1). 503 Service Unavailable')).toBe(false)
  })

  it('tells a usage limit, a signed-out CLI and an outage apart', () => {
    expect(isProviderLimitError('provider_execution_error', "claude execution failed (exit 1). You've hit your session limit · resets 3am")).toBe(true)
    expect(isProviderLimitError('provider_limit', 'anything')).toBe(true)
    expect(isProviderAuthError('provider_execution_error', 'claude execution failed (exit 1). Please run /login')).toBe(true)
    expect(isProviderUnavailableError('provider_execution_error', 'codex execution failed (exit 1). 503 Service Unavailable')).toBe(true)
    // A limit or a sign-in is never an outage, whatever else the sentence says.
    expect(isProviderUnavailableError('provider_execution_error', "claude execution failed (exit 1). You've hit your usage limit. 503 Service Unavailable")).toBe(false)
    expect(isProviderUnavailableError('provider_execution_error', 'claude execution failed (exit 1). Please run /login. 503 Service Unavailable')).toBe(false)
  })

  it('marks an outage the executor already waited for', () => {
    const message = 'codex execution failed (exit 1). 503 Service Unavailable' + outageRetriesSpentNote(2)
    expect(message).toContain('through 2 retries')
    expect(outageRetriesSpent('provider_unavailable', message)).toBe(true)
    expect(outageRetriesSpent('provider_unavailable', 'codex execution failed (exit 1). 503 Service Unavailable')).toBe(false)
    expect(outageRetriesSpent('provider_execution_error', message)).toBe(false)
  })
})

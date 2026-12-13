import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { failureField } from './cli.js'
import { definitionFailure } from './engine/cli.js'
import type { WorkflowState } from './workflow-types.js'
import { classifyFailure, classifyStop, FAILURE_KINDS, isDeterministicProviderFailure, isProviderConfigurationError, providerLimitReset, STOP_ACTORS, STOP_CODES, isProviderUnavailableError, stopCodeOfError, stopDisposition, stopField } from './failure-classification.js'

const steps = (record: Record<string, { status: string; visits?: number; error?: string }>) => record

describe('classifyFailure', () => {
  it('has nothing to diagnose for runs that did not fail', () => {
    for (const status of ['succeeded', 'paused', 'cancelled', 'running']) expect(classifyFailure({ status, error: 'You\'ve hit your session limit' })).toBeUndefined()
  })

  it('classifies a provider limit with the provider\'s own reset hint and a resumable phase', () => {
    const result = classifyFailure({ status: 'failed', error: 'claude execution failed (exit 1). You\'ve hit your session limit · resets 3am (Europe/Madrid)', steps: steps({ developer: { status: 'failed', visits: 1 } }) })
    expect(result).toMatchObject({ kind: 'provider_limit', confidence: 'high', phase: 'developer', resetAt: '3am (Europe/Madrid)', resumablePhase: 'developer' })
    for (const message of ['Provider answered HTTP 429', 'error type rate_limit, HTTP 429', 'insufficient_quota', 'RESOURCE_EXHAUSTED: quota exceeded'])
      expect(classifyFailure({ status: 'failed', error: message })?.kind).toBe('provider_limit')
    expect(classifyFailure({ status: 'failed', error: 'Usage limit reached' })?.resetAt).toBeUndefined()
  })

  it('carries the ISO reset of a typed usage-limit refusal next to the provider\'s wording', () => {
    const result = classifyFailure({ status: 'failed', error: { code: 'provider_limit', message: "claude usage limit reached (five_hour window, resets 2026-11-18T14:00:00.000Z). You've hit your session limit · resets 3pm (Europe/Madrid)" } })
    expect(result).toMatchObject({ kind: 'provider_limit', confidence: 'high', resetsAt: '2026-11-18T14:00:00.000Z', resetAt: '3pm (Europe/Madrid)' })
    expect(classifyFailure({ status: 'failed', error: { code: 'provider_limit', message: 'claude usage limit reached (five_hour window).' } })).toMatchObject({ kind: 'provider_limit' })
    expect(classifyFailure({ status: 'failed', error: { code: 'provider_limit', message: 'claude usage limit reached (five_hour window).' } })?.resetsAt).toBeUndefined()
  })

  it('classifies a signed-out or expired provider login as an environment problem, not a crash', () => {
    // Recorded from Claude Code when its login expired mid-run.
    const expired = 'claude execution failed (exit 1). Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again, or use `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN for unattended jobs'
    expect(classifyFailure({ status: 'failed', error: expired, steps: steps({ reviewer: { status: 'failed', visits: 1 } }) })).toMatchObject({ kind: 'environment', confidence: 'high', phase: 'reviewer' })
    for (const message of ['Invalid API key · Please run /login', 'codex execution failed (exit 1). Not logged in. Run codex login'])
      expect(classifyFailure({ status: 'failed', error: message })?.kind).toBe('environment')
    expect(classifyFailure({ status: 'failed', error: 'claude execution failed (exit 1). The provider did not report a diagnostic.' })?.kind).toBe('crash')
  })
  it('classifies a provider outage as provider_unavailable (contract 5.17), never a crash', () => {
    // The night of 2026-11-19: four codex architect/reviewer turns, all refused within one minute.
    const recorded = classifyFailure({ status: 'failed', recentFailures: [{ nodePath: 'architect', status: 'failed', visit: 3, error: { code: 'provider_execution_error', message: 'codex execution failed (exit 1). workspace routing discovery failed' } }],
      steps: { architect: { status: 'failed', visits: 3 }, failed: { status: 'succeeded', kind: 'end' } }, completion: { reasons: ['unverified'] } })
    expect(recorded).toMatchObject({ kind: 'provider_unavailable', phase: 'architect', resumablePhase: 'architect', confidence: 'high' })
    expect(recorded!.detail).toBe("The provider's service was unavailable for a moment (codex: workspace routing discovery failed); nothing about the work is wrong, and continuing re-runs the same step.")
    for (const message of ['codex execution failed (exit 1). stream disconnected before completion: error sending request for url (https://chatgpt.com/backend-api/codex/responses)',
      'codex execution failed (exit 1). exceeded retry limit, last status: 503 Service Unavailable',
      'claude execution failed (exit 1). API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}']) {
      expect(classifyFailure({ status: 'failed', error: { code: 'provider_execution_error', message } })?.kind).toBe('provider_unavailable')
    }
    expect(classifyFailure({ status: 'failed', error: { code: 'provider_unavailable', message: 'codex execution failed (exit 1). workspace routing discovery timed out' } })?.kind).toBe('provider_unavailable')
  })

  it('classifies a provider CLI that cannot reach its API as provider_unavailable (contract 5.25)', () => {
    for (const message of [
      "claude execution failed (exit 1). API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)",
      'claude execution failed (exit 1). API Error: Connection error.',
      'claude execution failed (exit 1). API Error: Request timed out.',
      'gemini execution failed (exit 1). [API Error: exception TypeError: fetch failed sending request]',
      'kimi execution failed (exit 1). openai.APIConnectionError: Connection error.',
    ]) {
      const record = classifyFailure({ status: 'failed', error: { code: 'provider_execution_error', message } })
      expect(record?.kind).toBe('provider_unavailable')
      expect(stopCodeOfError('provider_execution_error', message)).toBe('provider_unavailable')
    }
  })

  it('never reads a local server or the package registry as the provider being unreachable', () => {
    // Verification output and tool output are the work's own failures, whatever network code they carry.
    expect(classifyFailure({ status: 'failed', error: { code: 'verification_failed', message: 'Verification failed: npm run e2e exited 1 — Error: connect ECONNREFUSED 127.0.0.1:4173' } })?.kind).not.toBe('provider_unavailable')
    expect(classifyFailure({ status: 'failed', error: { code: 'verification_host_precondition', message: 'npm error code ENOTFOUND\nnpm error network request to https://registry.npmjs.org/left-pad failed, reason: getaddrinfo ENOTFOUND registry.npmjs.org' } })?.kind).toBe('environment')
    // Even inside a provider failure, a bare code from a tool is not the provider's API.
    expect(isProviderUnavailableError('provider_execution_error', 'claude execution failed (exit 1). Error: connect ECONNREFUSED 127.0.0.1:4173')).toBe(false)
    expect(isProviderUnavailableError('provider_execution_error', 'codex execution failed (exit 1). npm error code ENOTFOUND registry.npmjs.org')).toBe(false)
  })

  it('keeps a limit, a sign-out and a failing test that mentions a network error out of provider_unavailable', () => {
    expect(classifyFailure({ status: 'failed', error: { code: 'provider_execution_error', message: 'codex execution failed (exit 1). exceeded retry limit, last status: 429 Too Many Requests' } })?.kind).toBe('provider_limit')
    expect(classifyFailure({ status: 'failed', error: { code: 'provider_execution_error', message: 'codex execution failed (exit 1). workspace routing discovery unauthorized (401)' } })?.kind).toBe('environment')
    expect(classifyFailure({ status: 'failed', error: { code: 'verification_failed', message: 'Verification failed: npm test exited 1 — Error: connect ECONNRESET 127.0.0.1:5432' } })?.kind).toBe('tests_failed')
  })

  it('classifies tests that kept failing, counting correction rounds', () => {
    const result = classifyFailure({
      status: 'blocked', nextStep: 'fixer',
      error: 'Correction loop stopped: the last correction round left the change exactly as it was when verification failed (npm test)',
      steps: steps({ architect: { status: 'succeeded', visits: 1 }, developer: { status: 'succeeded', visits: 1 }, fixer: { status: 'blocked', visits: 4 }, verify: { status: 'succeeded', visits: 5 } }),
    })
    expect(result).toMatchObject({ kind: 'tests_failed', confidence: 'high', phase: 'fixer', rounds: 4, resumablePhase: 'fixer' })
  })

  it('classifies a failed (not blocked) verification as tests_failed without a resumable phase', () => {
    const result = classifyFailure({ status: 'failed', error: 'Verification failed: 3 failing tests', steps: steps({ verify: { status: 'failed', visits: 1 } }) })
    expect(result).toMatchObject({ kind: 'tests_failed', phase: 'verify' })
    expect(result?.resumablePhase).toBeUndefined()
  })

  it('classifies host environment blockers from codes and messages', () => {
    expect(classifyFailure({ status: 'blocked', error: 'Verification cannot run in this environment: the registry rejected the credentials (`npm ci` in .). This is not a defect in the change' })).toMatchObject({ kind: 'environment', confidence: 'high' })
    expect(classifyFailure({ status: 'blocked', error: { code: 'verification_host_precondition', message: 'the toolchain is missing' } })?.kind).toBe('environment')
    expect(classifyFailure({ status: 'blocked', error: 'Verification output is not deterministic: x (verification_nondeterministic_output)' })?.kind).toBe('environment')
  })

  it('classifies a verification command stopped by its limits as timeout, not as environment or agent inactivity', () => {
    const silent = 'A verification command failed: Verification command produced no output for 5 min and was stopped: a test is probably hanging'
    expect(classifyFailure({ status: 'failed', error: { code: 'verification_timeout', message: silent } })).toMatchObject({ kind: 'timeout', confidence: 'high', detail: silent })
    expect(classifyFailure({ status: 'failed', error: silent })?.kind).toBe('timeout')
    expect(classifyFailure({ status: 'failed', error: { code: 'verification_timeout', message: 'A verification command failed: Verification command timed out' } })?.kind).toBe('timeout')
    expect(classifyFailure({ status: 'failed', error: { code: 'verification_execution_error', message: 'A verification command failed: Verification command was killed by SIGKILL from outside the runner' } })?.kind).toBe('environment')
  })

  it('classifies run-limit stops as blocked (baseline, budget, correction limit)', () => {
    expect(classifyFailure({ status: 'blocked', error: 'The characterization tests fail on the unchanged code (baseline_characterization_failed)' })).toMatchObject({ kind: 'blocked', confidence: 'high' })
    expect(classifyFailure({ status: 'blocked', error: 'Implementation correction limit reached; inspect the feedback in the log and resume to grant more attempts' })?.kind).toBe('blocked')
    expect(classifyFailure({ status: 'failed', error: { code: 'budget_exhausted', message: 'Run budget is exhausted' } })?.kind).toBe('blocked')
    expect(classifyFailure({ status: 'blocked', error: 'Correction loop stopped: the reviewer rejected the same change twice and the correction rounds did not change it (verification passed)' })?.kind).toBe('blocked')
  })

  it('separates the total time limit from tool inactivity', () => {
    expect(classifyFailure({ status: 'blocked', error: { code: 'timeout', message: 'Workflow active-duration budget exhausted' } })).toMatchObject({ kind: 'timeout', confidence: 'high' })
    expect(classifyFailure({ status: 'blocked', error: 'Agent reached the total execution limit (3600000 ms)' })?.kind).toBe('timeout')
    expect(classifyFailure({ status: 'failed', error: { code: 'idle_timeout', message: 'Agent idle timeout: no tool call, reply or usage for 15 minutes' } })).toMatchObject({ kind: 'tool_inactivity', confidence: 'high' })
  })

  it('classifies process and lease losses as crash', () => {
    expect(classifyFailure({ status: 'failed', error: { code: 'lease_lost', message: 'Execution lease was lost' } })?.kind).toBe('crash')
    expect(classifyFailure({ status: 'failed', error: 'codex exited without a successful final result' })?.kind).toBe('crash')
  })

  it('never invents a cause: unmatched failures are unknown with low confidence', () => {
    const result = classifyFailure({ status: 'failed', error: 'Something odd happened', steps: steps({ reviewer: { status: 'failed', visits: 1 } }) })
    expect(result).toEqual({ kind: 'unknown', phase: 'reviewer', detail: 'Something odd happened', confidence: 'low', code: 'unknown', nodeId: 'reviewer', retryable: false, actor: 'person' })
    expect(classifyFailure({ status: 'failed' })).toEqual({ kind: 'unknown', confidence: 'low', code: 'unknown', retryable: false, actor: 'person' })
  })

  it('counts fixer turns as correction rounds, not the recipe bookkeeping nodes around them', () => {
    const result = classifyFailure({ status: 'failed', completion: { reasons: ['Fixer reported a host blocker (environment-variable): export API_TOKEN Evidence: missing'] }, steps: {
      'correction-context': { kind: 'condition', status: 'succeeded', visits: 1 }, 'correction-budget': { kind: 'condition', status: 'succeeded', visits: 1 },
      'begin-correction': { kind: 'assign', status: 'succeeded', visits: 1 }, fixer: { kind: 'role-turn', status: 'succeeded', visits: 1 },
      'correction-blocker': { kind: 'condition', status: 'succeeded', visits: 1 }, 'fixer-blocker-kind': { kind: 'condition', status: 'succeeded', visits: 1 },
      'fixer-blocked': { kind: 'end', status: 'succeeded', visits: 1 } } })
    expect(result).toMatchObject({ kind: 'environment', rounds: 1 })
  })
  it('reads the failing node of an engine 2 run from recentFailures', () => {
    const result = classifyFailure({
      status: 'failed',
      steps: { 'implement/fix': { kind: 'agent', status: 'failed', visits: 3 }, 'implement/verify': { kind: 'verify', status: 'succeeded', visits: 3 } },
      recentFailures: [{ nodePath: 'implement/fix', status: 'failed', visit: 3, error: { code: 'provider_request_error', message: 'connection dropped; lost its endpoint' } }],
    })
    expect(result).toMatchObject({ kind: 'crash', phase: 'implement/fix', rounds: 3 })
  })

  it('bounds the detail and only emits documented kinds', () => {
    const result = classifyFailure({ status: 'failed', error: 'x'.repeat(2000) })
    expect(result?.detail?.length).toBeLessThanOrEqual(280)
    expect(FAILURE_KINDS).toContain(result!.kind)
  })

  it('extracts reset hints only when the message carries a time', () => {
    expect(providerLimitReset('resets in 2 hours.')).toBe('in 2 hours')
    expect(providerLimitReset('no hint here')).toBeUndefined()
  })
})

describe('providerLimitReset', () => {
  it('reads the codex "try again at" wording and keeps the relative "in"', () => {
    expect(providerLimitReset('codex execution failed (exit 1). You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 3:32 AM.')).toBe('3:32 AM')
    expect(providerLimitReset("You've reached your usage limit. Try again in 2 hours.")).toBe('in 2 hours')
    expect(providerLimitReset("You've hit your session limit · resets 3am (Europe/Madrid)")).toBe('3am (Europe/Madrid)')
  })
})

describe('result fields', () => {
  it('adds the engine 2 classification only for failed or blocked states', () => {
    expect(definitionFailure({ status: 'succeeded' })).toEqual({})
    expect(definitionFailure({ status: 'failed', steps: { verify: { kind: 'verify', status: 'failed', visits: 1 } }, recentFailures: [{ nodePath: 'verify', status: 'failed', error: { code: 'verification_host_precondition', message: 'the toolchain is missing' } }] }))
      .toEqual({ failure: expect.objectContaining({ kind: 'environment', phase: 'verify', confidence: 'high' }) })
  })
  it('adds the engine 1 classification from the workflow state', () => {
    const state = { status: 'blocked', nextStep: 'fixer', error: 'Correction loop stopped: verification failed twice', steps: { fixer: { status: 'blocked', visits: 3 } } } as unknown as WorkflowState
    expect(failureField(state)).toEqual({ failure: expect.objectContaining({ kind: 'tests_failed', rounds: 3, resumablePhase: 'fixer' }) })
    expect(failureField({ ...state, status: 'succeeded' })).toEqual({})
    expect(failureField(null)).toEqual({})
  })
})

describe('structured output exhaustion', () => {
  it('is a resumable crash of the step, not an unknown cause', () => {
    // jupyter-nb: haiku's fixer called StructuredOutput five times with an invalid object.
    const failure = { nodePath: 'fixer', status: 'failed', error: { code: 'structured_output_retries', message: 'claude exhausted structured output retries.' } }
    const result = classifyFailure({ status: 'failed', steps: { fixer: { kind: 'role-turn', status: 'failed', visits: 1 } }, recentFailures: [failure], nextStep: 'fixer' })
    expect(result).toMatchObject({ kind: 'crash', confidence: 'high', phase: 'fixer', resumablePhase: 'fixer' })
    expect(result?.detail).toContain('claude model returned no valid result')
    expect(classifyFailure({ status: 'failed', error: 'codex exhausted structured output retries.' })).toMatchObject({ kind: 'crash', confidence: 'high' })
  })
})

describe('definition end-node failures (contract 5.15)', () => {
  // The completion a real Implement run (tetrisex #14) ended with: no error, a failure end node.
  const stalled = 'The developer made no changes while approved tasks are still incomplete. Incomplete: ["4.1 README: the visual-review note [manual] needs a browser check"]. Developer summary: 8 of 9 tasks are done.'
  const steps = { developer: { kind: 'role-turn', status: 'succeeded', visits: 2 }, 'implementation-stalled': { kind: 'end', status: 'succeeded', visits: 1 } }
  it('names incomplete tasks with the list the end reason carries and the end node as phase', () => {
    expect(definitionFailure({ status: 'failed', steps }, { ok: false, reasons: [stalled, 'unverified'] })).toEqual({ failure: {
      kind: 'incomplete_tasks', phase: 'implementation-stalled', detail: expect.stringContaining('approved tasks are still incomplete'),
      incompleteTasks: ['4.1 README: the visual-review note [manual] needs a browser check'], confidence: 'high',
      code: 'recipe_end', nodeId: 'implementation-stalled', retryable: false, actor: 'person' } })
    const exhausted = 'Implementation attempt limit reached (3/3) with approved tasks still incomplete. Incomplete: not a list. Developer summary: x'
    expect(classifyFailure({ status: 'failed', completion: { reasons: [exhausted] } })).toMatchObject({ kind: 'incomplete_tasks', confidence: 'high' })
    expect(classifyFailure({ status: 'failed', completion: { reasons: [exhausted] } })?.incompleteTasks).toBeUndefined()
  })
  it('takes the detail and phase of an incomplete-tasks end from the end reason, not a baseline the run moved past', () => {
    // android-kt: the baseline check could not start (gradle missing), the run went on, and the unblock
    // turn stopped on a decision. The baseline sentence was shown as the reason.
    const baseline = { nodePath: 'baseline', status: 'failed', error: { code: 'verification_failed', message: 'A verification command failed: Verification command could not start: `gradle` is not installed or not on PATH (spawn gradle ENOENT).' } }
    expect(classifyFailure({ status: 'failed', steps: { baseline: { kind: 'verify', status: 'failed', visits: 1 }, ...steps }, recentFailures: [baseline], completion: { reasons: [stalled] } })).toMatchObject({
      kind: 'incomplete_tasks', phase: 'implementation-stalled', detail: expect.stringContaining('approved tasks are still incomplete'), confidence: 'high' })
    const declined = 'Not implemented: the person declined this ticket. Reason: wrong repository'
    expect(classifyFailure({ status: 'failed', recentFailures: [baseline], completion: { reasons: [declined] } })).toMatchObject({ kind: 'spec_invalid', detail: expect.stringContaining('the person declined') })
  })
  it('names the open review issues and the fixer diagnosis when a correction stalls', () => {
    // The recipe's reason quotes the policy and the whole review JSON first; cut at the detail
    // limit it never reached what the reviewer still wanted.
    const review = { approved: false, summary: 'Code is fine but a {brace} and "quotes" inside', issues: ['No host verification covers the iOS Simulator build. Missing command: xcodebuild -scheme Habits build'], score: 82 }
    const reason = `Automatic correction made no candidate changes. Host verification is valid: true. Acceptance policy: approved == true; issues must be empty; score >= 70; type_correctness >= 60; pattern_adherence >= 60; test_coverage >= 60; security >= 75; architectural_alignment >= 60. Latest review findings: ${JSON.stringify(review)}. Fixer diagnosis: the review rejected only for host evidence; no file change can add it.`
    const result = classifyFailure({ status: 'failed', completion: { reasons: [reason] } })
    expect(result).toMatchObject({ kind: 'blocked', confidence: 'high' })
    expect(result?.detail).toContain('The reviewer still asks for: No host verification covers the iOS Simulator build. Missing command: xcodebuild -scheme Habits build.')
    expect(result?.detail).toContain('Fixer: the review rejected only for host evidence')
    expect(result?.detail).not.toContain('Acceptance policy')
  })
  it('names the open review issues when the correction limit is reached', () => {
    const reason = `Automatic correction limit reached (3/3). Acceptance policy: approved == true; issues must be empty. Latest review findings: ${JSON.stringify({ approved: false, issues: ['Delete src-tauri/Cargo.lock'] })}. Fixer diagnosis: kept the lockfile cargo regenerates.`
    const result = classifyFailure({ status: 'failed', completion: { reasons: [reason] } })
    expect(result).toMatchObject({ kind: 'blocked' })
    expect(result?.detail).toBe('Automatic corrections ran out. The reviewer still asks for: Delete src-tauri/Cargo.lock. Fixer: kept the lockfile cargo regenerates.')
  })
  it('maps every documented end reason to a known kind', () => {
    const cases: Array<[string, string]> = [
      ['The plan for change x still fails OpenSpec validation or the plan contract after 2 repair(s), so it was not implemented.', 'spec_invalid'],
      ['OpenSpec could not archive change x. The implementation was verified and reviewed.', 'spec_invalid'],
      ['Not implemented: the person declined this ticket for this repository. Reason: wrong repository', 'spec_invalid'],
      ['Automatic correction made no candidate changes. Host verification is valid: true.', 'blocked'],
      ['Automatic correction limit reached (3/3). Acceptance policy: approved == true', 'blocked'],
      ['Developer reported a host blocker (credential): log in Evidence: 401', 'environment'],
      ['Fixer reported a host blocker (network): allow npm Evidence: ENOTFOUND', 'environment'],
      ['Host blocker (toolchain): docker is missing Required action: install docker', 'environment'],
    ]
    for (const [reason, kind] of cases) expect(classifyFailure({ status: 'failed', completion: { reasons: [reason] } }), reason).toMatchObject({ kind, confidence: 'high' })
    expect(classifyFailure({ status: 'failed', completion: { reasons: ['unverified'], blocker: { kind: 'toolchain' } } })).toMatchObject({ kind: 'environment' })
    expect(classifyFailure({ status: 'failed', completion: { reasons: ['something new'] } })).toMatchObject({ kind: 'unknown', confidence: 'low' })
  })
})

describe('restart-interrupted attempts (owner_lost)', () => {
  const ownerLost = { nodePath: 'reviewer', status: 'interrupted', error: { code: 'owner_lost', message: 'Previous executor did not settle this attempt' } }
  const steps = { reviewer: { kind: 'role-turn', status: 'succeeded', visits: 3 }, 'correction-stalled': { kind: 'end', status: 'succeeded', visits: 1 } }
  it('explains a run that later ended at a failure end node by that end, not the attempt a restart cut off', () => {
    const result = classifyFailure({ status: 'failed', steps, recentFailures: [ownerLost], completion: { reasons: ['Automatic correction made no candidate changes. Host verification is valid: true.', 'unverified'] } })
    expect(result).toMatchObject({ kind: 'blocked', phase: 'correction-stalled', detail: expect.stringContaining('Automatic correction made no candidate changes') })
    expect(result?.detail).not.toMatch(/did not settle/)
  })
  it('prefers a real failed attempt over an older restart interruption', () => {
    const tests = { nodePath: 'fixer', status: 'failed', error: { code: 'tests_failed', message: 'Tests still fail after 3 rounds' } }
    expect(classifyFailure({ status: 'failed', recentFailures: [ownerLost, tests] })).toMatchObject({ phase: 'fixer', detail: expect.stringContaining('Tests still fail') })
  })
  it('still reports the interruption when it is the only signal', () => {
    expect(classifyFailure({ status: 'failed', recentFailures: [ownerLost] })).toMatchObject({ phase: 'reviewer', detail: expect.stringContaining('did not settle') })
  })
})

describe('workflow protocol failures (contract 5.16)', () => {
  // The step error engine 2 records when a role skipped its OpenSpec steps twice (benchmark S16/S17/S18).
  const message = 'Required OpenSpec role workflow was not executed: plan must execute openspec-ff-change (missing instructions tasks); the plan model (claude/haiku) skipped the required OpenSpec steps again after one corrective reminder'
  it('names the role, the model and the skipped steps, and resumes the role', () => {
    const result = classifyFailure({ status: 'failed', nextStep: 'architect', completion: { reasons: ['unverified'] },
      recentFailures: [{ nodePath: 'architect', status: 'failed', error: { code: 'openspec_workflow_omitted', message } }],
      steps: { architect: { kind: 'role-turn', status: 'failed', visits: 1 }, failed: { kind: 'end', status: 'succeeded', visits: 1 } } })
    expect(result).toEqual({ kind: 'workflow_protocol', phase: 'architect', role: 'plan', provider: 'claude', model: 'haiku', missingSteps: ['instructions tasks'],
      detail: 'The plan model (claude/haiku) skipped the required OpenSpec steps (instructions tasks) even after a corrective reminder.', resumablePhase: 'architect', confidence: 'high',
      code: 'workflow_protocol', nodeId: 'architect', retryable: true, actor: 'host' })
  })
  it('keeps a provider-qualified model id whole and reads an engine 1 run error without a model clause', () => {
    expect(classifyFailure({ status: 'failed', error: message.replace('claude/haiku', 'router/vendor/small-model') })).toMatchObject({ provider: 'router', model: 'vendor/small-model' })
    const legacy = classifyFailure({ status: 'failed', error: 'Required OpenSpec role workflow was not executed: architect must execute openspec-ff-change (missing load_skill, instructions tasks)', steps: steps({ architect: { status: 'failed', visits: 1 } }) })
    expect(legacy).toMatchObject({ kind: 'workflow_protocol', role: 'architect', missingSteps: ['load_skill', 'instructions tasks'], resumablePhase: 'architect', confidence: 'high' })
    expect(legacy?.provider).toBeUndefined()
    expect(legacy?.detail).toBe('The architect model skipped the required OpenSpec steps (load_skill, instructions tasks) even after a corrective reminder.')
  })
  it('uses the typed code alone when the message is not the documented sentence', () => {
    expect(classifyFailure({ status: 'failed', error: { code: 'openspec_workflow_omitted', message: 'something else' } }))
      .toMatchObject({ kind: 'workflow_protocol', detail: 'The model skipped the required OpenSpec steps even after a corrective reminder.' })
    expect(FAILURE_KINDS).toContain('workflow_protocol')
  })
})

describe('typed stop record (capability stopRecord, failureClassification 5)', () => {
  const failedAt = (nodePath: string, code: string, message: string, status = 'failed', attempt = 1) => ({ nodePath, status, attempt, visit: 1, error: { code, message } })

  it('has one record for every status that is not running, and none while the run runs', () => {
    expect(classifyStop({ status: 'running' })).toBeUndefined()
    expect(stopField({ status: 'running' })).toEqual({})
    for (const status of ['succeeded', 'paused', 'cancelled', 'failed', 'blocked', 'interrupted']) {
      const stop = classifyStop({ status })!
      expect(STOP_CODES).toContain(stop.code)
      expect(STOP_ACTORS).toContain(stop.actor)
      expect(typeof stop.retryable).toBe('boolean')
    }
  })

  it('keeps the enum closed: every code has a disposition, and unknown is never retried automatically', () => {
    for (const code of STOP_CODES) expect(STOP_ACTORS).toContain(stopDisposition(code).actor)
    expect(stopDisposition('unknown')).toEqual({ actor: 'person', retryable: false })
    expect(new Set(STOP_CODES).size).toBe(STOP_CODES.length)
  })

  it('names the success end and what a paused run waits for', () => {
    expect(classifyStop({ status: 'succeeded', completion: { ok: true, reasons: [] }, steps: { 'branch/ok': { kind: 'end', status: 'succeeded' }, done: { kind: 'end', status: 'succeeded' } } }))
      .toEqual({ code: 'succeeded', nodeId: 'done', retryable: false, actor: 'engine' })
    expect(classifyStop({ status: 'paused', pendingInterrupts: [{ kind: 'question', nodePath: 'ask' }] })).toEqual({ code: 'question', nodeId: 'ask', retryable: false, actor: 'person' })
    expect(classifyStop({ status: 'paused', pendingInterrupts: [{ kind: 'approval', nodePath: 'approve' }] })).toMatchObject({ code: 'question', cause: 'approval', actor: 'person' })
    expect(classifyStop({ status: 'paused', pendingInterrupts: [{ kind: 'host-task', nodePath: 'publish' }] })).toMatchObject({ code: 'host_task', nodeId: 'publish', actor: 'host' })
    expect(classifyStop({ status: 'paused', pause: { reason: 'budget' }, nextStep: 'review' })).toEqual({ code: 'paused', nodeId: 'review', retryable: true, actor: 'host', reason: 'budget' })
    // Engine 1: a pending question or approval.
    expect(classifyStop({ status: 'paused', pendingQuestion: { id: 'q' }, nextStep: 'architect' })).toMatchObject({ code: 'question', nodeId: 'architect' })
  })

  it('tells who cancelled', () => {
    expect(classifyStop({ status: 'cancelled', hint: { cancelledBy: 'person' } })).toEqual({ code: 'cancelled_by_person', retryable: false, actor: 'person', cause: 'aborted' })
    expect(classifyStop({ status: 'cancelled', hint: { cancelledBy: 'signal' } })).toMatchObject({ code: 'cancelled_by_signal', actor: 'host', retryable: false })
    // Without the stopping process's fact the conservative reading is a signal, never a person's decision.
    expect(classifyStop({ status: 'cancelled' })).toMatchObject({ code: 'cancelled_by_signal' })
  })

  it.each([
    ['idle_timeout', 'Agent produced no output for 900000 ms (idle timeout)', 'idle_timeout', 'host', true],
    ['timeout', 'Agent reached the total execution limit (3600000 ms)', 'total_timeout', 'host', true],
    ['output_limit', 'CLI output exceeded 8 MiB', 'output_limit', 'host', true],
    ['provider_unavailable', 'codex execution failed (exit 1). workspace routing discovery failed', 'provider_unavailable', 'provider', true],
    ['provider_execution_error', 'claude execution failed (exit 1). Internal error', 'provider_execution_error', 'provider', true],
    ['provider_request_error', 'Provider request failed with HTTP 500', 'provider_execution_error', 'provider', true],
    ['incomplete_response', 'codex exited without a successful final result', 'incomplete_response', 'provider', true],
    ['provider_limit', 'claude usage limit reached (five_hour window, resets 2026-11-18T03:00:00.000Z).', 'provider_limit', 'provider', true],
    ['launch_failed', 'claude execution failed (exit 1). The provider did not report a diagnostic.', 'launch_failed', 'provider', true],
    ['provider_auth', 'claude execution failed (exit 1). Not logged in · Please run /login', 'provider_auth', 'person', false],
    ['provider_configuration', 'codex execution failed (exit 1). Untrusted project-local configuration is disabled.', 'provider_configuration', 'person', false],
    ['provider_spawn_error', 'Cannot launch gemini: spawn gemini ENOENT', 'provider_configuration', 'person', false],
    ['missing_credential', 'Credential environment variable LOCAL_KEY is not set', 'provider_configuration', 'person', false],
    ['provider_capability_unsupported', 'Gemini architect/reviewer roles require --admin-policy support', 'provider_configuration', 'person', false],
    ['max_turns', 'claude reached the configured limit of 5 turns for reviewer.', 'max_turns', 'person', false],
    ['invalid_role_output', 'Invalid structured role response: data must NOT have additional properties', 'invalid_role_output', 'host', true],
    ['structured_output_retries', 'claude exhausted structured output retries.', 'invalid_role_output', 'host', true],
    ['openspec_workflow_omitted', 'Required OpenSpec role workflow was not executed', 'workflow_protocol', 'host', true],
    ['invalid_definition', 'Cannot compile an invalid definition', 'definition_invalid', 'host', false],
    ['invalid_piece_outcome', 'Piece review returned undeclared outcome maybe', 'definition_invalid', 'host', false],
    ['lease_lost', 'Execution lease was lost', 'lease_lost', 'host', true],
    ['recover_required', 'An interrupted write requires recovery', 'recover_required', 'host', true],
    ['budget_exhausted', 'No budget remains for another role invocation', 'budget_exhausted', 'person', false],
    ['recursion_limit', 'Maximum global node visits reached', 'budget_exhausted', 'person', false],
    ['retry_exhausted', 'Maximum physical attempts reached for this visit', 'retry_exhausted', 'person', false],
    ['verification_failed', 'Verification failed', 'verification_failed', 'person', false],
    ['verification_host_precondition', 'Verification cannot run in this environment', 'verification_environment', 'person', false],
    ['verification_timeout', 'Verification command timed out', 'verification_timeout', 'host', true],
    ['completion_missing', 'Graph stopped without a durable completion or pending interruption', 'engine_error', 'host', false],
  ] as const)('types a failed node from its error code: %s', (code, message, expected, actor, retryable) => {
    const stop = classifyStop({ status: 'failed', recentFailures: [failedAt('review', code, message, 'failed', 2)], steps: { review: { kind: 'role-turn', status: 'failed', visits: 1 } } })
    expect(stop).toMatchObject({ code: expected, nodeId: 'review', attempt: 2, actor, retryable })
    // The raw code is kept when it is another word, so nothing is lost by the mapping.
    if (expected !== code) expect(stop!.cause).toBe(code)
    else expect(stop!.cause).toBeUndefined()
    // The failure record carries the same typed cause next to its version-4 fields.
    expect(classifyFailure({ status: 'failed', recentFailures: [failedAt('review', code, message, 'failed', 2)] })).toMatchObject({ code: expected, nodeId: 'review', attempt: 2, actor, retryable })
  })

  it('reads a provider sentence only where no typed code exists (limit, sign-in, configuration, outage)', () => {
    expect(stopCodeOfError('provider_execution_error', "codex execution failed (exit 1). You've hit your usage limit. Try again at 3am.")).toBe('provider_limit')
    expect(stopCodeOfError('provider_execution_error', 'claude execution failed (exit 1). Not logged in · Please run /login')).toBe('provider_auth')
    expect(stopCodeOfError('provider_execution_error', 'kimi execution failed (exit 1). MOONSHOT_API_KEY is not set')).toBe('provider_configuration')
    expect(stopCodeOfError('provider_execution_error', 'codex execution failed (exit 1). stream disconnected before completion')).toBe('provider_unavailable')
    expect(stopCodeOfError('provider_execution_error', 'codex execution failed (exit 1). something else')).toBe('provider_execution_error')
    // A typed code is never overridden by words in its message.
    expect(stopCodeOfError('idle_timeout', 'the log mentions a rate limit exceeded and Not logged in')).toBe('idle_timeout')
    expect(stopCodeOfError('invalid_role_output', 'review says: 503 Service Unavailable')).toBe('invalid_role_output')
    expect(stopCodeOfError('some_future_code', 'whatever')).toBe('unknown')
  })

  it('treats the Codex project-configuration sentence as the cause only when it is not a warning', () => {
    // Codex prints the warning on every start of a project with a local configuration; a real failure follows it.
    expect(isProviderConfigurationError('provider_execution_error', 'codex execution failed (exit 1). warning: Untrusted project-local configuration is disabled. Run `codex exec --trust`')).toBe(false)
    expect(isProviderConfigurationError('provider_execution_error', 'codex execution failed (exit 1). Untrusted project-local configuration is disabled. Run `codex exec --trust`')).toBe(true)
    expect(isDeterministicProviderFailure('provider_execution_error', 'claude execution failed (exit 1). Invalid API key')).toBe(true)
    expect(isDeterministicProviderFailure('provider_execution_error', 'claude execution failed (exit 1). The provider did not report a diagnostic.')).toBe(false)
    expect(isDeterministicProviderFailure('missing_credential', 'Credential environment variable LOCAL_KEY is not set')).toBe(true)
    expect(isDeterministicProviderFailure('provider_unavailable', 'codex execution failed (exit 1). 503 Service Unavailable')).toBe(false)
  })

  it('keeps an interrupted write resumable by the host, with the cause that cut it', () => {
    const interrupted = { status: 'interrupted', error: { code: 'idle_timeout', message: 'Agent produced no output for 900000 ms (idle timeout)' },
      recentFailures: [failedAt('developer', 'idle_timeout', 'Agent produced no output for 900000 ms (idle timeout)', 'interrupted', 1)] }
    expect(classifyStop(interrupted)).toEqual({ code: 'idle_timeout', nodeId: 'developer', attempt: 1, retryable: true, actor: 'host', detail: 'Agent produced no output for 900000 ms (idle timeout)' })
    // The next resume without an authorized recovery names the same node.
    expect(classifyStop({ status: 'interrupted', error: { code: 'recover_required', message: 'An interrupted write requires recovery' }, recentFailures: interrupted.recentFailures }))
      .toMatchObject({ code: 'recover_required', nodeId: 'developer', attempt: 1, retryable: true, actor: 'host' })
    expect(classifyStop({ status: 'interrupted', recentFailures: [failedAt('developer', 'owner_lost', 'Previous executor did not settle this attempt', 'interrupted')] }))
      .toMatchObject({ code: 'lease_lost', cause: 'owner_lost', nodeId: 'developer', retryable: true })
    // A usage limit interrupts the step: retryable after the reset, and the provider is who must recover.
    expect(classifyStop({ status: 'interrupted', error: { code: 'provider_limit', message: 'claude usage limit reached (five_hour window, resets 2026-11-18T03:00:00.000Z).' } }))
      .toMatchObject({ code: 'provider_limit', actor: 'provider', retryable: true })
    // An interruption never makes a person's problem retryable.
    expect(classifyStop({ status: 'interrupted', error: { code: 'provider_auth', message: 'claude execution failed (exit 1). Not logged in' } })).toMatchObject({ code: 'provider_auth', retryable: false, actor: 'person' })
  })

  it('passes a recipe end through: its node, its declared reason and a typed code when the recipe gives one', () => {
    const end = (id: string) => ({ developer: { kind: 'role-turn', status: 'succeeded', visits: 1 }, [id]: { kind: 'end', status: 'succeeded', visits: 1 } })
    expect(classifyStop({ status: 'failed', steps: end('scope-decision'), completion: { ok: false, reasons: ['The review found changes nobody asked for; the person decides.', 'unverified'] } }))
      .toEqual({ code: 'scope_decision', nodeId: 'scope-decision', retryable: false, actor: 'person', reason: 'The review found changes nobody asked for; the person decides.', detail: 'The review found changes nobody asked for; the person decides.' })
    expect(classifyStop({ status: 'failed', steps: end('correction-exhausted'), completion: { ok: false, reasons: ['Automatic correction limit reached (3/3).'] } }))
      .toMatchObject({ code: 'budget_stop', nodeId: 'correction-exhausted', reason: 'Automatic correction limit reached (3/3).', actor: 'person' })
    expect(classifyStop({ status: 'failed', steps: end('declined'), completion: { ok: false, reasons: ['Not implemented: the person declined this ticket.'] } }))
      .toMatchObject({ code: 'recipe_end', nodeId: 'declined', reason: 'Not implemented: the person declined this ticket.' })
    // The end's typed declaration wins over its node id.
    expect(classifyStop({ status: 'failed', steps: end('stopped'), completion: { ok: false, reasons: ['Cost cap reached.'], stopCode: 'budget_stop' } })).toMatchObject({ code: 'budget_stop', nodeId: 'stopped', reason: 'Cost cap reached.' })
    expect(classifyStop({ status: 'failed', steps: end('stopped'), completion: { ok: false, reasons: ['Policy: no delivery on Fridays.'], stopCode: 'policy_end' } })).toMatchObject({ code: 'policy_end' })
    // A code the contract does not list is not trusted.
    expect(classifyStop({ status: 'failed', steps: end('stopped'), completion: { ok: false, reasons: ['x'], stopCode: 'succeeded' } })).toMatchObject({ code: 'recipe_end' })
    expect(classifyStop({ status: 'failed', steps: end('developer-blocked'), completion: { ok: false, reasons: ['Developer reported a host blocker (toolchain)'], blocker: { kind: 'toolchain' } } }))
      .toMatchObject({ code: 'host_blocker', nodeId: 'developer-blocked', actor: 'person' })
    // A long reason is bounded, never dropped.
    const long = classifyStop({ status: 'failed', steps: end('declined'), completion: { ok: false, reasons: ['x'.repeat(5000)] } })!
    expect(long.reason!.length).toBe(600)
  })

  it('types a run that ended on a failed node with no route, and an unverified end', () => {
    // The compiler's implicit completion carries the node's own error code as its reason.
    expect(classifyStop({ status: 'failed', completion: { ok: false, reasons: ['invalid_role_output'] }, recentFailures: [failedAt('review', 'invalid_role_output', 'Invalid structured role response: missing object')] }))
      .toMatchObject({ code: 'invalid_role_output', nodeId: 'review', attempt: 1 })
    expect(classifyStop({ status: 'failed', completion: { ok: false, reasons: ['condition_error:gate'] } })).toMatchObject({ code: 'definition_invalid', cause: 'invalid_definition' })
    expect(classifyStop({ status: 'failed', steps: { done: { kind: 'end', status: 'succeeded' } }, completion: { ok: false, reasons: ['unverified'] } }))
      .toMatchObject({ code: 'verification_failed', cause: 'unverified', nodeId: 'done' })
    // A success end that refused a candidate changed after its reviewed archive: typed, not a sentence.
    expect(classifyStop({ status: 'failed', steps: { done: { kind: 'end', status: 'succeeded' } }, completion: { ok: false, reasons: ['unreviewed_after_archive'] } }))
      .toMatchObject({ code: 'verification_failed', cause: 'unreviewed_after_archive', actor: 'person', retryable: false })
    // A node that failed and was routed to a plain failure end keeps the node's typed cause.
    expect(classifyStop({ status: 'failed', steps: { failed: { kind: 'end', status: 'succeeded' } }, completion: { ok: false, reasons: ['unverified'] },
      recentFailures: [failedAt('architect', 'launch_failed', 'claude execution failed (exit 1). The provider did not report a diagnostic.')] })).toMatchObject({ code: 'launch_failed', nodeId: 'architect' })
  })

  it('types the verify node\'s own no-progress stop with its node, attempt and message', () => {
    const message = 'Verification failed three times on the same unchanged candidate. Stopping automatic corrections: `npm test` keeps failing (AssertionError: expected 1 to be 2).'
    // A definition that does not route verify's `failed` outcome: the compiler's implicit completion.
    const stop = classifyStop({ status: 'failed', completion: { ok: false, reasons: ['verification_no_progress'] }, recentFailures: [failedAt('verify', 'verification_no_progress', message)] })!
    expect(stop).toMatchObject({ code: 'verification_failed', nodeId: 'verify', attempt: 1, cause: 'verification_no_progress', actor: 'person', retryable: false })
    expect(stop.detail).toContain('`npm test` keeps failing')
    expect(stop).not.toHaveProperty('reason')
    // The version 5 fields of the failure record carry the same code.
    expect(classifyFailure({ status: 'failed', completion: { ok: false, reasons: ['verification_no_progress'] }, recentFailures: [failedAt('verify', 'verification_no_progress', message)] })).toMatchObject({ code: 'verification_failed' })
    // An archive that found another candidate than the reviewed one, and a host task without a verified candidate.
    expect(classifyStop({ status: 'failed', completion: { ok: false, reasons: ['candidate_changed'] }, recentFailures: [failedAt('archive', 'candidate_changed', 'Candidate changed while preparing the OpenSpec archive')] }))
      .toMatchObject({ code: 'verification_failed', nodeId: 'archive', attempt: 1, cause: 'candidate_changed' })
    expect(stopCodeOfError('unverified_candidate')).toBe('verification_failed')
    // The decider's own bound is a policy end, and a failed OpenSpec command or host task is the host's or the person's to repair.
    expect(classifyStop({ status: 'failed', completion: { ok: false, reasons: ['no_progress'] }, recentFailures: [failedAt('decide', 'no_progress', 'The candidate did not change across the allowed continue decisions')] }))
      .toMatchObject({ code: 'policy_end', nodeId: 'decide', attempt: 1, cause: 'no_progress', actor: 'person' })
    expect(stopCodeOfError('openspec_command_failed', 'openspec archive failed')).toBe('host_blocker')
    expect(stopCodeOfError('host_task_failed')).toBe('host_blocker')
  })

  it('keeps the node and the attempt of a failed node whose code it does not know', () => {
    // A single reason that is the failing attempt's own error code is the compiler's implicit completion, never a recipe's sentence.
    const stop = classifyStop({ status: 'failed', completion: { ok: false, reasons: ['some_future_code'] }, recentFailures: [failedAt('custom', 'some_future_code', 'The custom piece could not finish its work')] })!
    expect(stop).toMatchObject({ code: 'unknown', nodeId: 'custom', attempt: 1, cause: 'some_future_code', detail: 'The custom piece could not finish its work' })
    expect(stop).not.toHaveProperty('reason')
    // A sentence an end node declares stays a recipe end, whatever failed earlier in the run.
    expect(classifyStop({ status: 'failed', steps: { stopped: { kind: 'end', status: 'succeeded' } }, completion: { ok: false, reasons: ['The person stopped the run.'] },
      recentFailures: [failedAt('custom', 'some_future_code', 'The custom piece could not finish its work')] })).toMatchObject({ code: 'recipe_end', nodeId: 'stopped', reason: 'The person stopped the run.' })
  })

  it('knows every error code a piece can end its node with', () => {
    // Every typed code in the piece sources and in the helpers a piece runs through (params validation, output
    // bounding, templates and expressions): as the `code` of a result error or of a thrown EngineError.
    const engine = path.join(path.dirname(fileURLToPath(import.meta.url)), 'engine')
    const sources = [...readdirSync(path.join(engine, 'pieces')).filter(name => name.endsWith('.ts') && !name.endsWith('.test.ts')).map(name => path.join(engine, 'pieces', name)),
      ...['piece-registry.ts', 'output.ts', 'expressions.ts', 'regex.ts'].map(name => path.join(engine, name))]
    const codes = new Map<string, string>()
    for (const file of sources) for (const match of readFileSync(file, 'utf8').matchAll(/(?:\bcode: |EngineError\()'([a-z][a-z0-9_]*)'/g)) codes.set(match[1]!, path.basename(file))
    // The scan reads real sources: the codes this change typed are among them.
    for (const code of ['verification_no_progress', 'no_progress', 'candidate_changed', 'unverified_candidate', 'openspec_command_failed', 'openspec_invalid_output', 'host_task_failed', 'invalid_piece_params']) expect(codes.has(code), code).toBe(true)
    expect(codes.size).toBeGreaterThan(30)
    // Codes of the registry's own construction (a programming error at start-up, never a node's stop).
    const notAStop = new Set(['duplicate_piece', 'invalid_piece'])
    const unknown = [...codes].filter(([code]) => !notAStop.has(code) && stopCodeOfError(code) === 'unknown').map(([code, file]) => `${code} (${file})`)
    expect(unknown).toEqual([])
  })

  it('honours the stopping process\'s typed fact over the generic code', () => {
    // The engine's own duration budget aborts with code `timeout`; it is a budget stop, not a role turn's limit.
    expect(classifyStop({ status: 'failed', error: { code: 'timeout', message: 'Workflow active-duration budget exhausted' }, hint: { code: 'budget_exhausted' } }))
      .toMatchObject({ code: 'budget_exhausted', actor: 'person', retryable: false })
  })

  it('marks a cause read from text as read, and never invents one', () => {
    // Engine 1 reports a sentence, not a code: the family is read from it and the record says so.
    expect(classifyStop({ status: 'failed', error: 'Correction loop stopped: verification failed again', steps: { fixer: { status: 'failed', visits: 2 } } }))
      .toMatchObject({ code: 'verification_failed', cause: 'text:tests_failed', nodeId: 'fixer' })
    expect(classifyStop({ status: 'failed', error: 'Something odd happened' })).toEqual({ code: 'unknown', retryable: false, actor: 'person', detail: 'Something odd happened' })
    expect(classifyStop({ status: 'failed', error: { code: 'piece_failed', message: 'Something odd happened' } })).toMatchObject({ code: 'unknown', cause: 'piece_failed', retryable: false, actor: 'person' })
  })

  it('does not blame an attempt a restart cut when the run later failed for its own reason', () => {
    const stop = classifyStop({ status: 'failed', recentFailures: [failedAt('review', 'provider_unavailable', 'codex execution failed (exit 1). 503 Service Unavailable'), failedAt('developer', 'owner_lost', 'Previous executor did not settle this attempt', 'interrupted')] })
    expect(stop).toMatchObject({ code: 'provider_unavailable', nodeId: 'review' })
  })
})

/**
 * Structured failure classification (contract 5.8, capability `failureClassification`).
 *
 * A terminal `failed` or `blocked` run reports WHY it stopped in one typed record so a host
 * can offer a remedy without parsing prose. The classifier is a pure function of signals the
 * run already produced (status, the failing step, error codes and messages); it never invents
 * a cause. Anything it cannot tie to a documented signal is `unknown` with `confidence: 'low'`.
 *
 * Version 5 adds the typed cause (`code`, `nodeId`, `attempt`, `retryable`, `actor`) and the
 * stop record of every stopped run, whatever its status (`classifyStop`, capability `stopRecord`).
 */
export const FAILURE_KINDS = ['tests_failed', 'provider_limit', 'provider_unavailable', 'environment', 'blocked', 'timeout', 'tool_inactivity', 'crash', 'incomplete_tasks', 'spec_invalid', 'workflow_protocol', 'unknown'] as const
export type FailureKind = (typeof FAILURE_KINDS)[number]
export const FAILURE_CONFIDENCE = ['high', 'low'] as const

export interface FailureClassification {
  kind: FailureKind
  /** The step (engine 1) or node path (engine 2) that stopped the run. */
  phase?: string
  /** Correction rounds the run spent before it stopped (visits of the correction step). */
  rounds?: number
  /** `provider_limit` only: the provider's own wording of when it resets ("3am (Europe/Madrid)"), never reformatted. */
  resetAt?: string
  /** `provider_limit` only: ISO-8601 reset time reported by the provider's typed usage-limit event (contract 5.14). */
  resetsAt?: string
  /** One short plain sentence taken from the run's own error; bounded, redacted upstream. */
  detail?: string
  /** The step a `runtime resume` continues from, when resuming can help. */
  resumablePhase?: string
  /** `incomplete_tasks` only (contract 5.15): the approved tasks still unticked, as the run named them. */
  incompleteTasks?: string[]
  /** `workflow_protocol` only (contract 5.16): the role whose turn skipped the required OpenSpec steps. */
  role?: string
  /** `workflow_protocol` only (contract 5.16): the provider and, when configured, the model that skipped them. */
  provider?: string
  model?: string
  /** `workflow_protocol` only (contract 5.16): the skipped steps (`load_skill`, `instructions tasks|apply`). */
  missingSteps?: string[]
  confidence: (typeof FAILURE_CONFIDENCE)[number]
  /**
   * Typed cause (version 5, capability `stopRecord`): the same `code`, `nodeId`, `attempt`,
   * `retryable` and `actor` as the run's stop record (`classifyStop`). `kind` stays the coarse
   * family an older host maps; these fields are additive and a host that ignores them loses nothing.
   */
  code?: StopCode
  nodeId?: string
  attempt?: number
  retryable?: boolean
  actor?: StopActor
}

export interface FailureSignals {
  status: string
  /** Run-level error: engine 1 sends a string, engine 2 `{code, message}`. */
  error?: unknown
  /** Engine 1 step records or engine 2 compact step map, keyed by step id / node path. */
  steps?: Record<string, { status?: unknown; visits?: unknown; error?: unknown; kind?: unknown } | undefined>
  /** Engine 2 `recentFailures`, newest first. */
  recentFailures?: Array<{ nodePath?: unknown; status?: unknown; visit?: unknown; attempt?: unknown; error?: unknown; /** A later attempt of the same turn continued this one (capability `writeTurnRecovery`): never the cause of a stop. */ continued?: unknown } | undefined>
  nextStep?: unknown
  /** Engine 2 completion of a run that ended at a failure `end` node (contract 5.15): its reasons and host blocker. */
  completion?: { ok?: unknown; reasons?: unknown; blocker?: unknown; stopCode?: unknown } | null
}

const DETAIL_LIMIT = 280
/** A stall names the reviewer's open issues: room for two of them. */
const STALL_DETAIL_LIMIT = 900
const text = (value: unknown): string => typeof value === 'string' ? value : ''

function messageOf(error: unknown): { code: string; message: string } {
  if (typeof error === 'string') return { code: '', message: error }
  if (error && typeof error === 'object') {
    const record = error as { code?: unknown; message?: unknown }
    return { code: text(record.code), message: text(record.message) }
  }
  return { code: '', message: '' }
}

/** The provider's own "resets 3am (Europe/Madrid)" hint, when the message carries one. */
const RESETS = /\b(?:resets?|try again)\s+(?:at\s+)?((?:in\s+)?[^\n·(]*?\d[^\n·(]*?)(\s*\([^)]*\))?(?=\s*(?:\(error|[.,;]\s|\n|$))/i
export function providerLimitReset(message: string): string | undefined {
  const match = RESETS.exec(message)
  if (!match) return undefined
  const value = `${match[1].trim()}${match[2] ? ` ${match[2].trim()}` : ''}`.trim().replace(/[.,;:]+$/, '')
  return value && value.length <= 80 ? value : undefined
}

const PROVIDER_LIMIT = /\byou(?:'|’)?ve (?:hit|reached) your (?:session|usage|weekly|daily|monthly|plan)?\s*limit\b|\berror type rate_limit\b|\bHTTP 429\b|\b429 Too Many Requests\b|\brate[ _-]?limit(?:ed|s)? (?:exceeded|reached|hit)\b|\brate_limit_error\b|\binsufficient_quota\b|\busage limit (?:reached|exceeded)\b|\bRESOURCE_EXHAUSTED\b|\bquota (?:exceeded|exhausted)\b/i
/**
 * A provider refused the turn on its usage limit (typed `provider_limit`, or
 * the provider's own sentence on an execution failure). Nothing about the
 * work is wrong: the step must be retried after the reset, never routed to
 * the workflow's failure end.
 */
export function isProviderLimitError(code: string, message: string): boolean {
  return code === 'provider_limit' || (code === 'provider_execution_error' && PROVIDER_LIMIT.test(message))
}
/**
 * The provider's service, or the network to it, failed for a moment (contract 5.17):
 * Codex's account routing discovery, a dropped stream, a 5xx or an overloaded API.
 * Only the provider CLI's own failure sentence is read, never verification output.
 * Nothing about the work is wrong; the same step can run again after a short wait.
 */
export const PROVIDER_UNAVAILABLE_TEXT = /\bworkspace routing discovery (?:failed|timed out|cancelled)\b|\bstream disconnected before completion\b|\berror sending request for url\b|\bexceeded retry limit, last status: 5\d\d\b|\b(?:500 Internal Server Error|502 Bad Gateway|503 Service Unavailable|504 Gateway Time-?out)\b|\boverloaded_error\b|\bAPI Error: 5\d\d\b|\bConnection (?:reset|closed) by (?:peer|remote)\b|\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN)\b/i
/** A provider CLI's failure the classifier and executor treat as a transient outage. */
export function isProviderUnavailableError(code: string, message: string): boolean {
  if (code === 'provider_unavailable') return true
  if (isProviderLimitError(code, message) || PROVIDER_AUTH_TEXT.test(message)) return false
  return (code === 'provider_execution_error' || /\bexecution failed\b/.test(message)) && PROVIDER_UNAVAILABLE_TEXT.test(message)
}
/**
 * The sentence the CLI executor adds to an outage it already waited for (its own bounded
 * retries are spent). The engine's node retry reads it so the same outage is never waited
 * for by two layers; an outage that cut a turn mid-work carries no such sentence.
 */
export function outageRetriesSpentNote(retries: number): string { return ` The provider stayed unavailable through ${retries} ${retries === 1 ? 'retry' : 'retries'}.` }
const OUTAGE_RETRIES_SPENT = /\bThe provider stayed unavailable through \d+ retr(?:y|ies)\./
export function outageRetriesSpent(code: string, message: string): boolean {
  return code === 'provider_unavailable' && OUTAGE_RETRIES_SPENT.test(message)
}
/** `… usage limit reached (five_hour window, resets 2026-11-18T03:00:00.000Z)` written by the CLI executor. */
const TYPED_RESET = /usage limit reached \([^)]*?\bresets (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\)/
/** The provider CLI is signed out or its credentials expired: the person must sign in again; retrying cannot help. */
const PROVIDER_AUTH_TEXT = /Failed to authenticate|workspace routing discovery unauthorized|workspace routing requires a ChatGPT account|Run `?claude auth login|Please run \/login|Invalid API key|authentication_error|OAuth token (?:has )?expired|Not logged in|codex login/i
const ENVIRONMENT_CODES = new Set(['verification_host_precondition', 'verification_nondeterministic_output', 'verification_execution_error'])
const ENVIRONMENT_TEXT = /Verification cannot run in this environment|Verification output is not deterministic|\(verification_nondeterministic_output\)|setup command .* failed|could not undo them|outside the repository scope/i
// A verification command stopped by its own limits is not the agent going quiet, whatever words the stop reason uses.
const VERIFICATION_TIMEOUT_TEXT = /Verification command (?:timed out|produced no output)|verification deadline exhausted/i
const IDLE_CODES = new Set(['idle_timeout'])
const IDLE_TEXT = /\bidle timeout\b|no tool call, reply or usage for|no output for \d/i
const TIMEOUT_CODES = new Set(['timeout', 'verification_timeout'])
const TIMEOUT_TEXT = /total execution limit|active-duration budget exhausted|execution timed out|reached its time budget/i
const STRUCTURED_OUTPUT_CODE = 'structured_output_retries'
const STRUCTURED_OUTPUT_TEXT = /exhausted structured output retries/i
const CRASH_CODES = new Set(['lease_lost', 'storage_corrupt', 'provider_request_error', 'incomplete_response', 'terminal_conflict'])
const CRASH_TEXT = /execution failed \(exit \d+\)|exited without a successful final result|lost its endpoint|process exited|\bcrashed\b|\bSIGKILL\b|\bSIGSEGV\b/i
const TESTS_TEXT = /Correction loop stopped: .*(?:verif|check|test|fail)|verification (?:failed|did not pass)|failing (?:tests|checks)|(?:tests?|checks?) (?:are |is )?failing|(?:tests?|checks?) failed/i
const BLOCKED_CODES = new Set(['baseline_characterization_failed', 'budget_exhausted', 'retry_exhausted', 'recover_required', 'recovery_ambiguous'])
const BLOCKED_TEXT = /correction limit reached|continuation limit reached|reviewer rejected the same change|could not make progress|Run budget is exhausted|\(baseline_characterization_failed\)/i
const BOOKKEEPING_STEP_KINDS = new Set(['condition', 'assign', 'end', 'join', 'verify', 'question'])
const CORRECTION_STEP = /(?:^|[/.:])(?:fixer|fix|correct)/i
// End-node reasons of a definition's failure exits (contract 5.15). The sentences are the
// documented end reasons of the implementation recipes, not guesses at free prose.
const INCOMPLETE_TEXT = /approved tasks (?:are )?still incomplete|tasks? (?:are |is )?still (?:incomplete|unchecked)|incomplete_tasks/i
const SPEC_INVALID_TEXT = /Not implemented: the person declined this ticket|still fails OpenSpec validation|fails? the plan contract|OpenSpec could not archive change/i
const HOST_BLOCKER_TEXT = /\b(?:Developer|Fixer|Unblock) reported a host blocker\b|^Host blocker \(/im
const STALLED_TEXT = /Implementation attempt limit reached|Automatic correction made no candidate changes/i
const TASK_LIMIT = 20, TASK_TEXT_LIMIT = 300
// A role ended its turn (and its corrective turn) without the required OpenSpec workflow
// steps (contract 5.16). Core writes this sentence; the trailing model clause is 5.16+.
const WORKFLOW_PROTOCOL_CODE = 'openspec_workflow_omitted'
const WORKFLOW_PROTOCOL_TEXT = /Required OpenSpec role workflow was not executed: (\S+) must execute \S+ \(missing ([^)]*)\)(?:; the \S+ model \(([^)/\s]+)(?:\/([^)\s]+))?\))?/

/** The role, skipped steps and model a workflow-protocol failure names, with a plain detail sentence. */
function workflowProtocol(haystack: string): Partial<FailureClassification> {
  const match = WORKFLOW_PROTOCOL_TEXT.exec(haystack)
  if (!match) return { detail: 'The model skipped the required OpenSpec steps even after a corrective reminder.' }
  const [, role, missing, provider, model] = match
  const missingSteps = missing!.split(',').map(item => item.trim()).filter(Boolean).slice(0, 4)
  const who = provider ? ` (${provider}${model ? '/' + model : ''})` : ''
  return { role, ...(provider ? { provider } : {}), ...(model ? { model } : {}), ...(missingSteps.length ? { missingSteps } : {}),
    detail: detailOf(`The ${role} model${who} skipped the required OpenSpec steps${missingSteps.length ? ` (${missingSteps.join(', ')})` : ''} even after a corrective reminder.`) }
}

/** The `Incomplete: [...]` list an end reason carries (a JSON array of task texts), bounded. */
function incompleteTasksOf(message: string): string[] | undefined {
  const start = message.indexOf('Incomplete: [')
  if (start < 0) return undefined
  const from = start + 'Incomplete: '.length
  // A task text may itself contain "]": try each closing bracket until the array parses.
  for (let end = message.indexOf(']', from); end >= 0; end = message.indexOf(']', end + 1)) {
    let value: unknown
    try { value = JSON.parse(message.slice(from, end + 1)) } catch { continue }
    if (!Array.isArray(value)) return undefined
    const tasks = value.filter((item): item is string => typeof item === 'string' && item.trim() !== '').slice(0, TASK_LIMIT).map(item => item.trim().slice(0, TASK_TEXT_LIMIT))
    return tasks.length ? tasks : undefined
  }
  return undefined
}

/** The provider's own words for the outage, bounded ("workspace routing discovery failed"). */
function providerUnavailableCause(haystack: string): string {
  const match = PROVIDER_UNAVAILABLE_TEXT.exec(haystack)
  const provider = /\b(claude|codex|gemini|kimi) execution failed\b/i.exec(haystack)?.[1]?.toLowerCase()
  const words = match ? match[0] : 'a transient service error'
  return provider ? `${provider}: ${words}` : words
}

/** The failure `end` node a definition stopped at, from the compact step map (`kind: 'end'`). */
function endNodeOf(steps: FailureSignals['steps']): string | undefined {
  for (const [id, step] of Object.entries(steps ?? {})) if (step && step.kind === 'end' && text(step.status) === 'succeeded') return id
  return undefined
}

function detailOf(message: string, limit = DETAIL_LIMIT): string | undefined {
  const flat = message.replace(/\s+/g, ' ').trim()
  if (!flat) return undefined
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat
}

/** The first JSON object in `text` starting at `from` (balanced braces, strings respected). */
function jsonObjectAt(text: string, from: number): Record<string, unknown> | undefined {
  const start = text.indexOf('{', from)
  if (start < 0) return undefined
  let depth = 0, inString = false
  for (let index = start; index < text.length; index++) {
    const char = text[index]
    if (inString) { if (char === '\\') index++; else if (char === '"') inString = false; continue }
    if (char === '"') inString = true
    else if (char === '{') depth++
    else if (char === '}' && --depth === 0) {
      try { const value = JSON.parse(text.slice(start, index + 1)) as unknown; return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined } catch { return undefined }
    }
  }
  return undefined
}

/**
 * A stalled correction's reason carries the policy, the whole review JSON and the fixer's
 * diagnosis; cut at the detail limit it read "…Acceptance policy: approved == true; issues must
 * be empty; … Latest r…" and never said what was still wanted. The person needs the reviewer's
 * open issues and why the fixer changed nothing.
 */
function stallDetail(ended: string): string | undefined {
  const marker = ended.indexOf('Latest review findings:')
  if (marker < 0) return undefined
  const review = jsonObjectAt(ended, marker)
  const issues = Array.isArray(review?.issues) ? review!.issues.filter((item): item is string => typeof item === 'string' && item.trim() !== '') : []
  const fixer = /Fixer diagnosis:\s*([\s\S]*)$/.exec(ended)?.[1]?.replace(/\s+/g, ' ').trim()
  if (!issues.length && !fixer) return undefined
  const asked = issues.length ? `The reviewer still asks for: ${issues.slice(0, 2).map(issue => issue.replace(/\s+/g, ' ').trim()).join(' | ')}${issues.length > 2 ? ` (+${issues.length - 2} more)` : ''}.` : ''
  return detailOf(`${/Automatic correction limit reached/i.test(ended) ? 'Automatic corrections ran out.' : 'Automatic correction changed nothing.'} ${asked}${fixer && fixer !== 'undefined' ? ` Fixer: ${fixer}` : ''}`, STALL_DETAIL_LIMIT)
}

/** An attempt a restart cut off (`owner_lost`): the run resumed past it, so it is history, not a cause. */
const OWNER_LOST = 'owner_lost'
const isCause = (error: unknown, skipOwnerLost: boolean): boolean => !skipOwnerLost || messageOf(error).code !== OWNER_LOST

function failingPhase(signals: FailureSignals, skipOwnerLost = false): { phase?: string; attempt?: number; message: string; code: string } {
  const recent = (signals.recentFailures ?? []).find(item => item && item.continued !== true && typeof item.nodePath === 'string' && ['failed', 'blocked', 'interrupted'].includes(text(item.status)) && isCause(item.error, skipOwnerLost))
  if (recent) {
    const { code, message } = messageOf(recent.error)
    return { phase: recent.nodePath as string, ...(typeof recent.attempt === 'number' && Number.isFinite(recent.attempt) ? { attempt: recent.attempt } : {}), message, code }
  }
  const entries = Object.entries(signals.steps ?? {}).filter(([, step]) => step && ['failed', 'blocked', 'interrupted'].includes(text(step.status)) && isCause(step.error, skipOwnerLost))
  const [id, step] = entries[0] ?? []
  if (id && step) return { phase: id, ...(() => { const { code, message } = messageOf(step.error); return { code, message } })() }
  return { message: '', code: '' }
}

function correctionRounds(steps: FailureSignals['steps']): number | undefined {
  let visits = 0
  for (const [id, step] of Object.entries(steps ?? {})) {
    // Only a turn of an agent is a round: the recipe's correction-* conditions,
    // assignments and ends share the name but are bookkeeping around one round.
    if (!step || !CORRECTION_STEP.test(id) || (typeof step.kind === 'string' && BOOKKEEPING_STEP_KINDS.has(step.kind))) continue
    const count = typeof step.visits === 'number' && Number.isFinite(step.visits) ? step.visits : 0
    visits += count
  }
  return visits > 0 ? visits : undefined
}

/**
 * Classify a terminal result. Returns `undefined` for any status other than `failed` or
 * `blocked`: a succeeded, paused or cancelled run has nothing to diagnose.
 */
export function classifyFailure(signals: FailureSignals): FailureClassification | undefined {
  const failure = classifyFailureKind(signals)
  if (!failure) return undefined
  const stop = classifyStop(signals)
  if (!stop) return failure
  return { ...failure, code: stop.code, ...(stop.nodeId ? { nodeId: stop.nodeId } : {}), ...(stop.attempt !== undefined ? { attempt: stop.attempt } : {}), retryable: stop.retryable, actor: stop.actor }
}

/** The version-4 record: the coarse `kind` and its fields, without the typed cause. */
function classifyFailureKind(signals: FailureSignals): FailureClassification | undefined {
  if (signals.status !== 'failed' && signals.status !== 'blocked') return undefined
  const top = messageOf(signals.error)
  // A run that reached a failure `end` node has no error: its completion reasons say why.
  const reasons = Array.isArray(signals.completion?.reasons) ? signals.completion!.reasons.filter((item): item is string => typeof item === 'string' && item !== 'unverified') : []
  const ended = reasons.join('\n')
  // An attempt a restart interrupted is never the cause when the run itself errored
  // or ended later for its own reason; only with no other signal does it explain the failure.
  const step = failingPhase(signals, top.message !== '' || ended !== '' || failingPhase(signals, true).message !== '')
  // The run-level error names the cause; the failing attempt's own error is the fallback.
  const code = top.code || step.code
  const message = top.message || step.message || ended
  const haystack = `${top.message}\n${step.message}\n${ended}`
  const phase = step.phase ?? endNodeOf(signals.steps) ?? (typeof signals.nextStep === 'string' && signals.nextStep ? signals.nextStep : undefined)
  const rounds = correctionRounds(signals.steps)
  const base = { ...(phase ? { phase } : {}), ...(rounds ? { rounds } : {}) }
  const detail = detailOf(message)
  const resumable = phase ? { resumablePhase: typeof signals.nextStep === 'string' && signals.nextStep ? signals.nextStep : phase } : {}
  const done = (kind: FailureKind, extra: Partial<FailureClassification> = {}, resume = false): FailureClassification =>
    ({ kind, ...base, ...(detail ? { detail } : {}), ...(resume ? resumable : {}), ...extra, confidence: kind === 'unknown' ? 'low' : 'high' })

  // A failure `end` node's own reason is authoritative over words quoted inside it (a
  // developer summary may mention "tests failed" or a "rate limit" it read in the code).
  if (!top.message && (ended || signals.completion?.blocker)) {
    if (signals.completion?.blocker || HOST_BLOCKER_TEXT.test(ended)) return done('environment', {}, true)
    // The end node's reason is the cause; an earlier failed step the run moved past (a red
    // baseline, a refused check) is history and must not lend this its detail or phase.
    const own = { phase: endNodeOf(signals.steps) ?? phase, ...(detailOf(ended) ? { detail: detailOf(ended) } : {}) }
    if (INCOMPLETE_TEXT.test(ended)) {
      const incompleteTasks = incompleteTasksOf(ended)
      return done('incomplete_tasks', { ...own, ...(incompleteTasks ? { incompleteTasks } : {}) })
    }
    if (SPEC_INVALID_TEXT.test(ended)) return done('spec_invalid', own)
    if (STALLED_TEXT.test(ended)) { const stalled = stallDetail(ended); return done('blocked', stalled ? { detail: stalled } : {}) }
    // The correction limit stays resumable (Continue grants fresh rounds); only its detail changes.
    if (/Automatic correction limit reached/i.test(ended)) { const stalled = stallDetail(ended); return done('blocked', stalled ? { detail: stalled } : {}, true) }
  }
  if (code === 'provider_limit' || PROVIDER_LIMIT.test(haystack)) {
    // The executor's typed refusal names the window's reset as an ISO time; the
    // provider's own wording (`resetAt`) is read from the rest of the message.
    const resetsAt = TYPED_RESET.exec(haystack)?.[1]
    const resetAt = providerLimitReset(haystack.replace(TYPED_RESET, 'usage limit reached'))
    // Core's own typed refusal starts with the CLI that refused ("codex usage limit reached ...").
    const refusing = /\b(claude|codex|gemini|kimi) usage limit reached/i.exec(haystack)?.[1]?.toLowerCase()
    return done('provider_limit', { ...(refusing ? { provider: refusing } : {}), ...(resetAt ? { resetAt } : {}), ...(resetsAt && Number.isFinite(Date.parse(resetsAt)) ? { resetsAt: new Date(resetsAt).toISOString() } : {}) }, true)
  }
  if (isProviderUnavailableError(code, message) || isProviderUnavailableError(step.code, step.message)) {
    return done('provider_unavailable', { detail: detailOf(`The provider's service was unavailable for a moment (${providerUnavailableCause(haystack)}); nothing about the work is wrong, and continuing re-runs the same step.`) }, true)
  }
  if (code === WORKFLOW_PROTOCOL_CODE || WORKFLOW_PROTOCOL_TEXT.test(haystack)) return done('workflow_protocol', workflowProtocol(haystack), true)
  if (code === 'verification_timeout' || VERIFICATION_TIMEOUT_TEXT.test(haystack)) return done('timeout', {}, true)
  if (IDLE_CODES.has(code) || IDLE_TEXT.test(haystack)) return done('tool_inactivity', {}, true)
  if (TIMEOUT_CODES.has(code) || TIMEOUT_TEXT.test(haystack)) return done('timeout', {}, true)
  if (code === 'baseline_characterization_failed' || /\(baseline_characterization_failed\)/.test(haystack)) return done('blocked')
  if (PROVIDER_AUTH_TEXT.test(haystack)) return done('environment', {}, true)
  if (ENVIRONMENT_CODES.has(code) || ENVIRONMENT_TEXT.test(haystack)) return done('environment', {}, true)
  if (BLOCKED_CODES.has(code) || BLOCKED_TEXT.test(haystack)) return done('blocked', {}, true)
  if (TESTS_TEXT.test(haystack) || (code === 'verification_failed')) return done('tests_failed', {}, signals.status === 'blocked')
  // The model kept returning a result that does not match the role's schema until the CLI gave
  // up. Nothing about the change is wrong: the same step runs again from its saved state.
  if (code === STRUCTURED_OUTPUT_CODE || STRUCTURED_OUTPUT_TEXT.test(haystack)) {
    const provider = /^(\w+) exhausted structured output retries/i.exec(message)?.[1]
    return done('crash', { detail: `The ${provider ? provider + ' ' : ''}model returned no valid result for this step after its retries (a malformed answer, not a problem with the change); continuing re-runs the same step.` }, true)
  }
  if (CRASH_CODES.has(code) || CRASH_TEXT.test(haystack)) return done('crash', {}, true)
  return done('unknown', {}, false)
}

// ---------------------------------------------------------------------------------------------
// Typed stop record (capability `stopRecord`, `failureClassification` version 5)
// ---------------------------------------------------------------------------------------------

/**
 * Why a run is not running, as one closed code. Every stopped run has exactly one: the success
 * and question ends included, so a host never has to tell "finished", "waiting for a person"
 * and "broken" apart from prose.
 *
 * Ends that are not failures
 * - `succeeded`: the run reached a success end.
 * - `question`: the run waits for a person's answer, approval or gate.
 * - `host_task`: the run waits for an effect only the host can perform.
 * - `paused`: a requested pause (`reason` carries the pause reason, for example `budget`).
 *
 * Limits of one role turn
 * - `idle_timeout`: the provider went silent for the idle limit (a tool-call window included).
 * - `total_timeout`: the turn reached its total execution limit.
 * - `output_limit`: the provider's output passed the transport's cap.
 * - `max_turns`: the provider reached the configured turn limit.
 *
 * Provider
 * - `provider_unavailable`: the provider's service, or the network to it, failed for a moment.
 * - `provider_execution_error`: the provider CLI or API failed after the turn had started work, for no reason Core can type.
 * - `incomplete_response`: the provider exited without a final result.
 * - `provider_limit`: a usage, rate or quota limit; `retryable` after the reset.
 * - `provider_auth`: the provider is signed out or its credentials expired.
 * - `provider_configuration`: a deterministic configuration failure (CLI not installed, missing key, unsupported capability or limit, untrusted project configuration). Retrying cannot help.
 * - `launch_failed`: the invocation failed before the provider did any work (no turn, no tool call, no token) and kept failing through the executor's bounded launch retries.
 *
 * Role protocol
 * - `invalid_role_output`: the reply did not match the role's schema after the in-session repair turn and the fresh re-emit turn.
 * - `workflow_protocol`: the role skipped its required OpenSpec steps, also after the corrective turn.
 *
 * Engine and host
 * - `definition_invalid`: the definition, a parameter or a piece outcome is invalid; the recipe must change.
 * - `engine_error`: an engine invariant failed (missing completion, corrupt storage, terminal conflict).
 * - `lease_lost`: another owner took the run, or the owning process died mid-attempt.
 * - `recover_required`: an interrupted write attempt needs an authorized recovery before the run continues.
 * - `cancelled_by_signal`: the owning process was told to stop (a host signal or abort).
 * - `cancelled_by_person`: cancellation was requested through `runtime cancel`.
 * - `budget_exhausted`: the run's own budget (tokens, cost, active duration, transitions) is spent.
 * - `retry_exhausted`: the visit used every physical attempt the definition allows.
 *
 * Verification
 * - `verification_failed`: the change does not pass verification, or delivery requires a verified candidate and there is none.
 * - `verification_environment`: verification cannot run in this environment.
 * - `verification_timeout`: a verification command reached its own limit.
 * - `host_blocker`: a role or the host reported a precondition only the host or the person can repair.
 *
 * Ends a recipe declares (the end node's own reason is passed through in `reason`)
 * - `budget_stop`: a recipe budget stopped the run (correction, implementation or cost rounds).
 * - `scope_decision`: the run stopped for a person's scope decision.
 * - `policy_end`: another deliberate policy end of the recipe.
 * - `recipe_end`: a failure end with no typed code; `nodeId` is the end node and `reason` its sentence.
 *
 * - `unknown`: no documented signal explains the stop. Never continued automatically.
 */
export const STOP_CODES = [
  'succeeded', 'question', 'host_task', 'paused',
  'idle_timeout', 'total_timeout', 'output_limit', 'max_turns',
  'provider_unavailable', 'provider_execution_error', 'incomplete_response', 'provider_limit', 'provider_auth', 'provider_configuration', 'launch_failed',
  'invalid_role_output', 'workflow_protocol',
  'definition_invalid', 'engine_error', 'lease_lost', 'recover_required', 'cancelled_by_signal', 'cancelled_by_person', 'budget_exhausted', 'retry_exhausted',
  'verification_failed', 'verification_environment', 'verification_timeout', 'host_blocker',
  'budget_stop', 'scope_decision', 'policy_end', 'recipe_end',
  'unknown',
] as const
export type StopCode = (typeof STOP_CODES)[number]
/**
 * Who has to act for the work to go on. `engine`: nobody (the run finished). `host`: the host can
 * continue on its own (resume, recover, re-run the step). `provider`: the provider's service has to
 * recover; the host waits and retries. `person`: a person must decide or repair something.
 */
export const STOP_ACTORS = ['engine', 'host', 'person', 'provider'] as const
export type StopActor = (typeof STOP_ACTORS)[number]

export interface StopRecord {
  code: StopCode
  /** The node path (engine 2) or step id (engine 1) the stop belongs to: the failing or interrupted node, the end node, or the node that asks. */
  nodeId?: string
  /** Physical attempt of that node's visit when the stop happened. */
  attempt?: number
  /** Running the same step again, with nothing changed by a person, can succeed. `unknown` is never retryable. */
  retryable: boolean
  actor: StopActor
  /** The raw error code behind `code` when it is not the same word (`timeout`, `provider_spawn_error`, `owner_lost`). */
  cause?: string
  /** An end node's declared reason, or a pause reason, passed through verbatim (bounded). */
  reason?: string
  /** One bounded sentence for display. Never parsed. */
  detail?: string
}

const STOP_DISPOSITION: Record<StopCode, { actor: StopActor; retryable: boolean }> = {
  succeeded: { actor: 'engine', retryable: false },
  question: { actor: 'person', retryable: false },
  host_task: { actor: 'host', retryable: false },
  paused: { actor: 'host', retryable: true },
  idle_timeout: { actor: 'host', retryable: true },
  total_timeout: { actor: 'host', retryable: true },
  output_limit: { actor: 'host', retryable: true },
  max_turns: { actor: 'person', retryable: false },
  provider_unavailable: { actor: 'provider', retryable: true },
  provider_execution_error: { actor: 'provider', retryable: true },
  incomplete_response: { actor: 'provider', retryable: true },
  provider_limit: { actor: 'provider', retryable: true },
  provider_auth: { actor: 'person', retryable: false },
  provider_configuration: { actor: 'person', retryable: false },
  launch_failed: { actor: 'provider', retryable: true },
  invalid_role_output: { actor: 'host', retryable: true },
  workflow_protocol: { actor: 'host', retryable: true },
  definition_invalid: { actor: 'host', retryable: false },
  engine_error: { actor: 'host', retryable: false },
  lease_lost: { actor: 'host', retryable: true },
  recover_required: { actor: 'host', retryable: true },
  cancelled_by_signal: { actor: 'host', retryable: false },
  cancelled_by_person: { actor: 'person', retryable: false },
  budget_exhausted: { actor: 'person', retryable: false },
  retry_exhausted: { actor: 'person', retryable: false },
  verification_failed: { actor: 'person', retryable: false },
  verification_environment: { actor: 'person', retryable: false },
  verification_timeout: { actor: 'host', retryable: true },
  host_blocker: { actor: 'person', retryable: false },
  budget_stop: { actor: 'person', retryable: false },
  scope_decision: { actor: 'person', retryable: false },
  policy_end: { actor: 'person', retryable: false },
  recipe_end: { actor: 'person', retryable: false },
  unknown: { actor: 'person', retryable: false },
}
/** Who acts and whether a plain re-run can help, per stop code. */
export function stopDisposition(code: StopCode): { actor: StopActor; retryable: boolean } { return { ...STOP_DISPOSITION[code] } }

/** Typed error codes and the stop code each one is. A code missing here is not guessed. */
const STOP_CODE_OF_ERROR: Readonly<Record<string, StopCode>> = {
  // Limits of a role turn. The timers keep `timeout` / `idle_timeout` / `output_limit` as error
  // codes; their finer reasons are accepted too, should a layer ever raise them as codes.
  idle_timeout: 'idle_timeout', tool_idle_timeout: 'idle_timeout', timeout: 'total_timeout', total_timeout: 'total_timeout',
  output_limit: 'output_limit', stream_limit: 'output_limit', max_turns: 'max_turns',
  provider_unavailable: 'provider_unavailable', provider_execution_error: 'provider_execution_error', provider_request_error: 'provider_execution_error',
  incomplete_response: 'incomplete_response', provider_limit: 'provider_limit', provider_auth: 'provider_auth', launch_failed: 'launch_failed',
  provider_configuration: 'provider_configuration', provider_spawn_error: 'provider_configuration', missing_credential: 'provider_configuration',
  provider_capability_unsupported: 'provider_configuration', cost_limit_unsupported: 'provider_configuration', usage_unavailable: 'provider_configuration',
  native_command_unsupported: 'provider_configuration', invalid_limit: 'provider_configuration', invalid_request: 'provider_configuration',
  invalid_role_output: 'invalid_role_output', invalid_structured_output: 'invalid_role_output', structured_output_retries: 'invalid_role_output',
  openspec_workflow_omitted: 'workflow_protocol',
  invalid_definition: 'definition_invalid', invalid_piece_outcome: 'definition_invalid', invalid_arguments: 'definition_invalid', invalid_component_input: 'definition_invalid',
  component_exit_missing: 'definition_invalid', join_incomplete: 'definition_invalid', map_input_missing: 'definition_invalid', map_input_limit: 'definition_invalid',
  run_var_missing: 'definition_invalid', role_not_found: 'definition_invalid', openspec_binding_required: 'definition_invalid', implementation_adapter_required: 'definition_invalid',
  completion_missing: 'engine_error', storage_corrupt: 'engine_error', terminal_conflict: 'engine_error', execution_identity_missing: 'engine_error', attempt_mismatch: 'engine_error',
  lease_lost: 'lease_lost', owner_lost: 'lease_lost', recover_required: 'recover_required', recovery_ambiguous: 'recover_required',
  aborted: 'cancelled_by_signal',
  budget_exhausted: 'budget_exhausted', token_budget: 'budget_exhausted', cost_budget: 'budget_exhausted', recursion_limit: 'budget_exhausted',
  retry_exhausted: 'retry_exhausted',
  verification_failed: 'verification_failed', baseline_characterization_failed: 'verification_failed', unverified: 'verification_failed',
  // The verify node's own terminal stop (three identical failures on an unchanged candidate), and a node that
  // requires the verified, reviewed candidate and found another one.
  verification_no_progress: 'verification_failed', unverified_candidate: 'verification_failed', candidate_changed: 'verification_failed',
  // An `end` that refuses a candidate changed after its reviewed archive (capability `archiveBinding`).
  unreviewed_after_archive: 'verification_failed',
  verification_host_precondition: 'verification_environment', verification_nondeterministic_output: 'verification_environment', verification_execution_error: 'verification_environment',
  verification_timeout: 'verification_timeout',
  // The remaining codes a piece can end its node with (`engine/pieces`). Each is typed here so the stop
  // record of a node that failed with no route names the node, the attempt and the piece's own message;
  // the raw code stays in `cause`. `failure-classification.test.ts` fails for a piece code missing here.
  // A decider that kept answering `continue` on an unchanged candidate: its own bound ended the loop.
  no_progress: 'policy_end',
  // Something only the host or the person can repair: the OpenSpec command or the host's own task failed, or there is no change to derive.
  openspec_command_failed: 'host_blocker', host_task_failed: 'host_blocker', empty_change_set: 'host_blocker',
  // The definition asks a piece for something it cannot do as written.
  invalid_piece_params: 'definition_invalid', unknown_piece: 'definition_invalid', invalid_assignment: 'definition_invalid', invalid_role_access: 'definition_invalid',
  role_undeclared: 'definition_invalid', invalid_expression: 'definition_invalid', invalid_interpolation: 'definition_invalid', output_missing: 'definition_invalid',
  artifact_scope_mismatch: 'definition_invalid', implementation_item_scope: 'definition_invalid',
  // A piece met a state the engine or its tooling should never produce, or a reply to an interrupt it cannot accept.
  openspec_invalid_output: 'engine_error', invalid_piece_output: 'engine_error', artifact_contract_unavailable: 'engine_error', implementation_not_initialized: 'engine_error',
  implementation_snapshot_invalid: 'engine_error', invocation_port_required: 'engine_error', composition_required: 'engine_error', read_only: 'engine_error',
  invalid_resume: 'engine_error', incompatible_resume: 'engine_error',
}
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
 * capability or a spent limit of the run. No layer retries these; a retry only makes them slower.
 */
export function isDeterministicProviderFailure(code: string, message: string): boolean {
  return DETERMINISTIC_PROVIDER_CODES.has(code) || isProviderAuthError(code, message) || isProviderConfigurationError(code, message)
}

/**
 * The stop code of one typed error. Typed codes decide; the message is read only where a
 * provider CLI reports the cause as a sentence and nothing typed exists (limit, sign-in,
 * configuration, outage), each a documented last resort.
 */
export function stopCodeOfError(code: string, message = ''): StopCode {
  if (isProviderLimitError(code, message)) return 'provider_limit'
  if (code === 'provider_execution_error' || code === 'launch_failed') {
    // LAST RESORT (text): the CLI executor's own failure sentence carries the provider's words.
    if (isProviderAuthError(code, message)) return 'provider_auth'
    if (isProviderConfigurationError(code, message)) return 'provider_configuration'
    if (code === 'provider_execution_error' && PROVIDER_UNAVAILABLE_TEXT.test(message)) return 'provider_unavailable'
  }
  return Object.hasOwn(STOP_CODE_OF_ERROR, code) ? STOP_CODE_OF_ERROR[code]! : 'unknown'
}

/** Codes an end node may declare through its completion (`completion.stopCode`). */
const RECIPE_STOP_CODES: ReadonlySet<string> = new Set(['budget_stop', 'scope_decision', 'policy_end', 'recipe_end', 'host_blocker', 'verification_failed', 'budget_exhausted'])
const REASON_LIMIT = 600

export interface StopSignals extends FailureSignals {
  /** Engine 2 `pendingInterrupts`: what the run waits for. */
  pendingInterrupts?: Array<{ kind?: unknown; nodePath?: unknown } | undefined>
  /** Engine 1 pending question or approval. */
  pendingQuestion?: unknown
  pendingApproval?: unknown
  /** A requested pause (`state.pause`). */
  pause?: { reason?: unknown } | null
  /** Facts only the stopping process knows: who cancelled, or the engine limit that stopped the run. */
  hint?: { cancelledBy?: 'person' | 'signal'; code?: StopCode }
}

/** The root-level end node the run stopped at (a component's own end is not the run's end). */
function runEndNode(steps: FailureSignals['steps']): string | undefined {
  const ended = Object.entries(steps ?? {}).filter(([, step]) => step && step.kind === 'end' && text(step.status) === 'succeeded').map(([id]) => id)
  return ended.find(id => !id.includes('/')) ?? ended[0]
}

function record(code: StopCode, fields: Omit<Partial<StopRecord>, 'code'> = {}): StopRecord {
  const { nodeId, attempt, cause, reason, detail, retryable, actor } = fields
  const disposition = STOP_DISPOSITION[code]
  return { code, ...(nodeId ? { nodeId } : {}), ...(attempt !== undefined ? { attempt } : {}), retryable: retryable ?? disposition.retryable, actor: actor ?? disposition.actor,
    ...(cause && cause !== code ? { cause } : {}), ...(reason ? { reason: reason.length > REASON_LIMIT ? `${reason.slice(0, REASON_LIMIT - 1)}…` : reason } : {}), ...(detail ? { detail } : {}) }
}

/**
 * The typed stop record of a run that is not running (capability `stopRecord`). Pure: the same
 * status projection always gives the same record, so a host reading `runtime status` later gets
 * what the stopping process reported. `undefined` only while the run is `running`.
 *
 * Order of evidence: what the run waits for; a success end; the end node's own declaration; the
 * run-level typed error; the failing or interrupted attempt's typed error. Text is read only
 * through `stopCodeOfError` (provider CLI sentences) and is never the first source.
 */
export function classifyStop(signals: StopSignals): StopRecord | undefined {
  const status = signals.status
  if (status === 'running' || !status) return undefined
  if (signals.hint?.code && status !== 'succeeded') {
    const failing = failingPhase(signals, true)
    return record(signals.hint.code, { nodeId: failing.phase, attempt: failing.attempt, detail: detailOf(messageOf(signals.error).message) })
  }
  if (status === 'cancelled') {
    const failing = failingPhase(signals, true)
    return record(signals.hint?.cancelledBy === 'person' ? 'cancelled_by_person' : 'cancelled_by_signal', { nodeId: failing.phase, attempt: failing.attempt, cause: 'aborted' })
  }
  if (status === 'paused') {
    const pending = (signals.pendingInterrupts ?? []).find(item => item && typeof item.kind === 'string')
    if (pending) return record(pending.kind === 'host-task' ? 'host_task' : 'question', { nodeId: text(pending.nodePath) || undefined, cause: text(pending.kind) })
    if (signals.pendingQuestion || signals.pendingApproval) return record('question', { nodeId: text(signals.nextStep) || undefined })
    const reason = text(signals.pause?.reason)
    return record('paused', { nodeId: text(signals.nextStep) || undefined, ...(reason ? { reason } : {}) })
  }
  const completion = signals.completion
  const endNode = runEndNode(signals.steps)
  if (status === 'succeeded') return record('succeeded', { nodeId: endNode })

  const top = messageOf(signals.error)
  const reasons = Array.isArray(completion?.reasons) ? completion!.reasons.filter((item): item is string => typeof item === 'string') : []
  // A node that failed with no route ends the run with its own error code as the reason
  // (the compiler's implicit completion): that is a typed error, not a recipe's sentence.
  const own = reasons.filter(item => item !== 'unverified')
  const cause = failingPhase(signals, true)
  // Also when the code is one this table does not know: a single reason that is the failing attempt's own
  // error code is that attempt's failure, so the node, the attempt and its message reach the record.
  const implicit = own.length > 0 && (own.every(item => Object.hasOwn(STOP_CODE_OF_ERROR, item) || item.startsWith('condition_error:')) || (own.length === 1 && cause.code !== '' && own[0] === cause.code)) ? own[0]! : ''
  const declared = implicit ? '' : own.join('\n')
  const step = failingPhase(signals, top.message !== '' || top.code !== '' || declared !== '' || cause.code !== '' || cause.message !== '')
  // An end node's own declaration is authoritative over anything the run moved past.
  if (!top.code && !top.message && completion && completion.ok !== true) {
    const typed = text(completion.stopCode)
    if (RECIPE_STOP_CODES.has(typed)) return record(typed as StopCode, { nodeId: endNode, reason: declared, detail: detailOf(declared) })
    if (completion.blocker) return record('host_blocker', { nodeId: endNode, reason: declared, detail: detailOf(declared) })
    if (declared) {
      // The end node's id is the recipe's own identifier of the end; its sentence is passed through, not parsed.
      const id = (endNode ?? '').split('/').pop() ?? ''
      const code: StopCode = id === 'scope-decision' || id === 'scope_decision' ? 'scope_decision' : /(?:^|[-_])(?:exhausted|budget)(?:$|[-_])/.test(id) ? 'budget_stop' : 'recipe_end'
      return record(code, { nodeId: endNode, reason: declared, detail: detailOf(declared) })
    }
  }
  const code = top.code || step.code || (implicit.startsWith('condition_error:') ? 'invalid_definition' : implicit)
  const message = top.message || step.message
  if (code) {
    // `recover_required` is raised for the run; the interrupted attempt names the node.
    const attempt = top.code && step.code && top.code !== step.code && top.code !== 'recover_required' ? {} : { attempt: step.attempt }
    const stop = stopCodeOfError(code, message)
    if (stop !== 'unknown') {
      // An interrupted write keeps its work in the tree: the host can continue it without a person.
      return record(stop, { nodeId: step.phase ?? (text(signals.nextStep) || undefined), ...attempt, cause: code, detail: detailOf(message),
        ...(status === 'interrupted' && !isDeterministicProviderFailure(code, message) && STOP_DISPOSITION[stop].actor !== 'person' ? { retryable: true } : {}) })
    }
  }
  if (!code && !message && completion && completion.ok !== true) {
    if (reasons.includes('unverified')) return record('verification_failed', { nodeId: endNode, cause: 'unverified', detail: 'Delivery requires a verified candidate and the run ended without one.' })
    return record('recipe_end', { nodeId: endNode })
  }
  // LAST RESORT (text): no typed code explains the stop (an engine 1 error string, a piece that
  // threw a plain error). The version-4 classifier reads the run's own sentences; its family is
  // mapped to a code and the record says so in `cause` (`text:<kind>`), so a host can tell a
  // typed cause from a read one.
  const family = classifyFailureKind(signals.status === 'interrupted' ? { ...signals, status: 'failed' } : signals)
  const read = family ? STOP_CODE_OF_KIND[family.kind] : undefined
  const nodeId = step.phase ?? family?.phase ?? (text(signals.nextStep) || undefined)
  if (read && read !== 'unknown') {
    const typed = read === 'verification_environment' && PROVIDER_AUTH_TEXT.test(message) ? 'provider_auth' : read === 'recipe_end' && completion?.blocker ? 'host_blocker' : read
    return record(typed, { nodeId, attempt: step.attempt, cause: `text:${family!.kind}`, detail: family!.detail ?? detailOf(message) })
  }
  return record('unknown', { nodeId, attempt: step.attempt, ...(code ? { cause: code } : {}), detail: detailOf(message) })
}

/** LAST RESORT: the stop code of a version-4 failure family that was read from text. */
const STOP_CODE_OF_KIND: Readonly<Record<FailureKind, StopCode>> = {
  tests_failed: 'verification_failed', provider_limit: 'provider_limit', provider_unavailable: 'provider_unavailable', environment: 'verification_environment',
  blocked: 'recipe_end', timeout: 'total_timeout', tool_inactivity: 'idle_timeout', crash: 'provider_execution_error', incomplete_tasks: 'recipe_end',
  spec_invalid: 'recipe_end', workflow_protocol: 'workflow_protocol', unknown: 'unknown',
}

/** `stop` for a run result or status: the typed record of a run that is not running; absent while it runs. */
export function stopField(signals: StopSignals): { stop?: StopRecord } {
  const stop = classifyStop(signals)
  return stop ? { stop } : {}
}

import { acquireVerificationSlot, type ReleaseSlot } from '../../verification-slots.js'
import { admitVerificationProposals } from '../../verification-proposals.js'
import { stripVTControlCharacters } from 'node:util'
import { contentDigest } from '../canonical-json.js'
import { advisoryMemory } from './project-memory.js'
import { describeModifiedFiles, executeVerification, validateVerificationRequest, type CandidateFileChange, type CommandReceipt, type VerificationCommand, type VerificationReceipt } from '../../../pipeline/pipeline-state.js'
import { withScopeDefault } from '../../change-scope.js'
import { verificationDiagnosticPriority, verificationFailureSummary } from '../../verification-diagnostics.js'
import type { HostBlocker, JsonObject, Piece, PieceExecutionContext, PieceResult, ReceiptEvidence } from '../contracts.js'
import type { PieceDependencies, PieceDependencyProvider } from './ports.js'
import { boundedText, json, paramsSchema, positiveInteger } from './shared.js'
import { askMachineInstalls } from './machine-install.js'
import { describeDrift, detectCheckCommand } from '../../compact/environment.js'
import { guardrailEnabled } from '../../guardrails.js'
import { BASELINE_CACHE_NAMESPACE, baselineCacheEntry, baselineCacheKey, baselineCacheable, baselineCommandFact, baselineFacts, BASELINE_NOT_MEASURED_NOTE, baselineNote, cachedBaseline, compareWithBaseline, readBaselineFacts, type BaselineFacts } from '../../verification-baseline.js'
import { FLAKY_PASS_FLAG, changeOwnership, commandKey, describeFlaky, failedCommands, flakeEligibility, flakeExecution, outputDigest, recordConfirmation, sameFailingSet, type ChangeOwnership, type FlakeExecution, type FlakeHistory, type FlakeSignature, type FlakyRecord } from '../../verification-flake.js'
import { receiptPlanHash } from '../receipt-carry.js'
import { NONDETERMINISTIC_OUTPUT_CODE, adoptedOutputNote, checkoutRelative, environmentFailure, nondeterministicOutputBlocker, preconditionBlock, repairEnvironment, selfMutationOnly } from '../../verification-repair.js'

/** Keep real subprocess diagnostics in committed outputs for subsequent agents.
 * The full command evidence remains in the receipt; prioritize failed checks
 * when the output budget is exhausted. */
/**
 * One short line per command (exit code and the first failure facts), small enough to template
 * into a role prompt: a baseline run before the developer is shown this way, never its full output.
 */
export function verificationSummary(receipt: VerificationReceipt): string {
  const lines = receipt.commands.map(command => {
    const head = `${[command.command, ...command.args].join(' ')} (${command.repositoryId}${command.cwd && command.cwd !== '.' ? ', ' + command.cwd : ''}): exit ${command.exitCode}`
    const facts = command.exitCode !== 0 ? verificationFailureSummary(command).slice(0, 3).map(line => '  ' + line.slice(0, 240)) : []
    return [head, ...facts].join('\n')
  })
  const text = lines.join('\n') || 'No verification commands ran.'
  return text.length > 2000 ? text.slice(0, 1999) + '…' : text
}

/** The no-progress stop names the check that keeps failing and what it last said, so the diagnosis is actionable without opening logs. */
function noProgressMessage(receipt: VerificationReceipt): string {
  const failing = receipt.commands.find(command => command.exitCode !== 0)
  const base = 'Verification failed three times on the same unchanged candidate. Stopping automatic corrections'
  if (!failing) return base + '; inspect the failed checks.'
  const fact = verificationFailureSummary(failing)[0]?.trim().slice(0, 200)
  return `${base}: \`${[failing.command, ...failing.args].join(' ').slice(0, 120)}\` keeps failing${fact ? ` (${fact})` : ` with exit ${failing.exitCode}`}.`
}

function verificationDiagnostics(receipt: VerificationReceipt) {
  let remaining = 32_000
  const outputs = new Map<number, string>()
  const priority = receipt.commands.map((command, index) => ({ command, index }))
    .sort((a, b) => Number(b.command.exitCode !== 0) - Number(a.command.exitCode !== 0))
  for (const { command, index } of priority) {
    const limit = Math.min(8_000, remaining)
    const source = stripVTControlCharacters([command.stdout ?? '', command.stderr ?? '', command.output].join('\n'))
    const lines = source.split('\n')
    // Reserve the bounded facts before contextual blocks: a source dump or a
    // long warning next to the first failure must not hide later diagnostics.
    const failures = command.exitCode !== 0 ? verificationFailureSummary(command) : []
    let used = failures.reduce((total, line) => total + line.length + 1, 0)
    const anchors = command.exitCode !== 0 ? lines.map((line, index) => ({ line, index, priority: verificationDiagnosticPriority(line) }))
      .filter((anchor): anchor is { line: string; index: number; priority: number } => anchor.priority !== undefined)
      .sort((a, b) => a.priority - b.priority || a.index - b.index) : []
    const selected = new Set<string>()
    for (const { line, index } of anchors) {
      if (used >= 6_000) break
      if (selected.has(line.trim())) continue
      selected.add(line.trim())
      const excerpt = lines.slice(Math.max(0, index - 2), index + 28).join('\n').slice(0, 6_000 - used)
      failures.push(excerpt)
      used += excerpt.length + 1
    }
    const failureText = failures.join('\n').slice(0, Math.min(6_000, limit))
    const tailBudget = Math.max(0, limit - failureText.length - (failureText ? 1 : 0))
    const output = failureText + (failureText && tailBudget ? '\n' : '') + (tailBudget ? command.output.slice(-tailBudget) : '')
    // slice(-0) would include all the original text.
    outputs.set(index, remaining > 0 ? output : '')
    remaining -= remaining > 0 ? output.length : 0
  }
  let budget = 64_000
  const commands = []
  for (const { index, command } of priority) {
    const output = outputs.get(index) ?? ''
    const args = command.args.slice(0, 16).map(arg => boundedText(arg, 128))
    const diagnostic = { repositoryId: command.repositoryId, command: boundedText(command.command, 512),
      args, cwd: boundedText(command.cwd, 512),
      exitCode: command.exitCode, durationMs: command.durationMs, output,
      ...(command.evidenceId ? { evidenceId: boundedText(command.evidenceId, 128) } : {}),
      ...(command.exitCode !== 0 ? { failureSummary: verificationFailureSummary(command) } : {}),
      truncated: output.length < command.output.length || command.outputTruncated === true
        || command.command.length > 512 || command.cwd.length > 512 || command.args.length > 16 || command.args.some(arg => arg.length > 128) }
    const size = JSON.stringify(diagnostic).length
    if (size > budget) break
    budget -= size
    commands.push(diagnostic)
  }
  return { commands, ...(commands.length < receipt.commands.length ? { omittedCommands: receipt.commands.length - commands.length } : {}) }
}

export const verificationCommandSchema = paramsSchema({
  repositoryId: { type: 'string', minLength: 1, maxLength: 128 }, command: { type: 'string', minLength: 1, maxLength: 4096 },
  args: { type: 'array', maxItems: 1024, items: { type: 'string', maxLength: 32_000 } }, cwd: { type: 'string', maxLength: 4096 },
  env: { type: 'object', additionalProperties: { type: 'string', maxLength: 32_000 } }, timeoutMs: { ...positiveInteger, maximum: 7_200_000 },
  key: { type: 'string', maxLength: 128 }, label: { type: 'string', minLength: 1, maxLength: 256 }, policy: { type: 'object' },
}, ['repositoryId', 'command', 'args'])

/** `flaky` travels inside the evidence: a receipt that is valid only after a re-run always says so itself. */
export function receiptEvidence(receipt: VerificationReceipt, flaky: readonly FlakyRecord[] = [], configuredPlanHash?: string): ReceiptEvidence {
  // `configuredPlanHash` (a verify node's receipt): the plan without the commands a role proposed for this change.
  const evidence = { ...receipt, ...(configuredPlanHash ? { configuredPlanHash } : {}), ...(flaky.length ? { flaky, evidenceFlags: [FLAKY_PASS_FLAG] } : {}) }
  return { id: receipt.id, candidateHash: receipt.candidateHash, valid: receipt.valid, scope: receipt.kind, evidence: json(evidence) }
}

export function verificationDeadline(deps: PieceDependencies, context: PieceExecutionContext): number | undefined {
  const budget = deps.stepContext(context).remainingBudget()
  return budget.maxDurationMs === undefined ? undefined : Date.now() + Math.max(0, budget.maxDurationMs)
}

const VERIFY_OUTCOMES = ['pass', 'fail', 'failed'] as const
const verificationCommandList = { type: 'array', maxItems: 100, items: verificationCommandSchema } satisfies JsonObject

/**
 * The complete host plan for a `verify` node: configured checks (or the inline
 * list) plus the proposals of the node named in `additionalCommandsFrom` for
 * repositories without a configured check. Role turns show write roles this
 * same list, so the developer never passes a check the host does not run.
 */
export function resolveVerificationPlan(deps: PieceDependencies, context: PieceExecutionContext, params: JsonObject): VerificationCommand[] {
  return resolvePlanParts(deps, context, params).commands
}
/**
 * The plan and, apart, the commands in it that a role proposed for this change (`additionalCommandsFrom`).
 * Everything else is the project's own plan: configured or inline checks and a repository's standard check.
 */
function resolvePlanParts(deps: PieceDependencies, context: PieceExecutionContext, params: JsonObject): { commands: VerificationCommand[]; proposed: VerificationCommand[] } {
  const proposed: VerificationCommand[] = []
  const configured = params.commands === undefined || params.commands === 'configured' ? deps.config.verification : params.commands as unknown as VerificationCommand[]
  const commands = configured.map(command => withScopeDefault(deps.context, command))
  // A baseline states what the configured checks say on the unchanged code: a role's
  // proposals are expected to fail there, so they never run in it.
  if (typeof params.additionalCommandsFrom === 'string' && params.baseline !== true) {
    const source = context.state.$outputs[params.additionalCommandsFrom] as { structured?: { verification?: unknown } } | undefined
    const proposals = source?.structured?.verification
    if (!Array.isArray(proposals) || proposals.length > 20) throw new Error('Verification proposals must be a bounded array from a committed agent output')
    // Host checks always stay mandatory. The same scoped command validation
    // applies to these actual subprocesses and to configured checks below.
    for (const proposal of proposals) {
      if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)) throw new Error('Invalid verification proposal')
      if (!deps.context.repositories.some(repository => repository.id === (proposal as VerificationCommand).repositoryId)) throw new Error('Unknown verification repository')
    }
    proposed.push(...admitVerificationProposals(deps.context, commands, proposals as VerificationCommand[], raw => withScopeDefault(deps.context, raw)))
    commands.push(...proposed)
  }
  // A repository nothing covers (no configured check, no proposal) leaves the whole
  // verification scoped, and a scoped receipt never certifies the candidate: the run
  // ended "unverified" after every check passed. Its own standard check (the test
  // script of its package.json, pytest, go test, cargo test) covers it instead.
  if (params.unverified !== true) {
    for (const repository of deps.context.repositories) {
      if (commands.some(command => command.repositoryId === repository.id)) continue
      const detected = detectCheckCommand(repository.path)
      if (detected) commands.push(withScopeDefault(deps.context, { repositoryId: repository.id, command: detected.command, args: detected.args }))
    }
  }
  return { commands, proposed }
}

/** Repositories no verification command covers (their changes could never be certified). */
export function uncoveredRepositories(deps: Pick<PieceDependencies, 'context'>, commands: readonly VerificationCommand[]): Array<{ id: string; name: string }> {
  return deps.context.repositories.filter(repository => !commands.some(command => command.repositoryId === repository.id)).map(repository => ({ id: repository.id, name: repository.name }))
}

/** A setup command that exited non-zero: the host declared it, so only the host can fix or remove it. */
function setupBlocker(deps: PieceDependencies, command: CommandReceipt): HostBlocker {
  const cwd = checkoutRelative(deps.context, command.cwd)
  return { kind: 'setup', reason: `the setup command \`${[command.command, ...command.args].join(' ')}\` failed in ${cwd} (exit ${command.exitCode})`, command: command.command, args: command.args, cwd,
    requiredAction: `Fix or remove the setup command \`${[command.command, ...command.args].join(' ')}\` in the runtime configuration, then retry the run.`, ...(command.evidenceId ? { evidenceId: command.evidenceId } : {}) }
}

/** Where a run leaves how long a project's own checks take, under their plan. */
const PLAN_DURATION_NAMESPACE = ['verification', 'known-commands', 'duration']
/** Checks that take no longer than this are measured on the unchanged code even when only a stored baseline was asked for. */
export const QUICK_BASELINE_MS = 15_000

/** The red result a later visit on the same candidate compares against (scoped `$vars`, bounded). */
interface StoredFailure {
  candidateHash: string | null
  receiptId: string
  /** The failure still looked environmental: a pass after it is a repaired environment, not a flaky check. */
  environment: boolean
  /** `owned`: the failure named a test this change owns. `ownershipUnknown`: the host could not measure what the change owns. */
  commands: Array<{ key: string; repositoryId: string; command: string; args: string[]; cwd: string; owned: boolean; ownershipUnknown?: boolean; signature?: FlakeSignature; execution: FlakeExecution }>
}
function cappedDeadline(deadline: number | undefined, cap: number | undefined): number | undefined {
  return deadline === undefined ? cap : cap === undefined ? deadline : Math.min(deadline, cap)
}
/** The failed commands of a receipt, bounded: what a correction role needs of an execution that is not the one in `output.commands`. */
function failureEvidence(deps: PieceDependencies, receipt: VerificationReceipt) {
  return { receiptId: receipt.id, commands: failedCommands(receipt).slice(0, 10).map(command => ({
    repositoryId: command.repositoryId, command: boundedText(command.command, 512), args: command.args.slice(0, 16).map(arg => boundedText(arg, 128)), cwd: boundedText(checkoutRelative(deps.context, command.cwd), 512),
    exitCode: command.exitCode, durationMs: command.durationMs, outputDigest: outputDigest(command), ...(command.evidenceId ? { evidenceId: boundedText(command.evidenceId, 128) } : {}),
    failureSummary: verificationFailureSummary(command), output: stripVTControlCharacters(command.output).slice(-4_000) })) }
}
/**
 * How many requested re-verifications (`reverifyVars`) of one identical failure stay out of the no-progress
 * count. Past it a request is counted like any other repeat, so no recipe can hold a failing candidate forever.
 */
export const REQUESTED_REVERIFY_LIMIT = 3
/** Who a requested re-verification came from: the `$var` that matched, and whether the recipe declares it as a person's (`personReverifyVars`). */
interface ReverifyRequest { var: string; by: 'person' | 'recipe' }
/** A remaining check with no known duration gets this long; one known to take longer is not run after an earlier failure. */
const REMAINING_CHECK_MS = 60_000

export function verifyPiece(bindings: PieceDependencyProvider): Piece {
  const piece: Piece = {
    descriptor: { kind: 'verify', paramsSchema: paramsSchema({ commands: { oneOf: [{ const: 'configured' }, verificationCommandList] },
      additionalCommandsFrom: { type: 'string', minLength: 1, maxLength: 128 }, unverified: { type: 'boolean' }, maxConcurrency: { type: 'integer', minimum: 1, maximum: 4 },
      setup: { oneOf: [{ const: 'configured' }, verificationCommandList] }, hostBlockers: { type: 'boolean' }, machineInstalls: { enum: ['ask'] },
      flakyConfirm: { enum: ['off', 'auto'] }, reverifyVars: { type: 'array', maxItems: 8, items: { type: 'string', minLength: 1, maxLength: 128 } }, personReverifyVars: { type: 'array', maxItems: 8, items: { type: 'string', minLength: 1, maxLength: 128 } }, baseline: { type: 'boolean' }, baselineRun: { enum: ['always', 'cached'] }, baselineFrom: { type: 'string', minLength: 1, maxLength: 128 }, failureSet: { enum: ['first', 'complete'] } }, ['commands']), outcomes: [...VERIFY_OUTCOMES, 'blocked'], effect: 'write', requiresAI: false, storeAccess: 'write' },
    // `blocked` is opt-in so definitions published before host blockers keep their exact `ends`.
    getOutcomes: params => params.hostBlockers === true ? [...VERIFY_OUTCOMES, 'blocked'] : VERIFY_OUTCOMES,
    async execute(params, context) {
      if (params.machineInstalls !== 'ask') return verifyOnce(params, context)
      // A precondition that names a machine-wide install (a missing Rust target) asks the
      // person once; after the host installed it the plan runs again on a fresh receipt.
      const progress = (line: string): void => context.progress({ type: 'verification-output', payload: { text: line } })
      return askMachineInstalls(context, { key: 'verify-install', memo: bindings().memo(context), run: () => verifyOnce(params, context),
        blocker: output => output.blocker && typeof output.blocker === 'object' && !Array.isArray(output.blocker) ? output.blocker : undefined,
        onInstalled: request => progress(`[environment] The person approved \`${request.command}\` and the host installed it; verifying again.`) })
    },
  }
  async function verifyOnce(params: JsonObject, context: PieceExecutionContext): Promise<PieceResult> {
      const deps = bindings()
      const { commands, proposed } = resolvePlanParts(deps, context, params)
      // The identity of the project's own plan (`receiptPlanHash` over the commands no role proposed): the same for
      // every change of a project whose checks did not change, so a host can bind what it learnt about the plan to it.
      // A plan made of proposals only has no such identity: nothing in it outlives the change, so none is recorded.
      const ownPlan = commands.filter(command => !proposed.includes(command))
      const configuredPlanHash = ownPlan.length ? receiptPlanHash(deps.context, { commands: ownPlan }) : undefined
      // Opt-in behaviours (capabilities verificationFlakyConfirm, verificationBaseline, verificationFailureSet).
      // Without these params the piece behaves, and its output reads, exactly as before.
      const flakyConfirm = params.flakyConfirm === 'auto', baselineMode = params.baseline === true, completeFailures = params.failureSet === 'complete'
      const extended = flakyConfirm || baselineMode || completeFailures || typeof params.baselineFrom === 'string'
      // Nothing configured and nothing proposed: the run cannot verify any change.
      // With host blockers that is the person's action to take (add a check),
      // stated as such before any spend, never a bare validation failure.
      if (commands.length === 0 && params.unverified !== true && params.hostBlockers === true && !baselineMode) {
        const blocker: HostBlocker = { kind: 'setup', reason: 'no verification command is configured for this project and the plan proposed none, so the run cannot check any change',
          command: '', args: [], cwd: '.', requiredAction: 'Add a check the run can execute (for example a "test" script in package.json, or a verification command in the project settings), then retry the run.' }
        const nothingToRun: PieceResult = { outcome: 'blocked', status: 'blocked', error: { code: 'verification_host_precondition', message: `${blocker.reason}. ${blocker.requiredAction}` },
          output: { valid: false, candidateHash: deps.executionSnapshot(context).candidate?.hash ?? null, reason: 'No verification command to run', summary: 'No verification command is configured or proposed.', blocker: json(blocker) }, verified: null }
        return nothingToRun
      }
      // A repository with no check at all: the run could never be certified, whatever passes.
      // Say which, before any spend, instead of ending "unverified" after the checks.
      // A baseline runs configured checks only: a repository that a later proposal covers is not a blocker here.
      const uncovered = commands.length && params.unverified !== true && !baselineMode ? uncoveredRepositories(deps, commands) : []
      if (uncovered.length && params.hostBlockers === true) {
        const names = uncovered.map(repository => repository.name).join(', ')
        const blocker: HostBlocker = { kind: 'setup', reason: `${names} ${uncovered.length === 1 ? 'has' : 'have'} no check the run can execute (no verification command and no test script), so the change there can never be verified`,
          command: '', args: [], cwd: '.', requiredAction: `Add a check for ${names} (a "test" script in its package.json, or a verification command for that repository in the project settings), then continue the run.` }
        return { outcome: 'blocked', status: 'blocked', error: { code: 'verification_host_precondition', message: `${blocker.reason}. ${blocker.requiredAction}` },
          output: { valid: false, candidateHash: deps.executionSnapshot(context).candidate?.hash ?? null, reason: 'A repository has no verification command', summary: `No check covers ${names}.`, uncoveredRepositories: uncovered.map(repository => repository.id), blocker: json(blocker) }, verified: null }
      }
      if (uncovered.length) context.progress({ type: 'verification-output', payload: { text: `[verification] ${uncovered.map(repository => repository.name).join(', ')}: no check covers this repository, so the run cannot be verified as a whole.` } })
      const coversAll = deps.context.repositories.every(repository => commands.some(command => command.repositoryId === repository.id))
      const request = { kind: coversAll || params.unverified === true ? 'full' as const : 'scoped' as const, commands, ...(params.unverified === true ? { unverified: true } : {}) }
      // A baseline with no configured check has nothing to validate or run: it is skipped after setup.
      if (commands.length || !baselineMode) validateVerificationRequest(deps.context, request)
      // Setup is validated before anything runs: a setup entry escaping the workspace fails exactly like a check would.
      const setupCommands = (params.setup === 'configured' ? deps.config.setup ?? [] : (params.setup as unknown as VerificationCommand[] | undefined) ?? [])
        .map(({ policy: _policy, ...command }) => withScopeDefault(deps.context, command))
      const setupRequest = { kind: 'scoped' as const, commands: setupCommands }
      if (setupCommands.length) validateVerificationRequest(deps.context, setupRequest)
      const progress = (text: string): void => context.progress({ type: 'verification-output', payload: { text } })
      const concurrency = (params.maxConcurrency as number | undefined) ?? deps.config.efficiency?.verification?.maxConcurrency
      // One machine-wide verification turn per run: runs verify in their own
      // worktrees but share the CPU, and concurrent full suites make timing
      // tests fail. The deadline is taken once the turn is held.
      const run = async (plan: typeof request | typeof setupRequest, maxConcurrency: number | undefined, deadlineCap?: number): Promise<VerificationReceipt> => {
        let release: ReleaseSlot = () => {}
        let waitedSince: number | undefined
        try {
          release = await acquireVerificationSlot({ signal: context.signal, onWait: holders => {
            waitedSince = Date.now()
            progress(`[verification] Waiting for a verification turn: ${holders.length > 1 ? `${holders.length} other runs are` : 'another run is'} verifying on this machine.`)
          } })
        } catch (error) {
          // Cancelled while waiting: let verification observe the aborted signal and settle as cancelled.
          if (!context.signal.aborted) throw error
        }
        if (waitedSince !== undefined && !context.signal.aborted) progress(`[verification] Verification turn acquired after ${Math.round((Date.now() - waitedSince) / 1000)} s.`)
        try {
          return await executeVerification(deps.context, plan, deps.verification(context), progress, context.signal, {
            deadline: cappedDeadline(verificationDeadline(deps, context), deadlineCap), maxConcurrency, idleTimeoutMs: deps.config.guardrails?.['verify-idle-timeout'] === false ? 0 : undefined,
            onEvidence: async (kind, payload) => context.progress({ type: 'runtime-efficiency-event', payload: { kind, ...payload } }),
          })
        } finally { release() }
      }
      const identity = { candidateHash: deps.executionSnapshot(context).candidate?.hash ?? null, scopeId: context.frame.scope.id,
        repositories: deps.context.repositories.map(repository => ({ id: repository.id, path: repository.path })),
        planHash: contentDigest(json(request)), concurrency: concurrency ?? 1 }
      const infrastructureFailure = (receipt: VerificationReceipt): boolean => receipt.commands.some(command => command.exitCode === -1 && command.outcome !== 'cancelled')
      const executionError = (receipt: VerificationReceipt) => ({ status: 'failed' as const, error: { code: receipt.commands.some(command => command.exitCode === -1 && command.outcome === 'timed-out') ? 'verification_timeout' : 'verification_execution_error', message: receipt.reason ?? 'A verification command could not complete' } })
      const blocked = (blocker: HostBlocker, output: JsonObject): PieceResult => ({
        outcome: params.hostBlockers === true ? 'blocked' : 'fail',
        ...(params.hostBlockers === true ? { status: 'blocked' as const, error: { code: 'verification_host_precondition', message: `${blocker.reason} ${blocker.requiredAction}` } } : {}),
        output: { ...output, valid: false, candidateHash: identity.candidateHash, blocker: json(blocker) }, verified: null,
      })
      // Setup never installs a verified candidate or feeds the no-progress
      // fingerprint: it prepares the workspace, it does not judge the change.
      let setup: ReturnType<typeof verificationDiagnostics> | undefined
      if (setupCommands.length) {
        const receipt = await run(setupRequest, 1)
        setup = verificationDiagnostics(receipt)
        if (infrastructureFailure(receipt)) return { outcome: 'failed', ...executionError(receipt), output: { valid: false, candidateHash: identity.candidateHash, reason: receipt.reason ?? 'A setup command could not complete', setup }, verified: null }
        const failed = receipt.commands.find(command => command.exitCode !== 0)
        if (failed) return blocked(setupBlocker(deps, failed), { reason: 'A setup command failed', setup })
      }
      const planKey = (command: Pick<CommandReceipt, 'repositoryId' | 'command' | 'args'> & { cwd?: string }): string => commandKey(deps.context, { ...command, cwd: command.cwd ?? '.' })
      const repositoryRoot = (repositoryId: string): string => deps.context.repositories.find(repository => repository.id === repositoryId)?.path ?? '.'
      const timeLeft = (): boolean => !context.signal.aborted && (verificationDeadline(deps, context) ?? Infinity) > Date.now()
      /**
       * Runs each command by itself as scoped, non-certifying evidence: the runner stops a plan at its
       * first failure, so the commands left over are submitted again until each has its own result.
       * Stops at a self-mutation, cancellation or the node deadline.
       */
      const runSeparately = async (pending: readonly VerificationCommand[], deadlineCap?: number): Promise<Map<string, { command: CommandReceipt; receiptId: string }>> => {
        const results = new Map<string, { command: CommandReceipt; receiptId: string }>()
        let rest = [...new Map(pending.map(command => [planKey(command), command])).values()]
        while (rest.length && timeLeft() && (deadlineCap === undefined || deadlineCap > Date.now())) {
          const scoped = await run({ kind: 'scoped' as const, commands: rest }, concurrency, deadlineCap)
          const executed = scoped.commands.filter(command => command.disposition !== 'not-run')
          for (const command of executed) results.set(planKey(command), { command, receiptId: scoped.id })
          const remaining = rest.filter(command => !results.has(planKey(command)))
          if (remaining.length === rest.length || scoped.selfMutation) break
          rest = remaining
        }
        return results
      }
      const baselineSource = !baselineMode && typeof params.baselineFrom === 'string' ? readBaselineFacts(context.state.$outputs[params.baselineFrom]) : undefined
      // The valid receipt this run already holds for this same candidate, read before anything runs.
      const passedEarlier = flakyConfirm || completeFailures ? deps.verification(context).previous : undefined
      const remainingChecks = async (leftOut: readonly VerificationCommand[]): Promise<JsonObject> => {
        const name = (command: VerificationCommand) => ({ repositoryId: command.repositoryId, command: boundedText([command.command, ...command.args].join(' '), 512) })
        const usual = (command: VerificationCommand): number | undefined => baselineSource?.commands.find(fact => fact.key === planKey(command) && fact.classification === 'green')?.durationMs
          ?? passedEarlier?.commands.find(earlier => earlier.exitCode === 0 && planKey(earlier) === planKey(command))?.durationMs
        const cheap = leftOut.filter(command => (usual(command) ?? 0) <= REMAINING_CHECK_MS)
        const notRun = leftOut.filter(command => !cheap.includes(command)).map(command => ({ ...name(command), reason: `usually takes about ${Math.round(usual(command)! / 1000)} s, so it was not run after an earlier check failed` }))
        progress(`[verification] An earlier check failed; running ${cheap.length} of the ${leftOut.length} remaining check${leftOut.length === 1 ? '' : 's'} so the whole failure set is known in one round.`)
        const results = cheap.length ? await runSeparately(cheap.map(command => usual(command) === undefined ? { ...command, timeoutMs: Math.min(command.timeoutMs ?? REMAINING_CHECK_MS, REMAINING_CHECK_MS) } : command), Date.now() + 3 * REMAINING_CHECK_MS)
          : new Map<string, { command: CommandReceipt; receiptId: string }>()
        const finished = [...results.values()].map(result => result.command).filter(command => command.exitCode !== -1)
        // A check that was stopped or never started here says nothing: it is listed as not run, never as passed or failed.
        for (const command of cheap) if (!finished.some(result => planKey(result) === planKey(command))) notRun.push({ ...name(command), reason: 'did not finish in the time kept for the remaining checks' })
        return json({ ...verificationDiagnostics({ commands: finished } as VerificationReceipt), passed: finished.filter(command => command.exitCode === 0).length, failed: finished.filter(command => command.exitCode !== 0).length, notRun }) as JsonObject
      }
      const baselineExtras = (): JsonObject => ({ ...(setup ? { setup } : {}) })
      /** A baseline never certifies and never counts as a correction round: it states facts about the unchanged code. */
      const baselineResult = (facts: BaselineFacts, evidence: VerificationReceipt | undefined, extras: JsonObject): PieceResult => {
        const note = baselineNote(facts)
        return { outcome: facts.status === 'red' || facts.status === 'incomplete' ? 'fail' : 'pass', verified: null, ...(evidence ? { receipt: receiptEvidence(evidence) } : {}),
          output: { ...(evidence ? { receiptId: evidence.id } : {}), valid: facts.status === 'green', candidateHash: identity.candidateHash, baseline: true, ...(facts.status === 'skipped' ? { skipped: true } : {}),
            baselineFacts: json(facts), baselineNote: note, summary: note, ...extras, ...(evidence ? verificationDiagnostics(evidence) : { commands: [] }) } }
      }
      if (baselineMode && commands.length === 0) {
        progress('[baseline] No configured check exists for this project: nothing to run on the unchanged code.')
        return baselineResult(baselineFacts(identity.candidateHash, []), undefined, baselineExtras())
      }
      // A baseline recorded for this same unchanged code, plan, toolchain and environment (by another
      // run cut from the same commit) is stated again instead of run again. Setup above still ran:
      // this checkout needs its own dependencies whatever another one found.
      // The cache is keyed and compared on the checkout-independent identity of everything the checks
      // can read here (the candidate content, plus the git-ignored local files and submodule state the
      // candidate does not name), read together with the candidate hash it belongs to and before any
      // check runs: no identity, or one for another candidate, means no cache.
      let baselineKey: string | undefined, baselineContent: string | undefined, baselineInputs: string | undefined
      const contentIdentity = (): { content: string; inputs: string | undefined } | undefined => {
        try {
          const read = deps.candidateContent?.(context)
          if (!read || identity.candidateHash === null || read.candidateHash !== identity.candidateHash || !read.contentHash) return undefined
          return { content: read.contentHash, inputs: read.inputsHash || undefined }
        } catch { return undefined }
      }
      if (baselineMode && identity.candidateHash) {
        const read = contentIdentity()
        baselineContent = read?.content
        baselineInputs = read?.inputs
        if (baselineContent && baselineInputs) try { baselineKey = baselineCacheKey(deps.context, { contentHash: baselineInputs, commands, setup: setupCommands }) } catch { baselineKey = undefined }
        const stored = baselineKey ? await advisoryMemory(context, () => deps.memory(context).get(BASELINE_CACHE_NAMESPACE, baselineKey!)) : undefined
        const cached = stored && baselineInputs ? cachedBaseline(stored.value, { contentHash: baselineInputs, candidateHash: identity.candidateHash }) : undefined
        if (cached) {
          progress(`[baseline] Reusing the baseline recorded ${cached.recordedAt} for this same code, plan and environment; the checks are not run again.`)
          return baselineResult(cached, undefined, { ...baselineExtras(), baselineCache: 'hit' })
        }
      }
      // `baselineRun: 'cached'`: the recipe wants what is already known about the unchanged code and this
      // checkout prepared (setup above ran, and a setup that fails still blocks here), but not a whole run
      // of the checks before there is a change to judge, unless the project's checks are known to be quick: then
      // knowing what fails already costs next to nothing. A baseline is context and waives nothing.
      const usualDuration = baselineMode && params.baselineRun === 'cached' && configuredPlanHash
        ? (await advisoryMemory(context, () => deps.memory(context).get(PLAN_DURATION_NAMESPACE, configuredPlanHash)))?.value.durationMs : undefined
      if (baselineMode && params.baselineRun === 'cached' && !(typeof usualDuration === 'number' && usualDuration <= QUICK_BASELINE_MS)) {
        progress('[baseline] No earlier result for this same unchanged code: the checks are not run before the change.')
        const unmeasured = baselineResult(baselineFacts(identity.candidateHash, []), undefined, { ...baselineExtras(), baselineCache: 'miss', notMeasured: true })
        return { ...unmeasured, output: { ...(unmeasured.output as JsonObject), baselineNote: BASELINE_NOT_MEASURED_NOTE, summary: BASELINE_NOT_MEASURED_NOTE } }
      }
      const memoryKey = contentDigest(identity)
      const known = await advisoryMemory(context, () => deps.memory(context).get(['verification', 'known-commands'], memoryKey))
      let receipt = await run(request, concurrency)
      let blocker = receipt.valid ? undefined : preconditionBlock(deps.context, receipt)
      // A missing toolchain or dependency (exit 127, "command not found", a
      // Playwright browser build) is the host's to fix, not the fixer's: a
      // fresh worktree has no node_modules whatever wrote the code. Install
      // once where the failing command runs and verify again; only the second
      // receipt becomes feedback.
      // Installed versions outside their declared ranges (a stale warm-linked
      // tree) count as environmental whatever the failing output says.
      let environmentRepair: { attempted: true; installs: Array<{ command: string; args: string[]; root: string; ok: boolean; detail: string }>; reverified: boolean; drift?: Array<{ root: string; name: string; declared: string; installed: string }> } | undefined
      const environment = !blocker && !receipt.valid && guardrailEnabled(deps.config.guardrails, 'environment-repair') ? environmentFailure(deps.context, receipt) : undefined
      if (environment) {
        const drift = environment.drift.flatMap(item => item.drift.map(entry => ({ root: checkoutRelative(deps.context, item.root), ...entry }))).slice(0, 20)
        if (drift.length) progress(`[environment] Installed dependencies do not satisfy their declared ranges (${describeDrift(drift)}); the host reinstalls them before judging the failure.`)
        const repair = await repairEnvironment(deps.context, receipt, deps.config.guardrails, progress)
        environmentRepair = { attempted: true, reverified: false, installs: repair.installs.map(install => ({ command: install.command, args: install.args, root: checkoutRelative(deps.context, install.root), ok: install.ok, detail: boundedText(install.detail, 1_000) })), ...(drift.length ? { drift } : {}) }
        if (repair.refused) blocker = repair.refused
        else if (repair.installs.some(install => install.ok)) {
          progress('[environment] Verification failed on the environment (missing dependencies or tools); the host installed them and is verifying again.')
          receipt = await run(request, concurrency)
          environmentRepair.reverified = true
          blocker = receipt.valid ? undefined : preconditionBlock(deps.context, receipt)
        }
      }
      // Verification that rewrote candidate files itself (a lint pre-step
      // regenerating a tracked mapping) is not a code failure: reverting the
      // file only makes the next run regenerate it. Keep it in the candidate
      // and verify once more; output that changes again is the repository's
      // or operator's to fix, never a correction round.
      let adopted: CandidateFileChange[] | undefined, nondeterministic: HostBlocker | undefined
      if (!blocker && selfMutationOnly(receipt) && !context.signal.aborted && (verificationDeadline(deps, context) ?? Infinity) > Date.now()) {
        const first = receipt.selfMutation!
        if (!guardrailEnabled(deps.config.guardrails, 'verification-output-adoption')) nondeterministic = nondeterministicOutputBlocker(deps.context, receipt, false)
        else {
          progress(`[verification] Verification commands modified ${describeModifiedFiles(first)}; keeping them in the candidate and verifying once more.`)
          receipt = await run(request, concurrency)
          if (receipt.valid) { adopted = first.files; progress(adoptedOutputNote(first)) }
          else if (selfMutationOnly(receipt)) nondeterministic = nondeterministicOutputBlocker(deps.context, receipt, true)
          else blocker = preconditionBlock(deps.context, receipt)
        }
      }
      const progressKey = 'verification-' + contentDigest(context.frame.nodePath).slice(0, 20)
      const previous = context.state.$vars[progressKey] as { fingerprint?: string; count?: number; adopted?: CandidateFileChange[]; lastFailure?: StoredFailure; flakyConfirmed?: { candidateHash: string | null; keys: string[] }
        lastRed?: { candidateHash: string | null; receiptId: string }; reverify?: { receiptId: string; count: number } } | undefined
      // `reverifyVars` / `personReverifyVars`: the `$vars` a recipe sets to the receipt id of a red result it sends
      // back on purpose. Both keep an identical failure out of the no-progress count. Only a var the recipe declares
      // as set from a person's own answer (`personReverifyVars`) lifts the rule that a test this change owns which
      // fails and then passes is intermittent: a role's word that it repaired something never does.
      const namesOf = (value: unknown): string[] => Array.isArray(value) ? value.filter((name): name is string => typeof name === 'string') : []
      const personVars = namesOf(params.personReverifyVars)
      const reverifyVars = [...new Set([...personVars, ...namesOf(params.reverifyVars)])]
      const requestOf = (receiptId: unknown): ReverifyRequest | undefined => {
        if (typeof receiptId !== 'string' || !receiptId.length) return undefined
        const name = reverifyVars.find(candidate => context.state.$vars[candidate] === receiptId)
        return name === undefined ? undefined : { var: name, by: personVars.includes(name) ? 'person' : 'recipe' }
      }
      const requestedFor = (receiptId: unknown): boolean => requestOf(receiptId) !== undefined
      if (baselineMode && !blocker && !nondeterministic && !infrastructureFailure(receipt) && !context.signal.aborted) {
        // Every configured command gets its own fact: the ones the first failure left out run now,
        // and each red one runs once more, so "fails on the base" is never said after one execution.
        const first = new Map(receipt.commands.filter(command => command.disposition !== 'not-run').map(command => [planKey(command), command]))
        for (const [key, value] of await runSeparately(commands.filter(command => !first.has(planKey(command))))) first.set(key, value.command)
        const red = commands.filter(command => { const result = first.get(planKey(command)); return !!result && result.exitCode !== 0 && result.exitCode !== -1 })
        if (red.length) progress(`[baseline] ${red.length} configured check${red.length === 1 ? '' : 's'} failed on the unchanged code; running ${red.length === 1 ? 'it' : 'them'} once more to tell a pre-existing failure from an unreliable check.`)
        const second = red.length ? await runSeparately(red) : new Map<string, { command: CommandReceipt; receiptId: string }>()
        const facts = baselineFacts(identity.candidateHash, commands.map(command => baselineCommandFact(deps.context, command, first.get(planKey(command)), second.get(planKey(command))?.command)))
        // Stored only when the candidate content the checks ran on is still the content the key names.
        // The key is the state the checks started from; an ignored file they wrote themselves (a build
        // output) is their result, so it is not compared here.
        const unchanged = !!baselineContent && contentIdentity()?.content === baselineContent
        const cacheable = !!baselineKey && !!baselineInputs && unchanged && baselineCacheable(facts) && !context.signal.aborted
        if (cacheable) await advisoryMemory(context, () => deps.memory(context).put(BASELINE_CACHE_NAMESPACE, baselineKey!, json(baselineCacheEntry(deps.context.runId, baselineInputs!, facts)) as JsonObject))
        for (const line of baselineNote(facts).split('\n')) progress('[baseline] ' + line)
        return baselineResult(facts, receipt, { ...baselineExtras(), ...(baselineKey ? { baselineCache: cacheable ? 'stored' : 'miss' } : {}), ...(environmentRepair ? { environmentRepair } : {}), ...(adopted ? { adoptedOutputs: json(adopted) } : {}) })
      }
      // Flaky confirmation (param `flakyConfirm: 'auto'`): a red receipt that is neither the host's
      // environment, nor a blocker, nor an execution error may be a check that failed under load.
      // When every failed command is eligible (see verification-flake.ts: never a test this change
      // owns), the whole plan runs once more on the same unchanged candidate. A valid second
      // receipt is a real receipt (every command passed in one execution on this candidate hash)
      // and carries the flaky record; red twice goes on as a failure with both executions.
      let flaky: FlakyRecord[] = [], confirmation: JsonObject | undefined
      let confirmedKeys = previous?.flakyConfirmed && previous.flakyConfirmed.candidateHash === identity.candidateHash && Array.isArray(previous.flakyConfirmed.keys) ? [...previous.flakyConfirmed.keys] : []
      let ownershipCache: ChangeOwnership | undefined
      const ownershipOf = (): ChangeOwnership => ownershipCache ??= changeOwnership(deps.context, deps.change)
      const flakeMemory = ['verification', 'known-commands', 'flaky']
      const environmental = !receipt.valid && !!environmentFailure(deps.context, receipt)
      if (flakyConfirm && !receipt.valid && !blocker && !nondeterministic && !receipt.selfMutation && !infrastructureFailure(receipt) && !context.signal.aborted && !environmental && receipt.candidateHash === identity.candidateHash) {
        const failed = failedCommands(receipt)
        const ownership = failed.length ? ownershipOf() : undefined
        const histories = new Map<string, FlakeHistory | undefined>()
        for (const command of failed) histories.set(planKey(command), (await advisoryMemory(context, () => deps.memory(context).get(flakeMemory, planKey(command))))?.value as unknown as FlakeHistory | undefined)
        const verdicts = failed.map(command => flakeEligibility({ command, repositoryRoot: repositoryRoot(command.repositoryId), ownership: ownership!, history: histories.get(planKey(command)), confirmed: confirmedKeys.includes(planKey(command)),
          passedEarlier: !!passedEarlier?.valid && passedEarlier.candidateHash === receipt.candidateHash && passedEarlier.commands.some(earlier => earlier.exitCode === 0 && planKey(earlier) === planKey(command)) }))
        const refused = verdicts.find(verdict => !verdict.eligible)
        const deadline = verificationDeadline(deps, context)
        const expectedMs = receipt.commands.reduce((total, command) => total + Math.max(0, command.durationMs), 0)
        if (!failed.length) confirmation = undefined
        else if (refused) confirmation = { status: 'not-eligible', reason: refused.reason, ...(refused.owned.length ? { files: refused.owned } : refused.files.length ? { files: refused.files } : {}) }
        // A confirmation the deadline would cut proves nothing and burns the time the failure report needs.
        else if (deadline !== undefined && deadline - Date.now() < expectedMs + 5_000) confirmation = { status: 'skipped', reason: 'deadline' }
        else {
          const names = failed.map(command => '`' + [command.command, ...command.args].join(' ').slice(0, 120) + '`').join(', ')
          progress(`[verification] ${names} failed in a way a busy machine or a shared resource explains (${[...new Set(verdicts.map(verdict => verdict.signature ?? verdict.reason))].join(', ')}); running the plan once more on the unchanged candidate to confirm it.`)
          confirmedKeys = [...new Set([...confirmedKeys, ...failed.map(planKey)])].slice(-200)
          const second = await run(request, concurrency)
          const remember = async (passedOnRerun: boolean): Promise<void> => {
            for (const command of failed) await advisoryMemory(context, () => deps.memory(context).put(flakeMemory, planKey(command), { ...recordConfirmation(histories.get(planKey(command)), passedOnRerun), command: [command.command, ...command.args].join(' ').slice(0, 512), repositoryId: command.repositoryId }))
          }
          if (context.signal.aborted) receipt = second
          else if (second.valid && second.candidateHash === receipt.candidateHash) {
            flaky = failed.map((command, index) => {
              const again = second.commands.find(item => planKey(item) === planKey(command)) ?? command
              return { repositoryId: command.repositoryId, command: boundedText(command.command, 512), args: command.args.slice(0, 16).map(arg => boundedText(arg, 128)), cwd: checkoutRelative(deps.context, command.cwd), scope: 'confirmation' as const, reason: verdicts[index]!.reason,
                ...(verdicts[index]!.signature ? { signature: verdicts[index]!.signature } : {}), candidateHash: second.candidateHash, first: flakeExecution(receipt.id, command), second: flakeExecution(second.id, again) }
            })
            for (const record of flaky) progress('[verification] ' + describeFlaky(record) + ' Recorded as a flaky pass; the delivery will show it.')
            // The red execution is not a ledger receipt (only the green one is committed): its bounded output travels here.
            confirmation = { status: 'passed-on-rerun', firstReceiptId: receipt.id, first: json(failureEvidence(deps, receipt)) }
            receipt = second
            await remember(true)
          } else if (infrastructureFailure(second) || second.selfMutation || second.candidateHash !== receipt.candidateHash) {
            // The re-run did not produce a verdict (stopped, or the candidate moved): the first receipt stands.
            confirmation = { status: 'inconclusive', reason: boundedText(second.reason ?? 'The confirmation run did not complete', 500), receiptId: second.id }
          } else {
            const same = sameFailingSet(deps.context, receipt, second)
            progress(`[verification] The failure reproduced on the re-run${same ? '' : ' (with a different set of failing commands)'}: it is reported as a real failure.`)
            confirmation = { status: 'confirmed', sameFailingSet: same, ...(same ? {} : { unstable: true }), first: json(failureEvidence(deps, receipt)) }
            receipt = second
            blocker = preconditionBlock(deps.context, receipt)
            await remember(false)
          }
        }
      }
      // An earlier visit of this node failed on this very candidate and this one passes (the recipe
      // verified again because the correction role changed nothing): the same pass on re-run, one
      // visit later. It is never silent either, and a test this change owns that fails and then
      // passes is an intermittent test of the change: that stays a failure for the correction role.
      // This is judged whatever happened inside this visit: an immediate re-run that confirmed another,
      // eligible failure says nothing about the red result an earlier visit stored.
      let intermittent: FlakyRecord[] = [], intermittentUnknown = false
      const stored = flakyConfirm && receipt.valid && !adopted && previous?.lastFailure && identity.candidateHash !== null && previous.lastFailure.candidateHash === identity.candidateHash ? previous.lastFailure : undefined
      // The recipe sent this red result back on purpose (a repair outside the candidate, a person who asked for
      // the checks again): it names the `$vars` it sets to that result's receipt id.
      const asked = stored ? requestOf(stored.receiptId) : undefined
      // A failure that was the environment's and passes later is a repaired environment, not a flaky check: it is
      // recorded only when a person asked for that verification, because the person was told the pass would say so.
      const earlierFailure = stored && (!stored.environment || asked?.by === 'person') ? stored : undefined
      if (earlierFailure && Array.isArray(earlierFailure.commands)) {
        const records = earlierFailure.commands.flatMap(failure => {
          const again = receipt.commands.find(item => planKey(item) === failure.key)
          return again ? [{ stored: failure, record: { repositoryId: failure.repositoryId, command: failure.command, args: failure.args, cwd: failure.cwd, scope: 're-verify' as const, reason: asked ? 'requested' as const : 'unreproduced' as const,
            ...(asked ? { requestedBy: asked.by, requestVar: asked.var } : {}),
            ...(failure.signature ? { signature: failure.signature } : {}), candidateHash: receipt.candidateHash, first: failure.execution, second: flakeExecution(receipt.id, again) } satisfies FlakyRecord }] : []
        })
        // Only a person's request answers for a test the change owns (or one whose ownership nobody could
        // measure). A request the recipe made by itself, on a role's claim, leaves the rule in force.
        const unsettled = asked?.by === 'person' ? [] : records.filter(item => item.stored.owned === true || item.stored.ownershipUnknown === true)
        intermittent = unsettled.map(item => item.record)
        intermittentUnknown = unsettled.length > 0 && unsettled.every(item => item.stored.owned !== true)
        if (!intermittent.length) {
          const reverified = records.map(item => item.record)
          for (const record of reverified) progress('[verification] ' + describeFlaky(record) + ' Recorded as a flaky pass; the delivery will show it.')
          const earlier = { firstReceiptId: earlierFailure.receiptId, ...(asked ? { requested: true, requestedBy: asked.by, requestVar: asked.var } : {}),
            ...(records.some(item => item.stored.owned === true) ? { ownedTest: true } : {}), ...(earlierFailure.environment ? { environmentFailure: true } : {}) }
          // A visit that also confirmed another failure on an immediate re-run keeps that confirmation and adds this one.
          if (reverified.length) confirmation = flaky.length && confirmation ? { ...confirmation, reverify: { status: 'passed-on-reverify', ...earlier } } : { status: 'passed-on-reverify', ...earlier }
          flaky = [...flaky, ...reverified]
          // The project's record counts this pass only for a failure that looked like a flake (a port, a launch, a
          // timeout): an ordinary failure that did not reproduce, or a pass the recipe asked for, says nothing about the check.
          for (const { stored } of asked ? [] : records.filter(item => item.stored.signature)) {
            const history = (await advisoryMemory(context, () => deps.memory(context).get(flakeMemory, stored.key)))?.value as unknown as FlakeHistory | undefined
            await advisoryMemory(context, () => deps.memory(context).put(flakeMemory, stored.key, { ...recordConfirmation(history, true), command: [stored.command, ...stored.args].join(' ').slice(0, 512), repositoryId: stored.repositoryId }))
          }
        } else progress((intermittentUnknown
          ? `[verification] ${intermittent.length === 1 ? 'A check' : 'Checks'} that failed passed when verified again on the same unchanged candidate, and the host could not measure which tests this change owns: the pass is not accepted on its own.`
          : `[verification] ${intermittent.length === 1 ? 'A check' : 'Checks'} that failed on a test this change added, modified or tagged passed when verified again on the same unchanged candidate: the test is intermittent, which is the change's to fix.`)
          + (asked ? ' The re-verification was requested by the recipe, not by a person, so the rule stands.' : ''))
      }
      // The complete failure set (param `failureSet: 'complete'`): the runner stops a plan at its first
      // failure, so a correction round saw one failure class at a time. The commands left out run
      // once as scoped evidence: never a certificate, never part of the no-progress fingerprint.
      let additionalChecks: JsonObject | undefined
      if (completeFailures && !receipt.valid && !blocker && !nondeterministic && !receipt.selfMutation && !infrastructureFailure(receipt) && !context.signal.aborted) {
        const ran = new Set(receipt.commands.filter(command => command.disposition !== 'not-run').map(planKey))
        const leftOut = commands.filter(command => !ran.has(planKey(command)))
        if (leftOut.length) additionalChecks = await remainingChecks(leftOut)
      }
      await advisoryMemory(context, () => deps.memory(context).put(['verification', 'known-commands'], memoryKey, {
        ...identity, observations: Math.min(1_000_000, typeof known?.value.observations === 'number' ? known.value.observations + 1 : 1),
        lastAttemptId: context.frame.attemptId, lastReceiptId: receipt.id, lastValid: receipt.valid,
        commands: receipt.commands.map(command => ({ repositoryId: command.repositoryId, command: command.command, exitCode: command.exitCode })),
      }))
      // How long the project's own checks take when they pass, for the next run's `baselineRun: 'cached'`.
      if (receipt.valid && configuredPlanHash) {
        const own = new Set(ownPlan.map(planKey))
        await advisoryMemory(context, () => deps.memory(context).put(PLAN_DURATION_NAMESPACE, configuredPlanHash, { durationMs: receipt.commands.filter(command => own.has(planKey(command))).reduce((total, command) => total + command.durationMs, 0) }))
      }
      const infrastructure = infrastructureFailure(receipt)
      const outcome = infrastructure ? 'failed' : receipt.valid ? 'pass' : 'fail'
      const fingerprint = contentDigest(json({ candidateHash: identity.candidateHash,
        failures: receipt.commands.filter(command => command.exitCode !== 0).map(command => ({ repositoryId: command.repositoryId, command: command.command, args: command.args, cwd: command.cwd, exitCode: command.exitCode })) }))
      // Adopted output stays adopted for the rest of the run: a later pass that no longer mutates must not invite its revert.
      const adoptedOutputs = [...new Map([...(Array.isArray(previous?.adopted) ? previous.adopted : []), ...(adopted ?? [])].map(file => [file.repositoryId + '\0' + file.path, file])).values()].slice(0, 200)
      // A requested re-verification (`reverifyVars` names a `$var` that equals the receipt id of the red result this
      // node stored for this candidate): the person or the recipe asked for the same checks on the same candidate, so
      // an identical failure is the answer to that request, not one more round without progress. It keeps the count
      // where it was. Bounded three ways: the stored value is consumed by the visit (the next red result has another
      // receipt id, and a value already honoured is never honoured again), an unrequested repeat still counts, and at
      // most REQUESTED_REVERIFY_LIMIT requests of one identical failure are honoured.
      const lastRed = previous?.lastRed && typeof previous.lastRed.receiptId === 'string' && previous.lastRed.candidateHash === identity.candidateHash ? previous.lastRed : undefined
      const repeated = !receipt.valid && !infrastructure && !baselineMode && previous?.fingerprint === fingerprint
      // The requests already honoured belong to one failure: they are kept while it repeats (an intermittent visit keeps its fingerprint).
      const honoured = previous?.reverify && typeof previous.reverify.receiptId === 'string' && (repeated || intermittent.length > 0) ? previous.reverify : undefined
      const requestedRepeat = repeated && lastRed !== undefined && requestedFor(lastRed.receiptId) && lastRed.receiptId !== honoured?.receiptId
      const uncounted = requestedRepeat && (honoured?.count ?? 0) < REQUESTED_REVERIFY_LIMIT
      const reverify = uncounted ? { receiptId: lastRed!.receiptId, count: (honoured?.count ?? 0) + 1 } : requestedRepeat ? { receiptId: lastRed!.receiptId, count: honoured?.count ?? 0 } : honoured
      if (uncounted) progress(`[verification] The checks were run again on request and failed the same way on the unchanged candidate; this visit does not count toward the no-progress stop (request ${reverify!.count} of ${REQUESTED_REVERIFY_LIMIT}).`)
      else if (requestedRepeat) progress(`[verification] The checks were run again on request and failed the same way; ${REQUESTED_REVERIFY_LIMIT} requests for this same failure were already honoured, so this visit counts toward the no-progress stop.`)
      const count = intermittent.length ? (previous?.count ?? 0) + 1 : receipt.valid ? 0 : uncounted ? Math.max(1, previous?.count ?? 1) : previous?.fingerprint === fingerprint ? (previous.count ?? 0) + 1 : 1
      // What a later visit needs to recognise a request: the red result of this candidate (kept across an intermittent
      // visit, which gave no new red result).
      const storedRed = !reverifyVars.length ? undefined : !receipt.valid && !infrastructure ? { candidateHash: identity.candidateHash, receiptId: receipt.id } : intermittent.length ? lastRed : undefined
      // A baseline that ends here (a blocker, an execution error) is not a correction round.
      // The no-progress stop is for a candidate that keeps failing. An intermittent result (every check
      // green on this visit) is never a terminal failure: it stays `fail` and the recipe bounds it.
      const stalled = !baselineMode && !infrastructure && !receipt.valid && count >= 3
      const verified = !baselineMode && !intermittent.length && receipt.valid && receipt.commands.length > 0 && !receipt.unverifiedRepositories?.length
      // The failure that survives the host's own repair still looks environmental (a missing
      // tool, a broken install, drifted dependencies): a correction role that repairs the
      // environment changes no candidate file, so the host verifies again instead of calling
      // the unchanged candidate a stalled correction (capability environmentRepairSignal).
      const environmentStill = !infrastructure && !receipt.valid && !blocker && !nondeterministic && !!environmentFailure(deps.context, receipt)
      // What a later visit on this same candidate needs to recognise a pass on re-verify.
      let storedFailure: StoredFailure | undefined
      if (flakyConfirm && intermittent.length) storedFailure = previous?.lastFailure
      else if (flakyConfirm && !receipt.valid && !infrastructure && !blocker && !nondeterministic && !context.signal.aborted) {
        const failed = failedCommands(receipt).slice(0, 10)
        // What earlier red results of this same unchanged candidate said stays said: a test this change owns that failed
        // on an earlier visit and is not among this visit's failures has already failed and then passed on this
        // candidate, so a later green visit must still answer for it. A failure that was the environment's is not kept.
        const earlier = previous?.lastFailure && previous.lastFailure.candidateHash === identity.candidateHash && identity.candidateHash !== null && !previous.lastFailure.environment && Array.isArray(previous.lastFailure.commands) ? previous.lastFailure.commands : []
        const before = (key: string) => earlier.find(item => item.key === key)
        if (failed.length) {
          const current = failed.map(command => {
            const verdict = flakeEligibility({ command, repositoryRoot: repositoryRoot(command.repositoryId), ownership: ownershipOf() })
            const key = planKey(command)
            return { key, repositoryId: command.repositoryId, command: boundedText(command.command, 512), args: command.args.slice(0, 16).map(arg => boundedText(arg, 128)), cwd: boundedText(checkoutRelative(deps.context, command.cwd), 512),
              owned: verdict.owned.length > 0 || before(key)?.owned === true, ...(ownershipOf().known && before(key)?.ownershipUnknown !== true ? {} : { ownershipUnknown: true }), ...(verdict.signature ? { signature: verdict.signature } : {}), execution: flakeExecution(receipt.id, command) }
          })
          const kept = earlier.filter(item => (item.owned === true || item.ownershipUnknown === true) && !current.some(now => now.key === item.key))
          // An environment failure on top of an unsettled earlier one does not clear it: only a failure that
          // stands alone as the environment's makes the next pass a repaired environment.
          const unsettledBefore = earlier.some(item => item.owned === true || item.ownershipUnknown === true)
          storedFailure = { candidateHash: identity.candidateHash, receiptId: receipt.id, environment: environmentStill && !unsettledBefore, commands: [...current, ...kept].slice(0, 20) }
        }
      }
      const comparison = baselineSource && !receipt.valid ? compareWithBaseline(deps.context, baselineSource, receipt) : undefined
      const extendedOutput = (): JsonObject => {
        if (!extended) return {}
        const executed = receipt.commands.filter(command => command.disposition !== 'not-run')
        return { counts: { commands: commands.length, passed: executed.filter(command => command.exitCode === 0).length, failed: executed.filter(command => command.exitCode !== 0).length, notRun: Math.max(0, commands.length - executed.length) },
          ...(baselineMode ? { baseline: true } : {}),
          ...(flaky.length ? { flaky: json(flaky), evidenceFlags: [FLAKY_PASS_FLAG], flakyNote: flaky.map(describeFlaky).join('\n') } : {}),
          ...(confirmation ? { flakyConfirmation: confirmation } : {}), ...(additionalChecks ? { additionalChecks } : {}), ...(comparison?.length ? { baselineComparison: json(comparison) } : {}) }
      }
      const output = { receiptId: receipt.id, valid: receipt.valid, candidateHash: adopted ? receipt.candidateHash : identity.candidateHash, noProgressCount: count, ...(receipt.reason ? { reason: receipt.reason } : {}), ...(stalled ? { reason: 'Verification failed three times without candidate changes' } : {}),
        ...(setup ? { setup } : {}), ...(environmentRepair ? { environmentRepair } : {}), ...(environmentStill ? { environmentFailure: true } : {}), ...(receipt.selfMutation ? { selfMutation: json(receipt.selfMutation) } : {}),
        ...(adoptedOutputs.length ? { adoptedOutputs: json(adoptedOutputs) } : {}), summary: verificationSummary(receipt), ...verificationDiagnostics(receipt), ...extendedOutput(),
        ...(requestedRepeat ? { reverify: { requested: true, counted: !uncounted, requests: reverify!.count, limit: REQUESTED_REVERIFY_LIMIT } } : {}) }
      const vars = { [progressKey]: { fingerprint: intermittent.length ? previous?.fingerprint ?? fingerprint : fingerprint, count, ...(adoptedOutputs.length ? { adopted: json(adoptedOutputs) } : {}),
        ...(flakyConfirm && confirmedKeys.length ? { flakyConfirmed: { candidateHash: identity.candidateHash, keys: confirmedKeys } } : {}), ...(storedFailure ? { lastFailure: json(storedFailure) } : {}),
        ...(storedRed ? { lastRed: storedRed } : {}), ...(reverify ? { reverify } : {}) } }
      const evidence = receiptEvidence(receipt, flaky, configuredPlanHash)
      if (nondeterministic) return { outcome: params.hostBlockers === true ? 'blocked' : 'failed', status: params.hostBlockers === true ? 'blocked' : 'failed', vars, receipt: evidence, verified: null,
        error: { code: NONDETERMINISTIC_OUTPUT_CODE, message: `${nondeterministic.reason}. ${nondeterministic.requiredAction}` }, output: { ...output, valid: false, blocker: json(nondeterministic) } }
      // Without the opt-in outcome a blocker still travels in the output, and the no-progress stop keeps bounding the loop.
      if (blocker && (params.hostBlockers === true || !stalled)) return { ...blocked(blocker, output), vars, receipt: evidence }
      if (intermittent.length) {
        const reason = intermittentUnknown
          ? 'A check failed and then passed on the same unchanged candidate, and the host could not measure which tests this change owns, so the pass is not accepted without a decision'
          : 'A test this change added, modified or tagged failed and then passed on the same unchanged candidate: it is intermittent and must be made deterministic'
        return { outcome: 'fail', vars, verified: null, receipt: evidence,
          output: { ...output, valid: false, reason, intermittent: json(intermittent), intermittentReason: intermittentUnknown ? 'ownership-unknown' : 'change-owned-test' } }
      }
      return { outcome: stalled ? 'failed' : outcome, vars, ...(stalled ? { status: 'failed' as const, error: { code: 'verification_no_progress', message: noProgressMessage(receipt) } } : {}), ...(infrastructure ? executionError(receipt) : {}),
        output: { ...output, ...(blocker ? { blocker: json(blocker) } : {}) },
        receipt: evidence, ...(verified ? { verified: { receiptId: receipt.id, candidateHash: receipt.candidateHash, atTransition: context.frame.transition, revision: context.frame.transition } } : { verified: null }) }
  }
  return piece
}

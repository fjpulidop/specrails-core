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

export function receiptEvidence(receipt: VerificationReceipt): ReceiptEvidence {
  return { id: receipt.id, candidateHash: receipt.candidateHash, valid: receipt.valid, scope: receipt.kind, evidence: json(receipt) }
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
  const configured = params.commands === undefined || params.commands === 'configured' ? deps.config.verification : params.commands as unknown as VerificationCommand[]
  const commands = configured.map(command => withScopeDefault(deps.context, command))
  if (typeof params.additionalCommandsFrom === 'string') {
    const source = context.state.$outputs[params.additionalCommandsFrom] as { structured?: { verification?: unknown } } | undefined
    const proposals = source?.structured?.verification
    if (!Array.isArray(proposals) || proposals.length > 20) throw new Error('Verification proposals must be a bounded array from a committed agent output')
    // Host checks always stay mandatory. The same scoped command validation
    // applies to these actual subprocesses and to configured checks below.
    for (const proposal of proposals) {
      if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)) throw new Error('Invalid verification proposal')
      if (!deps.context.repositories.some(repository => repository.id === (proposal as VerificationCommand).repositoryId)) throw new Error('Unknown verification repository')
    }
    commands.push(...admitVerificationProposals(deps.context, commands, proposals as VerificationCommand[], raw => withScopeDefault(deps.context, raw)))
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
  return commands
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

export function verifyPiece(bindings: PieceDependencyProvider): Piece {
  const piece: Piece = {
    descriptor: { kind: 'verify', paramsSchema: paramsSchema({ commands: { oneOf: [{ const: 'configured' }, verificationCommandList] },
      additionalCommandsFrom: { type: 'string', minLength: 1, maxLength: 128 }, unverified: { type: 'boolean' }, maxConcurrency: { type: 'integer', minimum: 1, maximum: 4 },
      setup: { oneOf: [{ const: 'configured' }, verificationCommandList] }, hostBlockers: { type: 'boolean' }, machineInstalls: { enum: ['ask'] } }, ['commands']), outcomes: [...VERIFY_OUTCOMES, 'blocked'], effect: 'write', requiresAI: false, storeAccess: 'write' },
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
      const commands = resolveVerificationPlan(deps, context, params)
      // Nothing configured and nothing proposed: the run cannot verify any change.
      // With host blockers that is the person's action to take (add a check),
      // stated as such before any spend, never a bare validation failure.
      if (commands.length === 0 && params.unverified !== true && params.hostBlockers === true) {
        const blocker: HostBlocker = { kind: 'setup', reason: 'no verification command is configured for this project and the plan proposed none, so the run cannot check any change',
          command: '', args: [], cwd: '.', requiredAction: 'Add a check the run can execute (for example a "test" script in package.json, or a verification command in the project settings), then retry the run.' }
        const nothingToRun: PieceResult = { outcome: 'blocked', status: 'blocked', error: { code: 'verification_host_precondition', message: `${blocker.reason}. ${blocker.requiredAction}` },
          output: { valid: false, candidateHash: deps.executionSnapshot(context).candidate?.hash ?? null, reason: 'No verification command to run', summary: 'No verification command is configured or proposed.', blocker: json(blocker) }, verified: null }
        return nothingToRun
      }
      // A repository with no check at all: the run could never be certified, whatever passes.
      // Say which, before any spend, instead of ending "unverified" after the checks.
      const uncovered = commands.length && params.unverified !== true ? uncoveredRepositories(deps, commands) : []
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
      validateVerificationRequest(deps.context, request)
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
      const run = async (plan: typeof request | typeof setupRequest, maxConcurrency: number | undefined): Promise<VerificationReceipt> => {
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
            deadline: verificationDeadline(deps, context), maxConcurrency, idleTimeoutMs: deps.config.guardrails?.['verify-idle-timeout'] === false ? 0 : undefined,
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
      await advisoryMemory(context, () => deps.memory(context).put(['verification', 'known-commands'], memoryKey, {
        ...identity, observations: Math.min(1_000_000, typeof known?.value.observations === 'number' ? known.value.observations + 1 : 1),
        lastAttemptId: context.frame.attemptId, lastReceiptId: receipt.id, lastValid: receipt.valid,
        commands: receipt.commands.map(command => ({ repositoryId: command.repositoryId, command: command.command, exitCode: command.exitCode })),
      }))
      const infrastructure = infrastructureFailure(receipt)
      const outcome = infrastructure ? 'failed' : receipt.valid ? 'pass' : 'fail'
      const progressKey = 'verification-' + contentDigest(context.frame.nodePath).slice(0, 20)
      const fingerprint = contentDigest(json({ candidateHash: identity.candidateHash,
        failures: receipt.commands.filter(command => command.exitCode !== 0).map(command => ({ repositoryId: command.repositoryId, command: command.command, args: command.args, cwd: command.cwd, exitCode: command.exitCode })) }))
      const previous = context.state.$vars[progressKey] as { fingerprint?: string; count?: number; adopted?: CandidateFileChange[] } | undefined
      // Adopted output stays adopted for the rest of the run: a later pass that no longer mutates must not invite its revert.
      const adoptedOutputs = [...new Map([...(Array.isArray(previous?.adopted) ? previous.adopted : []), ...(adopted ?? [])].map(file => [file.repositoryId + '\0' + file.path, file])).values()].slice(0, 200)
      const count = receipt.valid ? 0 : previous?.fingerprint === fingerprint ? (previous.count ?? 0) + 1 : 1
      const stalled = !infrastructure && !receipt.valid && count >= 3
      const verified = receipt.valid && receipt.commands.length > 0 && !receipt.unverifiedRepositories?.length
      // The failure that survives the host's own repair still looks environmental (a missing
      // tool, a broken install, drifted dependencies): a correction role that repairs the
      // environment changes no candidate file, so the host verifies again instead of calling
      // the unchanged candidate a stalled correction (capability environmentRepairSignal).
      const environmentStill = !infrastructure && !receipt.valid && !blocker && !nondeterministic && !!environmentFailure(deps.context, receipt)
      const output = { receiptId: receipt.id, valid: receipt.valid, candidateHash: adopted ? receipt.candidateHash : identity.candidateHash, noProgressCount: count, ...(receipt.reason ? { reason: receipt.reason } : {}), ...(stalled ? { reason: 'Verification failed three times without candidate changes' } : {}),
        ...(setup ? { setup } : {}), ...(environmentRepair ? { environmentRepair } : {}), ...(environmentStill ? { environmentFailure: true } : {}), ...(receipt.selfMutation ? { selfMutation: json(receipt.selfMutation) } : {}),
        ...(adoptedOutputs.length ? { adoptedOutputs: json(adoptedOutputs) } : {}), summary: verificationSummary(receipt), ...verificationDiagnostics(receipt) }
      const vars = { [progressKey]: { fingerprint, count, ...(adoptedOutputs.length ? { adopted: json(adoptedOutputs) } : {}) } }
      if (nondeterministic) return { outcome: params.hostBlockers === true ? 'blocked' : 'failed', status: params.hostBlockers === true ? 'blocked' : 'failed', vars, receipt: receiptEvidence(receipt), verified: null,
        error: { code: NONDETERMINISTIC_OUTPUT_CODE, message: `${nondeterministic.reason}. ${nondeterministic.requiredAction}` }, output: { ...output, valid: false, blocker: json(nondeterministic) } }
      // Without the opt-in outcome a blocker still travels in the output, and the no-progress stop keeps bounding the loop.
      if (blocker && (params.hostBlockers === true || !stalled)) return { ...blocked(blocker, output), vars, receipt: receiptEvidence(receipt) }
      return { outcome: stalled ? 'failed' : outcome, vars, ...(stalled ? { status: 'failed' as const, error: { code: 'verification_no_progress', message: noProgressMessage(receipt) } } : {}), ...(infrastructure ? executionError(receipt) : {}),
        output: { ...output, ...(blocker ? { blocker: json(blocker) } : {}) },
        receipt: receiptEvidence(receipt), ...(verified ? { verified: { receiptId: receipt.id, candidateHash: receipt.candidateHash, atTransition: context.frame.transition, revision: context.frame.transition } } : { verified: null }) }
  }
  return piece
}

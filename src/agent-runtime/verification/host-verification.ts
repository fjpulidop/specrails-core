/**
 * Verification as a plain function a host calls: no recipe, no engine, no node.
 *
 * One call runs a project's checks and the proofs of a body of work on the
 * current content of its checkouts, and says where every command stands:
 *
 * - `passed`
 * - `new`: it fails because of the change;
 * - `preexisting`: it fails the same way on the unchanged code (a baseline says so);
 * - `flaky`: it failed, passed when run again, and is not a test of the change;
 * - `environment`: something is missing on the machine and the host could not install it;
 * - `not-run`: it has no result.
 *
 * The caller keeps the returned `state` and passes it back: content that already
 * passed is never verified twice, and a failure that repeats on unchanged content
 * is counted.
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { candidateManifest, candidateManifestHash, executeVerification, persistCheckEvidence, pipelineStateDirectory, validatePipelineContext, validateVerificationRequest,
  type CandidateFileChange, type CandidateScope, type CommandReceipt, type PipelineContext, type VerificationCommand, type VerificationEvidencePort, type VerificationReceipt } from '../../pipeline/pipeline-state.js'
import { withScopeDefault } from '../change-scope.js'
import { describeDrift, detectCheckCommand, isEnvironmentFailure } from '../compact/environment.js'
import { guardrailEnabled, type GuardrailSettings } from '../guardrails.js'
import { baselineCommandFact, baselineFacts, compareWithBaseline, type BaselineFacts } from '../verification-baseline.js'
import { verificationFailureSummary } from '../verification-diagnostics.js'
import { changeOwnership, commandKey, describeFlaky, flakeEligibility, flakeExecution, recordConfirmation, type ChangeOwnership, type FlakeHistory, type FlakyRecord } from '../verification-flake.js'
import { admitVerificationProposals } from '../verification-proposals.js'
import { checkoutRelative, environmentFailure, preconditionBlock, repairEnvironment, type HostBlocker } from '../verification-repair.js'
import { acquireVerificationSlot, type ReleaseSlot } from '../verification-slots.js'

export const HOST_VERIFICATION_API_VERSION = 1

/** A check with no known duration gets this long when it runs after a failure the change caused. */
const AFTER_FAILURE_MS = 60_000
const OUTPUT_PER_CHECK = 6_000
const OUTPUT_TOTAL = 32_000

export interface HostRepository {
  id: string; name: string; path: string; baseSha?: string; scope?: string[]
  /**
   * Paths inside the checkout, relative to it, that are not part of the work: what the host itself
   * put there for the work to run (linked dependencies, copied environment files, an agent's local
   * settings). They take no part in the identity of the content, so one of them changing never
   * makes a result stale. A directory covers what is under it.
   */
  exclude?: string[]
}
export interface HostWorkspace {
  /** A stable id for this body of work: evidence and state are kept under it. */
  id: string
  /** A directory outside every repository. Nothing is ever written inside a checkout. */
  stateRoot: string
  repositories: HostRepository[]
}

export type HostCheckKind = 'check' | 'proposed' | 'proof'
export type HostCheckClass = 'passed' | 'new' | 'preexisting' | 'flaky' | 'environment' | 'not-run'

export interface HostCheckResult {
  /** The command's own key (a proof's is its criterion) or its plan identity. */
  key: string
  kind: HostCheckKind
  repositoryId: string
  command: string
  args: string[]
  cwd: string
  class: HostCheckClass
  /** One sentence on why the command has this class, when it is not a plain pass. */
  detail?: string
  exitCode: number | null
  durationMs: number
  /** Bounded: the failure facts first, then the end of the output. Empty for a pass. */
  output: string
  evidenceId?: string
}

export interface HostEnvironmentReport {
  installs: Array<{ command: string; args: string[]; root: string; ok: boolean; detail: string }>
  drift?: Array<{ root: string; name: string; declared: string; installed: string }>
  /** What is still missing after the host's own repair, when the failure names it. */
  blocker?: HostBlocker
}

export type HostVerificationStatus = 'passed' | 'failed' | 'environment' | 'incomplete' | 'cancelled'

export interface HostVerificationResult {
  apiVersion: typeof HOST_VERIFICATION_API_VERSION
  status: HostVerificationStatus
  /**
   * True when the whole plan ran on this content, nothing failed because of the change,
   * nothing is missing on the machine and the content did not move meanwhile.
   */
  deliverable: boolean
  /** The content was already verified with this plan: nothing ran. */
  reused: boolean
  /** Only part of the plan was asked for (`only`): never deliverable. */
  scoped: boolean
  candidateHash: string
  planHash: string
  receiptId: string
  completedAt: string
  checks: HostCheckResult[]
  counts: Record<HostCheckClass, number>
  summary: string
  /** Why the result is not complete, when `status` is `incomplete` or `cancelled`. */
  reason?: string
  /** Repositories no command covers. */
  uncoveredRepositories?: string[]
  environment?: HostEnvironmentReport
  flaky?: FlakyRecord[]
  /** Files the checks themselves rewrote and the host kept in the content. */
  adoptedOutputs?: CandidateFileChange[]
  /** Identity of this content and its failing commands: equal on two calls means nothing moved. */
  fingerprint: string
  /** How many calls in a row ended with this same fingerprint and a failure. */
  repeats: number
}

/** What the caller stores between calls. Plain JSON. */
export interface HostVerificationState {
  schemaVersion: 1
  setupHash?: string
  lastValid?: { candidateHash: string; planHash: string; result: HostVerificationResult }
  lastFailure?: { candidateHash: string; fingerprint: string; repeats: number; environment: boolean; commands: Array<{ key: string; owned: boolean; ownershipUnknown?: boolean }> }
  flakyConfirmed?: { candidateHash: string; keys: string[] }
  /** How long each command took the last time it passed, by plan identity. */
  durations?: Record<string, number>
}

export interface FlakeHistoryPort {
  get(key: string): Promise<FlakeHistory | undefined> | FlakeHistory | undefined
  put(key: string, history: FlakeHistory): Promise<void> | void
}

export interface HostVerificationRequest {
  workspace: HostWorkspace
  /** The project's own checks. A repository none of them covers falls back to its standard check. */
  checks?: VerificationCommand[]
  /** Checks an agent proposed for this change: admitted like any proposal, for repositories without a check of their own. */
  proposed?: VerificationCommand[]
  /** One command per acceptance criterion that can be proved by running something. `key` is required and names the criterion. Criteria that share a command share its run: one result entry each. */
  proofs?: VerificationCommand[]
  /** Commands that prepare a fresh checkout. They run once per workspace for a given list. */
  setup?: VerificationCommand[]
  /** Run only the commands with these keys. */
  only?: string[]
  /** What the project's checks say on the unchanged code. Without it every failure is `new`. */
  baseline?: BaselineFacts
  state?: HostVerificationState
  guardrails?: GuardrailSettings
  maxConcurrency?: number
  /** Epoch ms after which nothing new starts. */
  deadline?: number
  signal?: AbortSignal
  onProgress?: (line: string) => void
  flakeHistory?: FlakeHistoryPort
}

export interface HostVerificationOutcome { result: HostVerificationResult; state: HostVerificationState }
export interface HostBaselineOutcome { facts: BaselineFacts; candidateHash: string; planHash: string; environment?: HostEnvironmentReport; state: HostVerificationState }

interface Planned {
  command: VerificationCommand; kind: HostCheckKind; key: string; planKey: string
  /** The other criteria this same command proves: it runs once and answers for each of them. */
  also: string[]
}
/** Every key a planned command answers for: its own, then the other criteria it proves. */
const keysOf = (item: Planned): string[] => [item.key, ...item.also]
interface Session {
  context: PipelineContext
  scope: CandidateScope
  progress: (line: string) => void
  signal: AbortSignal
  request: HostVerificationRequest
}

function digest(value: unknown): string { return createHash('sha256').update(stable(value)).digest('hex') }
function stable(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']'
  return '{' + Object.keys(value as object).sort().filter(key => (value as Record<string, unknown>)[key] !== undefined).map(key => JSON.stringify(key) + ':' + stable((value as Record<string, unknown>)[key])).join(',') + '}'
}
function inside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}
function label(command: Pick<VerificationCommand, 'command' | 'args'>): string { return [command.command, ...command.args].join(' ') }

/** The engine-free context the command runner validates: this workspace, and one synthetic entry for its work. */
export function hostContext(workspace: HostWorkspace): PipelineContext {
  if (!workspace.repositories.length) throw new Error('A workspace needs at least one repository')
  const stateRoot = path.resolve(workspace.stateRoot)
  for (const repository of workspace.repositories) {
    if (inside(path.resolve(repository.path), stateRoot)) throw new Error('The verification state root must be outside every repository')
  }
  mkdirSync(stateRoot, { recursive: true, mode: 0o700 })
  const first = workspace.repositories[0]!
  return validatePipelineContext({
    schemaVersion: 1, runId: workspace.id, backlogRoot: stateRoot, artifactRoot: first.path, artifactRepositoryId: first.id,
    repositories: workspace.repositories.map(repository => ({ id: repository.id, name: repository.name, path: repository.path, ...(repository.baseSha ? { baseSha: repository.baseSha } : {}), ...(repository.scope ? { scope: repository.scope } : {}) })),
    ownership: { git: 'host', backlog: 'host', worktrees: 'host' },
    specs: [{ id: workspace.id, title: workspace.id, description: '' }],
  })
}

/** A path a host may leave out: relative, inside the checkout, in one spelling. Anything else is dropped. */
function excludedPath(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const normal = path.posix.normalize(value.trim().replace(/\\/g, '/')).replace(/\/+$/, '')
  return !normal || normal === '.' || normal.startsWith('../') || normal === '..' || path.posix.isAbsolute(normal) || /^[a-zA-Z]:/.test(normal) ? null : normal
}
function scopeOf(context: PipelineContext, workspace: HostWorkspace): CandidateScope {
  const repositoryExclusions: Record<string, string[]> = {}
  for (const repository of workspace.repositories) {
    const paths = [...new Set((repository.exclude ?? []).map(excludedPath).filter((item): item is string => item !== null))].sort()
    if (paths.length) repositoryExclusions[repository.id] = paths
  }
  return { context, scopeHash: digest(context.repositories.map(repository => repository.id)), artifactExclusions: [], ...(Object.keys(repositoryExclusions).length ? { repositoryExclusions } : {}) }
}

/** The identity of the content a verification would run on, without running anything. */
export function hostCandidateHash(workspace: HostWorkspace): string {
  return candidateManifestHash(candidateManifest(scopeOf(hostContext(workspace), workspace)))
}

function plan(context: PipelineContext, request: HostVerificationRequest, includeChangeCommands: boolean): { commands: Planned[]; uncovered: string[] } {
  const checks = (request.checks ?? []).map(command => withScopeDefault(context, command))
  const commands: Planned[] = []
  const add = (command: VerificationCommand, kind: HostCheckKind): void => {
    const planKey = commandKey(context, { ...command, cwd: command.cwd ?? '.' })
    const planned = commands.find(item => item.planKey === planKey)
    if (planned) {
      // One command can prove several criteria (a whole test file, the project's test script).
      if (kind === 'proof' && planned.kind === 'proof' && command.key && !keysOf(planned).includes(command.key)) planned.also.push(command.key)
      return
    }
    commands.push({ command, kind, key: command.key ?? planKey, planKey, also: [] })
  }
  if (includeChangeCommands) {
    for (const proof of request.proofs ?? []) {
      if (!proof.key) throw new Error('A proof needs the key of the criterion it proves')
      add(withScopeDefault(context, proof), 'proof')
    }
  }
  for (const command of checks) add(command, 'check')
  if (includeChangeCommands && request.proposed?.length) {
    for (const proposal of request.proposed) {
      if (!context.repositories.some(repository => repository.id === proposal.repositoryId)) throw new Error('A proposed check names an unknown repository')
    }
    for (const admitted of admitVerificationProposals(context, checks, request.proposed, raw => withScopeDefault(context, raw))) add(admitted, 'proposed')
  }
  // A repository nothing covers: its own standard check (the test script of its
  // package.json, pytest, go test, cargo test) stands in for a configured one.
  for (const repository of context.repositories) {
    if (commands.some(item => item.kind !== 'proof' && item.command.repositoryId === repository.id)) continue
    const detected = detectCheckCommand(repository.path)
    if (detected) add(withScopeDefault(context, { repositoryId: repository.id, command: detected.command, args: detected.args }), 'check')
  }
  const uncovered = context.repositories.filter(repository => !commands.some(item => item.kind !== 'proof' && item.command.repositoryId === repository.id)).map(repository => repository.id)
  return { commands, uncovered }
}

function planHashOf(commands: readonly Planned[]): string {
  return digest(commands.map(item => ({ kind: item.kind, key: item.key, ...(item.also.length ? { also: item.also } : {}), repositoryId: item.command.repositoryId, command: item.command.command, args: item.command.args, cwd: item.command.cwd ?? '.', env: item.command.env ?? {}, timeoutMs: item.command.timeoutMs ?? null })))
}

function writeReceipt(context: PipelineContext, receipt: VerificationReceipt): void {
  const directory = path.join(pipelineStateDirectory(context), 'receipts')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const file = path.join(directory, receipt.id + '.json'), temp = file + '.' + randomUUID() + '.tmp'
  try { writeFileSync(temp, JSON.stringify(receipt) + '\n', { flag: 'wx', mode: 0o600 }); renameSync(temp, file) }
  finally { rmSync(temp, { force: true }) }
}

/** One execution of a list of commands. The runner stops a list at its first failure. */
async function execute(session: Session, commands: readonly VerificationCommand[], deadline?: number): Promise<VerificationReceipt> {
  const { context, scope, request } = session
  const manifest = candidateManifest(scope), candidateHash = candidateManifestHash(manifest)
  const evidence: VerificationEvidencePort = {
    candidateHash, candidateManifest: manifest, currentManifest: () => candidateManifest(scope), scopeHash: scope.scopeHash,
    isCurrent: () => candidateManifestHash(candidateManifest(scope)) === candidateHash,
    persistCheck: (result, planHash, candidate) => persistCheckEvidence(context, result, planHash, candidate),
    commitReceipt: receipt => { writeReceipt(context, receipt); return receipt },
  }
  const limit = deadline === undefined ? request.deadline : request.deadline === undefined ? deadline : Math.min(deadline, request.deadline)
  return executeVerification(context, { kind: 'scoped', commands }, evidence, session.progress, session.signal, {
    ...(limit !== undefined ? { deadline: limit } : {}), ...(request.maxConcurrency ? { maxConcurrency: request.maxConcurrency } : {}),
    ...(request.guardrails?.['verify-idle-timeout'] === false ? { idleTimeoutMs: 0 } : {}),
  })
}

interface Ran { receipt: CommandReceipt; receiptId: string }

/**
 * Gives every command its own result: the commands a failure left out are submitted
 * again until each one ran. `cap` bounds what runs after a failure the caller already
 * knows is the change's (see AFTER_FAILURE_MS).
 */
async function runEach(session: Session, pending: readonly Planned[], results: Map<string, Ran>, capAfterFailure: (item: Planned) => VerificationCommand | undefined): Promise<{ moved: VerificationReceipt | undefined }> {
  let rest = pending.filter(item => !results.has(item.planKey))
  let moved: VerificationReceipt | undefined
  let capped = false
  const timeLeft = (): boolean => !session.signal.aborted && (session.request.deadline ?? Infinity) > Date.now()
  while (rest.length && timeLeft()) {
    const batch = capped ? rest.flatMap(item => { const command = capAfterFailure(item); return command ? [{ item, command }] : [] }) : rest.map(item => ({ item, command: item.command }))
    if (!batch.length) break
    const receipt = await execute(session, batch.map(entry => entry.command), capped ? Date.now() + 3 * AFTER_FAILURE_MS : undefined)
    if (receipt.selfMutation) moved = receipt
    let progressed = false
    for (const command of receipt.commands) {
      if (command.disposition === 'not-run') continue
      const entry = batch.find(candidate => candidate.item.planKey === commandKey(session.context, command))
      if (!entry || results.has(entry.item.planKey)) continue
      results.set(entry.item.planKey, { receipt: command, receiptId: receipt.id })
      progressed = true
    }
    if (!progressed) break
    if (receipt.commands.some(command => command.disposition !== 'not-run' && command.exitCode !== 0)) capped = true
    rest = rest.filter(item => !results.has(item.planKey) && (!capped || batch.some(entry => entry.item === item) || capAfterFailure(item) !== undefined))
  }
  return { moved }
}

function ran(result: Ran | undefined): result is Ran { return !!result && result.receipt.disposition !== 'not-run' }
function passed(result: Ran | undefined): boolean { return ran(result) && result.receipt.exitCode === 0 }
/** Stopped by the caller's own limits, or cancelled: it says nothing about the content. */
function unfinished(command: CommandReceipt): boolean {
  return command.exitCode === -1 && (command.outcome === 'cancelled' || command.limit?.reason === 'deadline_exhausted')
}
function failed(result: Ran | undefined): result is Ran { return ran(result) && result.receipt.exitCode !== 0 && !unfinished(result.receipt) }
/** The executable itself is not on this machine: nothing in the content can change that. */
function missingExecutable(command: CommandReceipt): boolean {
  return command.exitCode === -1 && /\bENOENT\b|is not installed or not on PATH/.test(command.terminationReason ?? command.output)
}
function environmental(command: CommandReceipt): boolean { return missingExecutable(command) || isEnvironmentFailure(command.exitCode, command.output) }

function boundedOutput(command: CommandReceipt, budget: { left: number }): string {
  if (command.exitCode === 0 || budget.left <= 0) return ''
  const facts = verificationFailureSummary(command).map(line => line.slice(0, 400)).join('\n')
  const text = stripVTControlCharacters([command.stdout ?? '', command.stderr ?? '', command.output].join('\n')).trimEnd()
  const limit = Math.min(OUTPUT_PER_CHECK, budget.left)
  const head = facts.slice(0, Math.floor(limit / 3))
  const tail = text.slice(-(limit - head.length - 1))
  const output = (head ? head + '\n' : '') + tail
  budget.left -= output.length
  return output
}

async function withSlot<T>(session: Session, work: () => Promise<T>): Promise<T> {
  let release: ReleaseSlot = () => {}
  let waitedSince: number | undefined
  try {
    release = await acquireVerificationSlot({ signal: session.signal, onWait: holders => {
      waitedSince = Date.now()
      session.progress(`[verification] Waiting for a verification turn: ${holders.length > 1 ? `${holders.length} others are` : 'another one is'} verifying on this machine.`)
    } })
  } catch (error) {
    if (!session.signal.aborted) throw error
  }
  if (waitedSince !== undefined && !session.signal.aborted) session.progress(`[verification] Verification turn acquired after ${Math.round((Date.now() - waitedSince) / 1000)} s.`)
  try { return await work() } finally { release() }
}

function sessionOf(request: HostVerificationRequest): Session {
  const context = hostContext(request.workspace)
  return { context, scope: scopeOf(context, request.workspace), progress: request.onProgress ?? (() => {}), signal: request.signal ?? new AbortController().signal, request }
}

/** Setup prepares a checkout; it never judges the change. Runs once per workspace for a given list. */
async function runSetup(session: Session, state: HostVerificationState): Promise<{ state: HostVerificationState; blocker?: HostBlocker; output?: string }> {
  const setup = (session.request.setup ?? []).map(({ policy: _policy, ...command }) => withScopeDefault(session.context, command))
  if (!setup.length) return { state }
  validateVerificationRequest(session.context, { kind: 'scoped', commands: setup })
  const setupHash = digest(setup.map(command => ({ repositoryId: command.repositoryId, command: command.command, args: command.args, cwd: command.cwd ?? '.' })))
  if (state.setupHash === setupHash) return { state }
  session.progress('[verification] Preparing the checkout.')
  const receipt = await execute(session, setup)
  const broken = receipt.commands.find(command => command.exitCode !== 0)
  if (!broken) return { state: { ...state, setupHash } }
  const cwd = checkoutRelative(session.context, broken.cwd)
  return { state, output: boundedOutput(broken, { left: OUTPUT_PER_CHECK }), blocker: { kind: 'setup', reason: `the setup command \`${label(broken)}\` failed in ${cwd} (exit ${broken.exitCode})`, command: broken.command, args: broken.args, cwd,
    requiredAction: `Make \`${label(broken)}\` succeed in ${cwd}, or correct the project's setup commands.`, ...(broken.evidenceId ? { evidenceId: broken.evidenceId } : {}) } }
}

/** Installs what a failed execution says is missing, once, where the failing commands run. */
async function repair(session: Session, failures: readonly Ran[]): Promise<HostEnvironmentReport | undefined> {
  const { context, request, progress } = session
  if (!failures.length || !guardrailEnabled(request.guardrails, 'environment-repair')) return undefined
  const receipt = { commands: failures.map(item => item.receipt) } as VerificationReceipt
  const environment = environmentFailure(context, receipt)
  if (!environment) return undefined
  const drift = environment.drift.flatMap(item => item.drift.map(entry => ({ root: checkoutRelative(context, item.root), ...entry }))).slice(0, 20)
  if (drift.length) progress(`[environment] Installed dependencies do not satisfy their declared ranges (${describeDrift(drift)}); reinstalling them before judging the failure.`)
  const outcome = await repairEnvironment(context, receipt, request.guardrails, progress)
  return { installs: outcome.installs.map(install => ({ command: install.command, args: install.args, root: checkoutRelative(context, install.root), ok: install.ok, detail: install.detail.slice(0, 1_000) })),
    ...(drift.length ? { drift } : {}), ...(outcome.refused ? { blocker: outcome.refused } : {}) }
}

function emptyCounts(): Record<HostCheckClass, number> { return { passed: 0, new: 0, preexisting: 0, flaky: 0, environment: 0, 'not-run': 0 } }

function summarize(checks: readonly HostCheckResult[]): string {
  const lines = checks.map(check => `${check.class === 'passed' ? 'pass' : check.class}  ${check.kind === 'proof' ? check.key + ': ' : ''}${[check.command, ...check.args].join(' ').slice(0, 160)} (${check.repositoryId})${check.detail ? ' - ' + check.detail : ''}`)
  const text = lines.join('\n') || 'No verification command ran.'
  return text.length > 2_000 ? text.slice(0, 1_999) + '…' : text
}

/**
 * Runs the plan on the current content and classifies every command.
 * Never throws for a failing check; throws only for a request that cannot be run at all.
 */
export async function verifyOnHost(request: HostVerificationRequest): Promise<HostVerificationOutcome> {
  const session = sessionOf(request)
  const { context, scope, progress } = session
  let state: HostVerificationState = request.state?.schemaVersion === 1 ? { ...request.state } : { schemaVersion: 1 }
  const full = plan(context, request, true)
  const only = request.only?.length ? new Set(request.only) : undefined
  // The keys a command answers for in this run: all of them, or the ones asked for.
  const asked = (item: Planned): string[] => !only || only.has(item.planKey) ? keysOf(item) : keysOf(item).filter(key => only.has(key))
  const commands = only ? full.commands.filter(item => asked(item).length > 0) : full.commands
  if (only && !commands.length) throw new Error('No verification command has the requested key')
  const answers = (list: readonly Planned[], keys: (item: Planned) => string[]): number => list.reduce((count, item) => count + keys(item).length, 0)
  const scoped = only !== undefined && answers(commands, asked) < answers(full.commands, keysOf)
  if (commands.length) validateVerificationRequest(context, { kind: 'scoped', commands: commands.map(item => item.command) })
  const planHash = planHashOf(commands)
  const startHash = candidateManifestHash(candidateManifest(scope))

  // Content that already passed with this same plan is not verified again.
  if (!scoped && state.lastValid && state.lastValid.candidateHash === startHash && state.lastValid.planHash === planHash) {
    progress('[verification] Nothing changed since the last verification that passed: its result stands.')
    return { result: { ...state.lastValid.result, reused: true }, state }
  }

  const finish = (partial: Omit<HostVerificationResult, 'apiVersion' | 'reused' | 'scoped' | 'planHash' | 'completedAt' | 'counts' | 'summary' | 'receiptId'> & { receiptId?: string }): HostVerificationResult => {
    const counts = emptyCounts()
    for (const check of partial.checks) counts[check.class]++
    return { apiVersion: HOST_VERIFICATION_API_VERSION, reused: false, scoped, planHash, completedAt: new Date().toISOString(), counts, summary: summarize(partial.checks), receiptId: partial.receiptId ?? randomUUID(), ...partial }
  }
  const notRun = (item: Planned, detail: string): HostCheckResult => ({ key: item.key, kind: item.kind, repositoryId: item.command.repositoryId, command: item.command.command, args: item.command.args, cwd: item.command.cwd ?? '.', class: 'not-run', detail, exitCode: null, durationMs: 0, output: '' })
  /** One result per key the command answers for: the same run, said once for each criterion it proves. */
  const perKey = (item: Planned, result: HostCheckResult): HostCheckResult[] => asked(item).map((key, index) => index === 0 && key === result.key ? result : { ...result, key, output: index === 0 ? result.output : '' })

  if (!commands.length) {
    return { state, result: finish({ status: 'incomplete', deliverable: false, candidateHash: startHash, checks: [], reason: 'No check covers this work: the project configures none, none could be detected and none was proposed.',
      ...(full.uncovered.length ? { uncoveredRepositories: full.uncovered } : {}), fingerprint: digest({ candidateHash: startHash, failures: ['no-check'] }), repeats: 0 }) }
  }

  return withSlot(session, async () => {
    const prepared = await runSetup(session, state)
    state = prepared.state
    if (prepared.blocker) {
      const fingerprint = digest({ candidateHash: startHash, failures: ['setup'] })
      const repeats = state.lastFailure?.fingerprint === fingerprint ? state.lastFailure.repeats + 1 : 1
      state = { ...state, lastFailure: { candidateHash: startHash, fingerprint, repeats, environment: true, commands: [] } }
      return { state, result: finish({ status: 'environment', deliverable: false, candidateHash: startHash, checks: commands.flatMap(item => perKey(item, notRun(item, 'The checkout could not be prepared.'))),
        reason: prepared.blocker.reason, environment: { installs: [], blocker: prepared.blocker }, fingerprint, repeats }) }
    }

    const durations = { ...(state.durations ?? {}) }
    // After a failure, a check known to be slow is left for the next call; one with no known duration gets a short limit.
    const capAfterFailure = (item: Planned): VerificationCommand | undefined => {
      const usual = durations[item.planKey]
      if (usual !== undefined && usual > AFTER_FAILURE_MS) return undefined
      return usual === undefined ? { ...item.command, timeoutMs: Math.min(item.command.timeoutMs ?? AFTER_FAILURE_MS, AFTER_FAILURE_MS) } : item.command
    }
    let results = new Map<string, Ran>()
    let adopted: CandidateFileChange[] | undefined
    let run = await runEach(session, commands, results, capAfterFailure)

    // A missing tool or dependency is the host's to install, not a defect of the change.
    let environment = await repair(session, commands.map(item => results.get(item.planKey)).filter(failed))
    if (environment?.installs.some(install => install.ok) && !environment.blocker) {
      progress('[environment] Verification failed on the environment; the missing pieces were installed and the checks run again.')
      results = new Map([...results].filter(([, value]) => passed(value)))
      run = await runEach(session, commands, results, capAfterFailure)
    }

    // Checks that rewrote files of the content themselves (a formatter, a regenerated
    // mapping): the output is kept and the plan runs once more on it.
    let candidateHash = candidateManifestHash(candidateManifest(scope))
    let moved = candidateHash !== startHash
    const everyPassed = (): boolean => commands.every(item => passed(results.get(item.planKey)))
    if (moved && run.moved?.selfMutation && everyPassed() && guardrailEnabled(request.guardrails, 'verification-output-adoption') && !session.signal.aborted) {
      const first = run.moved.selfMutation
      progress(`[verification] The checks modified ${first.files.length + (first.omittedFiles ?? 0)} file(s) of the content; keeping them and verifying once more.`)
      const base = candidateHash
      results = new Map()
      run = await runEach(session, commands, results, capAfterFailure)
      candidateHash = candidateManifestHash(candidateManifest(scope))
      moved = candidateHash !== base
      if (!moved) adopted = first.files
    }

    // A failure that a busy machine or a shared resource explains, in a test the change
    // does not own, is run once more. A pass then is recorded, never silent.
    let ownershipCache: ChangeOwnership | undefined
    const ownership = (): ChangeOwnership => ownershipCache ??= changeOwnership(context)
    const repositoryRoot = (repositoryId: string): string => context.repositories.find(repository => repository.id === repositoryId)?.path ?? '.'
    const confirmedBefore = state.flakyConfirmed?.candidateHash === candidateHash ? state.flakyConfirmed.keys : []
    const confirmed = new Set(confirmedBefore)
    const flaky: FlakyRecord[] = []
    const flakyKeys = new Set<string>()
    if (!moved && !session.signal.aborted) {
      const candidates: Array<{ item: Planned; first: Ran; reason: FlakyRecord['reason']; signature?: FlakyRecord['signature']; history: FlakeHistory | undefined }> = []
      for (const item of commands) {
        const result = results.get(item.planKey)
        if (!failed(result) || result.receipt.exitCode === -1 || environmental(result.receipt)) continue
        const history = request.flakeHistory ? await request.flakeHistory.get(item.planKey) : undefined
        const verdict = flakeEligibility({ command: result.receipt, repositoryRoot: repositoryRoot(item.command.repositoryId), ownership: ownership(), history, confirmed: confirmed.has(item.planKey) })
        if (verdict.eligible) candidates.push({ item, first: result, reason: verdict.reason as FlakyRecord['reason'], ...(verdict.signature ? { signature: verdict.signature } : {}), history })
      }
      if (candidates.length) {
        progress(`[verification] ${candidates.map(candidate => '`' + label(candidate.item.command).slice(0, 120) + '`').join(', ')} failed in a way a busy machine or a shared resource explains; running ${candidates.length === 1 ? 'it' : 'them'} once more on the unchanged content.`)
        const again = new Map<string, Ran>()
        await runEach(session, candidates.map(candidate => candidate.item), again, item => item.command)
        for (const candidate of candidates) {
          confirmed.add(candidate.item.planKey)
          const second = again.get(candidate.item.planKey)
          if (!ran(second) || unfinished(second.receipt)) continue
          const passedOnRerun = second.receipt.exitCode === 0
          if (request.flakeHistory) await request.flakeHistory.put(candidate.item.planKey, recordConfirmation(candidate.history, passedOnRerun))
          if (!passedOnRerun) { results.set(candidate.item.planKey, second); continue }
          const record: FlakyRecord = { repositoryId: candidate.item.command.repositoryId, command: candidate.item.command.command.slice(0, 512), args: candidate.item.command.args.slice(0, 16).map(arg => arg.slice(0, 128)), cwd: checkoutRelative(context, candidate.first.receipt.cwd),
            scope: 'confirmation', reason: candidate.reason, ...(candidate.signature ? { signature: candidate.signature } : {}), candidateHash, first: flakeExecution(candidate.first.receiptId, candidate.first.receipt), second: flakeExecution(second.receiptId, second.receipt) }
          flaky.push(record)
          flakyKeys.add(candidate.item.planKey)
          progress('[verification] ' + describeFlaky(record) + ' Recorded as a flaky pass; the delivery will show it.')
        }
      }
    }

    // Where each remaining failure stands against the unchanged code.
    const stillFailing = commands.filter(item => !flakyKeys.has(item.planKey) && failed(results.get(item.planKey)))
    const compared = request.baseline && stillFailing.length
      ? new Map(compareWithBaseline(context, request.baseline, { commands: stillFailing.map(item => results.get(item.planKey)!.receipt) }).map(entry => [entry.key, entry]))
      : new Map()
    const earlier = state.lastFailure && state.lastFailure.candidateHash === candidateHash && !state.lastFailure.environment ? state.lastFailure.commands : []
    let blocker: HostBlocker | undefined = environment?.blocker
    const budget = { left: OUTPUT_TOTAL }
    const checks: HostCheckResult[] = commands.flatMap(item => perKey(item, checkOf(item)))
    function checkOf(item: Planned): HostCheckResult {
      const result = results.get(item.planKey)
      if (!ran(result)) return notRun(item, durations[item.planKey] !== undefined && durations[item.planKey]! > AFTER_FAILURE_MS ? `It usually takes about ${Math.round(durations[item.planKey]! / 1000)} s, so it was left for the next verification after another check failed.` : 'It did not run.')
      const command = result.receipt
      const base = { key: item.key, kind: item.kind, repositoryId: command.repositoryId, command: command.command, args: command.args, cwd: checkoutRelative(context, command.cwd), durationMs: command.durationMs, ...(command.evidenceId ? { evidenceId: command.evidenceId } : {}) }
      if (flakyKeys.has(item.planKey)) return { ...base, class: 'flaky' as const, detail: 'It failed and passed when run again on the same content; it is not a test of this change.', exitCode: 0, output: '' }
      if (command.exitCode === 0) {
        // A test this change owns that failed and now passes on the very same content is intermittent: that is the change's to fix.
        const before = earlier.find(entry => entry.key === item.planKey)
        if (before && (before.owned || before.ownershipUnknown)) return { ...base, class: 'new' as const, exitCode: 0, output: '',
          detail: before.owned ? 'It failed and then passed on the same unchanged content: the test is intermittent and must be made deterministic.' : 'It failed and then passed on the same unchanged content, and which tests this change owns could not be measured.' }
        durations[item.planKey] = command.durationMs
        return { ...base, class: 'passed' as const, exitCode: 0, output: '' }
      }
      if (unfinished(command)) return { ...notRun(item, command.terminationReason ?? 'It was stopped before it finished.'), durationMs: command.durationMs }
      const output = boundedOutput(command, budget)
      const precondition = preconditionBlock(context, { commands: [command] } as VerificationReceipt)
      if (precondition || environmental(command)) {
        blocker ??= precondition
        return { ...base, class: 'environment' as const, exitCode: command.exitCode, output, detail: precondition ? `${precondition.reason}. ${precondition.requiredAction}` : missingExecutable(command) ? `\`${command.command}\` is not installed or not on PATH.` : 'A tool or a dependency it needs is missing on this machine.' }
      }
      const comparison = compared.get(item.planKey)
      if (comparison && (comparison.classification === 'preexisting' || comparison.classification === 'unreliable-on-base')) return { ...base, class: 'preexisting' as const, exitCode: command.exitCode, output, detail: comparison.detail }
      return { ...base, class: 'new' as const, exitCode: command.exitCode, output, detail: command.exitCode === -1 ? command.terminationReason ?? 'It could not complete.' : comparison?.detail }
    }

    const has = (kind: HostCheckClass): boolean => checks.some(check => check.class === kind)
    const cancelled = session.signal.aborted
    const status: HostVerificationStatus = cancelled ? 'cancelled' : moved ? 'incomplete' : has('new') ? 'failed' : has('environment') ? 'environment' : has('not-run') ? 'incomplete' : 'passed'
    const deliverable = status === 'passed' && !scoped
    const failures = checks.filter(check => check.class === 'new' || check.class === 'environment').map(check => ({ key: check.key, class: check.class, exitCode: check.exitCode }))
    const fingerprint = digest({ candidateHash, failures })
    const repeating = status === 'failed' || status === 'environment'
    const repeats = repeating ? (state.lastFailure?.fingerprint === fingerprint ? state.lastFailure.repeats + 1 : 1) : 0
    const reason = cancelled ? 'The verification was cancelled.' : moved ? 'The content changed while it was being verified, so this result does not describe it.'
      : status === 'incomplete' ? 'Not every check ran.' : undefined
    const environmentReport: HostEnvironmentReport | undefined = environment || blocker ? { installs: environment?.installs ?? [], ...(environment?.drift ? { drift: environment.drift } : {}), ...(blocker ? { blocker } : {}) } : undefined
    const result = finish({ status, deliverable, candidateHash, checks, ...(reason ? { reason } : {}), ...(full.uncovered.length ? { uncoveredRepositories: full.uncovered } : {}),
      ...(environmentReport ? { environment: environmentReport } : {}), ...(flaky.length ? { flaky } : {}), ...(adopted?.length ? { adoptedOutputs: adopted } : {}), fingerprint, repeats })

    // What a later call on this same content needs: the failures, and which of them the change owns.
    let lastFailure = state.lastFailure
    if (repeating) {
      const known = ownership()
      lastFailure = { candidateHash, fingerprint, repeats, environment: status === 'environment', commands: commands.flatMap(item => {
        const value = results.get(item.planKey)
        if (!failed(value) || value.receipt.exitCode === -1) return []
        const verdict = flakeEligibility({ command: value.receipt, repositoryRoot: repositoryRoot(item.command.repositoryId), ownership: known })
        const before = earlier.find(entry => entry.key === item.planKey)
        return [{ key: item.planKey, owned: verdict.owned.length > 0 || item.kind === 'proof' || before?.owned === true, ...(known.known && before?.ownershipUnknown !== true ? {} : { ownershipUnknown: true }) }]
      }).slice(0, 20) }
    } else if (status === 'passed') lastFailure = undefined
    state = { schemaVersion: 1, ...(state.setupHash ? { setupHash: state.setupHash } : {}), durations,
      ...(confirmed.size ? { flakyConfirmed: { candidateHash, keys: [...confirmed].slice(-200) } } : {}),
      ...(lastFailure ? { lastFailure } : {}),
      // An earlier pass stays known: content that goes back to it needs no new run.
      ...(deliverable ? { lastValid: { candidateHash, planHash, result } } : state.lastValid ? { lastValid: state.lastValid } : {}) }
    return { result, state }
  })
}

/**
 * What the project's own checks say on the content as it is now, meant for the unchanged
 * code: every check gets its own fact, and a red one runs twice so "it already fails"
 * is never said after a single execution. Proposed checks and proofs are never part of it.
 */
export async function measureHostBaseline(request: HostVerificationRequest): Promise<HostBaselineOutcome> {
  const session = sessionOf(request)
  const { context, scope, progress } = session
  let state: HostVerificationState = request.state?.schemaVersion === 1 ? { ...request.state } : { schemaVersion: 1 }
  const { commands } = plan(context, request, false)
  const planHash = planHashOf(commands)
  const candidateHash = candidateManifestHash(candidateManifest(scope))
  if (!commands.length) return { facts: baselineFacts(candidateHash, []), candidateHash, planHash, state }
  validateVerificationRequest(context, { kind: 'scoped', commands: commands.map(item => item.command) })
  return withSlot(session, async () => {
    const prepared = await runSetup(session, state)
    state = prepared.state
    if (prepared.blocker) return { facts: baselineFacts(candidateHash, commands.map(item => baselineCommandFact(context, item.command, undefined, undefined))), candidateHash, planHash, environment: { installs: [], blocker: prepared.blocker }, state }
    const everything = (item: Planned): VerificationCommand => item.command
    let first = new Map<string, Ran>()
    await runEach(session, commands, first, everything)
    const environment = await repair(session, commands.map(item => first.get(item.planKey)).filter(failed))
    if (environment?.installs.some(install => install.ok) && !environment.blocker) {
      first = new Map([...first].filter(([, value]) => passed(value)))
      await runEach(session, commands, first, everything)
    }
    const red = commands.filter(item => { const value = first.get(item.planKey); return failed(value) && value.receipt.exitCode !== -1 })
    const second = new Map<string, Ran>()
    if (red.length) {
      progress(`[baseline] ${red.length} check${red.length === 1 ? '' : 's'} failed on the unchanged code; running ${red.length === 1 ? 'it' : 'them'} once more to tell a failure that was already there from an unreliable check.`)
      await runEach(session, red, second, everything)
    }
    const facts = baselineFacts(candidateHash, commands.map(item => baselineCommandFact(context, item.command, first.get(item.planKey)?.receipt, second.get(item.planKey)?.receipt)))
    const durations = { ...(state.durations ?? {}) }
    for (const item of commands) { const value = first.get(item.planKey); if (passed(value)) durations[item.planKey] = value!.receipt.durationMs }
    return { facts, candidateHash, planHash, ...(environment ? { environment } : {}), state: { ...state, durations } }
  })
}

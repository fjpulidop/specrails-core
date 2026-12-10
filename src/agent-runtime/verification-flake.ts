// Flaky-check confirmation for host verification, shared policy and evidence.
//
// One red execution of a check is not always a defect in the change: a suite
// that shares the machine with other runs times out, a fixed port is taken, a
// browser fails to launch. The verify piece may therefore run the plan once
// more on the unchanged candidate before it calls the failure real. That is a
// relaxation, so it is narrow on purpose:
//
// - a failing test this change added, modified or tagged is never eligible:
//   an intermittent test the change itself brought is a defect of the change;
// - a failure that names no test file is eligible only for a port or launch
//   signature, or a timing signature when the change owns no test at all, or
//   when the same command passed earlier on this same candidate;
// - one confirmation per command and candidate, and none for a check that
//   passed on re-run too often in this project (it is unreliable, a person
//   must look at it);
// - a pass on re-run is never silent: it travels as an explicit record.
import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import type { CommandReceipt, PipelineContext, VerificationReceipt } from '../pipeline/pipeline-state.js'
import { TEST_FILE, scanTags, touchedRequirements } from '../pipeline/spec-trace.js'
import { recordedChangeBases, repositoryChanges } from './change-scope.js'
import { contentDigest } from './engine/canonical-json.js'
import { verificationFailureSummary } from './verification-diagnostics.js'

/** The machine-readable evidence flag a host stores for a delivery that used a pass on re-run. */
export const FLAKY_PASS_FLAG = 'flaky_pass'
/** A check whose last confirmations passed on re-run this often is unreliable: confirmation is switched off for it. */
export const FLAKE_WINDOW = 10
export const FLAKE_DISABLE_THRESHOLD = 3

export type FlakeSignature = 'port' | 'launch' | 'timing'
type CommandOutput = Pick<CommandReceipt, 'stdout' | 'stderr' | 'output'>
type CommandIdentity = Pick<CommandReceipt, 'repositoryId' | 'command' | 'args' | 'cwd'>

const PORT = /\bEADDRINUSE\b|address already in use|\bport \d+ is (?:already )?(?:in use|taken|occupied)/i
const LAUNCH = /browserType\.launch|Failed to launch (?:the )?browser|Target page, context or browser has been closed|\bbrowser has been closed\b|Timed out waiting \d+ ?ms from config\.webServer|\bECONNREFUSED\b|\bECONNRESET\b|\bsocket hang up\b|net::ERR_CONNECTION_(?:REFUSED|RESET)|Unable to boot (?:the )?simulator|Failed to (?:boot|launch) (?:the )?(?:simulator|emulator|device)/i
const TIMING = /\bTest timed out in \d|\bTest timeout of \d+ ?ms exceeded|\bTimeout of \d+ ?ms exceeded|\bExceeded timeout of \d+ ?ms\b|\bHook timed out in \d|\bTimeoutError\b|\bETIMEDOUT\b|panic: test timed out after|\bWorker (?:exited|terminated) unexpectedly\b|\bERR_IPC_CHANNEL_CLOSED\b|\btimed out after \d+ ?(?:ms|s|seconds)\b/i

function plain(command: CommandOutput): string {
  return stripVTControlCharacters([command.stdout ?? '', command.stderr ?? '', command.output].join('\n'))
}

/** The class of a failure that load or a shared resource explains; undefined for anything else (an assertion, a compiler error). */
export function flakeSignature(command: CommandOutput): FlakeSignature | undefined {
  const text = plain(command)
  return PORT.test(text) ? 'port' : LAUNCH.test(text) ? 'launch' : TIMING.test(text) ? 'timing' : undefined
}

/** Digest of everything the command printed: two executions with the same digest said exactly the same. */
export function outputDigest(command: CommandOutput): string {
  return contentDigest([command.stdout ?? '', command.stderr ?? '', command.output])
}

const posix = (file: string): string => file.replace(/\\/g, '/')
/** Stable identity of a command inside a plan, independent of where the checkout lives. */
export function commandKey(context: Pick<PipelineContext, 'repositories'>, command: CommandIdentity & { env?: Record<string, string> }): string {
  const repository = context.repositories.find(item => item.id === command.repositoryId)
  const cwd = repository && path.isAbsolute(command.cwd ?? '') ? posix(path.relative(repository.path, command.cwd)) || '.' : posix(command.cwd ?? '.') || '.'
  return contentDigest({ repositoryId: command.repositoryId, command: command.command, args: [...command.args], cwd })
}

/** A command that ran and exited non-zero by itself (not stopped by the runner, not skipped after another failure). */
export function failedCommands(receipt: Pick<VerificationReceipt, 'commands'>): CommandReceipt[] {
  return receipt.commands.filter(command => command.exitCode !== 0 && command.exitCode !== -1 && command.disposition !== 'not-run')
}

const PASS_LINE = /^\s*(?:[✓✔√]|PASS\b|ok\b|passed\b)/
const PATH_TOKEN = /(?:[A-Za-z]:)?[\w@.+~\-/\\]+/g
const FILE_LIMIT = 200

/**
 * Test files the failure output names, as paths relative to the repository root
 * (resolved against the command directory when that file exists, otherwise the
 * token as printed). Lines that report a passing file are skipped.
 */
export function failingTestFiles(command: CommandOutput & Pick<CommandReceipt, 'cwd'>, repositoryRoot: string): string[] {
  const found = new Set<string>()
  const cwd = path.isAbsolute(command.cwd ?? '') ? command.cwd : path.resolve(repositoryRoot, command.cwd ?? '.')
  for (const line of plain(command).split('\n')) {
    if (found.size >= FILE_LIMIT) break
    if (PASS_LINE.test(line)) continue
    for (const raw of line.match(PATH_TOKEN) ?? []) {
      const token = posix(raw).replace(/(?::\d+){1,2}$/, '').replace(/^\.\//, '').replace(/[.:]+$/, '')
      if (!token || !TEST_FILE.test(token)) continue
      const candidates = path.isAbsolute(token) || /^[A-Za-z]:\//.test(token) ? [token] : [path.resolve(cwd, token), path.resolve(repositoryRoot, token)]
      const resolved = candidates.map(file => posix(path.relative(repositoryRoot, file))).find(relative => relative && !relative.startsWith('..') && !path.isAbsolute(relative) && isFile(path.join(repositoryRoot, relative)))
      found.add(resolved ?? token.replace(/^\/+/, ''))
    }
  }
  return [...found]
}
function isFile(file: string): boolean { try { return statSync(file).isFile() } catch { return false } }

export interface ChangeOwnership {
  /** False when the change could not be measured (no git base, a truncated change set): nothing is then eligible. */
  known: boolean
  /** Test files the change added or modified, per repository id, relative to the repository root. */
  tests: Record<string, string[]>
  /** Requirement ids the change adds, modifies or renames. */
  requirements: string[]
}

/** Files in a change set beyond which ownership is not measured. */
const OWNERSHIP_FILE_LIMIT = 5000
/**
 * What this change owns among the tests: the files it added or modified and the
 * requirements it touches. Measured without recording anything, and only against
 * a base that is known to predate the run's first write:
 * - the host's frozen base (`baseSha`): every file that differs from it counts,
 *   untracked ones included, so a file of the change is never taken for an old one;
 * - otherwise the base recorded when the run was created (`atStart`), with the
 *   untracked files that existed then left out.
 * A base somebody recorded later lists the run's own new files as pre-existing, so
 * it proves nothing: the ownership is then unknown and nothing is eligible.
 */
export function changeOwnership(context: PipelineContext, change?: string): ChangeOwnership {
  let requirements: string[] = []
  if (change) { try { requirements = touchedRequirements(context.artifactRoot, change) } catch { requirements = [] } }
  const unknown: ChangeOwnership = { known: false, tests: {}, requirements }
  try {
    const recorded = recordedChangeBases(context)
    const tests: Record<string, string[]> = {}
    for (const repository of context.repositories) {
      const record = recorded[repository.id]
      const atStart = !repository.baseSha && record?.atStart === true ? record : undefined
      const base = repository.baseSha ?? atStart?.base
      if (!base) return unknown
      const preexisting = new Set(atStart?.preexisting ?? [])
      const files = repositoryChanges(context, repository, base, change).filter(file => !(file.status === 'added' && preexisting.has(file.path)))
      if (files.length > OWNERSHIP_FILE_LIMIT) return unknown
      tests[repository.id] = files.filter(file => file.status !== 'deleted' && TEST_FILE.test(posix(file.path))).map(file => posix(file.path))
    }
    return { known: true, requirements, tests }
  } catch { return unknown }
}

function sameFile(left: string, right: string): boolean {
  return left === right || left.endsWith('/' + right) || right.endsWith('/' + left)
}
function carriesRequirement(file: string, requirements: readonly string[]): boolean {
  if (!requirements.length || !existsSync(file)) return false
  try {
    if (statSync(file).size > 2 * 1024 * 1024) return true
    const wanted = new Set(requirements.map(id => id.toLowerCase()))
    return scanTags(readFileSync(file, 'utf8')).some(tag => wanted.has(tag.tag))
  } catch { return true }
}

export type FlakeIneligible = 'change-owned-test' | 'ownership-unknown' | 'no-flake-signal' | 'unreliable-check' | 'already-confirmed'
export interface FlakeEligibility {
  eligible: boolean
  reason: FlakeIneligible | 'signature' | 'passed-earlier'
  signature?: FlakeSignature
  /** Test files the failure names (bounded). */
  files: string[]
  /** The named files the change added, modified or tagged. */
  owned: string[]
}

export interface FlakeHistory { recent: boolean[] }
/** A check that passed on re-run in `FLAKE_DISABLE_THRESHOLD` of its last `FLAKE_WINDOW` confirmations. */
export function unreliableCheck(history: FlakeHistory | undefined): boolean {
  return (history?.recent ?? []).slice(-FLAKE_WINDOW).filter(Boolean).length >= FLAKE_DISABLE_THRESHOLD
}
export function recordConfirmation(history: FlakeHistory | undefined, passedOnRerun: boolean): FlakeHistory {
  return { recent: [...(history?.recent ?? []).filter(item => typeof item === 'boolean'), passedOnRerun].slice(-FLAKE_WINDOW) }
}

/**
 * Whether one failed command may be confirmed by a re-run. `passedEarlier` is a
 * pass of the same command on this same candidate hash; `history` the project's
 * record for the command; `confirmed` that this candidate already spent its
 * confirmation for it.
 */
export function flakeEligibility(input: { command: CommandReceipt; repositoryRoot: string; ownership: ChangeOwnership; passedEarlier?: boolean; history?: FlakeHistory; confirmed?: boolean }): FlakeEligibility {
  const { command, ownership } = input
  const files = failingTestFiles(command, input.repositoryRoot)
  const ownedTests = ownership.tests[command.repositoryId] ?? []
  const owned = files.filter(file => ownedTests.some(test => sameFile(test, file)) || carriesRequirement(path.join(input.repositoryRoot, file), ownership.requirements))
  const signature = flakeSignature(command)
  const base = { files: files.slice(0, 20), owned: owned.slice(0, 20), ...(signature ? { signature } : {}) }
  if (input.confirmed) return { ...base, eligible: false, reason: 'already-confirmed' }
  if (!ownership.known) return { ...base, eligible: false, reason: 'ownership-unknown' }
  if (owned.length) return { ...base, eligible: false, reason: 'change-owned-test' }
  if (unreliableCheck(input.history)) return { ...base, eligible: false, reason: 'unreliable-check' }
  // A failure that names no test cannot be told apart from a test of this change:
  // a timing signature then only counts when the change owns no test at all.
  const ownsAnyTest = Object.values(ownership.tests).some(list => list.length > 0)
  if (signature && (files.length > 0 || signature !== 'timing' || !ownsAnyTest)) return { ...base, eligible: true, reason: 'signature' }
  if (input.passedEarlier) return { ...base, eligible: true, reason: 'passed-earlier' }
  // The project's history only ever switches confirmation off (`unreliableCheck`). It never makes a
  // failure eligible: it is kept per command, which for most projects is the whole suite, so one
  // flake anywhere would otherwise turn "any red of this suite" into "run it again".
  return { ...base, eligible: false, reason: 'no-flake-signal' }
}

export interface FlakeExecution { receiptId: string; exitCode: number; durationMs: number; outputDigest: string; evidenceId?: string; facts?: string[] }
export interface FlakyRecord {
  repositoryId: string
  command: string
  args: string[]
  cwd: string
  /** `confirmation`: re-run inside the same verify visit; `re-verify`: an earlier visit failed on this same candidate. */
  scope: 'confirmation' | 're-verify'
  /** `unreproduced`: a later visit passed on its own; `requested`: the recipe sent the red result back on purpose (`reverifyVars`, `personReverifyVars`). */
  reason: FlakeEligibility['reason'] | 'unreproduced' | 'requested'
  /** With `requested`: whose request it was. `person` only for a `$var` the recipe declares as set from a person's answer (`personReverifyVars`). */
  requestedBy?: 'person' | 'recipe'
  /** With `requested`: the `$var` that named the red result. */
  requestVar?: string
  signature?: FlakeSignature
  candidateHash: string
  /** The red execution and the green one, both on `candidateHash`. */
  first: FlakeExecution
  second: FlakeExecution
}

/** One execution as evidence: identifiers and digests, and the first failure facts when it failed. */
export function flakeExecution(receiptId: string, command: CommandReceipt): FlakeExecution {
  const facts = command.exitCode !== 0 ? verificationFailureSummary(command).slice(0, 3).map(line => line.slice(0, 240)) : []
  return { receiptId, exitCode: command.exitCode, durationMs: command.durationMs, outputDigest: outputDigest(command), ...(command.evidenceId ? { evidenceId: command.evidenceId } : {}), ...(facts.length ? { facts } : {}) }
}

/** Whether two red receipts failed the same way: the same commands with the same exit codes. */
export function sameFailingSet(context: Pick<PipelineContext, 'repositories'>, first: Pick<VerificationReceipt, 'commands'>, second: Pick<VerificationReceipt, 'commands'>): boolean {
  const identity = (receipt: Pick<VerificationReceipt, 'commands'>) => failedCommands(receipt).map(command => commandKey(context, command) + ':' + command.exitCode).sort().join('\n')
  return identity(first) === identity(second)
}

/** The line a role or a person reads for one pass on re-run. */
export function describeFlaky(record: Pick<FlakyRecord, 'command' | 'args' | 'scope' | 'first'>): string {
  const label = [record.command, ...record.args].join(' ').slice(0, 160)
  const fact = record.first.facts?.[0]
  return `\`${label}\` failed once (exit ${record.first.exitCode}${fact ? `: ${fact.slice(0, 160)}` : ''}) and passed ${record.scope === 'confirmation' ? 'on an immediate re-run' : 'when verified again'} on the same unchanged candidate.`
}

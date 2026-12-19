// Baseline facts for host verification: what the configured checks say on the
// unchanged code, per command, confirmed by one re-run before they are stated.
//
// A baseline is context, never an exemption. It tells roles and the person
// which red checks predate the change and which checks are unreliable; the
// changed candidate still needs every check green to be certified, and a
// command that fails after the change is only called pre-existing when its
// failing set is identical to the one confirmed on the base.
import path from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { type CommandReceipt, type PipelineContext, type VerificationCommand, type VerificationReceipt } from './checks.js'
import { contentDigest } from '../../shared/canonical-json.js'
import { verificationDiagnosticPriority, verificationFailureSummary } from './diagnostics.js'
import { commandKey, failedCommands, failingTestFiles } from './flake.js'

export const BASELINE_SCHEMA_VERSION = 1
/**
 * - `green`: passed on the unchanged code;
 * - `preexisting`: failed twice on the unchanged code;
 * - `flaky`: failed once and passed on the re-run (an unreliable check);
 * - `unconfirmed`: failed once and the re-run could not complete;
 * - `not-run`: no result (never executed, or stopped by a limit before it finished).
 */
export type BaselineClass = 'green' | 'preexisting' | 'flaky' | 'unconfirmed' | 'not-run'
export interface BaselineCommandFact {
  key: string
  repositoryId: string
  /** The command line, bounded. */
  command: string
  cwd: string
  classification: BaselineClass
  exitCode: number | null
  durationMs: number
  /** Digest of the failing tests the output names; present only when both red runs named the same set. */
  failureSet?: string
  facts?: string[]
}
export interface BaselineFacts {
  schemaVersion: typeof BASELINE_SCHEMA_VERSION
  /** `red`: a command fails twice; `flaky`: none does but one is unreliable; `incomplete`: a command has no confirmed fact; `skipped`: no configured check. */
  status: 'green' | 'red' | 'flaky' | 'incomplete' | 'skipped'
  source: 'executed' | 'cache'
  candidateHash: string | null
  recordedAt: string
  commands: BaselineCommandFact[]
}

const DURATION = /\(?\b\d+(?:\.\d+)?\s?(?:ms|s|sec|seconds)\b\)?/g

/**
 * Identity of what failed inside one red command: the test files and the
 * failed-test lines its output names, without durations. Undefined when the
 * output names neither, so such a failure is never "the same as before".
 */
export function failureSetDigest(command: Pick<CommandReceipt, 'stdout' | 'stderr' | 'output' | 'cwd'>, repositoryRoot: string): string | undefined {
  const anchors = new Set<string>(failingTestFiles(command, repositoryRoot).map(file => 'file:' + file))
  const text = stripVTControlCharacters([command.stdout ?? '', command.stderr ?? '', command.output].join('\n'))
  for (const raw of text.split('\n')) {
    if (anchors.size >= 500) break
    const line = raw.trim()
    if (verificationDiagnosticPriority(line) === 1) anchors.add('test:' + line.replace(DURATION, '').replace(/\s+/g, ' ').trim().slice(0, 300))
  }
  return anchors.size ? contentDigest([...anchors].sort()) : undefined
}

function label(command: Pick<CommandReceipt, 'command' | 'args'>): string {
  const text = [command.command, ...command.args].join(' ')
  return text.length > 200 ? text.slice(0, 199) + '…' : text
}
function relativeCwd(context: Pick<PipelineContext, 'repositories'>, command: Pick<CommandReceipt, 'repositoryId' | 'cwd'>): string {
  const repository = context.repositories.find(item => item.id === command.repositoryId)
  const relative = repository && path.isAbsolute(command.cwd ?? '') ? path.relative(repository.path, command.cwd) : command.cwd ?? '.'
  return relative.split(path.sep).join('/') || '.'
}

/** The fact for one plan command from its first execution and, when that was red, its single re-run. */
export function baselineCommandFact(context: Pick<PipelineContext, 'repositories'>, planned: VerificationCommand, first: CommandReceipt | undefined, second: CommandReceipt | undefined): BaselineCommandFact {
  const root = context.repositories.find(item => item.id === planned.repositoryId)?.path ?? '.'
  const identity = { key: commandKey(context, { ...planned, cwd: planned.cwd ?? '.' }), repositoryId: planned.repositoryId, command: label(planned), cwd: relativeCwd(context, { repositoryId: planned.repositoryId, cwd: planned.cwd ?? '.' }) }
  const ran = (command: CommandReceipt | undefined): command is CommandReceipt => !!command && command.disposition !== 'not-run' && command.exitCode !== -1
  if (!ran(first)) return { ...identity, classification: 'not-run', exitCode: null, durationMs: 0 }
  if (first.exitCode === 0) return { ...identity, classification: 'green', exitCode: 0, durationMs: first.durationMs }
  const facts = verificationFailureSummary(first).slice(0, 3).map(line => line.slice(0, 240))
  const failed = { ...identity, exitCode: first.exitCode, durationMs: first.durationMs, ...(facts.length ? { facts } : {}) }
  if (!ran(second)) return { ...failed, classification: 'unconfirmed' }
  if (second.exitCode === 0) return { ...failed, classification: 'flaky' }
  const before = failureSetDigest(first, root), after = failureSetDigest(second, root)
  return { ...failed, classification: 'preexisting', ...(before && before === after ? { failureSet: before } : {}) }
}

export function baselineFacts(candidateHash: string | null, commands: BaselineCommandFact[], source: BaselineFacts['source'] = 'executed', recordedAt = new Date().toISOString()): BaselineFacts {
  const has = (classification: BaselineClass): boolean => commands.some(command => command.classification === classification)
  const status = !commands.length ? 'skipped' : has('preexisting') ? 'red' : has('unconfirmed') || has('not-run') ? 'incomplete' : has('flaky') ? 'flaky' : 'green'
  return { schemaVersion: BASELINE_SCHEMA_VERSION, status, source, candidateHash, recordedAt, commands: commands.slice(0, 100) }
}

/** Only a baseline where every command has a confirmed fact is worth keeping for another run. */
export function baselineCacheable(facts: BaselineFacts): boolean {
  return facts.commands.length > 0 && facts.commands.every(command => command.classification === 'green' || command.classification === 'preexisting' || command.classification === 'flaky')
}

/**
 * - `new`: green on the base, or red there with a different (or unnamed) failing set: the change's to fix;
 * - `preexisting`: red twice on the base with the identical failing set;
 * - `unreliable-on-base`: the check failed once and passed on re-run on the base;
 * - `not-in-baseline`: the baseline has no confirmed fact for this command (a proposed check, a command that did not run).
 */
export type BaselineComparison = 'new' | 'preexisting' | 'unreliable-on-base' | 'not-in-baseline'
export interface BaselineComparedFailure { key: string; repositoryId: string; command: string; cwd: string; classification: BaselineComparison; detail: string }

/** Where each failed command of a receipt stands against the baseline. Context for roles and the person; it never changes the outcome. */
export function compareWithBaseline(context: Pick<PipelineContext, 'repositories'>, facts: BaselineFacts, receipt: Pick<VerificationReceipt, 'commands'>): BaselineComparedFailure[] {
  return failedCommands(receipt).map(command => {
    const key = commandKey(context, command)
    const fact = facts.commands.find(item => item.key === key)
    const identity = { key, repositoryId: command.repositoryId, command: label(command), cwd: relativeCwd(context, command) }
    if (!fact || fact.classification === 'not-run' || fact.classification === 'unconfirmed') return { ...identity, classification: 'not-in-baseline' as const, detail: 'The baseline has no confirmed result for this command.' }
    if (fact.classification === 'green') return { ...identity, classification: 'new' as const, detail: 'Passed on the unchanged code.' }
    if (fact.classification === 'flaky') return { ...identity, classification: 'unreliable-on-base' as const, detail: 'Failed once and passed on re-run on the unchanged code.' }
    const root = context.repositories.find(item => item.id === command.repositoryId)?.path ?? '.'
    const current = failureSetDigest(command, root)
    return fact.failureSet && current === fact.failureSet
      ? { ...identity, classification: 'preexisting' as const, detail: 'Fails in exactly the same tests on the unchanged code.' }
      : { ...identity, classification: 'new' as const, detail: 'Also fails on the unchanged code, but not in an identical set of tests: treated as caused by the change.' }
  })
}

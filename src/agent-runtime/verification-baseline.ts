// Baseline facts for host verification: what the configured checks say on the
// unchanged code, per command, confirmed by one re-run before they are stated.
//
// A baseline is context, never an exemption. It tells roles and the person
// which red checks predate the change and which checks are unreliable; the
// changed candidate still needs every check green to be certified, and a
// command that fails after the change is only called pre-existing when its
// failing set is identical to the one confirmed on the base.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { VERIFICATION_ENVIRONMENT_POLICY, verificationEnvironment, type CommandReceipt, type PipelineContext, type VerificationCommand, type VerificationReceipt } from '../pipeline/pipeline-state.js'
import { contentDigest } from './engine/canonical-json.js'
import { verificationDiagnosticPriority, verificationFailureSummary } from './verification-diagnostics.js'
import { commandKey, failedCommands, failingTestFiles } from './verification-flake.js'

export const BASELINE_SCHEMA_VERSION = 1
/**
 * The stored cache entry and its key. 2: keyed and compared on the checkout-independent content
 * identity, not on the candidate hash. 3: that identity also covers the git-ignored local inputs and
 * the submodule state of the checkout (`baselineInputIdentity`), and an executable inside a
 * repository is named by its content.
 */
export const BASELINE_CACHE_SCHEMA_VERSION = 3
const CONTENT_HASH = /^[a-f0-9]{64}$/
/** A cached baseline older than this is run again: machine-wide tool updates are not part of its key. */
export const BASELINE_CACHE_MAX_AGE_MS = 24 * 60 * 60_000
export const BASELINE_CACHE_NAMESPACE = ['verification', 'known-commands', 'baseline']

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

const NOTE_LIMIT = 2000
/** What a role reads when the baseline was asked for from the cache only and nothing was known. */
export const BASELINE_NOT_MEASURED_NOTE = 'The configured checks were not run on the unchanged code, so no failure is known to predate this change.'
/** The compact text a recipe hands to roles: what the unchanged code says, and that it waives nothing. */
export function baselineNote(facts: BaselineFacts): string {
  if (facts.status === 'skipped') return 'No configured check exists for this project, so nothing ran on the unchanged code.'
  const total = facts.commands.length
  if (facts.status === 'green') return total === 1 ? 'The configured check passes on the unchanged code.' : `All ${total} configured checks pass on the unchanged code.`
  const describe = (fact: BaselineCommandFact): string => {
    const where = `\`${fact.command}\` (${fact.repositoryId}${fact.cwd !== '.' ? ', ' + fact.cwd : ''})`
    const detail = fact.facts?.[0] ? `: ${fact.facts[0].slice(0, 160)}` : ''
    switch (fact.classification) {
      case 'preexisting': return `${where} fails on the unchanged code, twice in a row (pre-existing, exit ${fact.exitCode})${detail}`
      case 'flaky': return `${where} failed once and passed on the re-run on the unchanged code (an unreliable check, not a pre-existing failure)${detail}`
      case 'unconfirmed': return `${where} failed once on the unchanged code and could not be run again (unconfirmed)${detail}`
      case 'not-run': return `${where} has no result on the unchanged code (it did not run, or was stopped before it finished)`
      default: return `${where} passes on the unchanged code`
    }
  }
  const lines = facts.commands.filter(fact => fact.classification !== 'green').map(describe)
  const green = total - lines.length
  const text = [`Configured checks on the unchanged code: ${green} of ${total} pass.`, ...lines,
    'This is context only: every check must pass on the changed code, and a failure there counts as pre-existing only when it fails in exactly the same tests.'].join('\n')
  return text.length > NOTE_LIMIT ? text.slice(0, NOTE_LIMIT - 1) + '…' : text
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

/** Reads `baselineFacts` out of a committed verify output; undefined for anything else. */
export function readBaselineFacts(value: unknown): BaselineFacts | undefined {
  const facts = value && typeof value === 'object' && !Array.isArray(value) ? (value as { baselineFacts?: unknown }).baselineFacts ?? value : undefined
  if (!facts || typeof facts !== 'object' || Array.isArray(facts)) return undefined
  const candidate = facts as Partial<BaselineFacts>
  if (candidate.schemaVersion !== BASELINE_SCHEMA_VERSION || !Array.isArray(candidate.commands) || typeof candidate.status !== 'string') return undefined
  if (!candidate.commands.every(command => command && typeof command === 'object' && typeof command.key === 'string' && typeof command.classification === 'string')) return undefined
  return candidate as BaselineFacts
}

/** An executable inside a repository larger than this keeps its modification time instead of being read. */
const REPOSITORY_EXECUTABLE_READ_LIMIT = 16 * 1024 * 1024
/** Where a real path sits inside one of the run's repositories, if it does. */
function insideRepository(context: Pick<PipelineContext, 'repositories'>, real: string): { id: string; relative: string } | undefined {
  for (const repository of context.repositories) {
    let root: string
    try { root = realpathSync(repository.path) } catch { continue }
    const relative = path.relative(root, real)
    if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) return { id: repository.id, relative: relative.split(path.sep).join('/') }
  }
  return undefined
}
/**
 * The executable a command resolves to on this machine, or the bare name when it cannot be found.
 * Outside the run's repositories (an interpreter, a shared dependency store): its real path, size and
 * modification time. Inside one (`./gradlew`, `./scripts/test.sh`, `node_modules/.bin/...`): its
 * repository-relative path, size and content digest, because its modification time is the moment this
 * checkout was written and no two worktrees of one commit share it.
 */
function executableFact(context: Pick<PipelineContext, 'repositories'>, command: string, cwd: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  const extensions = platform === 'win32' ? ['', ...(env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)] : ['']
  const directories = command.includes('/') || command.includes('\\') ? [path.resolve(cwd, path.dirname(command))] : (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean)
  const name = path.basename(command)
  for (const directory of directories) for (const extension of extensions) {
    const file = path.join(directory, name + extension)
    try {
      if (!existsSync(file)) continue
      const real = realpathSync(file), stat = statSync(real)
      if (!stat.isFile()) continue
      const own = insideRepository(context, real)
      if (own && stat.size <= REPOSITORY_EXECUTABLE_READ_LIMIT) return `<repository:${own.id}>/${own.relative}:${stat.size}:sha256:${createHash('sha256').update(readFileSync(real)).digest('hex')}`
      return `${real}:${stat.size}:${Math.trunc(stat.mtimeMs)}`
    } catch { /* unreadable entry: try the next one */ }
  }
  return 'unresolved:' + command
}

/** Replaces this run's own locations with stable names, so the same plan in another worktree of the same commit has the same key. */
function withoutRunLocations(context: PipelineContext, value: unknown): unknown {
  const all: Array<[string, string]> = [
    ...context.repositories.map((repository): [string, string] => [repository.path, `<repository:${repository.id}>`]),
    [context.artifactRoot, '<artifact-root>'], [context.backlogRoot, '<backlog-root>'],
    ...(context.runId.length >= 16 ? [[context.runId, '<run>'] as [string, string]] : []),
  ]
  const replacements = all.filter(([from]) => from.length > 1).sort((left, right) => right[0].length - left[0].length)
  const text = (input: string): string => replacements.reduce((result, [from, to]) => result.split(from).join(to), input)
  const walk = (item: unknown): unknown => typeof item === 'string' ? text(item)
    : Array.isArray(item) ? item.map(walk)
    : item && typeof item === 'object' ? Object.fromEntries(Object.entries(item).map(([key, entry]) => [key, walk(entry)]))
    : item
  return walk(value)
}

/**
 * What the host leases to one run and passes to its checks: a port block chosen from the
 * worktree path, and the run's own evidence and checkout locations. Two runs cut from the same
 * commit never share them, and they say nothing about the unchanged code, so they are not part
 * of the key. A value the check definition sets itself (`command.env`) is part of the plan and stays.
 */
const RUN_LEASED_ENV: ReadonlySet<string> = new Set(['SPECRAILS_RUN_PORT', 'SPECRAILS_RUN_PORT_RANGE_START', 'SPECRAILS_RUN_PORT_RANGE_END', 'SPECRAILS_BROWSE_EVIDENCE', 'SPECRAILS_REPO_DIR', 'SPECRAILS_REPOSITORIES'])
function withoutRunLeases(environment: NodeJS.ProcessEnv, declared: Record<string, string>): NodeJS.ProcessEnv {
  const own = new Set(Object.keys(declared).map(key => key.toUpperCase()))
  const leasedPort = own.has('SPECRAILS_RUN_PORT') ? undefined : environment.SPECRAILS_RUN_PORT
  return Object.fromEntries(Object.entries(environment).filter(([key, value]) => {
    if (own.has(key.toUpperCase())) return true
    // `PORT` is only the lease when it carries the leased value; any other `PORT` is the machine's own setting.
    return !RUN_LEASED_ENV.has(key) && !(key === 'PORT' && leasedPort !== undefined && value === leasedPort)
  }))
}

/**
 * The key a baseline is kept under: the checkout-independent identity of what the checks read in
 * the unchanged checkout (`baselineInputIdentity`: every repository's commit and candidate files,
 * lockfiles included, its git-ignored local files and its submodule state, without its path), the
 * plan and setup as they will run, the resolved executables, and the environment the checks inherit
 * under the receipt's environment policy. Checkout locations, the run id and what the host leases
 * per run (its port block) are not part of it. The candidate hash is not either: it digests the
 * checkout path, so two worktrees of one commit never share it.
 */
export function baselineCacheKey(context: PipelineContext, input: { contentHash: string; commands: readonly VerificationCommand[]; setup?: readonly VerificationCommand[]; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform }): string {
  if (!CONTENT_HASH.test(input.contentHash)) throw new Error('A baseline is keyed on a content identity')
  const env = input.env ?? process.env, platform = input.platform ?? process.platform
  const plan = (commands: readonly VerificationCommand[]) => commands.map(command => ({ repositoryId: command.repositoryId, command: command.command, args: [...command.args], cwd: command.cwd ?? '.', env: command.env ?? {}, timeoutMs: command.timeoutMs ?? null }))
  const root = (command: VerificationCommand): string => path.resolve(context.repositories.find(item => item.id === command.repositoryId)?.path ?? '.', command.cwd ?? '.')
  const all = [...input.commands, ...(input.setup ?? [])]
  const toolchain = [...new Set(all.map(command => executableFact(context, command.command, root(command), env, platform)))].sort()
  const environments = [...new Set(all.map(command => contentDigest(withoutRunLocations(context, withoutRunLeases(verificationEnvironment(env, command.env ?? {}, platform), command.env ?? {})) as Record<string, string>)))].sort()
  return contentDigest(withoutRunLocations(context, {
    schemaVersion: BASELINE_CACHE_SCHEMA_VERSION, contentHash: input.contentHash, repositories: context.repositories.map(repository => repository.id), plan: plan(input.commands), setup: plan(input.setup ?? []),
    toolchain, environmentPolicy: VERIFICATION_ENVIRONMENT_POLICY, environments, platform, arch: process.arch,
  }) as Record<string, unknown>)
}

/** What is kept in project memory for one baseline: the facts and the content identity they were measured on. */
export function baselineCacheEntry(runId: string, contentHash: string, facts: BaselineFacts): { schemaVersion: typeof BASELINE_CACHE_SCHEMA_VERSION; runId: string; contentHash: string; facts: BaselineFacts } {
  return { schemaVersion: BASELINE_CACHE_SCHEMA_VERSION, runId, contentHash, facts }
}

/**
 * A stored baseline that may be stated again: same entry schema and the same content identity
 * (compared here as well as in the key), complete, and recent enough. The facts are restated for
 * this checkout's candidate hash, which names the same content under this checkout's path.
 */
export function cachedBaseline(value: unknown, identity: { contentHash: string; candidateHash: string }, now = Date.now()): BaselineFacts | undefined {
  const entry = value && typeof value === 'object' && !Array.isArray(value) ? value as { schemaVersion?: unknown; contentHash?: unknown; facts?: unknown } : undefined
  if (!entry || entry.schemaVersion !== BASELINE_CACHE_SCHEMA_VERSION || !CONTENT_HASH.test(identity.contentHash) || !identity.candidateHash || entry.contentHash !== identity.contentHash) return undefined
  const facts = readBaselineFacts(entry.facts)
  if (!facts || typeof facts.candidateHash !== 'string' || !facts.candidateHash || !baselineCacheable(facts)) return undefined
  const recorded = Date.parse(facts.recordedAt)
  if (!Number.isFinite(recorded) || recorded > now || now - recorded > BASELINE_CACHE_MAX_AGE_MS) return undefined
  return { ...facts, candidateHash: identity.candidateHash, source: 'cache' }
}

import { createHash, randomUUID } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { stripVTControlCharacters } from 'node:util'
import { VERIFICATION_ENVIRONMENT_POLICY, headlessEnvironment, inheritedByChecks, normalizeVerificationEnvironment, packageManagerFallback, pathDelimiter, projectCommandEnvironment, redactRuntimeText, verificationEnvironment } from '../command-environment.js'
import { AwakeWatch, suspendNote, type LivenessClock } from '../liveness-clock.js'

/** Limit of one verification command without its own `timeoutMs` (tests, lint, type checks), in time the machine was awake. */
export const DEFAULT_VERIFICATION_TIMEOUT_MS = 15 * 60_000
/** Limit for an agent-proposed acceptance script (an uncached container build, migrations, a restart);
 * ordinary checks keep the default. A silent command is still stopped by the idle bound. */
export const ACCEPTANCE_SCRIPT_TIMEOUT_MS = 60 * 60_000

export interface PipelineSpec { id: string | number; title: string; description: string; repositoryIds?: string[]; acceptanceCriteria?: string[] }
/**
 * `scope`: checkout-relative directories the repository is confined to — a
 * package registered inside a larger checkout (a monorepo app). Edits outside
 * them are not part of the change, and a command without `cwd` runs in the
 * first one. Absent: the whole checkout is the repository.
 */
export interface PipelineRepository { id: string; name: string; path: string; baseSha?: string; scope?: string[] }
export interface PipelineContext {
  schemaVersion: 1
  runId: string
  backlogRoot: string
  backlogPath?: string
  artifactRoot: string
  artifactRepositoryId: string
  repositories: PipelineRepository[]
  ownership: { git: 'host' | 'core'; backlog: 'host' | 'core'; worktrees: 'host' | 'core' }
  specs: PipelineSpec[]
}
export interface HostCheckPolicy {
  reuse?: 'never' | 'snapshot-local'
  inputs?: string[]
  deterministic?: boolean
  readOnly?: boolean
  toolchainInputs?: string[]
  independentGroup?: string
  resources?: string[]
}
export interface VerificationCommand {
  key?: string
  label?: string
  policy?: HostCheckPolicy
  repositoryId: string
  command: string
  args: string[]
  cwd?: string
  env?: Record<string, string>
  timeoutMs?: number
}
export interface CommandReceipt {
  repositoryId: string; command: string; args: string[]; cwd: string
  environmentPolicy?: 'isolated-transport-v1' | typeof VERIFICATION_ENVIRONMENT_POLICY
  environmentHash: string; environmentKeys: string[]; environmentOverrideKeys: string[]; environmentOverridesHash: string
  exitCode: number; durationMs: number; output: string
  checkDefinitionHash?: string
  checkDefinition?: VerificationCommand
  disposition?: 'executed' | 'reused' | 'not-run'; reusedFrom?: string; reuseReason?: string; snapshot?: VerificationSnapshot
  pending?: boolean; evidenceId?: string; stdout?: string; stderr?: string; outputTruncated?: boolean
  key?: string; label?: string; configuredTimeoutMs?: number; appliedTimeoutMs?: number; deadline?: number
  outcome?: 'passed' | 'failed' | 'cancelled' | 'timed-out' | 'interrupted'
  /** Why the command ended without an exit status of its own: stopped by the runner, killed by a signal, or never started. */
  terminationReason?: string
  /** The limit that stopped the command, typed: which one, its value and the awake time counted against it. */
  limit?: VerificationLimitStop
  /** Machine suspend detected while the command ran; that time was not counted against its limits. */
  suspendedMs?: number
}
/**
 * `total_timeout`: the command's own limit, in awake time. `idle_timeout`: the silence bound.
 * `deadline_exhausted`: the run's remaining budget ended it (or left it no time to start).
 */
export interface VerificationLimitStop { reason: 'total_timeout' | 'idle_timeout' | 'deadline_exhausted'; limitMs: number; awakeMs: number; suspendedMs: number; suspensions: number; afterResume?: boolean }
export interface VerificationReceipt {
  id: string; kind: 'full' | 'scoped'; scopeHash: string; candidateHash: string; planHash?: string
  commands: CommandReceipt[]; notRunEvidenceIds?: string[]; completedAt: string; valid: boolean; reason?: string
  /** Repositories in scope that this receipt ran no command for (explicitly admitted by the request). */
  unverifiedRepositories?: string[]
  /** Candidate files the verification commands themselves added, modified or removed (absent when the candidate did not move). */
  selfMutation?: VerificationSelfMutation
}
export interface CandidateFileChange { repositoryId: string; path: string; change: 'added' | 'modified' | 'removed' }
/** What verification wrote into its own candidate: the files (bounded, `omittedFiles` counts the rest) and the commands that executed in the run. */
export interface VerificationSelfMutation { files: CandidateFileChange[]; omittedFiles?: number; commands: Array<{ repositoryId: string; label: string }> }
// The receipt binds exactly the inherited inputs a check can observe: withheld
// host variables cannot change its result, and the scratch home is engine-owned
// and identified by the policy name, so its per-command path stays out of the key.
function verificationEnvironmentKeys(env: NodeJS.ProcessEnv, overrideKeys: string[] = []): string[] {
  return Object.keys(normalizeVerificationEnvironment(env)).filter((key) => inheritedByChecks(key) && !overrideKeys.includes(key)).sort()
}
/** Parent of the per-command scratch homes of a run. Inside the pipeline directory, so never part of a candidate. */
export function verificationScratchRoot(context: PipelineContext): string {
  return safeChild(pipelineStateDirectory(context), 'verification-home')
}
const ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/
function fail(message: string): never { throw new Error(message) }
function digest(value: string | Buffer): string { return createHash('sha256').update(value).digest('hex') }
function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value && typeof value === 'object') return '{' + Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => JSON.stringify(k) + ':' + canonical(v)).join(',') + '}'
  return JSON.stringify(value) ?? 'null'
}
function readJson(file: string): unknown { return JSON.parse(readFileSync(file, 'utf8')) }
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('Expected a JSON object')
  return value as Record<string, unknown>
}
function directory(value: unknown): string {
  if (typeof value !== 'string' || !path.isAbsolute(value)) fail('Execution roots must be absolute paths')
  const resolved = realpathSync(value)
  if (!lstatSync(resolved).isDirectory()) fail('Execution root is not a directory: ' + value)
  return resolved
}
function within(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))
}
function safeChild(root: string, relative: string): string {
  if (!relative || path.isAbsolute(relative) || relative.includes('\0')) fail('Expected a repository-relative path')
  const target = path.resolve(root, relative)
  if (!within(root, target) || target === root) fail('Path escapes its repository: ' + relative)
  let current = root
  for (const part of path.relative(root, target).split(path.sep)) {
    current = path.join(current, part)
    try {
      if (lstatSync(current).isSymbolicLink()) fail('Refusing a symlink write path: ' + relative)
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }
  return target
}
/** Case-insensitive filesystems: compare checkout paths the way the OS resolves them. */
const foldedPaths = process.platform === 'win32' || process.platform === 'darwin'
function samePathPrefix(file: string, directory: string): boolean {
  const [a, b] = foldedPaths ? [file.toLowerCase(), directory.toLowerCase()] : [file, directory]
  return a === b || a.startsWith(b + '/')
}
/** Normalized scope: existing, symlink-free directories spelled as on disk. Undefined = whole checkout. */
function repositoryScope(root: string, raw: unknown): string[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 32) fail('Invalid repository scope: expected 1–32 directories')
  const scope: string[] = []
  for (const value of raw) {
    if (typeof value !== 'string' || !value.trim() || value.includes('\0') || value.length > 1024) fail('Invalid repository scope directory')
    const relative = value.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '')
    // The checkout root is the whole repository: no narrower scope applies.
    if (!relative || relative === '.') return undefined
    if (/^[a-z]:/i.test(relative) || relative.startsWith('/') || relative.split('/').some(part => !part || part === '.' || part === '..')) fail('Invalid repository scope directory: ' + value)
    // Spell every component as the directory listing does, so git paths match it.
    let current = root
    const parts: string[] = []
    for (const part of relative.split('/')) {
      let name = part
      try {
        const names = readdirSync(current)
        if (!names.includes(part)) name = names.find(entry => entry.toLowerCase() === part.toLowerCase()) ?? part
      } catch { /* the lstat below reports the missing directory */ }
      current = path.join(current, name)
      const stat = lstatSync(current, { throwIfNoEntry: false })
      if (!stat) fail('Repository scope directory does not exist: ' + value)
      if (stat.isSymbolicLink() || !stat.isDirectory()) fail('Repository scope must be a real directory: ' + value)
      parts.push(name)
    }
    scope.push(parts.join('/'))
  }
  const unique = [...new Set(scope)]
  return unique.filter(item => !unique.some(other => other !== item && samePathPrefix(item, other)))
}
/** True when a checkout-relative POSIX path belongs to the repository's scope (always, without a scope). */
export function withinRepositoryScope(repository: Pick<PipelineRepository, 'scope'>, relative: string): boolean {
  return !repository.scope?.length || repository.scope.some(directory => samePathPrefix(relative, directory))
}
/** Where a command without `cwd` runs: the first scope directory, else the checkout root. */
export function repositoryWorkingDirectory(repository: Pick<PipelineRepository, 'path' | 'scope'>): string {
  return repository.scope?.length ? path.join(repository.path, ...repository.scope[0]!.split('/')) : repository.path
}
function atomicJson(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const temp = file + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
    renameSync(temp, file)
  } finally { rmSync(temp, { force: true }) }
}
export function validatePipelineContext(input: unknown): PipelineContext {
  const data = object(input)
  if (data.schemaVersion !== 1 || typeof data.runId !== 'string' || !ID.test(data.runId)) fail('Invalid execution context version or runId')
  if (!Array.isArray(data.repositories) || data.repositories.length === 0) fail('Execution context needs repositories')
  const repositories = data.repositories.map((entry): PipelineRepository => {
    const repo = object(entry)
    if (typeof repo.id !== 'string' || !ID.test(repo.id) || typeof repo.name !== 'string') fail('Invalid repository identity')
    if (repo.baseSha !== undefined && (typeof repo.baseSha !== 'string' || !/^[a-f0-9]{40,64}$/.test(repo.baseSha))) fail('Invalid repository base SHA')
    const root = directory(repo.path)
    const scope = repo.scope === undefined ? undefined : repositoryScope(root, repo.scope)
    return { id: repo.id, name: repo.name, path: root, ...(repo.baseSha ? { baseSha: repo.baseSha as string } : {}), ...(scope ? { scope } : {}) }
  })
  if (new Set(repositories.map((repo) => repo.id)).size !== repositories.length || new Set(repositories.map((repo) => repo.path)).size !== repositories.length) fail('Duplicate repository identity or path')
  const artifactRoot = directory(data.artifactRoot)
  if (!repositories.some((repo) => repo.id === data.artifactRepositoryId && repo.path === artifactRoot)) fail('artifactRoot must match artifactRepositoryId')
  const ownership = object(data.ownership)
  for (const key of ['git', 'backlog', 'worktrees']) if (!['host', 'core'].includes(String(ownership[key]))) fail('Invalid ownership: ' + key)
  if (!Array.isArray(data.specs)) fail('Frozen specs must be an array')
  const specs = data.specs.map((entry): PipelineSpec => {
    const spec = object(entry)
    if (!['string', 'number'].includes(typeof spec.id) || typeof spec.title !== 'string' || typeof spec.description !== 'string') fail('Invalid frozen spec')
    if (spec.repositoryIds !== undefined && (!Array.isArray(spec.repositoryIds) || !spec.repositoryIds.every((id) => repositories.some((repo) => repo.id === id)))) fail('Spec selects an unknown repository')
    if (spec.acceptanceCriteria !== undefined && (!Array.isArray(spec.acceptanceCriteria) || !spec.acceptanceCriteria.every((x) => typeof x === 'string'))) fail('Invalid acceptance criteria')
    return { id: spec.id as string | number, title: spec.title, description: spec.description, ...(spec.repositoryIds ? { repositoryIds: spec.repositoryIds as string[] } : {}), ...(spec.acceptanceCriteria ? { acceptanceCriteria: spec.acceptanceCriteria as string[] } : {}) }
  })
  if (!specs.length || new Set(specs.map(spec => String(spec.id))).size !== specs.length) fail('Frozen scope needs unique nonempty specs')
  const backlogRoot = directory(data.backlogRoot)
  const backlogPath = data.backlogPath === undefined ? path.join(backlogRoot, '.specrails', 'local-tickets.json') : String(data.backlogPath)
  if (!path.isAbsolute(backlogPath) || !within(backlogRoot, path.resolve(backlogPath))) fail('Backlog path escapes backlogRoot')
  return { schemaVersion: 1, runId: data.runId, backlogRoot, backlogPath, artifactRoot, artifactRepositoryId: String(data.artifactRepositoryId), repositories, ownership: ownership as PipelineContext['ownership'], specs }
}
export function pipelineStateDirectory(context: PipelineContext): string {
  return safeChild(context.backlogRoot, '.specrails/pipeline/' + context.runId)
}
function relativeUnix(value: string): string { return value.split(path.sep).join('/') }
export type CandidateScope = { context: PipelineContext; scopeHash: string; artifactExclusions: string[] } & {
  /** Engine-owned child journals and artifact paths, never user-defined exclusion patterns. */
  runtimeExclusions?: readonly string[]
  repositoryExclusions?: Readonly<Record<string, readonly string[]>>
}
function excluded(state: CandidateScope, repo: PipelineRepository, relative: string): boolean {
  const absolute = path.join(repo.path, relative)
  if (within(pipelineStateDirectory(state.context), absolute)) return true
  if (state.runtimeExclusions?.some(directory => within(directory, absolute))) return true
  if (state.repositoryExclusions?.[repo.id]?.some(item => relative === item || relative.startsWith(item + '/'))) return true
  if (relative === '.specrails/runtime' || relative.startsWith('.specrails/runtime/')) return true
  if (repo.id !== state.context.artifactRepositoryId) return false
  return state.artifactExclusions.some((item) => relative === item || relative.startsWith(item + '/'))
}
function fileFingerprint(file: string, ancestors = new Set<string>(), budget = { entries: 0, bytes: 0 }, linkedTree = false): string {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) {
    if (linkedTree) fail('Candidate has a missing symlink target: ' + file)
    return 'deleted'
  }
  if (++budget.entries > 50_000) fail('Linked candidate tree exceeds fingerprint entry limit: ' + file)
  if (stat.isSymbolicLink()) {
    const link = readlinkSync(file)
    let target: string
    try { target = realpathSync(file) } catch { fail('Candidate has a dangling or cyclic symlink: ' + file) }
    if (ancestors.has(target)) fail('Candidate has a cyclic linked directory: ' + file)
    const next = new Set(ancestors)
    next.add(target)
    return 'link:' + link + ':' + fileFingerprint(target, next, budget, true)
  }
  if (stat.isDirectory() && linkedTree) {
    // Framework directory links are normal. Hash their actual inputs, not only
    // link text, with deterministic traversal and bounds. Git administration is
    // not a source input; dependency/output directories are not blindly hidden.
    const children = readdirSync(file, { withFileTypes: true }).filter((entry) => entry.name !== '.git').sort((a, b) => a.name.localeCompare(b.name))
    return 'directory:' + digest(canonical(children.map((entry) => [entry.name, fileFingerprint(path.join(file, entry.name), ancestors, budget, true)])))
  }
  if (!stat.isFile()) fail('Candidate contains a directory entry or unsupported file: ' + file)
  budget.bytes += stat.size
  if (linkedTree && budget.bytes > 256 * 1024 * 1024) fail('Linked candidate inputs exceed fingerprint byte limit: ' + file)
  return (stat.mode & 0o111 ? 'executable:' : 'file:') + digest(readFileSync(file))
}
/** `git ls-files -z` in one repository, without the machine's own git configuration and global excludes. */
function listRepositoryFiles(repo: PipelineRepository, args: string[]): string[] {
  // A provider's temporary GIT_CONFIG_COUNT/excludesFile must not hide
  // candidate files from verification or change receipt validity at handoff.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null'
  const result = spawnSync('git', ['-c', 'core.excludesFile=', '-C', repo.path, 'ls-files', '-z', ...args], { env, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, windowsHide: true })
  if (result.error || result.status !== 0) fail('Cannot fingerprint repository ' + repo.name + ': ' + (result.error?.message ?? result.stderr))
  return result.stdout.split('\0').filter(Boolean)
}
function trackedFiles(repo: PipelineRepository): Array<{ file: string; tracked: boolean; gitlink?: string }> {
  const list = (args: string[]): string[] => listRepositoryFiles(repo, args)
  const tracked = new Set(list(['--cached']))
  // A submodule is a gitlink (mode 160000): its path is a directory, or empty when the
  // checkout did not initialize it. Its identity is the commit it points at, never its files.
  const gitlinks = new Map<string, string>()
  for (const entry of list(['--cached', '--stage'])) {
    const match = /^160000 ([0-9a-f]{40,64}) \d\t(.+)$/.exec(entry)
    if (match) gitlinks.set(match[2], match[1])
  }
  return [...new Set([...tracked, ...list(['--others', '--exclude-standard'])])].sort().map(file => ({ file, tracked: tracked.has(file), ...(gitlinks.has(file) ? { gitlink: gitlinks.get(file)! } : {}) }))
}
/** A submodule's fingerprint: the commit its checkout is on (the index pointer when it is not initialized). */
function gitlinkFingerprint(directory: string, indexCommit: string): string {
  const head = spawnSync('git', ['-C', directory, 'rev-parse', '--verify', '-q', 'HEAD'], { encoding: 'utf8', windowsHide: true, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } })
  const commit = head.status === 0 && existsSync(path.join(directory, '.git')) ? head.stdout.trim() : indexCommit
  return 'gitlink:' + commit
}
function untrackedAgentMemory(relative: string): boolean {
  // Native project memory can be written automatically after a role finishes,
  // even when the role keeps explicit notes under stateDir. Exclude only known
  // generated memory roots; tracked files and provider settings/skills still
  // belong to the candidate. Do not hide arbitrary provider directory content.
  return ['.claude', '.codex', '.gemini', '.kimi-code', '.specrails'].some(provider =>
    relative === provider + '/agent-memory' || relative.startsWith(provider + '/agent-memory/'))
}
const GENERATED_OUTPUT_ROOTS = ['node_modules', 'coverage', '.nyc_output', '.jest-cache', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.venv', 'venv', '.tox', '.gradle', '.cache']
function untrackedGeneratedOutput(relative: string): boolean {
  // Dependency trees and test/coverage caches are never candidate content, yet
  // a repository without a .gitignore (a greenfield scaffold) lists them as
  // untracked: `npm test` then writes coverage/ mid-run, the fingerprint moves
  // and every receipt reads "Candidate changed during verification" — green
  // or not. Tracked files under these roots still count.
  return relative.split('/').some(segment => GENERATED_OUTPUT_ROOTS.includes(segment))
}
export interface CandidateManifest {
  schemaVersion: 1
  scopeHash: string
  repositories: Array<{ id: string; path: string; files: Array<[string, string]> }>
}
export function candidateManifest(state: CandidateScope): CandidateManifest {
  const entries = state.context.repositories.map((repo) => ({
    id: repo.id, path: repo.path,
    files: trackedFiles(repo)
      .filter(({ file, tracked }) => !excluded(state, repo, relativeUnix(file)) && (tracked || (!untrackedAgentMemory(relativeUnix(file)) && !untrackedGeneratedOutput(relativeUnix(file)))))
      .map(({ file, gitlink }): [string, string] => [relativeUnix(file), gitlink ? gitlinkFingerprint(path.join(repo.path, file), gitlink) : fileFingerprint(path.join(repo.path, file))]),
  }))
  return { schemaVersion: 1, scopeHash: state.scopeHash, repositories: entries }
}
export function candidateManifestHash(manifest: CandidateManifest): string { return digest(canonical(manifest.repositories)) }
/** Files that differ between two manifests of the same scope, sorted by repository, then path. */
export function diffCandidateManifests(before: CandidateManifest, after: CandidateManifest): CandidateFileChange[] {
  const changes: CandidateFileChange[] = []
  for (const repositoryId of [...new Set([...before.repositories, ...after.repositories].map(repo => repo.id))].sort()) {
    const old = new Map(before.repositories.find(repo => repo.id === repositoryId)?.files ?? [])
    const current = new Map(after.repositories.find(repo => repo.id === repositoryId)?.files ?? [])
    for (const file of [...new Set([...old.keys(), ...current.keys()])].sort()) {
      const change = !old.has(file) ? 'added' : !current.has(file) ? 'removed' : old.get(file) !== current.get(file) ? 'modified' : undefined
      if (change) changes.push({ repositoryId, path: file, change })
    }
  }
  return changes
}
const SELF_MUTATION_FILE_LIMIT = 200
/** `1 candidate file: a` / `4 candidate files: a, b, c and 1 more`, shared by receipts and failure summaries. */
export function describeModifiedFiles(mutation: Pick<VerificationSelfMutation, 'files' | 'omittedFiles'>): string {
  const total = mutation.files.length + (mutation.omittedFiles ?? 0), shown = mutation.files.slice(0, 3).map(file => file.path)
  return `${total} candidate file${total === 1 ? '' : 's'}: ${shown.join(', ')}${total > shown.length ? ` and ${total - shown.length} more` : ''}`
}
/**
 * A receipt whose candidate moved while it ran. During a verify step no role
 * turn runs, so a manifest diff around the run attributes the change to the
 * verification commands themselves (a lint pre-step regenerating a tracked
 * file); without both manifests the generic reason stays.
 */
export function candidateChangedReceipt(receipt: VerificationReceipt, before: CandidateManifest | undefined, after: (() => CandidateManifest) | undefined): VerificationReceipt {
  if (receipt.selfMutation) return { ...receipt, valid: false }
  const files = before && after ? diffCandidateManifests(before, after()) : []
  if (!files.length) return { ...receipt, valid: false, reason: 'Candidate changed during verification' }
  const selfMutation: VerificationSelfMutation = { files: files.slice(0, SELF_MUTATION_FILE_LIMIT), ...(files.length > SELF_MUTATION_FILE_LIMIT ? { omittedFiles: files.length - SELF_MUTATION_FILE_LIMIT } : {}),
    commands: receipt.commands.filter(command => command.disposition !== 'reused' && command.disposition !== 'not-run').map(command => ({ repositoryId: command.repositoryId, label: command.label ?? command.key ?? [command.command, ...command.args].join(' ').slice(0, 256) })) }
  const failed = receipt.commands.some(command => command.exitCode !== 0)
  return { ...receipt, valid: false, reason: `${failed ? `${(receipt.reason ?? 'A verification command failed').replace(/\.$/, '')}. ` : ''}Verification commands modified ${describeModifiedFiles(selfMutation)}`, selfMutation }
}
function environmentHash(keys: string[], overrides: Record<string, string> = {}, env = process.env): string {
  const normalized = normalizeVerificationEnvironment(env)
  return digest(canonical(Object.fromEntries(keys.map((key) => [key, overrides[key] ?? normalized[key] ?? null]))))
}
function validateCommand(context: PipelineContext, raw: unknown): VerificationCommand & { cwd: string } {
  const command = object(raw)
  const repo = context.repositories.find((item) => item.id === command.repositoryId)
  if (!repo || typeof command.command !== 'string' || !command.command || command.command.includes('\0') || !Array.isArray(command.args) || !command.args.every((arg) => typeof arg === 'string' && !arg.includes('\0'))) fail('Invalid verification command')
  const cwd = command.cwd === undefined ? directory(repositoryWorkingDirectory(repo)) : directory(path.resolve(repo.path, String(command.cwd)))
  if (!within(repo.path, cwd)) fail('Verification cwd escapes selected repository')
  if (!withinRepositoryScope(repo, path.relative(repo.path, cwd).split(path.sep).join('/'))) fail('Verification cwd escapes selected code workspace')
  const env = command.env === undefined ? undefined : object(command.env)
  if (env && Object.values(env).some((value) => typeof value !== 'string' || value.includes('\0'))) fail('Invalid verification environment')
  const timeoutMs = command.timeoutMs === undefined ? DEFAULT_VERIFICATION_TIMEOUT_MS : Number(command.timeoutMs)
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2 * 60 * 60_000) fail('Invalid verification timeout')
  if (command.policy !== undefined) {
    const policy = object(command.policy)
    if (Object.keys(policy).some(key => !['reuse', 'inputs', 'deterministic', 'readOnly', 'toolchainInputs', 'independentGroup', 'resources'].includes(key))) fail('Invalid verification policy')
    if (policy.reuse !== undefined && !['never', 'snapshot-local'].includes(String(policy.reuse))) fail('Invalid verification reuse policy')
    for (const key of ['deterministic', 'readOnly']) if (policy[key] !== undefined && typeof policy[key] !== 'boolean') fail('Invalid verification policy flag')
    if (policy.independentGroup !== undefined && (typeof policy.independentGroup !== 'string' || !ID.test(policy.independentGroup))) fail('Invalid verification independence group')
    for (const key of ['inputs', 'toolchainInputs', 'resources']) if (policy[key] !== undefined && (!Array.isArray(policy[key]) || policy[key].length > 256 || policy[key].some((value: unknown) => typeof value !== 'string' || !value.trim() || value.length > 4096 || value.includes('\0')))) fail('Invalid verification policy inputs')
  }
  if (command.key !== undefined && (typeof command.key !== 'string' || !ID.test(command.key))) fail('Invalid verification key')
  if (command.label !== undefined && (typeof command.label !== 'string' || !command.label.trim() || command.label.length > 256 || command.label.includes('\0'))) fail('Invalid verification label')
  return { ...(command.key === undefined ? {} : { key: command.key as string }), ...(command.label === undefined ? {} : { label: command.label as string }), ...(command.policy === undefined ? {} : { policy: command.policy as HostCheckPolicy }), repositoryId: repo.id, command: command.command, args: command.args as string[], cwd, ...(env ? { env: env as Record<string, string> } : {}), timeoutMs }
}
/**
 * Native executables retain structured argv; Windows script shims need cmd.
 * This runtime is copied as one standalone module into .specrails/runtime,
 * without installer util/exec. Keep this builtins-only equivalent local rather
 * than importing a helper absent from installed projects. Like runCommand, it
 * handles Windows shims; unlike a shell string it refuses ambiguous arguments.
 */
/**
 * The reason a verification command never started. A missing executable is the
 * common case (a toolchain the repository needs is not installed), so it is
 * named as such with what to do next instead of a bare `spawn x ENOENT`.
 */
export function describeStartFailure(command: string, error: Error & { code?: string }): string {
  const name = path.basename(command)
  if (error.code === 'ENOENT') return `Verification command could not start: \`${name}\` is not installed or not on PATH (${error.message}). Install it or change the project's verification command, then retry verification.`
  if (error.code === 'EACCES') return `Verification command could not start: \`${name}\` is not executable (${error.message}). Fix its permissions, then retry verification.`
  return `Verification command could not start: ${error.message}`
}

export function verificationInvocation(command: string, args: string[], cwd: string, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): { command: string; args: string[]; windowsVerbatimArguments?: boolean } {
  if (platform !== 'win32') return { command, args }
  // An explicit shell line (`cmd /d /s /c <line>`) is already cmd syntax. Node's
  // default quoting would escape its inner quotes with backslashes, which cmd does
  // not understand. Pass it verbatim: /s strips exactly the outer quotes we add.
  if (/(^|[\\/])cmd(\.exe)?$/i.test(command) && args.length === 4 && args[0].toLowerCase() === '/d' && args[1].toLowerCase() === '/s' && args[2].toLowerCase() === '/c') {
    return { command, args: ['/d', '/s', '/c', '"' + args[3] + '"'], windowsVerbatimArguments: true }
  }
  let resolved = command
  if (!/\.(cmd|bat|exe|com)$/i.test(command)) {
    const pathValue = Object.entries(env).find(([key]) => key.toLowerCase() === 'path')?.[1] ?? ''
    const extensions = (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';')
    const bases = /[\\/]/.test(command) ? [path.win32.resolve(cwd, command)] : [path.win32.join(cwd, command), ...pathValue.split(';').map((dir) => path.win32.join(dir, command))]
    for (const base of bases) {
      const candidate = extensions.map((extension) => base + extension.toLowerCase()).find((file) => existsSync(file))
      if (candidate) { resolved = candidate; break }
    }
  }
  if (!/\.(cmd|bat)$/i.test(resolved)) return { command: resolved, args }
  // cmd performs a second parse, including environment expansion. Rather than
  // silently reinterpret a structured argument, reject ambiguous script input.
  // Call node/python/the native tool executable directly for these arguments.
  if ([resolved, ...args].some((value) => /[\r\n"%!^&|<>]/.test(value))) fail('Windows script-shim arguments contain cmd syntax; invoke the underlying executable with structured argv instead')
  const quote = (value: string): string => '"' + value + '"'
  return { command: env.ComSpec ?? env.COMSPEC ?? 'cmd.exe', args: ['/d', '/s', '/c', '"' + [resolved, ...args].map(quote).join(' ') + '"'], windowsVerbatimArguments: true }
}

export function activateProjectVirtualEnv(env: NodeJS.ProcessEnv, cwd: string, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const venv = path.join(cwd, '.venv'), bin = path.join(venv, platform === 'win32' ? 'Scripts' : 'bin')
  if (env.VIRTUAL_ENV && env.VIRTUAL_ENV !== venv) return env
  if (!existsSync(path.join(bin, platform === 'win32' ? 'python.exe' : 'python'))) return env
  const key = platform === 'win32' ? Object.keys(env).find(name => name.toUpperCase() === 'PATH') ?? 'Path' : 'PATH'
  const current = env[key] ?? ''
  const delimiter = pathDelimiter(platform)
  if (current.split(delimiter)[0] === bin) return env
  return { ...env, VIRTUAL_ENV: venv, [key]: current ? `${bin}${delimiter}${current}` : bin }
}

export interface IosSimulator { name: string; udid: string; runtime: string; booted: boolean }

/** `xcrun simctl list devices available -j` as iOS simulators, newest runtime first (Apple's own order within a runtime). */
export function parseIosSimulators(json: string): IosSimulator[] {
  let parsed: unknown
  try { parsed = JSON.parse(json) } catch { return [] }
  const devices = parsed && typeof parsed === 'object' ? (parsed as { devices?: unknown }).devices : undefined
  if (!devices || typeof devices !== 'object') return []
  const runtimeVersion = (key: string): number[] => (/iOS-(\d+(?:-\d+)*)$/.exec(key)?.[1] ?? '').split('-').filter(Boolean).map(Number)
  const newer = (a: number[], b: number[]): number => { for (let i = 0; i < Math.max(a.length, b.length); i++) { const d = (b[i] ?? 0) - (a[i] ?? 0); if (d) return d } return 0 }
  return Object.entries(devices as Record<string, unknown>)
    .filter(([key]) => /SimRuntime\.iOS-/.test(key))
    .sort(([a], [b]) => newer(runtimeVersion(a), runtimeVersion(b)))
    .flatMap(([key, list]) => (Array.isArray(list) ? list : []).flatMap((raw): IosSimulator[] => {
      const device = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {}
      if (typeof device.name !== 'string' || typeof device.udid !== 'string' || device.isAvailable === false) return []
      return [{ name: device.name, udid: device.udid, runtime: `iOS ${runtimeVersion(key).join('.')}`, booted: device.state === 'Booted' }]
    }))
}

/** The simulator to use when none is named or the named one is missing: a booted one of the same kind, else the newest runtime's first. */
export function pickIosSimulator(simulators: readonly IosSimulator[], kind: 'iPhone' | 'iPad' = 'iPhone'): IosSimulator | undefined {
  const ofKind = simulators.filter(device => device.name.startsWith(kind))
  const pool = ofKind.length ? ofKind : simulators
  return pool.find(device => device.booted) ?? pool[0]
}

let iosSimulatorCache: { at: number; list: IosSimulator[] } | undefined
function installedIosSimulators(): IosSimulator[] {
  if (iosSimulatorCache && Date.now() - iosSimulatorCache.at < 60_000) return iosSimulatorCache.list
  const result = spawnSync('xcrun', ['simctl', 'list', 'devices', 'available', '-j'], { encoding: 'utf8', timeout: 15_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
  const list = result.status === 0 ? parseIosSimulators(result.stdout ?? '') : []
  iosSimulatorCache = { at: Date.now(), list }
  return list
}

/**
 * An `xcodebuild -destination 'platform=iOS Simulator,name=…'` naming a simulator
 * this Mac does not have (plans name models from memory: "iPhone 16" on a Mac
 * with only the iPhone 17 family) fails before building, exit 70, on every
 * attempt, and no code correction can fix it. The host points it at an
 * installed simulator instead (the booted one, else the newest runtime's) and
 * says so; a destination that resolves is left alone. Also inside `sh -c`.
 */
export function iosSimulatorDestinationFallback(command: string, args: readonly string[], simulators: readonly IosSimulator[] | (() => readonly IosSimulator[]) = installedIosSimulators): { args: string[]; note: string } | null {
  const pattern = /platform=iOS Simulator((?:,[^'"\n,]+)+)/g
  if (![command, ...args].some(part => /xcodebuild/.test(part)) || !args.some(arg => pattern.test(arg))) return null
  pattern.lastIndex = 0
  let available: readonly IosSimulator[] | undefined
  const replaced: string[] = []
  const next = args.map(arg => arg.replace(pattern, (whole, rest: string) => {
    const pairs = rest.slice(1).split(',').map(pair => { const at = pair.indexOf('='); return at < 0 ? [pair.trim(), ''] : [pair.slice(0, at).trim(), pair.slice(at + 1).trim()] })
    const name = pairs.find(([key]) => key === 'name')?.[1]
    const id = pairs.find(([key]) => key === 'id')?.[1]
    const os = pairs.find(([key]) => key === 'OS')?.[1]
    if (!name && !id) return whole
    available ??= typeof simulators === 'function' ? simulators() : simulators
    if (!available.length) return whole
    const matches = available.filter(device => (id ? device.udid === id : device.name === name) && (!os || os === 'latest' || device.runtime === `iOS ${os}` || device.runtime.startsWith(`iOS ${os}.`)))
    if (matches.length) return whole
    const chosen = pickIosSimulator(available, /^iPad/.test(name ?? '') ? 'iPad' : 'iPhone')
    if (!chosen) return whole
    replaced.push(`${name ?? id}${os ? ` (iOS ${os})` : ''} → ${chosen.name} (${chosen.runtime}${chosen.booted ? ', booted' : ''})`)
    const kept = pairs.filter(([key]) => !['name', 'id', 'OS'].includes(key)).map(([key, value]) => `,${key}=${value}`).join('')
    return `platform=iOS Simulator${kept},name=${chosen.name}`
  }))
  if (!replaced.length) return null
  return { args: next, note: `[specrails] the iOS Simulator this check names is not installed on this Mac; running it on ${replaced.join('; ')}. Name an installed simulator (xcrun simctl list devices available) in the project's verification to silence this.` }
}

/**
 * Arguments that make a package script which starts a test watcher (`jest --watchAll`,
 * `jest --watch`, `vitest --watch`) run once, as verification needs. Only the
 * runners' own documented switches are added (`--watchAll=false --watch=false`,
 * `--run`); anything else is left alone and the watch-prompt and silence bounds apply.
 */
export function runOnceArguments(command: string, args: readonly string[], cwd: string): string[] {
  const manager = path.basename(command).replace(/\.(cmd|exe)$/i, '')
  if (!['npm', 'pnpm', 'yarn', 'bun'].includes(manager)) return []
  const script = args[0] === 'run' || args[0] === 'run-script' ? args[1] : args[0]
  if (!script || args.includes('--')) return []
  let body: unknown
  try { body = (JSON.parse(readFileSync(path.join(cwd, 'package.json'), 'utf8')) as { scripts?: Record<string, unknown> }).scripts?.[script] } catch { return [] }
  if (typeof body !== 'string') return []
  const separator = manager === 'npm' || manager === 'pnpm' ? ['--'] : []
  if (/\bjest\b/.test(body) && /(^|\s)--watch(All)?(?=\s|$)/.test(body)) return [...separator, '--watchAll=false', '--watch=false']
  if (/\bvitest\b/.test(body) && (/(^|\s)(--watch|-w)(?=\s|$)/.test(body) || /\bvitest\s+watch\b/.test(body))) return [...separator, '--run']
  return []
}

/** Whether a command printed anything beyond a package manager's `> script` banner. */
export function producedOwnOutput(output: string): boolean {
  return stripVTControlCharacters(output).split(/\r?\n/).some(line => line.trim() !== '' && !/^\s*>\s/.test(line))
}

/** Prompts test runners and compilers print when they wait for file changes instead of exiting. */
const WATCH_PROMPT = /Watch Usage|Press w to show more|Waiting for file changes|press h to show help, press q to quit|Watching for file changes|\[nodemon\] (?:clean exit - )?waiting for changes/i
export function watchModeReason(command: { command: string; args: string[] }, prompt: string): string {
  const line = [command.command, ...command.args].join(' ')
  return `Verification command \`${line}\` started in watch mode ("${prompt.trim()}") and waits for file changes instead of exiting, so it was stopped. Verify with a command that runs once (for example \`jest --watchAll=false\`, \`vitest run\` or the script's CI variant) or change the project's test script, then retry verification.`
}

// ── Awake-time limits ────────────────────────────────────────────────────────
/**
 * Limits that count awake time.
 *
 * A wall-clock timer keeps running while the machine is suspended: a closed
 * laptop lid turns a 15 minute silence limit into "stopped at the first tick
 * after waking", whatever the process was doing. `AwakeWatch` accumulates the
 * time the host was awake instead, from the gaps between its own observations:
 *
 * - it never lets more than `tickMs` pass between two observations while the
 *   host runs, so an observation that arrives more than `suspendToleranceMs`
 *   after its timer was due means the host was not running (system sleep, a
 *   frozen virtual machine, a stopped process). That gap is counted as
 *   suspended, never as elapsed or silent time;
 * - where the timer clock itself stands still during sleep, the divergence
 *   between it and the wall clock reports the same resume.
 *
 * After a resume the silence window restarts (the child needs time to notice
 * the network is back), but only within a ceiling: awake silence since the
 * last real activity never exceeds twice the limit, so a machine that keeps
 * dozing cannot keep a hung process alive for ever.
 *
 * It lives in this file because this module is also shipped and loaded on its own
 * (no relative imports); `agent-runtime/liveness-clock.ts` re-exports it for the role
 * transports. Tests drive it with `manualLivenessClock`.
 */

/** Silence a verification command may keep before it counts as hung (env `SPECRAILS_VERIFY_IDLE_TIMEOUT_MS`, default 5 min). */
function verificationIdleTimeoutMs(): number { const raw = Number(process.env.SPECRAILS_VERIFY_IDLE_TIMEOUT_MS); return Number.isFinite(raw) && raw >= 100 ? raw : 5 * 60_000 }
const minutes = (ms: number): string => ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.max(1, Math.round(ms / 1000))} s`
/**
 * Why a verification command was stopped at its time limit. It names the command, the limit and
 * where the limit came from, and it does not claim to know the cause: the same stop comes from a
 * suite that is slower than its limit (it will stop again), from a hang, and from a machine that
 * was busy with other work (it may pass next time). `facts.usualMs`, the duration this command
 * usually takes when one is recorded, lets the reason say which is likelier; `facts.suspendedMs`
 * says that machine sleep was seen and left out. Starts with "Verification command timed out"
 * (the failure classifier's key). Pure.
 */
export function timeLimitReason(command: { command: string; args: string[] }, appliedMs: number, configuredMs: number, lastOutputLine = '', facts: { usualMs?: number; suspendedMs?: number; suspensions?: number } = {}): string {
  const shown = `\`${[command.command, ...command.args].join(' ')}\``
  const last = lastOutputLine.trim() ? ` Last output: ${lastOutputLine.trim().slice(0, 300)}` : ''
  const slept = suspendNote({ suspendedMs: facts.suspendedMs ?? 0, suspensions: facts.suspendedMs ? facts.suspensions ?? 1 : 0 })
  if (appliedMs < configuredMs) return `Verification command timed out: ${shown} was still running when the run's remaining time budget (${minutes(appliedMs)}) ran out; its own limit is ${minutes(configuredMs)}.${slept}${last}`
  const usual = facts.usualMs !== undefined && Number.isFinite(facts.usualMs) && facts.usualMs > 0 ? facts.usualMs : undefined
  const cause = usual === undefined
    ? 'Either the suite needs longer than its limit, or this execution hung or was slowed by other work on the machine. If it regularly needs longer, give this verification command a longer timeout (timeoutMs) in the project\'s verification settings, or make the suite faster; otherwise running it again may pass.'
    : usual * 2 <= configuredMs
      ? `It usually takes about ${minutes(usual)}, so this execution hung or was starved by other work on the machine; running it again may pass.`
      : `It usually takes about ${minutes(usual)}, close to its limit: give this verification command a longer timeout (timeoutMs) in the project's verification settings, or make the suite faster.`
  return `Verification command timed out: ${shown} was still running when it reached its ${minutes(configuredMs)} limit and was stopped. ${cause}${slept}${last}`
}

/**
 * Which bound stops a running check at this moment, decided from the clock alone so the reason
 * never depends on which timer callback the event loop ran first (a busy or slow host, such as a
 * Windows CI runner, can run a late silence tick after the wall-clock limit has passed). The
 * wall-clock limit wins once it is reached; silence only counts while it is a tighter bound than
 * that limit, because a command can never be silent for longer than it has run. Both durations are
 * awake time: the caller leaves out what the machine spent suspended (`AwakeWatch`). Pure.
 */
export function verificationLimitReached(elapsedMs: number, silentMs: number, appliedTimeoutMs: number, idleTimeoutMs: number): 'time-limit' | 'silence' | undefined {
  if (elapsedMs >= appliedTimeoutMs) return 'time-limit'
  if (idleTimeoutMs > 0 && idleTimeoutMs < appliedTimeoutMs && silentMs >= idleTimeoutMs) return 'silence'
  return undefined
}

async function executeCheck(command: VerificationCommand & { cwd: string }, scratchRoot: string, log: (text: string) => void, signal?: AbortSignal, deadline?: number, evidenceId = digest(randomUUID()), idleTimeoutOverrideMs?: number, clock?: LivenessClock): Promise<CommandReceipt> {
  const started = Date.now()
  const overrides = normalizeVerificationEnvironment(command.env ?? {}) as Record<string, string>
  const overrideKeys = Object.keys(overrides).sort()
  const keys = verificationEnvironmentKeys(process.env, overrideKeys)
  const hash = environmentHash(keys)
  const overridesHash = digest(canonical(overrides))
  // One empty home per execution: concurrent checks of a wave cannot see each
  // other's files, and nothing a check leaves there reaches the next one.
  const scratchHome = path.join(scratchRoot, evidenceId.slice(0, 16))
  const env = activateProjectVirtualEnv(verificationEnvironment(headlessEnvironment(projectCommandEnvironment(process.env)), overrides, process.platform, scratchHome), command.cwd)
  const configuredTimeoutMs = command.timeoutMs ?? DEFAULT_VERIFICATION_TIMEOUT_MS
  const appliedTimeoutMs = Math.max(0, Math.min(configuredTimeoutMs, deadline === undefined ? Infinity : deadline - Date.now()))
  // A test that never returns (a `while` that cannot exit) keeps a runner at
  // 100 % CPU and silent until the time limit; the silence is the
  // signal. Bounded per command, never longer than the total timeout.
  // 0 (a project that switched the `verify-idle-timeout` guardrail off) disables the silence bound; the wall-clock timeout still applies.
  const idleTimeoutMs = idleTimeoutOverrideMs === 0 ? 0 : Math.min(idleTimeoutOverrideMs ?? verificationIdleTimeoutMs(), appliedTimeoutMs)
  let lastOutputLine = ''
  let limit: VerificationLimitStop | undefined
  let suspendedMs = 0
  let outcome: CommandReceipt['outcome']
  let terminationReason: string | undefined
  let output = ''
  const streams = { stdout: '', stderr: '' }
  let outputTruncated = false
  const redact = (text: string) => redactRuntimeText(text, { ...process.env, ...overrides })
  let exitCode = -1
  // The reason is the one fact a reader needs from a command that ended abnormally,
  // so it goes to the live log and the receipt, not only to the evidence tail.
  const terminate = (reason: string): void => {
    terminationReason = reason
    output = (output + '\n' + reason).slice(-32_000)
    try { log(redact(reason) + '\n') } catch { /* observer */ }
  }
  await new Promise<void>((resolve) => {
    let child: ReturnType<typeof spawn>
    let limits: AwakeWatch | undefined
    let done = false
    let stopping = false
    let termination: ReturnType<typeof setTimeout> | undefined
    const finish = (code: number): void => { if (done) return; done = true; exitCode = stopping ? -1 : code; outcome ??= code === 0 ? 'passed' : 'failed'; if (termination) clearTimeout(termination); if (limits) { suspendedMs = Math.round(limits.snapshot().suspendedMs); limits.stop() } signal?.removeEventListener('abort', abort); resolve() }
    const stop = (reason: string): void => {
      if (done || stopping) return
      stopping = true
      terminate(reason)
      if (child?.pid) {
        if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 })
        else { try { process.kill(-child.pid, 'SIGKILL') } catch { /* already exited */ } }
      }
      // Never publish a receipt while a normally terminating child is alive.
      if (!child?.pid) finish(-1)
      else termination = setTimeout(() => { outcome = 'interrupted'; child.stdout?.destroy(); child.stderr?.destroy(); child.unref(); finish(-1) }, 5000)
    }
    const abort = (): void => { outcome = 'cancelled'; stop('Verification command cancelled') }
    if (signal?.aborted) { abort(); return }
    if (appliedTimeoutMs <= 0) { outcome = 'timed-out'; limit = { reason: 'deadline_exhausted', limitMs: 0, awakeMs: 0, suspendedMs: 0, suspensions: 0 }; stop('Workflow verification deadline exhausted'); return }
    try {
      // Fail closed: without its scratch home a check would resolve the real one.
      mkdirSync(scratchHome, { recursive: true, mode: 0o700 })
      const simulator = process.platform === 'darwin' ? iosSimulatorDestinationFallback(command.command, command.args) : null
      if (simulator) { output += simulator.note + '\n'; try { log(simulator.note + '\n') } catch { /* observer */ } }
      const commandArgs = simulator?.args ?? command.args
      const once = runOnceArguments(command.command, commandArgs, command.cwd)
      if (once.length) { try { log(`[specrails] the test script starts a watcher; running it once with ${once.filter(arg => arg !== '--').join(' ')}\n`) } catch { /* observer */ } }
      const manager = packageManagerFallback(command.command, command.cwd, env)
      if (manager) { try { log(`[specrails] ${command.command} is not installed; running it through npx as ${manager.join(' ')}\n`) } catch { /* observer */ } }
      const invocation = manager
        ? verificationInvocation('npx', [...manager, ...commandArgs, ...once], command.cwd, process.platform, env)
        : verificationInvocation(command.command, [...commandArgs, ...once], command.cwd, process.platform, env)
      child = spawn(invocation.command, invocation.args, { windowsVerbatimArguments: invocation.windowsVerbatimArguments, cwd: command.cwd, env, shell: false, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
      // Both bounds count from the spawn, not from environment preparation before it, and both
      // count awake time: a machine that slept through a suite did not let it run for that long.
      // A silence bound that is not shorter than the time limit can never be the one that stops
      // the command (silence cannot outlast the run), so it is not watched at all.
      const silenceLimitMs = idleTimeoutMs > 0 && idleTimeoutMs < appliedTimeoutMs ? idleTimeoutMs : 0
      limits = new AwakeWatch({
        clock, totalLimitMs: appliedTimeoutMs, idleLimitMs: silenceLimitMs,
        tickMs: silenceLimitMs ? Math.max(50, Math.min(5_000, Math.floor(silenceLimitMs / 4))) : 5_000,
        decide: (awakeMs, silentMs) => { const reached = verificationLimitReached(awakeMs, silentMs, appliedTimeoutMs, silenceLimitMs); return reached === 'time-limit' ? 'total' : reached === 'silence' ? 'idle' : undefined },
        onResume: resume => { try { log(`[specrails] the machine was suspended for about ${minutes(resume.gapMs)}; that time is not counted against this check's limits\n`) } catch { /* observer */ } },
        onLimit: reached => {
          // A command already being stopped (cancelled, a watcher) keeps its own outcome.
          if (done || stopping) return
          outcome = 'timed-out'
          const facts = { awakeMs: Math.round(reached.awakeMs), suspendedMs: Math.round(reached.suspendedMs), suspensions: reached.suspensions }
          if (reached.kind === 'total') {
            limit = { reason: appliedTimeoutMs < configuredTimeoutMs ? 'deadline_exhausted' : 'total_timeout', limitMs: appliedTimeoutMs, ...facts }
            stop(timeLimitReason(command, appliedTimeoutMs, configuredTimeoutMs, lastOutputLine, { suspendedMs: reached.suspendedMs, suspensions: reached.suspensions }))
            return
          }
          limit = { reason: 'idle_timeout', limitMs: silenceLimitMs, ...facts, afterResume: reached.afterResume }
          const silence = minutes(silenceLimitMs)
          // Only a package manager's script banner ("> name", "> playwright test") means the tool
          // itself never started working: that is a stuck tool or runtime, not a hanging test.
          stop((producedOwnOutput(output)
            ? `Verification command produced no output for ${silence} and was stopped: a test is probably hanging (infinite loop or an open handle).`
            : `Verification command \`${[command.command, ...command.args].join(' ')}\` printed nothing of its own for ${silence} and was stopped: the tool hung before running any test (for example a test runner version incompatible with Node ${process.versions.node}, or a prompt waiting for input).`)
            + suspendNote(reached) + (lastOutputLine ? ` Last output: ${lastOutputLine}` : ''))
        },
      }).start()
    } catch (error) { terminate(`Verification command could not start: ${String(error)}`); finish(-1); return }
    for (const stream of ['stdout', 'stderr'] as const) {
      const decoder = new StringDecoder('utf8')
      let liveLine = '', droppingLine = false
      const receive = (text: string): void => {
        const remaining = 1024 * 1024 - Buffer.byteLength(streams[stream])
        if (Buffer.byteLength(text) > remaining) outputTruncated = true
        if (remaining > 0) {
          let kept = text.slice(0, remaining)
          while (Buffer.byteLength(kept) > remaining || /[\uD800-\uDBFF]$/.test(kept)) kept = kept.slice(0, -1)
          streams[stream] += kept
        }
        output = (output + text).slice(-32_000)
        if (text) limits?.activity()
        const plain = stripVTControlCharacters(text)
        const lastLine = plain.trim().split('\n').pop()?.trim()
        if (lastLine) lastOutputLine = lastLine.slice(0, 200)
        // A watcher never exits: stop it at its prompt instead of holding the machine-wide
        // verification slot until the silence bound, and say how to run the check once.
        const watch = WATCH_PROMPT.exec(plain)
        if (watch && !stopping && !done) { outcome = 'failed'; stop(watchModeReason(command, watch[0])) }
        // Redact whole bounded lines, so chunk boundaries cannot split credentials.
        for (const part of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
          if (!droppingLine) liveLine += part
          if (liveLine.length > 16384) { liveLine = ''; droppingLine = true }
          if (part.endsWith('\n')) {
            try { log(droppingLine ? '[Long output line omitted; inspect bounded evidence]\n' : redact(liveLine)) } catch { /* observer */ }
            liveLine = ''; droppingLine = false
          }
        }
      }
      child[stream]?.on('data', (chunk: Buffer) => receive(decoder.write(chunk)))
      child[stream]?.on('end', () => { receive(decoder.end()); if (liveLine) { try { log(redact(liveLine)) } catch { /* observer */ } } })
    }
    child.on('error', (error) => { if (child.pid) output = (output + error.message).slice(-32_000); else { terminate(describeStartFailure(command.command, error)); finish(-1) } })
    child.on('close', (code, killedBy) => {
      if (code === null && killedBy && !stopping && !done) terminate(`Verification command was killed by ${killedBy} from outside the runner (for example out of memory).`)
      finish(code ?? -1)
    })
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
  })
  // The scratch home is disposable; a leftover (a file still held open on Windows) is harmless.
  try { rmSync(scratchHome, { recursive: true, force: true, maxRetries: 2 }) } catch { /* best effort */ }
  const persisted = (text: string): string => {
    const bytes = Buffer.from(redact(text))
    if (bytes.length > 1024 * 1024) outputTruncated = true
    return new StringDecoder('utf8').write(bytes.subarray(0, 1024 * 1024))
  }
  return { evidenceId, stdout: persisted(streams.stdout), stderr: persisted(streams.stderr), outputTruncated, ...(command.key ? { key: command.key } : {}), ...(command.label ? { label: command.label } : {}), configuredTimeoutMs, appliedTimeoutMs, ...(deadline === undefined ? {} : { deadline }), outcome, ...(terminationReason ? { terminationReason: redact(terminationReason) } : {}), ...(limit ? { limit: { ...limit, suspendedMs: Math.max(limit.suspendedMs, suspendedMs) } } : {}), ...(suspendedMs > 0 ? { suspendedMs } : {}), repositoryId: command.repositoryId, command: command.command, args: command.args, cwd: command.cwd, environmentPolicy: VERIFICATION_ENVIRONMENT_POLICY, environmentHash: hash, environmentKeys: keys, environmentOverrideKeys: overrideKeys, environmentOverridesHash: overridesHash, exitCode, durationMs: Date.now() - started, output: redact(output) }
}
export interface VerificationSnapshot { eligible: boolean; reason: string; inputHash?: string; toolchainHash?: string }
/** Host opt-in is a declaration of determinism, not inferred hermeticity. */
export function verificationSnapshot(context: PipelineContext, command: VerificationCommand): VerificationSnapshot {
  const policy = command.policy
  if (policy?.reuse !== 'snapshot-local') return { eligible: false, reason: 'reuse-never' }
  if (policy.resources?.length) return { eligible: false, reason: 'reuse-ineligible-external-resources' }
  if (!policy.deterministic || !policy.readOnly || !policy.inputs?.length || !policy.toolchainInputs?.length) return { eligible: false, reason: 'reuse-ineligible-incomplete-declaration' }
  const repository = context.repositories.find(repo => repo.id === command.repositoryId)
  if (!repository || !path.isAbsolute(command.command)) return { eligible: false, reason: 'reuse-ineligible-executable-identity' }
  try {
    let count = 0, total = 0
    const inventory = (inputs: string[], tools: boolean): Array<[string, string]> => {
      const entries: Array<[string, string]> = []
      const seen = new Set<string>()
      const visit = (file: string): void => {
        if (seen.has(file)) return
        seen.add(file)
        if (++count > 10000) fail('reuse-ineligible-inventory-limit')
        const stat = lstatSync(file)
        if (stat.isSymbolicLink() || realpathSync(file) !== path.resolve(file)) fail('reuse-ineligible-symlink')
        if (stat.isDirectory()) {
          entries.push([file, 'directory'])
          for (const name of readdirSync(file).sort()) visit(path.join(file, name))
        } else if (stat.isFile()) {
          total += stat.size
          if (total > 256 * 1024 * 1024 || stat.size > 128 * 1024 * 1024) fail('reuse-ineligible-inventory-limit')
          entries.push([file, digest(readFileSync(file)) + ':' + stat.mode])
        } else fail('reuse-ineligible-nonfile-input')
      }
      for (const input of inputs) {
        const file = path.resolve(repository.path, input)
        if (!tools && !within(repository.path, file)) fail('reuse-ineligible-input-scope')
        visit(file)
      }
      return entries.sort(([left], [right]) => left.localeCompare(right))
    }
    const inputs = inventory(policy.inputs, false)
    const tools = inventory(policy.toolchainInputs, true)
    if (!tools.some(([file]) => file === path.resolve(command.command))) return { eligible: false, reason: 'reuse-ineligible-executable-not-declared' }
    // A lockfile alone cannot certify ignored dependency contents. Host manifests
    // must include each installed dependency directory this convention exposes.
    for (const directory of ['node_modules', '.venv', 'venv', 'vendor']) {
      const file = path.join(repository.path, directory)
      if (existsSync(file) && ![...inputs, ...tools].some(([item]) => item === file)) return { eligible: false, reason: 'reuse-ineligible-dependencies-not-declared' }
    }
    return { eligible: true, reason: 'snapshot-local-host-declaration', inputHash: digest(canonical(inputs)), toolchainHash: digest(canonical(tools)) }
  } catch (error) { return { eligible: false, reason: error instanceof Error && error.message.startsWith('reuse-ineligible-') ? error.message : 'reuse-ineligible-input-unavailable' } }
}

/** Contiguous waves preserve baseline order; an uncertain check is a barrier. */
export function verificationWaves<T extends VerificationCommand>(commands: T[], maxConcurrency = 1): T[][] {
  if (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > 4) fail('Verification concurrency must be 1–4')
  const waves: T[][] = []
  let current: T[] = []
  for (const command of commands) {
    const policy = command.policy
    const independent = Boolean(policy?.independentGroup && policy.resources !== undefined)
    const fits = independent && current.length < maxConcurrency && current.every(previous => previous.repositoryId !== command.repositoryId && previous.policy?.independentGroup === policy!.independentGroup && previous.policy?.resources !== undefined && !previous.policy.resources.some(resource => policy!.resources!.includes(resource)))
    if (!fits && current.length) { waves.push(current); current = [] }
    current.push(command)
    if (!independent || current.length === maxConcurrency) { waves.push(current); current = [] }
  }
  if (current.length) waves.push(current)
  return waves
}
export interface VerificationRunOptions {
  deadline?: number
  maxConcurrency?: number
  idleTimeoutMs?: number
  onEvidence?: (kind: 'check-started' | 'check-finished' | 'check-reused' | 'check-invalidated', payload: Record<string, string | number | null>) => Promise<void>
}
/** Persistence and candidate ownership are bound by the host, never inferred from a journal path. */
export interface VerificationEvidencePort {
  candidateHash: string
  /** The manifest `candidateHash` was computed from; with `currentManifest`, an invalidated receipt names the files verification modified. */
  candidateManifest?: CandidateManifest
  currentManifest?(): CandidateManifest
  scopeHash: string
  planHash?: string
  previous?: VerificationReceipt
  isCurrent(): boolean
  persistCheck(result: CommandReceipt, planHash: string, candidateHash: string): void | Promise<void>
  commitReceipt(receipt: VerificationReceipt): VerificationReceipt | Promise<VerificationReceipt>
}

/** Same deterministic command/evidence runner for legacy journals and ledger-only engine runs. */
export async function executeVerification(contextInput: unknown, raw: unknown, evidence: VerificationEvidencePort, log: (text: string) => void = () => {}, signal?: AbortSignal, options: VerificationRunOptions = {}): Promise<VerificationReceipt> {
  const context = validatePipelineContext(contextInput)
  const { request, commands, unverifiedRepositories } = verificationPlan(context, raw)
  const { candidateHash, previous } = evidence
  const results: CommandReceipt[] = []
  const controller = new AbortController()
  const abort = () => controller.abort()
  signal?.addEventListener('abort', abort, { once: true })
  if (signal?.aborted) abort()
  try {
    for (const wave of verificationWaves(commands, options.maxConcurrency)) {
      if (controller.signal.aborted) break
      const settled = await Promise.allSettled(wave.map(async command => {
        try {
        const prefix = `[verification ${command.repositoryId}/${command.label ?? command.key ?? command.command}] `
        const snapshot = verificationSnapshot(context, command)
        const old = previous?.valid && previous.kind === 'full' && previous.planHash === request.planHash && previous.candidateHash === candidateHash ? previous.commands.find(item => item.key === command.key && command.key !== undefined) : undefined
        const reuse = snapshot.eligible && old?.snapshot?.eligible && old.exitCode === 0 && old.environmentPolicy === VERIFICATION_ENVIRONMENT_POLICY && old.checkDefinitionHash === digest(canonical(command)) && old.snapshot.inputHash === snapshot.inputHash && old.snapshot.toolchainHash === snapshot.toolchainHash && old.environmentHash === environmentHash(verificationEnvironmentKeys(process.env, old.environmentOverrideKeys)) && old.environmentOverridesHash === digest(canonical(normalizeVerificationEnvironment(command.env ?? {})))
        const evidenceId = digest(randomUUID())
        if (!reuse) {
          const pending: CommandReceipt = { repositoryId: command.repositoryId, key: command.key, label: command.label, command: command.command, args: command.args, cwd: command.cwd, environmentHash: '', environmentKeys: [], environmentOverrideKeys: [], environmentOverridesHash: '', evidenceId, pending: true, disposition: 'executed', outcome: 'interrupted', exitCode: -1, durationMs: 0, output: '' }
          await evidence.persistCheck(pending, (request.planHash as string | undefined) ?? digest(canonical(commands)), candidateHash)
          await options.onEvidence?.('check-started', { executionId: evidenceId, repositoryId: command.repositoryId, checkId: command.key ?? '', label: command.label ?? command.command })
        }
        const result: CommandReceipt = reuse ? { ...old, evidenceId, disposition: 'reused', reusedFrom: old.evidenceId, durationMs: 0, snapshot, reuseReason: 'snapshot-local-identities-match' } : { ...await executeCheck(command, verificationScratchRoot(context), text => log(prefix + text), controller.signal, options.deadline, evidenceId, options.idleTimeoutMs), disposition: 'executed', snapshot, reuseReason: snapshot.eligible ? 'snapshot-local-no-current-match' : snapshot.reason }
        const { env: _env, ...definition } = command
        result.checkDefinition = definition
        result.checkDefinitionHash = digest(canonical(command))
        const after = verificationSnapshot(context, command)
        if (snapshot.eligible && (!after.eligible || after.inputHash !== snapshot.inputHash || after.toolchainHash !== snapshot.toolchainHash)) { result.exitCode = -1; result.outcome = 'failed'; result.reuseReason = 'snapshot-inputs-changed-during-verification' }
        if (result.exitCode !== 0) controller.abort()
        await evidence.persistCheck(result, (request.planHash as string | undefined) ?? digest(canonical(commands)), candidateHash)
        await options.onEvidence?.(reuse ? 'check-reused' : 'check-finished', { executionId: evidenceId, repositoryId: command.repositoryId, checkId: command.key ?? '', label: command.label ?? command.command, exitCode: result.exitCode, durationMs: result.durationMs, reason: result.reuseReason ?? null })
        return result
        } catch (error) { controller.abort(); throw error }
      }))
      for (const result of settled) {
        if (result.status === 'fulfilled') results.push(result.value)
        else controller.abort()
      }
      const rejected = settled.find(result => result.status === 'rejected')
      if (rejected?.status === 'rejected') throw rejected.reason
      if (results.some(result => result.exitCode !== 0)) break
    }
  } finally { signal?.removeEventListener('abort', abort) }
  const notRunEvidenceIds: string[] = []
  for (const command of commands.slice(results.length)) {
    const id = digest(randomUUID())
    const skipped: CommandReceipt = { repositoryId: command.repositoryId, key: command.key, label: command.label, command: command.command, args: command.args, cwd: command.cwd, environmentHash: '', environmentKeys: [], environmentOverrideKeys: [], environmentOverridesHash: '', evidenceId: id, disposition: 'not-run', outcome: 'cancelled', exitCode: -1, durationMs: 0, output: 'Not run after cancellation or an earlier failed check' }
    await evidence.persistCheck(skipped, (request.planHash as string | undefined) ?? digest(canonical(commands)), candidateHash)
    notRunEvidenceIds.push(id)
  }
  const changed = !evidence.isCurrent()
  const draft: VerificationReceipt = {
    id: randomUUID(), ...(evidence.planHash ? { planHash: evidence.planHash } : {}), kind: request.kind as 'full' | 'scoped', scopeHash: evidence.scopeHash, candidateHash, commands: results, ...(notRunEvidenceIds.length ? { notRunEvidenceIds } : {}),
    completedAt: new Date().toISOString(), valid: !signal?.aborted && (options.deadline === undefined || Date.now() <= options.deadline) && results.length === commands.length && results.every((result) => result.exitCode === 0),
    ...(results.some((result) => result.exitCode !== 0) ? { reason: failedVerificationReason(results) } : {}),
    ...(unverifiedRepositories.length ? { unverifiedRepositories } : {}),
  }
  const receipt = await evidence.commitReceipt(changed ? candidateChangedReceipt(draft, evidence.candidateManifest, evidence.currentManifest && (() => evidence.currentManifest!())) : draft)
  if (!receipt.valid) for (const result of results) {
    await options.onEvidence?.('check-invalidated', { executionId: result.evidenceId ?? '', repositoryId: result.repositoryId, checkId: result.key ?? '', label: result.label ?? result.command, reason: receipt.reason ?? 'Verification did not complete successfully' })
  }
  return receipt
}
/** Names why a command was stopped when it was; a sibling cancelled by that failure is never the cause. */
function failedVerificationReason(results: CommandReceipt[]): string {
  const cause = results.find(result => result.exitCode !== 0 && result.outcome !== 'cancelled' && result.terminationReason)
  return cause ? `A verification command failed: ${cause.terminationReason}` : 'A verification command failed'
}
function verificationPlan(context: PipelineContext, raw: unknown) {
  const request = object(raw)
  if (request.planHash !== undefined && (typeof request.planHash !== 'string' || !/^[a-f0-9]{64}$/.test(request.planHash))) fail('Invalid verification plan hash')
  const unverified = request.unverified === true
  if (request.unverified !== undefined && typeof request.unverified !== 'boolean') fail('Verification unverified flag must be boolean')
  if (!['full', 'scoped'].includes(String(request.kind)) || !Array.isArray(request.commands) || (request.commands.length === 0 && !unverified) || request.commands.length > 100) fail('Verification requires bounded structured commands')
  const commands = request.commands.map((command) => validateCommand(context, command))
  const unverifiedRepositories = context.repositories.filter((repo) => !commands.some((command) => command.repositoryId === repo.id)).map((repo) => repo.id)
  if (request.kind === 'full' && !unverified && unverifiedRepositories.length) fail('Full verification must cover every selected repository')
  return { request, commands, unverifiedRepositories: request.kind === 'full' && unverified ? unverifiedRepositories : [] }
}
/** Validate a check plan without creating state or executing commands. */
export function validateVerificationRequest(contextInput: unknown, raw: unknown): void {
  verificationPlan(validatePipelineContext(contextInput), raw)
}
interface EvidenceSource { id: string; displayPath: string; byteCount: number; hash: string; text: string }
interface EvidenceDocument {
  schemaVersion: 1; runId: string; id: string; checkId: string; repositoryId: string; label: string
  origin: string[]; required: true; disposition: 'executed' | 'reused' | 'not-run'; reusedFrom?: string
  status: 'passed' | 'failed' | 'cancelled' | 'interrupted' | 'unavailable'
  reuseReason?: string; recordedAt: string; execution: { command: string; args: string[]; cwd: string; configuredTimeoutMs: number | null; appliedTimeoutMs: number | null; deadline: number | null; outcome: string | null }; planHash: string; candidateHash: string; executionId: string; exitCode: number | null; durationMs: number | null; outputTruncated: boolean
  stdout: string; stderr: string; stdoutBytes: number; stderrBytes: number
  stdoutHash: string; stderrHash: string; sources: EvidenceSource[]
}
function evidenceSummary(document: EvidenceDocument) {
  const { stdout: _out, stderr: _err, sources, ...summary } = document
  return { ...summary, sources: sources.map(({ text: _text, ...source }) => source) }
}
export function persistCheckEvidence(context: PipelineContext, result: CommandReceipt, planHash: string, candidateHash: string): void {
  const id = result.evidenceId!
  const planPath = safeChild(pipelineStateDirectory(context), 'verification/plan.json')
  const plan = existsSync(planPath) ? object(readJson(planPath)) : undefined
  const entries = Array.isArray(plan?.entries) ? plan.entries : []
  const item = entries.find(entry => object(entry).id === result.key) as { origins?: string[]; id: string; harness?: { hash: string; sources: Array<{ path: string; hash: string }> } } | undefined
  const sources: EvidenceSource[] = []
  for (const source of item?.harness?.sources ?? []) {
    if (sources.length >= 8) fail('Too many evidence sources')
    const file = safeChild(pipelineStateDirectory(context), `verification/harnesses/${item!.id}/${item!.harness!.hash}/${source.path}`)
    if (lstatSync(file).size > 65536) fail('Evidence source exceeds size limit')
    const bytes = readFileSync(file)
    if (digest(bytes) !== source.hash) fail('Verification source changed during execution')
    sources.push({ id: digest(id + '\0' + source.path), displayPath: source.path, hash: source.hash, byteCount: bytes.length, text: bytes.toString('utf8') })
  }
  const stdout = result.stdout ?? '', stderr = result.stderr ?? ''
  const document: EvidenceDocument = {
    schemaVersion: 1, runId: context.runId, id, executionId: id, checkId: result.key ?? digest(canonical([result.repositoryId, result.command, result.args])), repositoryId: result.repositoryId,
    label: result.label ?? result.command, origin: item?.origins ?? ['host'], required: true, disposition: result.disposition ?? 'executed', ...(result.reusedFrom ? { reusedFrom: result.reusedFrom } : {}),
    status: result.outcome === 'cancelled' ? 'cancelled' : result.outcome === 'interrupted' ? 'interrupted' : result.exitCode === 0 ? 'passed' : 'failed',
    ...(result.reuseReason === undefined ? {} : { reuseReason: result.reuseReason }), recordedAt: new Date().toISOString(),
    execution: { command: redactRuntimeText(result.command), args: result.args.map(arg => redactRuntimeText(arg)), cwd: result.cwd, configuredTimeoutMs: result.configuredTimeoutMs ?? null, appliedTimeoutMs: result.appliedTimeoutMs ?? null, deadline: result.deadline ?? null, outcome: result.outcome ?? null },
    planHash, candidateHash, exitCode: result.pending ? null : result.exitCode, durationMs: result.pending ? null : result.durationMs, outputTruncated: result.outputTruncated ?? false,
    stdout, stderr, stdoutBytes: Buffer.byteLength(stdout), stderrBytes: Buffer.byteLength(stderr), stdoutHash: digest(stdout), stderrHash: digest(stderr), sources,
  }
  atomicJson(safeChild(pipelineStateDirectory(context), 'verification/evidence/' + id + '.json'), { document, integrity: digest(canonical(document)) })
  const summary = evidenceSummary(document)
  atomicJson(safeChild(pipelineStateDirectory(context), 'verification/evidence-index/' + id + '.json'), { summary, integrity: digest(canonical(summary)) })
  // Receipt/status payloads carry references and short tails only.
  delete result.stdout; delete result.stderr
}
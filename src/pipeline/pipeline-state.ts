import { createHash, randomUUID } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { stripVTControlCharacters } from 'node:util'
import { fileURLToPath } from 'node:url'

/** Limit of one verification command without its own `timeoutMs` (tests, lint, type checks), in time the machine was awake. */
export const DEFAULT_VERIFICATION_TIMEOUT_MS = 15 * 60_000
/** Limit for an agent-proposed acceptance script (an uncached container build, migrations, a restart);
 * ordinary checks keep the default. A silent command is still stopped by the idle bound. */
export const ACCEPTANCE_SCRIPT_TIMEOUT_MS = 60 * 60_000

export type PipelinePhase = 'architect' | 'developer' | 'reviewer' | 'archive' | 'ship' | 'ci'
export type PhaseStatus = 'pending' | 'running' | 'done' | 'blocked' | 'failed' | 'skipped'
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
/** `unverified` admits a full request whose commands do not cover every repository
 *  (or cover none): the receipt then records which repositories ran no check. */
export interface VerificationRequest { kind: 'full' | 'scoped'; commands: VerificationCommand[]; unverified?: boolean; planHash?: string }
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
export interface AcceptanceCriterion {
  specId: string
  criterionIndex: number
  requirement: string
  status: 'met' | 'exception' | 'blocked' | 'pending'
  evidence: string[]
  exception?: { reason: string; impact: string; material: boolean; acceptedBy: 'reviewer' | 'user' | 'host'; approvalEvidence: string }
}
export interface AcceptanceCheck {
  name: string
  status: 'passed' | 'failed' | 'unavailable'
  required: boolean
  evidence: string[]
  /** What was measured and what remains outside the measurement. */
  scope: string
  limitations: string
}
/** Where in the change one finding applies (contract 5.9). `finding` indexes `findings`; `path` is repository-relative. */
export interface FindingLocation { finding: number; path: string; line?: number; endLine?: number }
export interface AcceptanceReport {
  criteria: AcceptanceCriterion[]
  checks: AcceptanceCheck[]
  findings: string[]
  /** Optional anchors for findings (contract 5.9); absent when the reviewer named none. */
  findingLocations?: FindingLocation[]
}
export interface AcceptanceReceipt extends AcceptanceReport {
  scopeHash: string; candidateHash: string; artifactHash: string; recordedAt: string; planHash?: string
}
export interface PipelineCompletion {
  implementation: 'complete' | 'incomplete'
  validation: 'verified' | 'with-exceptions' | 'pending' | 'blocked'
  archive: PhaseStatus
  delivery: 'pending-host' | 'complete' | 'pending'
  reasons: string[]
}
interface PhaseRecord { startedAt?: string; durationMs?: number; attempts?: number; status: PhaseStatus; reason?: string; candidateHash?: string; artifactHash?: string; completedAt?: string }
export interface PipelineState {
  schemaVersion: 1; runId: string; change: string; context: PipelineContext; scopeHash: string
  revision: number; createdAt: string; updatedAt: string
  phases: Record<PipelinePhase, PhaseRecord>
  verificationPlan?: { hash: string; files: Array<{ path: string; hash: string }> }
  verification?: VerificationReceipt
  acceptance?: AcceptanceReceipt
  archivePath?: string
  archiveApproval?: { candidateHash: string; artifactHash: string; confidenceHash: string; acceptanceHash: string }
  artifactExclusions: string[]
  /** Explicit engine-owned metadata; absent for all legacy journals. */
  runtimeExclusions?: readonly string[]
  repositoryExclusions?: Readonly<Record<string, readonly string[]>>
  preview?: { baseHash: string; files: PreviewFile[]; createdAt: string }
}
export interface PreviewFile { repositoryId: string; path: string; operation: 'write' | 'delete'; sourcePath?: string; contentHash?: string }
const PHASES: PipelinePhase[] = ['architect', 'developer', 'reviewer', 'archive', 'ship', 'ci']
// Session identity belongs to the agent transport, not the checked application.
// Remove these from check subprocesses too, so ignored identity cannot become
// an unrecorded test input. Explicit command.env inputs remain bound overrides.
// Keep provider configuration and application inputs in the evidence. The
// SPECRAILS_ namespace is the one prefix handled as a whole: see the host
// boundary below.
const TRANSPORT_ENV_KEYS = new Set([
  '_', 'PWD', 'OLDPWD', 'SHLVL',
  'AI_AGENT', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_EFFORT',
  'CLAUDE_PID', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_CHILD_SESSION',
])
/**
 * Host boundary of a checked program. The process that runs verification
 * carries the variables its host uses to operate the live installation: the
 * data home, control and MCP ports, capability tokens, the run's journal,
 * backlog and profile paths, bundled runtime paths and feature switches. A
 * project's test suite that inherits them can talk to, or write into, the
 * running installation instead of its own fixtures. A list of names to remove
 * goes stale whenever a host adds one, so the boundary fails closed: every
 * `SPECRAILS_*` variable is withheld except the ones named here, which a check
 * needs and which only describe the run's own sandbox.
 *
 * - `SPECRAILS_HEADLESS`: the headless contract (`headlessEnvironment`).
 * - `SPECRAILS_BROWSE`, `SPECRAILS_BROWSE_EVIDENCE`: the host browser tool and
 *   where it stores evidence for this run.
 * - `SPECRAILS_RUN_PORT*`: the port block leased to this run (`PORT` is not in
 *   the namespace and passes like any application input).
 * - `SPECRAILS_REPO_DIR`, `SPECRAILS_REPOSITORIES`: the run's own checkouts,
 *   which the browser tool reads to decide which `file://` roots are the run's.
 *
 * `SPECRAILS_REGISTRY_HOME` is never inherited: it is redirected to an empty
 * scratch directory under the run's pipeline directory, so a program that
 * resolves the Specrails home lands there and not in the real one (removing
 * the variable would send it to the user's home directory). An explicit
 * `command.env` entry is a bound, recorded input of the check definition and
 * still wins, for any name.
 */
export const VERIFICATION_ENVIRONMENT_POLICY = 'hermetic-host-v1'
export const VERIFICATION_HOME_ENV = 'SPECRAILS_REGISTRY_HOME'
export const VERIFICATION_HOST_PASSTHROUGH_ENV_KEYS: ReadonlySet<string> = new Set([
  'SPECRAILS_HEADLESS',
  'SPECRAILS_BROWSE', 'SPECRAILS_BROWSE_EVIDENCE',
  'SPECRAILS_RUN_PORT', 'SPECRAILS_RUN_PORT_RANGE_START', 'SPECRAILS_RUN_PORT_RANGE_END',
  'SPECRAILS_REPO_DIR', 'SPECRAILS_REPOSITORIES',
])
/** True for a variable of the host installation that a checked program must not inherit. Expects a normalized key. */
export function isHostOnlyVerificationKey(key: string): boolean {
  return key.startsWith('SPECRAILS_') && !VERIFICATION_HOST_PASSTHROUGH_ENV_KEYS.has(key)
}
const inheritedByChecks = (key: string): boolean => !TRANSPORT_ENV_KEYS.has(key) && !isHostOnlyVerificationKey(key)
// The receipt binds exactly the inherited inputs a check can observe: withheld
// host variables cannot change its result, and the scratch home is engine-owned
// and identified by the policy name, so its per-command path stays out of the key.
function verificationEnvironmentKeys(env: NodeJS.ProcessEnv, overrideKeys: string[] = []): string[] {
  return Object.keys(normalizeVerificationEnvironment(env)).filter((key) => inheritedByChecks(key) && !overrideKeys.includes(key)).sort()
}
function normalizeVerificationEnvironment(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = Object.create(null)
  for (const [raw, value] of Object.entries(env)) {
    if (value === undefined) continue
    const key = platform === 'win32' ? raw.toUpperCase() : raw
    if (Object.hasOwn(result, key) && result[key] !== value) fail('Ambiguous verification environment key: ' + key)
    result[key] = value
  }
  return result
}
/**
 * The environment of a checked program: the inherited one without agent
 * transport identity and without the host installation's variables, the
 * Specrails home redirected to `scratchHome`, then the explicit overrides.
 * Without `scratchHome` the home variable is only withheld; every command Core
 * runs passes one.
 */
export function verificationEnvironment(env: NodeJS.ProcessEnv, overrides: Record<string, string> = {}, platform: NodeJS.Platform = process.platform, scratchHome?: string): NodeJS.ProcessEnv {
  const normalized = normalizeVerificationEnvironment(env, platform)
  return { ...Object.fromEntries(Object.entries(normalized).filter(([key]) => inheritedByChecks(key))), ...(scratchHome ? { [VERIFICATION_HOME_ENV]: scratchHome } : {}), ...normalizeVerificationEnvironment(overrides, platform) }
}
/** Parent of the per-command scratch homes of a run. Inside the pipeline directory, so never part of a candidate. */
export function verificationScratchRoot(context: PipelineContext): string {
  return safeChild(pipelineStateDirectory(context), 'verification-home')
}
const LOGIN_PATH_BEGIN = '__SPECRAILS_LOGIN_PATH_BEGIN__'
const LOGIN_PATH_END = '__SPECRAILS_LOGIN_PATH_END__'
const loginPathCache = new Map<string, string | null>()
/** Returns the PATH a login shell builds from `env`, or null when it cannot tell. */
export type LoginShellPathProbe = (shell: string, env: NodeJS.ProcessEnv) => string | null
function probeLoginShellPath(shell: string, env: NodeJS.ProcessEnv): string | null {
  const result = spawnSync(shell, ['-l', '-c', `printf '${LOGIN_PATH_BEGIN}%s${LOGIN_PATH_END}' "$PATH"`], { env, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
  if (result.status !== 0 || typeof result.stdout !== 'string') return null
  const begin = result.stdout.indexOf(LOGIN_PATH_BEGIN)
  const end = begin < 0 ? -1 : result.stdout.indexOf(LOGIN_PATH_END, begin)
  return end < 0 ? null : result.stdout.slice(begin + LOGIN_PATH_BEGIN.length, end) || null
}
/** The Electron guard Core ships next to this module (absent in a project's copy of this file). */
export const ELECTRON_HEADLESS_GUARD = fileURLToPath(new URL('./electron-headless-guard.cjs', import.meta.url))
/**
 * The headless contract for every agent and project command Core starts: the
 * person keeps using this machine, so nothing a run starts may open a window
 * over theirs or take focus. `SPECRAILS_HEADLESS=1` tells a project's launcher
 * and tests to keep windows hidden; `BROWSER=none` stops dev servers (Vite,
 * Create React App, webbrowser) from opening a browser tab; the guard on
 * `NODE_OPTIONS` keeps any Electron window transparent, click-through and
 * unfocused even when the project does not honour the variable. An explicit
 * `SPECRAILS_HEADLESS=0` in the host environment opts out.
 */
export function headlessEnvironment(env: NodeJS.ProcessEnv, guard: string = ELECTRON_HEADLESS_GUARD, exists: (file: string) => boolean = existsSync): NodeJS.ProcessEnv {
  if (env.SPECRAILS_HEADLESS === '0') return env
  const result: NodeJS.ProcessEnv = { ...env, SPECRAILS_HEADLESS: '1', BROWSER: 'none' }
  const current = env.NODE_OPTIONS ?? ''
  // The option quotes the path (JSON), which doubles Windows backslashes: match either spelling.
  const quoted = JSON.stringify(guard)
  if (!current.includes(quoted) && !current.includes(guard) && exists(guard)) result.NODE_OPTIONS = `${current} --require ${quoted}`.trim()
  return result
}
/**
 * The environment for the project's own commands (dependency installs and
 * verification) and for the agents Core starts (`agentProcessEnvironment`).
 * The login shell re-reads the user's profile and usually puts the user's own
 * Node first; a host such as Desktop starts this process with its private
 * runtime first instead. Agent shells do not reliably re-read the login
 * profile (an interactive snapshot keeps the inherited PATH), so both sides
 * take the login-shell PATH from here: running installs and checks with a
 * different Node than the agents breaks native addons on one side
 * (NODE_MODULE_VERSION mismatch). The inherited entries stay after it, so a
 * machine without its own Node still finds the host's.
 */
export function projectCommandEnvironment(env: NodeJS.ProcessEnv, options: { platform?: NodeJS.Platform; shell?: string; probe?: LoginShellPathProbe } = {}): NodeJS.ProcessEnv {
  const platform = options.platform ?? process.platform
  if (platform === 'win32' || env.SPECRAILS_PROJECT_LOGIN_PATH === '0') return env
  if (!options.probe && env.VITEST) return env
  const shell = options.shell ?? (env.SHELL || '/bin/sh')
  const inherited = env.PATH ?? ''
  let login: string | null | undefined
  if (options.probe) login = options.probe(shell, env)
  else {
    const key = shell + '\0' + inherited
    login = loginPathCache.get(key)
    if (login === undefined) { login = probeLoginShellPath(shell, env); loginPathCache.set(key, login) }
  }
  if (!login) return env
  const seen = new Set<string>()
  const merged = [...login.split(':'), ...inherited.split(':')].filter((dir) => dir && !seen.has(dir) && Boolean(seen.add(dir)))
  return { ...env, PATH: merged.join(':') }
}
const ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/
const slug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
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
function locked<T>(context: PipelineContext, operation: () => T): T {
  const dir = pipelineStateDirectory(context)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = safeChild(dir, 'journal.lock')
  const owner = { pid: process.pid, token: randomUUID() }
  const release = (target: string, token: string): void => {
    try { if (object(readJson(target)).token === token) rmSync(target) } catch { /* never remove a replacement or uncertain lease */ }
  }
  let fd: number
  try { fd = openSync(file, 'wx', 0o600) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    // A stable exclusive guard serializes stale-owner recovery. Without it,
    // two readers of a dead PID could unlink the new winner's live lease.
    const guard = safeChild(dir, 'journal-reclaim.lock')
    const recovery = { pid: process.pid, token: randomUUID() }
    let guardFd: number
    try { guardFd = openSync(guard, 'wx', 0o600) } catch { fail('Pipeline journal recovery is locked; inspect a stale recovery guard before retrying') }
    try {
      writeFileSync(guardFd, JSON.stringify(recovery))
      if (existsSync(file)) {
        const previousText = readFileSync(file, 'utf8')
        const previous = object(JSON.parse(previousText))
        let stale = false
        if (typeof previous.pid === 'number' && previous.pid > 0) {
          try { process.kill(previous.pid, 0) } catch (error) { stale = (error as NodeJS.ErrnoException).code === 'ESRCH' }
        }
        if (!stale || readFileSync(file, 'utf8') !== previousText) fail('Pipeline journal is locked by another operation')
        rmSync(file)
      }
      // A fast-path contender can win after unlink; exclusive create then
      // fails instead of deleting that contender's lease or running unlocked.
      fd = openSync(file, 'wx', 0o600)
    } finally { closeSync(guardFd); release(guard, recovery.token) }
  }
  try {
    writeFileSync(fd, JSON.stringify(owner))
    return operation()
  } finally { closeSync(fd); release(file, owner.token) }
}
function stateFile(context: PipelineContext): string { return path.join(pipelineStateDirectory(context), 'state.json') }
function readState(context: PipelineContext): PipelineState {
  const state = object(readJson(stateFile(context))) as unknown as PipelineState
  if (state.schemaVersion !== 1 || state.runId !== context.runId || state.scopeHash !== digest(canonical(context))) fail('Execution context differs from the frozen journal scope')
  return state
}
function saveState(state: PipelineState): void {
  state.revision += 1
  state.updatedAt = new Date().toISOString()
  atomicJson(stateFile(state.context), state)
}
function relativeUnix(value: string): string { return value.split(path.sep).join('/') }
export type CandidateScope = Pick<PipelineState, 'context' | 'scopeHash' | 'artifactExclusions'> & {
  /** Engine-owned child journals and artifact paths, never user-defined exclusion patterns. */
  runtimeExclusions?: readonly string[]
  repositoryExclusions?: Readonly<Record<string, readonly string[]>>
}
/** Bind only engine-owned metadata paths; callers supply declared run/branch ownership. */
export function bindImplementationExclusions(contextInput: PipelineContext, exclusions: { runtimeExclusions: readonly string[]; repositoryExclusions: Readonly<Record<string, readonly string[]>> }): void {
  const context = validatePipelineContext(contextInput)
  const root = path.join(context.backlogRoot, '.specrails/pipeline')
  const runtimeExclusions = [...new Set(exclusions.runtimeExclusions)].sort()
  for (const item of runtimeExclusions) {
    const relative = path.relative(root, item)
    const memory = ['', '-wal', '-shm'].some(suffix => item === path.join(context.backlogRoot, '.specrails/engine-store.sqlite' + suffix))
    if (memory) { safeChild(context.backlogRoot, path.relative(context.backlogRoot, item)); continue }
    if (!path.isAbsolute(item) || path.resolve(item) !== item || !ID.test(relative) || relative.includes(path.sep)) fail('Implementation runtime exclusion is not an admitted pipeline journal')
    safeChild(root, relative)
  }
  const repositoryExclusions: Record<string, string[]> = {}
  for (const [id, paths] of Object.entries(exclusions.repositoryExclusions)) {
    const repository = context.repositories.find(repository => repository.id === id)
    if (!repository) continue // A scoped child receives the parent union, filtered to its frozen repositories.
    repositoryExclusions[id] = [...new Set(paths)].sort()
    for (const item of repositoryExclusions[id]!) {
      if (!/^(?:[a-zA-Z0-9][a-zA-Z0-9._-]*\/)*openspec\/(?:(?:changes|specs)\/[a-z0-9][a-z0-9./-]*|capability-map\.json)$/.test(item)) fail('Implementation artifact exclusion is outside declared OpenSpec artifacts')
      safeChild(repository.path, item)
    }
  }
  locked(context, () => {
    const state = readState(context)
    if (canonical(state.runtimeExclusions ?? []) === canonical(runtimeExclusions) && canonical(state.repositoryExclusions ?? {}) === canonical(repositoryExclusions)) return
    state.runtimeExclusions = runtimeExclusions
    state.repositoryExclusions = repositoryExclusions
    saveState(state)
  })
}
/** Read the validated implementation journal's dynamic candidate exclusions. */
export function readCandidateScope(contextInput: unknown): CandidateScope {
  const state = readState(validatePipelineContext(contextInput))
  return { context: state.context, scopeHash: state.scopeHash, artifactExclusions: [...state.artifactExclusions], ...(state.runtimeExclusions ? { runtimeExclusions: [...state.runtimeExclusions] } : {}), ...(state.repositoryExclusions ? { repositoryExclusions: structuredClone(state.repositoryExclusions) } : {}) }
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
export function fingerprintCandidate(state: CandidateScope): string { return candidateManifestHash(candidateManifest(state)) }
/** The commit a checkout is on; `unborn` for a repository without a commit yet; null when git cannot say. */
function checkoutCommit(repo: PipelineRepository): string | null {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null'
  const git = (args: string[]) => spawnSync('git', ['-C', repo.path, ...args], { env, encoding: 'utf8', windowsHide: true })
  const head = git(['rev-parse', '--verify', '-q', 'HEAD^{commit}'])
  if (!head.error && head.status === 0 && /^[0-9a-f]{40,64}$/.test(head.stdout.trim())) return head.stdout.trim()
  // No commit at all is a fact of its own (a new repository); anything else git cannot resolve is not an identity.
  const branch = git(['symbolic-ref', '-q', 'HEAD'])
  const any = git(['rev-list', '-n', '1', '--all'])
  return !head.error && head.status === 1 && !branch.error && branch.status === 0 && !any.error && any.status === 0 && any.stdout.trim() === '' ? 'unborn' : null
}
/**
 * A checkout-independent identity of the candidate content: per repository, its id, the commit
 * the checkout is on and every candidate file with its fingerprint (tracked and untracked, the
 * manifest's own file list), without the checkout path. Two worktrees of one commit with the
 * same files share it; any file that differs, is added or is removed, and any other commit,
 * gives another one. It never replaces the candidate hash: receipts and certification stay bound
 * to the checkout. Null when a repository's commit cannot be read, so a caller keys nothing on it.
 */
export function candidateContentIdentity(state: CandidateScope, manifest: CandidateManifest = candidateManifest(state)): string | null {
  const repositories: Array<{ id: string; commit: string; files: Array<[string, string]> }> = []
  for (const repo of state.context.repositories) {
    const entry = manifest.repositories.filter(item => item.id === repo.id)
    if (entry.length !== 1 || entry[0]!.path !== repo.path) return null
    const commit = checkoutCommit(repo)
    if (!commit) return null
    // The candidate hash names a submodule by its commit alone. Across checkouts that is not enough:
    // a checkout that never populated the submodule has none of its files.
    const files = entry[0]!.files.map(([file, fingerprint]): [string, string] => isGitlink(fingerprint) && !submoduleInitialized(repo, file) ? [file, 'gitlink-uninitialized:' + fingerprint.slice(GITLINK.length)] : [file, fingerprint])
    repositories.push({ id: repo.id, commit, files })
  }
  if (repositories.length !== manifest.repositories.length) return null
  return digest(canonical({ schemaVersion: 1, kind: 'candidate-content', repositories }))
}
const GITLINK = 'gitlink:'
function isGitlink(fingerprint: string): boolean { return fingerprint.startsWith(GITLINK) }
function submoduleInitialized(repo: PipelineRepository, file: string): boolean { return existsSync(path.join(repo.path, file, '.git')) }
/** Bounds of the local inputs one repository may contribute to a baseline's identity; beyond them there is no identity. */
export const LOCAL_INPUT_LIMITS = { entries: 5_000, bytes: 64 * 1024 * 1024 } as const
/** The engine's own state in a checkout (every run's journal, the project store): it says nothing about the code. */
function engineOwnedState(relative: string): boolean {
  return relative === '.specrails/pipeline' || relative.startsWith('.specrails/pipeline/') || /^\.specrails\/engine-store\.sqlite(?:-wal|-shm)?$/.test(relative)
}
/**
 * The files of one repository that git ignores and a check can still read (`.env`, local
 * configuration, a build output), each with its fingerprint, sorted by path. Dependency trees and
 * tool caches (the generated-output roots), agent memory and the engine's own state are left out,
 * exactly as the candidate leaves them out. A link is named by its text and what it resolves to; a
 * linked directory (a host's shared framework files) by its whole tree, as the candidate names one.
 * Null when they cannot be listed, hold anything that is neither a regular file nor a link to a file
 * or directory, hold a cyclic link, or exceed `LOCAL_INPUT_LIMITS`.
 */
function ignoredLocalInputs(state: CandidateScope, repo: PipelineRepository, limits: { entries: number; bytes: number }): Array<[string, string]> | null {
  const skipped = (relative: string): boolean => excluded(state, repo, relative) || untrackedAgentMemory(relative) || untrackedGeneratedOutput(relative) || engineOwnedState(relative)
  const files: Array<[string, string]> = []
  let entries = 0, bytes = 0
  const charge = (relative: string, count: number, size: number): void => {
    if ((entries += count) > limits.entries || (bytes += size) > limits.bytes) fail('Ignored local inputs exceed the identity limits: ' + relative)
  }
  const read = (absolute: string, relative: string, size: number, executable: boolean): void => {
    charge(relative, 1, size)
    files.push([relative, (executable ? 'executable:' : 'file:') + digest(readFileSync(absolute))])
  }
  const walk = (absolute: string, relative: string): void => {
    if (skipped(relative)) return
    const stat = lstatSync(absolute, { throwIfNoEntry: false })
    if (!stat) return
    if (stat.isSymbolicLink()) {
      const target = statSync(absolute, { throwIfNoEntry: false })
      if (!target) { charge(relative, 1, 0); files.push([relative, 'link:' + readlinkSync(absolute) + ':dangling']); return }
      // The candidate's own fingerprint of a link: its text and the file or tree behind it (cycles and unsupported entries throw).
      const budget = { entries: 0, bytes: 0 }
      const fingerprint = fileFingerprint(absolute, new Set<string>(), budget)
      charge(relative, budget.entries, budget.bytes)
      files.push([relative, fingerprint])
    } else if (stat.isDirectory()) {
      // A repository nested under an ignored path keeps its own administration; that is not an input.
      for (const name of readdirSync(absolute).filter(item => item !== '.git').sort()) walk(path.join(absolute, name), relative + '/' + name)
    } else if (stat.isFile()) read(absolute, relative, stat.size, !!(stat.mode & 0o111))
    else fail('Ignored local input is not a regular file: ' + relative)
  }
  try {
    // `--directory` names a wholly ignored directory once, so a dependency tree is skipped without being listed.
    for (const entry of listRepositoryFiles(repo, ['--others', '--ignored', '--exclude-standard', '--directory', '--no-empty-directory'])) {
      const relative = relativeUnix(entry).replace(/\/+$/, '')
      if (relative) walk(path.join(repo.path, relative), relative)
    }
  } catch { return null }
  return files.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
}
/**
 * Whether a submodule's checkout holds exactly what its commit names: initialized, with no modified,
 * untracked or ignored file outside the generated-output roots, and no submodule of its own. An
 * uninitialized one qualifies only when its directory is empty. Anything else is content that neither
 * the commit nor the candidate describes, so it has no identity.
 */
function submoduleMatchesItsCommit(repo: PipelineRepository, file: string): boolean {
  const directory = path.join(repo.path, file)
  try {
    if (!submoduleInitialized(repo, file)) return !existsSync(directory) || (lstatSync(directory).isDirectory() && readdirSync(directory).length === 0)
    if (existsSync(path.join(directory, '.gitmodules'))) return false
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
    env.GIT_CONFIG_NOSYSTEM = '1'
    env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null'
    const status = spawnSync('git', ['-c', 'core.excludesFile=', '-C', directory, 'status', '--porcelain', '-z', '--ignored', '--untracked-files=all'], { env, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, windowsHide: true })
    if (status.error || status.status !== 0) return false
    return status.stdout.split('\0').filter(Boolean).every(line => (line.startsWith('?? ') || line.startsWith('!! ')) && (untrackedGeneratedOutput(line.slice(3).replace(/\/+$/, '')) || untrackedAgentMemory(line.slice(3).replace(/\/+$/, ''))))
  } catch { return false }
}
/**
 * The identity a baseline measured in one checkout may be found under from another: the candidate
 * content (`candidateContentIdentity`) together with what a check can read and the candidate does not
 * name, which the checkout path used to stand for: every repository's git-ignored local files
 * (`ignoredLocalInputs`) and the state of its submodules. Two fresh worktrees of one commit share it;
 * a checkout with another `.env`, another local build output or an unpopulated submodule does not.
 * Null when any part cannot be established within bounds, so a caller keys nothing on it. It is read
 * before the checks run: what they write afterwards is their result, not their input.
 */
export function baselineInputIdentity(state: CandidateScope, manifest: CandidateManifest = candidateManifest(state), limits: { entries: number; bytes: number } = LOCAL_INPUT_LIMITS): string | null {
  const content = candidateContentIdentity(state, manifest)
  if (!content) return null
  const repositories: Array<{ id: string; ignored: Array<[string, string]> }> = []
  for (const repo of state.context.repositories) {
    const files = manifest.repositories.find(item => item.id === repo.id)?.files ?? []
    if (!files.every(([file, fingerprint]) => !isGitlink(fingerprint) || submoduleMatchesItsCommit(repo, file))) return null
    const ignored = ignoredLocalInputs(state, repo, limits)
    if (!ignored) return null
    repositories.push({ id: repo.id, ignored })
  }
  return digest(canonical({ schemaVersion: 1, kind: 'baseline-inputs', content, repositories }))
}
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
function activeArtifactPath(state: PipelineState): string { return state.archivePath ?? path.join(state.context.artifactRoot, 'openspec', 'changes', state.change) }
function artifactFingerprint(state: PipelineState): string {
  const root = activeArtifactPath(state)
  if (!existsSync(root)) return 'missing'
  const result: Array<[string, string]> = []
  const walk = (dir: string): void => {
    for (const item of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(dir, item.name)
      if (item.name === 'confidence-score.json') continue
      if (item.isDirectory()) walk(file)
      else {
        const relative = relativeUnix(path.relative(root, file))
        const fingerprint = relative === 'tasks.md' ? digest(readFileSync(file, 'utf8').replace(/^(\s*-\s+)\[[ x]\]/gm, '$1[ ]')) : fileFingerprint(file)
        result.push([relative, fingerprint])
      }
    }
  }
  walk(root)
  return digest(canonical(result))
}
export function initializePipeline(contextInput: unknown, change: string): PipelineState {
  const context = validatePipelineContext(contextInput)
  if (!slug.test(change)) fail('Invalid OpenSpec change name')
  return locked(context, () => {
    if (existsSync(stateFile(context))) {
      const existing = readState(context)
      if (existing.change !== change) fail('A runId cannot be reused for another change')
      return existing
    }
    const now = new Date().toISOString()
    const state: PipelineState = {
      schemaVersion: 1, runId: context.runId, change, context, scopeHash: digest(canonical(context)), revision: 0,
      createdAt: now, updatedAt: now,
      phases: Object.fromEntries(PHASES.map((phase) => [phase, { status: 'pending' }])) as PipelineState['phases'],
      // The capability map is Core metadata the archive step rewrites (graph/capability-map.ts), never part of the reviewed candidate.
      artifactExclusions: ['openspec/changes/' + change, 'openspec/capability-map.json'],
    }
    atomicJson(path.join(pipelineStateDirectory(context), 'context.json'), context)
    saveState(state)
    return state
  })
}
function environmentHash(keys: string[], overrides: Record<string, string> = {}, env = process.env): string {
  const normalized = normalizeVerificationEnvironment(env)
  return digest(canonical(Object.fromEntries(keys.map((key) => [key, overrides[key] ?? normalized[key] ?? null]))))
}
/** Host-owned binding, including immutable harness bytes outside the candidate. */
export function bindVerificationPlan(contextInput: PipelineContext, hash: string, files: Array<{ path: string; hash: string }>): void {
  const context = validatePipelineContext(contextInput)
  if (!/^[a-f0-9]{64}$/.test(hash) || files.length > 801) fail('Invalid verification plan identity')
  for (const file of files) {
    const target = safeChild(pipelineStateDirectory(context), file.path)
    if (!/^[a-f0-9]{64}$/.test(file.hash) || digest(readFileSync(target)) !== file.hash) fail('Verification plan source changed')
  }
  locked(context, () => {
    const state = readState(context)
    const binding = { hash, files }
    if (canonical(state.verificationPlan) === canonical(binding)) return
    if (state.phases.archive.status === 'done') fail('Cannot change the archived verification plan')
    state.verificationPlan = binding
    state.acceptance = undefined
    state.archiveApproval = undefined
    saveState(state)
  })
}
function planReasons(state: PipelineState, hash?: string): string[] {
  if (hash !== state.verificationPlan?.hash) return ['Verification plan changed']
  try {
    for (const file of state.verificationPlan?.files ?? []) {
      if (digest(readFileSync(safeChild(pipelineStateDirectory(state.context), file.path))) !== file.hash) return ['Verification plan or harness source changed']
    }
  } catch { return ['Verification plan or harness source unavailable'] }
  return []
}
function inspectReceipt(state: PipelineState, env = process.env): { valid: boolean; reasons: string[]; receipt?: VerificationReceipt } {
  const receipt = state.verification
  const reasons: string[] = planReasons(state, receipt?.planHash)
  if (!receipt) return { valid: false, reasons: ['No verification receipt'] }
  if (!receipt.valid || receipt.kind !== 'full') reasons.push(receipt.reason ?? 'No successful full verification')
  if (receipt.scopeHash !== state.scopeHash) reasons.push('Spec scope changed')
  if (receipt.candidateHash !== fingerprintCandidate(state)) reasons.push('Candidate files changed')
  for (const command of receipt.commands) {
    if (command.snapshot?.eligible) {
      // The frozen logical command is recorded with each execution for inspection.
      const snapshot = command.checkDefinition ? verificationSnapshot(state.context, command.checkDefinition) : undefined
      if (!snapshot?.eligible || snapshot.inputHash !== command.snapshot.inputHash || snapshot.toolchainHash !== command.snapshot.toolchainHash) reasons.push('Verification inputs or toolchain changed')
    }
    if (command.exitCode !== 0) reasons.push('Command failed: ' + command.command)
    if (command.environmentPolicy !== VERIFICATION_ENVIRONMENT_POLICY) reasons.push('Verification environment policy changed; run full verification again: ' + command.command)
    const currentKeys = verificationEnvironmentKeys(env, command.environmentOverrideKeys ?? [])
    if (canonical(currentKeys) !== canonical(command.environmentKeys) || command.environmentHash !== environmentHash(currentKeys, {}, env)) {
      const previousKeys = command.environmentKeys ?? []
      const added = currentKeys.filter(key => !previousKeys.includes(key))
      const removed = previousKeys.filter(key => !currentKeys.includes(key))
      // Names explain process handoff drift without retaining or revealing
      // values. A changed aggregate hash cannot identify which value changed.
      const summarize = (keys: string[]) => keys.slice(0, 10).map(key => JSON.stringify(key)).join(', ') + (keys.length > 10 ? ` (+${keys.length - 10} more)` : '')
      const details = [added.length ? 'added keys: ' + summarize(added) : '', removed.length ? 'removed keys: ' + summarize(removed) : ''].filter(Boolean)
      reasons.push('Verification environment changed: ' + command.command + ' (' + (details.join('; ') || 'recorded environment values differ') + ')')
    }
  }
  return { valid: reasons.length === 0, reasons: [...new Set(reasons)], receipt }
}
function designGate(state: PipelineState): void {
  const root = activeArtifactPath(state)
  for (const file of ['proposal.md', 'design.md', 'tasks.md']) if (!existsSync(path.join(root, file))) fail('Missing architecture artifact: ' + file)
  const specs = path.join(root, 'specs')
  if (!existsSync(specs) || !readdirSync(specs, { withFileTypes: true }).some((entry) => entry.isDirectory() && existsSync(path.join(specs, entry.name, 'spec.md')))) fail('Missing architecture delta specs')
  const design = object(readJson(path.join(root, 'design-confidence.json')))
  if (!['high', 'medium'].includes(String(design.confidence))) fail('Design confidence blocks implementation')
}
function confidenceGate(state: PipelineState): void {
  const file = path.join(activeArtifactPath(state), 'confidence-score.json')
  if (!existsSync(file)) fail('Required confidence-score.json is missing')
  const score = object(readJson(file))
  const aspects = object(score.aspects)
  if (score.change !== state.change || typeof score.overall !== 'number' || score.overall < 70) fail('Confidence score does not pass')
  for (const [name, threshold] of Object.entries({ type_correctness: 60, pattern_adherence: 60, test_coverage: 60, security: 75, architectural_alignment: 60 })) {
    if (typeof aspects[name] !== 'number' || Number(aspects[name]) < threshold || Number(aspects[name]) > 100) fail('Confidence aspect does not pass: ' + name)
  }
  if (score.overall > 100) fail('Invalid confidence score')
}
function taskGate(state: PipelineState): void {
  const tasks = readFileSync(path.join(activeArtifactPath(state), 'tasks.md'), 'utf8')
  if (!/^\s*-\s+\[x\]/m.test(tasks) || /^\s*-\s+\[ \]/m.test(tasks)) fail('Required implementation tasks remain incomplete')
}
/** Stable indices refer to the frozen scope, never to rewritten design text.
 * When no explicit AC list exists, the frozen description is the requirement. */
/** Heading of the intent block a host prepends to a spec's description (Desktop
 *  `renderIntentForAgents`): why and outcome, never a requirement to certify. */
const INTENT_BLOCK_HEADING = /^## Intent \(/m
/**
 * The requirement a spec without acceptance criteria freezes: its description
 * minus the intent block. A hypothesis is validated with users after the
 * change ships and its success signals are measured then; freezing them would
 * make the reviewer demand evidence no code can give.
 */
export function requirementFromDescription(description: string, title: string): string {
  const start = description.search(INTENT_BLOCK_HEADING)
  if (start === -1) return description || title
  const rest = description.slice(start + 1)
  const next = rest.search(/^## /m)
  const stripped = (description.slice(0, start) + (next === -1 ? '' : rest.slice(next))).trim()
  return stripped || title
}
function frozenCriteria(context: PipelineContext): Array<Pick<AcceptanceCriterion, 'specId' | 'criterionIndex' | 'requirement'>> {
  return context.specs.flatMap(spec => (spec.acceptanceCriteria?.length ? spec.acceptanceCriteria : [requirementFromDescription(spec.description, spec.title)])
    .map((requirement, criterionIndex) => ({ specId: String(spec.id), criterionIndex, requirement })))
}
/** The frozen requirements an acceptance report must certify, in scope order. */
export function frozenAcceptanceCriteria(contextInput: unknown): Array<Pick<AcceptanceCriterion, 'specId' | 'criterionIndex' | 'requirement'>> {
  return frozenCriteria(validatePipelineContext(contextInput))
}
/** Validates a report against the frozen scope without recording it; throws the same errors `recordAcceptance` would. */
export function validateAcceptanceReport(contextInput: unknown, input: unknown): AcceptanceReport {
  return acceptanceReport(validatePipelineContext(contextInput), input)
}
const MAX_FINDING_LOCATIONS = 50
/**
 * Keeps only well-formed anchors for the findings that exist. A malformed
 * anchor is dropped, never fatal: a location is advisory and must not fail an
 * otherwise valid review.
 */
export function sanitizeFindingLocations(value: unknown, findingCount: number): FindingLocation[] {
  if (!Array.isArray(value)) return []
  const out: FindingLocation[] = []
  const seen = new Set<number>()
  for (const raw of value) {
    if (out.length >= MAX_FINDING_LOCATIONS) break
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const row = raw as Record<string, unknown>
    const finding = row.finding
    if (typeof finding !== 'number' || !Number.isInteger(finding) || finding < 0 || finding >= findingCount || seen.has(finding)) continue
    const filePath = typeof row.path === 'string' ? row.path.trim().replace(/\\/g, '/').replace(/^\.\//, '') : ''
    if (!filePath || filePath.length > 500 || filePath.startsWith('/') || /^[A-Za-z]:/.test(filePath) || filePath.includes('\0') || filePath.split('/').includes('..')) continue
    const line = typeof row.line === 'number' && Number.isInteger(row.line) && row.line >= 1 && row.line <= 10_000_000 ? row.line : undefined
    const endLine = line !== undefined && typeof row.endLine === 'number' && Number.isInteger(row.endLine) && row.endLine > line && row.endLine <= 10_000_000 ? row.endLine : undefined
    seen.add(finding)
    out.push({ finding, path: filePath, ...(line !== undefined ? { line } : {}), ...(endLine !== undefined ? { endLine } : {}) })
  }
  return out
}
function nonempty(value: unknown): value is string { return typeof value === 'string' && value.trim().length > 0 }
function evidence(value: unknown): value is string[] { return Array.isArray(value) && value.length > 0 && value.every(nonempty) }
function acceptanceReport(context: PipelineContext, input: unknown): AcceptanceReport {
  const report = object(input)
  const expected = frozenCriteria(context)
  if (!Array.isArray(report.criteria) || report.criteria.length !== expected.length) fail('Acceptance must cover every frozen requirement exactly once')
  const seen = new Set<string>()
  const criteria = report.criteria.map((raw): AcceptanceCriterion => {
    const row = object(raw)
    const match = expected.find(item => item.specId === row.specId && item.criterionIndex === row.criterionIndex)
    const key = String(row.specId) + ':' + String(row.criterionIndex)
    if (!match || match.requirement !== row.requirement || seen.has(key)) fail('Acceptance requirement differs from frozen scope or is duplicated')
    seen.add(key)
    if (!['met', 'exception', 'blocked', 'pending'].includes(String(row.status)) || !evidence(row.evidence)) fail('Acceptance needs a valid status and concrete evidence for every requirement')
    let exception: AcceptanceCriterion['exception']
    if (row.status === 'exception') {
      const entry = object(row.exception)
      if (!nonempty(entry.reason) || !nonempty(entry.impact) || typeof entry.material !== 'boolean'
        || !['reviewer', 'user', 'host'].includes(String(entry.acceptedBy)) || !nonempty(entry.approvalEvidence)) fail('Exception needs reason, impact and recorded acceptance')
      if (entry.material && entry.acceptedBy === 'reviewer') fail('Material scope exceptions require user or host acceptance')
      exception = entry as unknown as NonNullable<AcceptanceCriterion['exception']>
    } else if (row.exception !== undefined) fail('Exception details require exception status')
    return { ...match, status: row.status as AcceptanceCriterion['status'], evidence: row.evidence, ...(exception ? { exception } : {}) }
  })
  if (!Array.isArray(report.checks) || !Array.isArray(report.findings) || !report.findings.every(nonempty)) fail('Acceptance needs checks and findings arrays')
  const checks = report.checks.map((raw): AcceptanceCheck => {
    const check = object(raw)
    if (!nonempty(check.name) || !['passed', 'failed', 'unavailable'].includes(String(check.status)) || typeof check.required !== 'boolean'
      || !evidence(check.evidence) || !nonempty(check.scope) || !nonempty(check.limitations)) fail('Check needs status, evidence, measurement scope and limitations')
    return { name: check.name, status: check.status as AcceptanceCheck['status'], required: check.required, evidence: check.evidence, scope: check.scope, limitations: check.limitations }
  })
  const findings = report.findings as string[]
  const findingLocations = sanitizeFindingLocations(report.findingLocations, findings.length)
  return { criteria, checks, findings, ...(findingLocations.length ? { findingLocations } : {}) }
}
function inspectAcceptance(state: PipelineState): { valid: boolean; status: PipelineCompletion['validation']; reasons: string[]; receipt?: AcceptanceReceipt } {
  const receipt = state.acceptance
  if (!receipt) return { valid: false, status: 'pending', reasons: ['No acceptance evidence'] }
  const reasons: string[] = []
  try { acceptanceReport(state.context, receipt) } catch (error) {
    return { valid: false, status: 'blocked', reasons: [error instanceof Error ? error.message : String(error)] }
  }
  reasons.push(...planReasons(state, receipt.planHash))
  if (receipt.scopeHash !== state.scopeHash || receipt.candidateHash !== fingerprintCandidate(state) || receipt.artifactHash !== artifactFingerprint(state)) reasons.push('Acceptance evidence is stale')
  for (const row of receipt.criteria ?? []) if (row.status === 'blocked' || row.status === 'pending') reasons.push('Unresolved requirement: ' + row.requirement)
  for (const check of receipt.checks ?? []) if (check.required && check.status !== 'passed') reasons.push('Required check did not pass: ' + check.name)
  const exceptions = receipt.criteria?.some(row => row.status === 'exception') || receipt.checks?.some(check => check.status !== 'passed')
  return { valid: reasons.length === 0, status: reasons.length ? 'blocked' : exceptions ? 'with-exceptions' : 'verified', reasons, receipt }
}
function acceptanceGate(state: PipelineState): void {
  const acceptance = inspectAcceptance(state)
  if (!acceptance.valid) fail('Acceptance blocked: ' + acceptance.reasons.join('; '))
}
export function recordAcceptance(contextInput: unknown, input: unknown): PipelineState {
  const context = validatePipelineContext(contextInput)
  const report = acceptanceReport(context, input)
  return locked(context, () => {
    const state = readState(context)
    if (state.phases.developer.status !== 'done' || state.phases.archive.status === 'done') fail('Record acceptance after development and before archive')
    state.acceptance = { ...report, ...(state.verificationPlan ? { planHash: state.verificationPlan.hash } : {}), scopeHash: state.scopeHash, candidateHash: fingerprintCandidate(state), artifactHash: artifactFingerprint(state), recordedAt: new Date().toISOString() }
    // Replacing even just an exception decision requires a new review/approval.
    for (const phase of PHASES.slice(2)) {
      if (phase === 'reviewer' && state.phases[phase].status === 'running') continue
      const { durationMs, attempts } = state.phases[phase]
      state.phases[phase] = { status: 'pending', durationMs, attempts }
    }
    state.archiveApproval = undefined
    saveState(state)
    return state
  })
}
export function checkArchive(contextInput: unknown): PipelineState {
  const context = validatePipelineContext(contextInput)
  return locked(context, () => {
  const state = readState(context)
  if (state.phases.reviewer.status !== 'done') fail('Review must complete before archive')
  const verification = inspectReceipt(state)
  if (!verification.valid) fail('Archive blocked: ' + verification.reasons.join('; '))
  if (state.phases.reviewer.candidateHash !== fingerprintCandidate(state)) fail('Review does not describe the current candidate')
  if (state.phases.reviewer.artifactHash !== artifactFingerprint(state)) fail('Review artifacts changed after review')
  designGate(state)
  if (state.phases.architect.artifactHash !== artifactFingerprint(state)) fail('Architecture artifacts changed after design approval')
  taskGate(state)
  confidenceGate(state)
  acceptanceGate(state)
  state.archiveApproval = { candidateHash: fingerprintCandidate(state), artifactHash: artifactFingerprint(state), confidenceHash: digest(readFileSync(path.join(activeArtifactPath(state), 'confidence-score.json'))), acceptanceHash: digest(canonical(state.acceptance)) }
  saveState(state)
  return state
  })
}
export function transitionPipeline(contextInput: unknown, phase: PipelinePhase, status: PhaseStatus, reason?: string): PipelineState {
  const context = validatePipelineContext(contextInput)
  if (!PHASES.includes(phase) || !['running', 'done', 'blocked', 'failed', 'skipped'].includes(status)) fail('Invalid phase transition')
  return locked(context, () => {
    const state = readState(context)
    if ((status === 'blocked' || status === 'failed') && !reason?.trim()) fail('Blocked and failed phases require a reason')
    if (status === 'skipped' && !((phase === 'ship' || phase === 'ci') && context.ownership.git === 'host')) fail('Only host-owned shipping/CI can be skipped')
    if ((phase === 'ship' || phase === 'ci') && context.ownership.git === 'host' && status !== 'skipped') fail('Host owns delivery; Core cannot ship or monitor its CI')
    if (status === 'running' || status === 'done') {
      const before = PHASES.slice(0, PHASES.indexOf(phase))
      if (before.some((p) => !['done', 'skipped'].includes(state.phases[p].status))) fail('A required earlier phase is incomplete')
    }
    const previous = state.phases[phase]
    const now = new Date().toISOString()
    const timing = { attempts: previous.attempts ?? 0, durationMs: previous.durationMs ?? 0 }
    if (previous.status === 'running' && previous.startedAt) timing.durationMs += Math.max(0, Date.parse(now) - Date.parse(previous.startedAt))
    if (status === 'running' && previous.status !== 'running') timing.attempts += 1
    if (status === 'done') {
      if (phase === 'architect') {
        const root = activeArtifactPath(state)
        designGate(state)
        const specsDir = path.join(root, 'specs')
        if (existsSync(specsDir)) {
          for (const item of readdirSync(specsDir, { withFileTypes: true })) {
            if (item.isDirectory() && slug.test(item.name)) state.artifactExclusions.push('openspec/specs/' + item.name)
          }
        }
      }
      if (phase === 'developer' || phase === 'reviewer') {
        designGate(state)
        if (state.phases.architect.artifactHash !== artifactFingerprint(state)) fail('Architecture artifacts changed after design approval')
        taskGate(state)
        const verification = inspectReceipt(state)
        if (!verification.valid) fail('Fresh full verification required: ' + verification.reasons.join('; '))
      }
      if (phase === 'reviewer') { confidenceGate(state); acceptanceGate(state) }
      if (phase === 'archive') {
        const archiveRoot = path.join(context.artifactRoot, 'openspec', 'changes', 'archive')
        const candidates = existsSync(archiveRoot) ? readdirSync(archiveRoot).filter((name) => name.endsWith('-' + state.change)) : []
        if (existsSync(activeArtifactPath(state)) || candidates.length !== 1) fail('Archive location must be unambiguous and active change moved')
        state.archivePath = path.join(archiveRoot, candidates[0]!)
        state.artifactExclusions.push(relativeUnix(path.relative(context.artifactRoot, state.archivePath)))
        taskGate(state)
        confidenceGate(state)
        const approval = state.archiveApproval
        if (!approval || approval.acceptanceHash !== digest(canonical(state.acceptance)) || approval.candidateHash !== fingerprintCandidate(state) || approval.artifactHash !== artifactFingerprint(state) || approval.confidenceHash !== digest(readFileSync(path.join(activeArtifactPath(state), 'confidence-score.json')))) fail('Archive was not authorized for this exact reviewed candidate')
      }
      state.phases[phase] = { ...timing, status, candidateHash: fingerprintCandidate(state), artifactHash: artifactFingerprint(state), completedAt: new Date().toISOString() }
    } else {
      state.phases[phase] = { ...timing, status, ...(status === 'running' ? { startedAt: now } : {}), ...(reason ? { reason } : {}) }
      if (status === 'running') for (const later of PHASES.slice(PHASES.indexOf(phase) + 1)) state.phases[later] = { status: 'pending' }
    }
    saveState(state)
    return state
  })
}
export function inspectPipeline(contextInput: unknown): {
  schemaVersion: 1; runId: string; change: string; context: PipelineContext; stateDir: string
  resumePhase: PipelinePhase | null; phases: PipelineState['phases']; verification: ReturnType<typeof inspectReceipt>
  acceptance: ReturnType<typeof inspectAcceptance>; completion: PipelineCompletion; planHash?: string; candidateHash: string
} {
  const context = validatePipelineContext(contextInput)
  const state = readState(context)
  const candidate = fingerprintCandidate(state)
  const verification = inspectReceipt(state)
  let resumePhase: PipelinePhase | null = null
  for (const phase of PHASES) {
    const record = state.phases[phase]
    if (record.status === 'skipped') continue
    if (record.status !== 'done') { resumePhase = phase; break }
    if (phase === 'architect' && record.artifactHash !== artifactFingerprint(state)) { resumePhase = phase; break }
    if ((phase === 'developer' || phase === 'reviewer') && record.candidateHash !== candidate) {
      if (phase === 'developer' && state.phases.reviewer.status === 'done' && state.phases.reviewer.candidateHash === candidate) continue
      resumePhase = phase === 'developer' ? 'reviewer' : phase; break
    }
  }
  if (!verification.valid && state.phases.developer.status === 'done' && (resumePhase === null || ['archive', 'ship', 'ci'].includes(resumePhase))) resumePhase = 'reviewer'
  const acceptance = inspectAcceptance(state)
  if (!acceptance.valid && state.phases.reviewer.status === 'done' && (resumePhase === null || ['archive', 'ship', 'ci'].includes(resumePhase))) resumePhase = 'reviewer'
  const reviewed = state.phases.reviewer.status === 'done'
  const completion: PipelineCompletion = {
    implementation: state.phases.developer.status === 'done' && state.phases.architect.artifactHash === artifactFingerprint(state)
      && (state.phases.developer.candidateHash === candidate || (reviewed && state.phases.reviewer.candidateHash === candidate)) ? 'complete' : 'incomplete',
    validation: !verification.valid ? 'blocked' : !reviewed ? 'pending' : acceptance.status,
    archive: state.phases.archive.status,
    delivery: context.ownership.git === 'host' ? 'pending-host' : state.phases.ship.status === 'done' && state.phases.ci.status === 'done' ? 'complete' : 'pending',
    reasons: [...verification.reasons, ...acceptance.reasons],
  }
  return { schemaVersion: 1, runId: context.runId, change: state.change, context, stateDir: pipelineStateDirectory(context), planHash: state.verificationPlan?.hash, candidateHash: fingerprintCandidate(state), resumePhase, phases: state.phases, verification, acceptance, completion }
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

/** Shared persisted-output/provider diagnostic redaction; preserves line structure. */
export function redactRuntimeText(text: string, env: NodeJS.ProcessEnv = process.env): string {
  for (const [key, value] of Object.entries(env)) if (/(token|secret|password|api_?key|credential)/i.test(key) && value && value.length >= 4) text = text.split(value).join('[redacted]')
  return text.replace(/Bearer\s+[^\s"']+/gi, 'Bearer [redacted]')
    .replace(/((?:api[_-]?key|(?:access[_-]?)?token|password|secret|authorization)["']?\s*[:=]\s*["']?)[^\s,"'}]+/gi, '$1[redacted]')
    .replace(/https?:\/\/[^\s"'<>]+/gi, value => { try { const url = new URL(value); return url.origin + url.pathname } catch { return '[url]' } })
}

/**
 * A project virtual environment at `<cwd>/.venv` (the one environment preparation
 * creates instead of installing into the system Python) is active for the
 * project's commands, exactly as `source .venv/bin/activate` would make it, so
 * `python3 -m pytest` resolves the project's own packages. An explicit
 * VIRTUAL_ENV from the command's overrides wins.
 */
/** PATH list separator of the platform a command runs on (a `platform` argument may name another host's). */
const pathDelimiter = (platform: NodeJS.Platform): string => platform === 'win32' ? ';' : ':'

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

/**
 * A yarn, pnpm or bun command whose executable is not on the command's PATH (no
 * global install, no corepack on Node 25) runs through `npx --yes <manager>@<version>`
 * at the version the repository's `packageManager` pins. Nothing is installed globally.
 * Returns the npx prefix, or null when the command runs as written.
 */
export function packageManagerFallback(command: string, cwd: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string[] | null {
  const manager = path.basename(command).replace(/\.(cmd|exe)$/i, '')
  if (!['yarn', 'pnpm', 'bun'].includes(manager) || command !== manager) return null
  const pathKey = platform === 'win32' ? Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'Path' : 'PATH'
  const names = platform === 'win32' ? [`${manager}.cmd`, `${manager}.exe`] : [manager]
  for (const dir of (env[pathKey] ?? '').split(pathDelimiter(platform))) if (dir && names.some(name => existsSync(path.join(dir, name)))) return null
  let pinned: string | undefined
  try { pinned = (JSON.parse(readFileSync(path.join(cwd, 'package.json'), 'utf8')) as { packageManager?: unknown }).packageManager as string | undefined } catch { /* no manifest */ }
  const match = typeof pinned === 'string' ? /^(yarn|pnpm|bun)@([0-9][^+\s]*)/.exec(pinned.trim()) : null
  const version = match && match[1] === manager ? match[2] : manager === 'yarn' ? '1' : 'latest'
  return ['--yes', `${manager}@${version}`]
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

export interface LivenessClock {
  /** Milliseconds on a steadily advancing clock; only differences are used. */
  now(): number
  /** Wall-clock milliseconds, when it can differ from `now()` across a suspend. */
  wall?(): number
  setTimeout(callback: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export const systemLivenessClock: LivenessClock = {
  now: () => performance.now(),
  wall: () => Date.now(),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

/** Longest gap between two observations while the host is awake. */
export const DEFAULT_LIVENESS_TICK_MS = 5_000
/** How late an observation may be before the gap counts as a suspend. */
export const DEFAULT_SUSPEND_TOLERANCE_MS = 10_000

export interface AwakeSnapshot {
  /** Time the host was awake since the watch started (or since the last `resetTotal`). */
  awakeMs: number
  /** Awake time since the last activity or resume, whichever is later. */
  silentMs: number
  /** Awake time since the last activity, resumes not restarting it. */
  silentSinceActivityMs: number
  /** Silence the limits are compared with: `silentMs`, raised so that total awake silence is capped at twice the idle limit. */
  effectiveSilentMs: number
  /** Time detected as suspended and not counted. */
  suspendedMs: number
  /** How many resumes were detected. */
  suspensions: number
}
export interface AwakeLimit extends AwakeSnapshot {
  kind: 'total' | 'idle'
  /** The limit that was reached, in awake milliseconds. */
  limitMs: number
  /** The idle limit fired at the ceiling, after at least one resume restarted its window. */
  afterResume: boolean
}
export interface AwakeResume extends AwakeSnapshot { gapMs: number }

export interface AwakeWatchOptions {
  clock?: LivenessClock
  /** Awake milliseconds the whole execution may take; 0 or undefined: no total limit. */
  totalLimitMs?: number
  /** Awake milliseconds without activity; 0 or undefined: no idle limit. */
  idleLimitMs?: number
  tickMs?: number
  suspendToleranceMs?: number
  /** Do not keep the event loop alive for the ticker alone. */
  unref?: boolean
  /**
   * Replaces the built-in decision (total first, then idle). Receives awake
   * elapsed time and the effective silence; scheduling still follows the limits above.
   */
  decide?: (awakeMs: number, effectiveSilentMs: number) => 'total' | 'idle' | undefined
  onLimit: (limit: AwakeLimit) => void
  onResume?: (resume: AwakeResume) => void
}

const usable = (value: number | undefined): number => value !== undefined && Number.isFinite(value) && value > 0 ? value : 0

export class AwakeWatch {
  private readonly clock: LivenessClock
  private readonly tickMs: number
  private readonly toleranceMs: number
  private totalLimitMs: number
  private idleLimitMs: number
  private last = 0
  private lastWall: number | undefined
  private dueAt = 0
  private handle: unknown
  private running = false
  private awakeMs = 0
  private silentMs = 0
  private silentSinceActivityMs = 0
  private suspendedMs = 0
  private suspensions = 0
  private resumedSinceActivity = false

  private readonly options: AwakeWatchOptions

  constructor(options: AwakeWatchOptions) {
    this.options = options
    this.clock = options.clock ?? systemLivenessClock
    this.tickMs = Math.max(1, usable(options.tickMs) || DEFAULT_LIVENESS_TICK_MS)
    this.toleranceMs = Math.max(1, usable(options.suspendToleranceMs) || DEFAULT_SUSPEND_TOLERANCE_MS)
    this.totalLimitMs = usable(options.totalLimitMs)
    this.idleLimitMs = usable(options.idleLimitMs)
  }

  /** Starts (or restarts) counting from now. */
  start(): this {
    this.stop()
    this.running = true
    this.last = this.clock.now()
    this.lastWall = this.clock.wall?.()
    this.awakeMs = this.silentMs = this.silentSinceActivityMs = this.suspendedMs = 0
    this.suspensions = 0
    this.resumedSinceActivity = false
    this.arm()
    return this
  }

  stop(): void {
    this.running = false
    if (this.handle !== undefined) { this.clock.clearTimeout(this.handle); this.handle = undefined }
  }

  /** The process showed life: the silence window restarts. */
  activity(): void {
    if (!this.running) return
    this.observe()
    this.silentMs = this.silentSinceActivityMs = 0
    this.resumedSinceActivity = false
  }

  /** Changes the idle limit for the silence in progress and the ones after it (0 disables it). */
  setIdleLimit(ms: number): void {
    const next = usable(ms)
    if (next === this.idleLimitMs) return
    this.idleLimitMs = next
    if (this.running) { this.observe(); this.rearm() }
  }

  /** Restarts the total budget (a unit of work finished); silence and suspend totals are kept. */
  resetTotal(totalLimitMs?: number): void {
    if (totalLimitMs !== undefined) this.totalLimitMs = usable(totalLimitMs)
    if (!this.running) return
    this.observe()
    this.awakeMs = 0
    this.rearm()
  }

  snapshot(): AwakeSnapshot {
    if (this.running) this.observe()
    return this.state()
  }

  private state(): AwakeSnapshot {
    return { awakeMs: this.awakeMs, silentMs: this.silentMs, silentSinceActivityMs: this.silentSinceActivityMs, effectiveSilentMs: this.effectiveSilentMs(), suspendedMs: this.suspendedMs, suspensions: this.suspensions }
  }

  /** A resume restarts the window once per idle limit of grace: total awake silence stays under twice the limit. */
  private effectiveSilentMs(): number {
    return this.idleLimitMs > 0 ? Math.max(this.silentMs, this.silentSinceActivityMs - this.idleLimitMs) : this.silentMs
  }

  private observe(): void {
    const now = this.clock.now()
    const wall = this.clock.wall?.()
    let delta = now - this.last
    if (!(delta > 0)) delta = 0
    let gapMs = 0
    if (now - this.dueAt > this.toleranceMs) {
      // The ticker should have run long ago: nothing ran in between. None of the gap is counted.
      gapMs = delta
      delta = 0
      // The overdue timer fires right after this observation; expect it now, not in the past.
      this.dueAt = now
    } else if (wall !== undefined && this.lastWall !== undefined && (wall - this.lastWall) - delta > this.toleranceMs) {
      // The timer clock stood still while the wall clock moved on: the awake part is already exact.
      gapMs = (wall - this.lastWall) - delta
    }
    this.last = now
    this.lastWall = wall
    this.awakeMs += delta
    this.silentMs += delta
    this.silentSinceActivityMs += delta
    if (gapMs > 0) {
      this.suspendedMs += gapMs
      this.suspensions += 1
      this.silentMs = 0
      this.resumedSinceActivity = true
      try { this.options.onResume?.({ ...this.state(), gapMs }) } catch { /* observer */ }
    }
  }

  private reached(): 'total' | 'idle' | undefined {
    const silent = this.effectiveSilentMs()
    if (this.options.decide) return this.options.decide(this.awakeMs, silent)
    if (this.totalLimitMs > 0 && this.awakeMs >= this.totalLimitMs) return 'total'
    if (this.idleLimitMs > 0 && silent >= this.idleLimitMs) return 'idle'
    return undefined
  }

  private arm(): void {
    let delay = this.tickMs
    if (this.totalLimitMs > 0) delay = Math.min(delay, this.totalLimitMs - this.awakeMs)
    if (this.idleLimitMs > 0) delay = Math.min(delay, this.idleLimitMs - this.effectiveSilentMs())
    // Timers fire a hair early on some hosts; never spin on a zero delay.
    delay = Math.max(1, Math.ceil(delay))
    this.dueAt = this.clock.now() + delay
    const handle = this.clock.setTimeout(() => this.tick(), delay)
    if (this.options.unref) (handle as { unref?: () => void } | undefined)?.unref?.()
    this.handle = handle
  }

  private rearm(): void {
    if (this.handle !== undefined) this.clock.clearTimeout(this.handle)
    this.handle = undefined
    this.arm()
  }

  private tick(): void {
    this.handle = undefined
    if (!this.running) return
    this.observe()
    const kind = this.reached()
    if (kind) {
      this.running = false
      const afterResume = kind === 'idle' && this.resumedSinceActivity && this.silentMs < this.idleLimitMs
      this.options.onLimit({ ...this.state(), kind, limitMs: kind === 'total' ? this.totalLimitMs : this.idleLimitMs, afterResume })
      return
    }
    this.arm()
  }
}

/** " The machine was suspended …" for a limit or a log line; empty when no suspend was seen. */
export function suspendNote(state: { suspendedMs: number; suspensions: number }): string {
  if (!state.suspensions) return ''
  const seconds = Math.round(state.suspendedMs / 1000)
  const span = seconds >= 120 ? `${Math.round(seconds / 60)} min` : `${Math.max(1, seconds)} s`
  return ` The machine was suspended ${state.suspensions === 1 ? 'once' : `${state.suspensions} times`} (${span} in total) while this ran; that time was not counted against the limit.`
}

export interface ManualLivenessClock extends LivenessClock {
  /** The host runs for `ms`: timers fire in order as they come due. */
  advance(ms: number): void
  /** The host is suspended for `ms`: no timer fires until the next `advance` (use `advance(0)` to wake). */
  suspend(ms: number): void
  readonly pending: number
}

/**
 * A clock driven by hand, for tests and machine-sleep fixtures.
 * `monotonicPausesInSleep` models a host whose timer clock stands still while
 * suspended (only the wall clock moves).
 */
export function manualLivenessClock(options: { start?: number; monotonicPausesInSleep?: boolean } = {}): ManualLivenessClock {
  let now = options.start ?? 0
  let wallOffset = 0
  let sequence = 0
  const timers = new Map<number, { due: number; callback: () => void }>()
  return {
    now: () => now,
    wall: () => now + wallOffset,
    setTimeout(callback, ms) { const id = ++sequence; timers.set(id, { due: now + Math.max(0, ms), callback }); return id },
    clearTimeout(handle) { timers.delete(handle as number) },
    advance(ms) {
      const target = now + Math.max(0, ms)
      for (;;) {
        let next: [number, { due: number; callback: () => void }] | undefined
        for (const entry of timers) if (entry[1].due <= target && (!next || entry[1].due < next[1].due || (entry[1].due === next[1].due && entry[0] < next[0]))) next = entry
        if (!next) break
        timers.delete(next[0])
        now = Math.max(now, next[1].due)
        next[1].callback()
      }
      now = target
    },
    suspend(ms) { if (options.monotonicPausesInSleep) wallOffset += Math.max(0, ms); else now += Math.max(0, ms) },
    get pending() { return timers.size },
  }
}
// ── End of awake-time limits ─────────────────────────────────────────────────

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

/** Structured shell execution with the same scope, environment and tree-kill rules, without a receipt or journal. */
export async function executeVerificationCommand(contextInput: unknown, raw: unknown, log: (text: string) => void = () => {}, signal?: AbortSignal, options: { deadline?: number; idleTimeoutMs?: number; /** Time source of the limits; tests and sleep fixtures drive a manual one. */ clock?: LivenessClock } = {}): Promise<CommandReceipt> {
  const context = validatePipelineContext(contextInput)
  return executeCheck(validateCommand(context, raw), verificationScratchRoot(context), log, signal, options.deadline, undefined, options.idleTimeoutMs, options.clock)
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

export async function verifyPipeline(contextInput: unknown, raw: unknown, log: (text: string) => void = () => {}, signal?: AbortSignal, options: VerificationRunOptions = {}): Promise<VerificationReceipt> {
  const context = validatePipelineContext(contextInput)
  const { request } = verificationPlan(context, raw)
  let previous: VerificationReceipt | undefined
  const state = locked(context, () => {
    const current = readState(context)
    const problems = planReasons(current, typeof request.planHash === 'string' ? request.planHash : undefined)
    if (problems.length) fail(problems.join('; '))
    previous = current.verification
    if (current.verification) current.verification = { ...current.verification, valid: false, reason: 'Verification started; previous receipt is no longer current' }
    current.acceptance = undefined
    current.archiveApproval = undefined
    saveState(current)
    return current
  })
  const identityProblems = planReasons(state, typeof request.planHash === 'string' ? request.planHash : undefined)
  if (identityProblems.length) fail(identityProblems.join('; '))
  const manifest = candidateManifest(state), candidateHash = candidateManifestHash(manifest)
  const isCurrent = (): boolean => {
    const current = readState(context)
    return fingerprintCandidate(current) === candidateHash && current.revision === state.revision && planReasons(current, request.planHash as string | undefined).length === 0
  }
  return executeVerification(context, raw, {
    candidateHash, candidateManifest: manifest, currentManifest: () => candidateManifest(readState(context)), scopeHash: state.scopeHash, planHash: state.verificationPlan?.hash, previous,
    isCurrent: () => locked(context, isCurrent),
    persistCheck: (result, planHash, candidate) => persistCheckEvidence(context, result, planHash, candidate),
    commitReceipt: receipt => locked(context, () => {
      const current = readState(context)
      if (!isCurrent()) receipt = candidateChangedReceipt(receipt, manifest, () => candidateManifest(current))
      atomicJson(safeChild(pipelineStateDirectory(context), 'receipts/' + receipt.id + '.json'), receipt)
      if (receipt.kind === 'full' || !receipt.valid || !current.verification) current.verification = receipt
      else if (previous?.valid && previous.candidateHash === candidateHash) current.verification = previous
      saveState(current)
      return receipt
    }),
  }, log, signal, options)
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
export function preparePreview(contextInput: unknown, raw: unknown): PipelineState {
  const context = validatePipelineContext(contextInput)
  const request = object(raw)
  if (!Array.isArray(request.files) || request.files.length === 0) fail('Preview needs explicit files')
  const inputFiles = request.files
  return locked(context, () => {
    const state = readState(context)
    const files = inputFiles.map((item: unknown, index: number): PreviewFile => {
      const input = object(item)
      const repo = context.repositories.find((entry) => entry.id === input.repositoryId)
      if (!repo || typeof input.path !== 'string' || !['write', 'delete'].includes(String(input.operation))) fail('Invalid preview file')
      const target = safeChild(repo.path, input.path)
      if (excluded(state, repo, relativeUnix(path.relative(repo.path, target)))) fail('Preview cannot overwrite runtime or lifecycle artifacts')
      if (input.operation === 'delete') return { repositoryId: repo.id, path: relativeUnix(path.relative(repo.path, target)), operation: 'delete' }
      if (typeof input.sourcePath !== 'string' || !path.isAbsolute(input.sourcePath)) fail('Preview sourcePath must be absolute')
      const source = realpathSync(input.sourcePath)
      if (![context.backlogRoot, ...context.repositories.map((entry) => entry.path)].some((root) => within(root, source))) fail('Preview source is outside execution scope')
      const bytes = readFileSync(source)
      const cached = safeChild(pipelineStateDirectory(context), 'preview/' + String(index))
      mkdirSync(path.dirname(cached), { recursive: true, mode: 0o700 })
      writeFileSync(cached, bytes, { mode: 0o600 })
      return { repositoryId: repo.id, path: relativeUnix(path.relative(repo.path, target)), operation: 'write', sourcePath: cached, contentHash: digest(bytes) }
    })
    if (new Set(files.map((file) => file.repositoryId + ':' + file.path)).size !== files.length) fail('Duplicate preview target')
    state.preview = { baseHash: fingerprintCandidate(state), files, createdAt: new Date().toISOString() }
    saveState(state)
    return state
  })
}
export async function applyPreview(contextInput: unknown, verificationRequest: unknown, log: (text: string) => void = () => {}): Promise<VerificationReceipt> {
  const context = validatePipelineContext(contextInput)
  verificationPlan(context, verificationRequest)
  locked(context, () => {
    const state = readState(context)
    if (!state.preview || fingerprintCandidate(state) !== state.preview.baseHash) fail('Preview base changed; create a new preview instead of overwriting work')
    const operations = state.preview.files.map((file) => {
      const repo = context.repositories.find((entry) => entry.id === file.repositoryId)!
      const target = safeChild(repo.path, file.path)
      if (file.operation === 'write' && (!file.sourcePath || !within(path.join(pipelineStateDirectory(context), 'preview'), realpathSync(file.sourcePath)))) fail('Preview cache path escapes its owned directory')
      const content = file.operation === 'write' ? readFileSync(file.sourcePath!) : null
      if (content && digest(content) !== file.contentHash) fail('Preview content changed')
      return { target, content, before: existsSync(target) ? readFileSync(target) : null }
    })
    const applied: typeof operations = []
    try {
      for (const operation of operations) {
        mkdirSync(path.dirname(operation.target), { recursive: true })
        if (operation.content) writeFileSync(operation.target, operation.content)
        else rmSync(operation.target)
        applied.push(operation)
      }
    } catch (error) {
      for (const operation of applied.reverse()) {
        if (operation.before) writeFileSync(operation.target, operation.before)
        else rmSync(operation.target, { force: true })
      }
      throw error
    }
    state.verification = undefined
    for (const phase of PHASES.slice(1)) state.phases[phase] = { status: 'pending' }
    saveState(state)
  })
  // Applied files remain reviewable on failure; never ship based on preview's
  // unchanged baseline. The actual applied candidate owns this fresh receipt.
  return verifyPipeline(context, verificationRequest, log)
}
function parseArguments(argv: string[]): { operation: string; flags: Record<string, string | boolean> } {
  const operation = argv[0] ?? 'status'
  const flags: Record<string, string | boolean> = {}
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!
    if (!arg.startsWith('--')) fail('Unexpected positional argument: ' + arg)
    const next = argv[i + 1]
    if (next && !next.startsWith('--')) { flags[arg.slice(2)] = next; i++ }
    else flags[arg.slice(2)] = true
  }
  return { operation, flags }
}
function resolveContext(flags: Record<string, string | boolean>, operation: string): PipelineContext {
  const file = typeof flags.context === 'string' ? flags.context : process.env.SPECRAILS_EXECUTION_CONTEXT
  if (file) return validatePipelineContext(readJson(file))
  const cwd = realpathSync(process.cwd())
  const legacy = safeChild(cwd, '.specrails/pipeline-context.json')
  if (existsSync(legacy)) {
    const previous = validatePipelineContext(readJson(legacy))
    if (operation !== 'init') return previous
    if (existsSync(stateFile(previous)) && readState(previous).change === flags.change) return previous
  }
  if (operation !== 'init') fail('Initialize the pipeline or supply SPECRAILS_EXECUTION_CONTEXT')
  const repo = realpathSync(process.env.SPECRAILS_REPO_DIR ?? cwd)
  let scope: Record<string, unknown> = {}
  if (typeof flags['scope-request'] === 'string') scope = object(readJson(flags['scope-request']))
  const backlogPath = typeof flags['backlog-path'] === 'string' ? flags['backlog-path'] : path.join(cwd, '.specrails', 'local-tickets.json')
  let specs: unknown = scope.specs ?? []
  if (typeof flags.tickets === 'string') {
    if (scope.specs !== undefined) fail('Choose --tickets or --scope-request specs, not both')
    const ids = flags.tickets.split(',').map((id) => id.trim().replace(/^#/, '')).filter(Boolean)
    if (!ids.length || new Set(ids).size !== ids.length || ids.some((id) => !/^[a-zA-Z0-9._-]+$/.test(id))) fail('Invalid or duplicate ticket IDs')
    const tickets = object(object(readJson(backlogPath)).tickets)
    specs = ids.map((id) => {
      if (!tickets[id]) fail('Ticket not found in backlog: ' + id)
      const ticket = object(tickets[id])
      if (typeof ticket.title !== 'string') fail('Ticket title is missing: ' + id)
      return { id: ticket.id ?? id, title: ticket.title, description: ticket.description ?? '',
        ...(ticket.acceptanceCriteria ? { acceptanceCriteria: ticket.acceptanceCriteria } : {}),
        ...(ticket.repositoryIds ? { repositoryIds: ticket.repositoryIds } : {}) }
    })
  }
  const context = validatePipelineContext({
    schemaVersion: 1, runId: randomUUID(), backlogRoot: cwd, backlogPath, artifactRoot: repo, artifactRepositoryId: 'primary',
    repositories: [{ id: 'primary', name: path.basename(repo), path: repo }], specs,
    ownership: scope.ownership ?? { git: 'host', backlog: 'host', worktrees: 'host' },
  })
  atomicJson(legacy, context)
  return context
}
export async function runPipelineCommand(flags: Record<string, string | boolean>, positionals: string[]): Promise<number> {
  const operation = positionals[0] ?? 'status'
  const context = resolveContext(flags, operation)
  let result: unknown
  switch (operation) {
    case 'init': result = initializePipeline(context, String(flags.change ?? '')); break
    case 'status': result = inspectPipeline(context); break
    case 'phase': result = transitionPipeline(context, String(flags.phase) as PipelinePhase, String(flags.status) as PhaseStatus, typeof flags.reason === 'string' ? flags.reason : undefined); break
    case 'acceptance':
      if (typeof flags.request !== 'string') fail('Provide --request with acceptance evidence JSON')
      result = recordAcceptance(context, readJson(flags.request)); break
    case 'archive-check': result = checkArchive(context); break
    case 'verify':
    case 'apply-preview': {
      if (typeof flags.request !== 'string') fail('Provide --request with structured verification JSON')
      const request = readJson(flags.request)
      const receipt = operation === 'verify' ? await verifyPipeline(context, request, (text) => process.stderr.write(text)) : await applyPreview(context, request, (text) => process.stderr.write(text))
      console.log(JSON.stringify(receipt))
      return receipt.valid ? 0 : 1
    }
    case 'preview':
      if (typeof flags.request !== 'string') fail('Provide --request with preview file JSON')
      result = preparePreview(context, readJson(flags.request)); break
    default: fail('Unknown pipeline operation: ' + operation)
  }
  console.log(JSON.stringify(result))
  return 0
}
export async function runPipelineCli(argv: string[]): Promise<number> {
  try { const { operation, flags } = parseArguments(argv); return await runPipelineCommand(flags, [operation]) }
  catch (error) { console.error('Pipeline: ' + (error instanceof Error ? error.message : String(error))); return 1 }
}

export interface VerificationEvidenceQuery { id?: string; section?: 'summary' | 'stdout' | 'stderr' | 'source'; sourceId?: string; cursor?: string; limit?: number }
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
/** Historical read: no live repository validation, source execution or lifecycle mutation. */
export function readVerificationEvidence(context: Pick<PipelineContext, 'backlogRoot' | 'runId'>, query: VerificationEvidenceQuery = {}) {
  if (!ID.test(context.runId) || !path.isAbsolute(context.backlogRoot)) fail('Invalid evidence scope')
  if (Object.keys(query).some(key => !['id', 'section', 'sourceId', 'cursor', 'limit'].includes(key))) fail('Invalid evidence query')
  const section = query.section ?? 'summary', limit = query.limit ?? 25
  if (!['summary', 'stdout', 'stderr', 'source'].includes(section) || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) fail('Invalid evidence section or limit')
  if ((section === 'source') !== (query.sourceId !== undefined) || (!query.id && section !== 'summary')) fail('Source section requires a registered source ID and evidence ID')
  for (const value of [query.id, query.sourceId]) if (value !== undefined && !/^[a-f0-9]{64}$/.test(value)) fail('Invalid opaque evidence ID')
  const directory = safeChild(context.backlogRoot, '.specrails/pipeline/' + context.runId + '/verification/evidence')
  const binding = digest(canonical({ runId: context.runId, id: query.id ?? null, section, sourceId: query.sourceId ?? null }))
  let offset = 0
  if (query.cursor !== undefined) {
    if (typeof query.cursor !== 'string' || query.cursor.length > 1024) fail('Invalid evidence cursor')
    try {
      const cursor = JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8'))
      if (cursor.binding !== binding || !Number.isSafeInteger(cursor.offset) || cursor.offset < 0) fail('Invalid evidence cursor')
      offset = cursor.offset
    } catch { fail('Invalid evidence cursor') }
  }
  const cursor = (next: number) => Buffer.from(JSON.stringify({ binding, offset: next })).toString('base64url')
  const load = (id: string): EvidenceDocument => {
    const file = safeChild(directory, id + '.json')
    if (lstatSync(file).size > 16 * 1024 * 1024) fail('Evidence exceeds size limit')
    const envelope = object(readJson(file)), document = envelope.document as EvidenceDocument
    if (!document || document.schemaVersion !== 1 || document.runId !== context.runId || document.id !== id || digest(canonical(document)) !== envelope.integrity) fail('Evidence integrity check failed')
    return document
  }
  if (!existsSync(directory) || (query.id && !existsSync(safeChild(directory, query.id + '.json')))) return { schemaVersion: 1, available: false, items: [], truncated: false }
  if (!query.id) {
    const indexDirectory = safeChild(context.backlogRoot, '.specrails/pipeline/' + context.runId + '/verification/evidence-index')
    if (!existsSync(indexDirectory)) return { schemaVersion: 1, available: false, items: [], truncated: false }
    const ids = readdirSync(indexDirectory).filter(file => /^[a-f0-9]{64}\.json$/.test(file)).sort()
    if (ids.length > 10000) fail('Evidence index exceeds limit')
    const selected = ids.slice(offset, offset + limit)
    return { schemaVersion: 1, available: true, items: selected.map(file => {
      const indexFile = safeChild(indexDirectory, file)
      if (lstatSync(indexFile).size > 65536) fail('Evidence summary exceeds limit')
      const index = object(readJson(indexFile)), summary = object(index.summary)
      if (summary.id !== file.slice(0, -5) || summary.runId !== context.runId || index.integrity !== digest(canonical(summary))) fail('Evidence index integrity check failed')
      return summary
    }), truncated: offset + selected.length < ids.length, ...(offset + selected.length < ids.length ? { nextCursor: cursor(offset + selected.length) } : {}) }
  }
  const document = load(query.id)
  if (section === 'summary') return { schemaVersion: 1, available: true, items: [evidenceSummary(document)], truncated: false }
  const source = section === 'source' ? document.sources.find(source => source.id === query.sourceId) : undefined
  if (section === 'source' && !source) fail('Source does not belong to this evidence')
  let outputDocument = document
  const visited = new Set([document.id])
  while (outputDocument.reusedFrom && section !== 'source') {
    if (visited.has(outputDocument.reusedFrom) || visited.size > 100) fail('Invalid reused evidence chain')
    visited.add(outputDocument.reusedFrom)
    outputDocument = load(outputDocument.reusedFrom)
  }
  const content = source?.text ?? (section === 'stdout' ? outputDocument.stdout : outputDocument.stderr)
  // Character offsets are opaque. Stop at code-point boundaries within 64 KiB.
  if (offset > content.length || (offset > 0 && /[\uDC00-\uDFFF]/.test(content[offset] ?? ''))) fail('Invalid evidence text cursor')
  let text = '', bytes = 0
  for (const character of content.slice(offset)) {
    const size = Buffer.byteLength(character)
    if (bytes + size > 65536) break
    text += character; bytes += size
  }
  const next = offset + text.length
  return { schemaVersion: 1, available: true, text, byteCount: bytes, totalBytes: Buffer.byteLength(content), truncated: next < content.length || document.outputTruncated, ...(next < content.length ? { nextCursor: cursor(next) } : {}) }
}

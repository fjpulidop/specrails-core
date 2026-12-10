import { promisify } from 'node:util'
import { execFile, execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { BUILTIN_ROLE_POLICY, isBuiltinRole, type AgentRole, type CliProvider, type RoleDescriptor, type AgentAccess, type ArtifactAccess, type OpenSpecSkill } from './executor-types.js'
import { z } from 'zod'

export const OPENSPEC_VERSION = '1.14.3'
export const ROLE_SKILLS = { architect: 'openspec-ff-change', developer: 'openspec-apply-change', reviewer: 'openspec-verify-change' } as const
/** Where `openspec init --tools` writes each provider's skills (Codex and Kimi moved in 1.14). */
const OPENSPEC_SKILL_DIRECTORIES: Record<CliProvider, string> = { claude: '.claude', codex: '.agents', gemini: '.gemini', kimi: '.kimi-code' }
export const DEFAULT_PROJECT_CONFIG = 'schema: spec-driven\n'
export interface OpenSpecRoleContext {
  evidenceScope?: { backlogRoot: string; runId: string }
  root: string
  change: string
  stateDirectory: string
  cli: string
  skillPath: string
  skillHash: string
  role: AgentRole
  access?: AgentAccess
  artifacts?: ArtifactAccess
  openspecSkill?: OpenSpecSkill
  /**
   * Set by the role invoker for one provider request, never persisted in a saved context: the host
   * has executed `load_skill` for this turn and inlined the skill, planning and saved progress in the
   * prompt. The binding then says so instead of asking for a load, and the role's first repeated
   * `load_skill` returns the planning without the skill text.
   */
  hostLoaded?: boolean
}
/** The prompt heading under which the role invoker inlines a host-loaded apply or verify skill; the binding names it. */
export function hostLoadedWorkflowHeading(skill: OpenSpecSkill): string {
  return `Host-loaded official ${skill === 'openspec-verify-change' ? 'verify' : 'apply'} workflow`
}
/** Saved built-in contexts retain their original shape; new roles carry explicit policy. */
export function openSpecPolicy(context: OpenSpecRoleContext): { access: AgentAccess; artifacts: ArtifactAccess } {
  const legacy = isBuiltinRole(context.role) ? BUILTIN_ROLE_POLICY[context.role] : undefined
  return { access: context.access ?? legacy?.access ?? 'read', artifacts: context.artifacts ?? legacy?.artifacts ?? 'none' }
}
export function openSpecSkill(context: OpenSpecRoleContext): OpenSpecSkill {
  const skill = context.openspecSkill ?? (isBuiltinRole(context.role) ? ROLE_SKILLS[context.role] : undefined)
  if (!skill) throw new Error('Role has no declared OpenSpec skill')
  return skill
}
export interface OpenSpecStatus {
  changeRoot: string
  schemaName: string
  isComplete: boolean
  applyRequires: string[]
  actionContext?: { allowedEditRoots?: string[]; mode?: string }
  artifacts: { id: string; status: string }[]
  artifactPaths: Record<string, { existingOutputPaths: string[]; resolvedOutputPath: string }>
}
export interface OpenSpecApply {
  state: 'blocked' | 'ready' | 'all_done'
  contextFiles: Record<string, string | string[]>
  tasks: { id: string; description: string; done: boolean }[]
  progress: { total: number; complete: number; remaining: number }
}
/** Advisory implementation memory, deliberately separate from verification receipts. */
export const IMPLEMENTATION_PROGRESS_SCHEMA = z.object({
  summary: z.string().trim().min(1).max(1600),
  completedTasks: z.array(z.string().trim().min(1).max(400)).max(20),
  nextTasks: z.array(z.string().trim().min(1).max(400)).max(20),
  checks: z.array(z.object({ command: z.string().trim().min(1).max(1000), outcome: z.string().trim().min(1).max(500) }).strict()).max(12),
  blockers: z.array(z.string().trim().min(1).max(500)).max(12),
}).strict()
const MAX_PROGRESS_BYTES = 8 * 1024
const PROGRESS_FILE = 'implementation-progress.json'
type ImplementationProgress = z.infer<typeof IMPLEMENTATION_PROGRESS_SCHEMA>
interface ProgressRecord { schemaVersion: 1; root: string; change: string; updatedAt: string; progress: ImplementationProgress }
/**
 * What a reader of saved progress receives. The stored `blockers` are an earlier session's claims,
 * so they are handed over as `previouslyReportedBlockers`: kept in full, because dropping them could
 * hide a blocker that still holds, but never under the name of the field a session reports with.
 */
type ProgressHandoff = Omit<ImplementationProgress, 'blockers'> & { previouslyReportedBlockers?: string[] }
interface ProgressHandoffRecord extends Omit<ProgressRecord, 'progress'> { progress: ProgressHandoff }
const PROGRESS_NOTICE = 'Advisory developer handoff only. Reconcile with current files and OpenSpec tasks; recorded checks are historical claims, not host verification receipts or permission to skip required verification.'
const blockersNotice = (updatedAt: string): string => ` previouslyReportedBlockers were recorded at ${updatedAt} and are unverified now. Before you report or act on one, reproduce it in this turn: run its command or probe again. Report as a blocker only what still fails now, with this turn's evidence; when one no longer reproduces, continue the work and leave it out of your next write_progress.`
function readProgress(context: OpenSpecRoleContext): { notice: string; record: ProgressHandoffRecord | null } {
  try {
    const file = artifactPath(context.stateDirectory, PROGRESS_FILE)
    if (!existsSync(file)) return { notice: PROGRESS_NOTICE, record: null }
    if (!lstatSync(file).isFile() || lstatSync(file).size > MAX_PROGRESS_BYTES) throw new Error('Invalid progress file')
    const record = JSON.parse(readFileSync(file, 'utf8')) as ProgressRecord
    if (record.schemaVersion !== 1 || !sameOpenSpecDirectory(record.root, context.root) || record.change !== context.change || typeof record.updatedAt !== 'string' || !Number.isFinite(Date.parse(record.updatedAt))) throw new Error('Progress scope mismatch')
    const { blockers, ...kept } = IMPLEMENTATION_PROGRESS_SCHEMA.parse(record.progress)
    const progress: ProgressHandoff = blockers.length ? { ...kept, previouslyReportedBlockers: blockers } : kept
    return { notice: PROGRESS_NOTICE + (blockers.length ? blockersNotice(record.updatedAt) : ''), record: { schemaVersion: 1, root: record.root, change: record.change, updatedAt: record.updatedAt, progress } }
  } catch {
    return { notice: PROGRESS_NOTICE + ' Saved progress is unavailable or invalid; inspect the current diff and tasks before continuing.', record: null }
  }
}
function writeProgress(context: OpenSpecRoleContext, input: unknown): { notice: string; record: ProgressRecord } {
  if (openSpecPolicy(context).artifacts === 'none') throw new Error('Role cannot write implementation progress')
  const progress = IMPLEMENTATION_PROGRESS_SCHEMA.parse(input)
  const record: ProgressRecord = { schemaVersion: 1, root: realpathSync(context.root), change: context.change, updatedAt: new Date().toISOString(), progress }
  const content = JSON.stringify(record)
  if (Buffer.byteLength(content) > MAX_PROGRESS_BYTES) throw new Error('Implementation progress exceeds 8 KB; summarize the current state')
  const target = artifactPath(context.stateDirectory, PROGRESS_FILE)
  const temporary = artifactPath(context.stateDirectory, `.implementation-progress-${randomUUID()}.tmp`)
  try {
    writeFileSync(temporary, content, { mode: 0o600, flag: 'wx' })
    renameSync(temporary, target)
  } finally { rmSync(temporary, { force: true }) }
  return { notice: PROGRESS_NOTICE, record }
}
export function hash(text: string): string { return createHash('sha256').update(text).digest('hex') }
export function resolveOpenSpecCli(): string {
  const require = createRequire(import.meta.url)
  const pkg = path.resolve(path.dirname(require.resolve('@fission-ai/openspec')), '../package.json')
  const manifest = JSON.parse(readFileSync(pkg, 'utf8'))
  if (manifest.version !== OPENSPEC_VERSION) throw new Error(`OpenSpec ${OPENSPEC_VERSION} required; found ${manifest.version}`)
  return path.join(path.dirname(pkg), 'bin/openspec.js')
}
export class OpenSpecCommandError extends Error {
  constructor(message: string, public readonly exitCode: number | undefined, public readonly stdout: string, public readonly processCode?: string) {
    super(message)
    this.name = 'OpenSpecCommandError'
  }
}
export async function runOpenSpec(cli: string, root: string, args: string[], signal?: AbortSignal): Promise<string> {
  try {
    const result = await promisify(execFile)(process.execPath, [cli, ...args], {
      cwd: root, signal, encoding: 'utf8', timeout: 30_000, maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, OPENSPEC_TELEMETRY: '0', DO_NOT_TRACK: '1', CI: '1' },
    })
    return result.stdout
  } catch (error) {
    const result = error as { stdout?: string; stderr?: string; status?: number; code?: number | string }
    const detail = [result.stdout, result.stderr].filter(Boolean).join('\n').slice(-6000)
    throw new OpenSpecCommandError(`OpenSpec ${args[0]} failed (${result.status ?? result.code ?? 'process error'}): ${detail}`,
      typeof result.status === 'number' ? result.status : typeof result.code === 'number' ? result.code : undefined,
      result.stdout ?? '', typeof result.code === 'string' ? result.code : undefined)
  }
}
/** Reject symlink traversal even when the final destination does not exist. */
export function artifactPath(root: string, relative: string): string {
  if (!relative || path.isAbsolute(relative) || relative.split(/[\\/]/).some(part => !part || part === '.' || part === '..')) throw new Error('Invalid artifact path')
  let target = realpathSync(root)
  for (const part of relative.split(/[\\/]/)) {
    target = path.join(target, part)
    try { if (lstatSync(target).isSymbolicLink()) throw new Error('Artifact symlinks are forbidden') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }
  return target
}
/** CLI-generated skills, never reimplemented templates. No user/global config writes. */
export function prepareOpenSpec(root: string, change: string, directory: string): { cli: string; skillRoot: string; identity: Record<string, string> } {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(change)) throw new Error('Invalid OpenSpec change name')
  const cli = resolveOpenSpecCli()
  mkdirSync(directory, { recursive: true })
  const skillRoot = path.join(directory, 'openspec-skills')
  const marker = path.join(skillRoot, 'ready.json')
  if (existsSync(marker) && JSON.parse(readFileSync(marker, 'utf8')).version !== OPENSPEC_VERSION) throw new Error('Saved OpenSpec skill version is incompatible; start a new run')
  if (!existsSync(marker)) {
    const staging = mkdtempSync(path.join(directory, '.prepare-openspec-'))
    try {
      const config = path.join(staging, 'config')
      mkdirSync(path.join(config, 'openspec'), { recursive: true })
      writeFileSync(path.join(config, 'openspec/config.json'), JSON.stringify({ profile: 'custom', delivery: 'skills', workflows: ['ff', 'apply', 'verify'], featureFlags: {} }))
      const target = path.join(staging, 'project')
      mkdirSync(target)
      execFileSync(process.execPath, [cli, 'init', '--tools', 'claude,codex,gemini,kimi', '--profile', 'custom', target], {
        cwd: target, encoding: 'utf8', timeout: 60_000,
        env: { ...process.env, XDG_CONFIG_HOME: config, OPENSPEC_TELEMETRY: '0', DO_NOT_TRACK: '1', CI: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
      })
      for (const provider of ['claude', 'codex', 'gemini', 'kimi'] as const) {
        for (const name of Object.values(ROLE_SKILLS)) {
          const content = readFileSync(path.join(target, OPENSPEC_SKILL_DIRECTORIES[provider], 'skills', name, 'SKILL.md'), 'utf8')
          const destination = path.join(skillRoot, provider, name)
          mkdirSync(destination, { recursive: true })
          writeFileSync(path.join(destination, 'SKILL.md'), content, { mode: 0o600 })
        }
      }
      writeFileSync(marker, JSON.stringify({ version: OPENSPEC_VERSION }))
    } finally { rmSync(staging, { recursive: true, force: true }) }
  }
  const identity: Record<string, string> = { version: OPENSPEC_VERSION, root: realpathSync(root), change }
  for (const provider of ['claude', 'codex', 'gemini', 'kimi']) for (const name of Object.values(ROLE_SKILLS)) {
    identity[`${provider}/${name}`] = hash(readFileSync(path.join(skillRoot, provider, name, 'SKILL.md'), 'utf8'))
  }
  if (existsSync(path.join(root, 'openspec/schemas/spec-driven'))) throw new Error('Custom spec-driven schema overrides are not supported by this runtime')
  // Same precedence as OpenSpec. `new change` scaffolds DEFAULT_PROJECT_CONFIG when no config exists;
  // it is equivalent to none, so the architect's first write does not change the run's identity.
  const config = ['openspec/config.yaml', 'openspec/config.yml'].map(file => artifactPath(root, file)).find(file => existsSync(file))
  const projectConfig = config ? readFileSync(config, 'utf8') : undefined
  identity.projectConfig = projectConfig === undefined || projectConfig === DEFAULT_PROJECT_CONFIG ? 'absent' : hash(projectConfig)
  return { cli, skillRoot, identity }
}
export function roleOpenSpecContext(prepared: ReturnType<typeof prepareOpenSpec>, root: string, change: string, directory: string, roleOrDescriptor: AgentRole | RoleDescriptor, provider: CliProvider): OpenSpecRoleContext {
  const role = typeof roleOrDescriptor === 'string' ? roleOrDescriptor : roleOrDescriptor.id
  const descriptor = typeof roleOrDescriptor === 'string' ? undefined : roleOrDescriptor
  const skill = descriptor?.openspecSkill ?? (isBuiltinRole(role) ? ROLE_SKILLS[role] : undefined)
  if (!skill) throw new Error('Role has no declared OpenSpec skill')
  return { root, change, stateDirectory: directory, cli: prepared.cli, role,
    skillPath: path.join(prepared.skillRoot, provider, skill, 'SKILL.md'),
    skillHash: prepared.identity[`${provider}/${skill}`]!,
    ...(isBuiltinRole(role) ? {} : { access: descriptor!.access, artifacts: descriptor!.artifacts, openspecSkill: skill }),
  }
}
/** OpenSpec uses cwd paths; Windows may report a different case or short-name
 * spelling than realpathSync. Compare existing filesystem identities, not text. */
export function sameOpenSpecDirectory(candidate: unknown, expected: string): boolean {
  if (typeof candidate !== 'string' || !path.isAbsolute(candidate)) return false
  try { return path.relative(realpathSync.native(candidate), realpathSync.native(expected)) === '' }
  catch { return false }
}

export class OpenSpecTools {
  constructor(readonly context: OpenSpecRoleContext, private readonly signal?: AbortSignal) {}
  private async call(args: string[]): Promise<unknown> { return JSON.parse(await runOpenSpec(this.context.cli, this.context.root, args, this.signal)) }
  async status(): Promise<OpenSpecStatus> {
    const metadata = artifactPath(this.context.root, `openspec/changes/${this.context.change}/.openspec.yaml`)
    if (!existsSync(metadata)) throw new Error('OpenSpec change metadata is missing; the architect must create the change with OpenSpec')
    const status = await this.call(['status', '--change', this.context.change, '--json']) as OpenSpecStatus
    const expected = artifactPath(this.context.root, `openspec/changes/${this.context.change}`)
    if (!sameOpenSpecDirectory(status.changeRoot, expected) || status.schemaName !== 'spec-driven' || status.actionContext?.mode !== 'repo-local' || !status.actionContext?.allowedEditRoots?.some(root => sameOpenSpecDirectory(root, this.context.root))) throw new Error('Unsupported OpenSpec planning root or schema; select an admitted repo-local spec-driven change')
    return status
  }
  async apply(): Promise<OpenSpecApply> { await this.status(); return await this.call(['instructions', 'apply', '--change', this.context.change, '--json']) as OpenSpecApply }
  async validate(): Promise<unknown> { await this.status(); return this.call(['validate', this.context.change, '--strict', '--json']) }
  async execute(input: { action: string; artifact?: string; path?: string; content?: string; progress?: unknown }, origin: 'agent' | 'host' = 'agent'): Promise<unknown> {
    this.signal?.throwIfAborted()
    const { action } = input
    const log = path.join(this.context.stateDirectory, `openspec-${this.context.role}.jsonl`)
    const history: { action: string; artifact?: string; origin?: string; via?: string }[] = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
    if (action !== 'load_skill' && !history.some(item => item.action === 'load_skill')) throw new Error('Load the official role skill first')
    let result: unknown
    const prerequisites: { action: string; artifact?: string; via: string }[] = []
    if (action === 'load_skill') {
      const content = readFileSync(this.context.skillPath, 'utf8')
      if (hash(content) !== this.context.skillHash) throw new Error('OpenSpec skill changed since admission')
      // Both official apply and verify start with these read-only CLI queries.
      // Execute them as part of the skill request and return their actual
      // outputs, so loading a skill cannot omit its required planning context.
      const fastForward = openSpecSkill(this.context) === 'openspec-ff-change'
      // The host inlined this skill in the turn's prompt. The role's first repeated load gets the
      // current planning and progress without the text again; a second one gets the text, so a role
      // whose context no longer holds the skill can always recover it.
      const hostLoad = history.map(item => item.action === 'load_skill' && item.origin === 'host').lastIndexOf(true)
      const repeated = origin === 'agent' && this.context.hostLoaded === true && !fastForward && hostLoad >= 0
        && !history.slice(hostLoad + 1).some(item => item.action === 'load_skill' && !item.via)
      let planning: { status: OpenSpecStatus; tasks?: unknown; apply?: unknown; instructions?: Record<string, unknown> } | undefined
      let next: string | undefined
      if (!fastForward) planning = { status: await this.status(), apply: await this.call(['instructions', 'apply', '--change', this.context.change, '--json']) }
      const exists = existsSync(artifactPath(this.context.root, `openspec/changes/${this.context.change}`))
      if (fastForward && !exists && openSpecPolicy(this.context).artifacts === 'all') {
        // The skill's first steps for a fresh change are new, status and one instructions query per
        // artifact; the host runs them here, so the architect starts writing instead of spending a
        // model round trip on each. Writing keeps its gates: dependency order, instructions read.
        await this.call(['new', 'change', this.context.change, '--json'])
        prerequisites.push({ action: 'new', via: 'load_skill' })
      }
      if (fastForward && (exists || prerequisites.length)) {
        const status = await this.status()
        // Reusing complete artifacts still requires the official task context.
        const pending = status.isComplete ? ['tasks'] : status.artifacts.filter(item => item.status !== 'done').map(item => item.id)
        const results = await Promise.all(pending.map(id => this.call(['instructions', id, '--change', this.context.change, '--json'])))
        const instructions = Object.fromEntries(pending.map((id, index) => [id, results[index]]))
        planning = status.isComplete ? { status, tasks: instructions.tasks } : { status, instructions }
        prerequisites.push({ action: 'status', via: 'load_skill' }, ...pending.map(artifact => ({ action: 'instructions', artifact, via: 'load_skill' })))
        if (!status.isComplete) next = `The change exists and the official status and instructions queries for ${pending.join(', ')} have executed for this request: planning.instructions holds each artifact's instruction, template, output path and dependencies as OpenSpec returned them (their done flags describe the change before you write). Do not repeat these queries; write each artifact with write_artifact in dependency order, following its instruction and template, then validate.`
      } else if (planning) prerequisites.push({ action: 'status', via: 'load_skill' }, { action: 'instructions', artifact: 'apply', via: 'load_skill' })
      const artifact = fastForward ? 'tasks' : 'apply'
      next ??= `The official status and instructions ${artifact} queries have executed for this request. Read the returned context and current artifacts, reconcile them with the requested change, and perform the remaining role skill steps. Existing artifacts are not proof that the current request is satisfied.`
      result = { name: openSpecSkill(this.context), source: this.context.skillPath, version: OPENSPEC_VERSION,
        ...(repeated ? { alreadyLoaded: true, note: `The host already loaded this skill for the current turn: its complete text is in your instructions under the heading "${hostLoadedWorkflowHeading(openSpecSkill(this.context))}" and is not repeated here. planning and savedProgress below are current. Continue with the skill's remaining steps. If that text is no longer in your context, call load_skill once more to receive it in full.` } : { content }),
        ...(planning ? { planning, next } : {}),
        ...(!fastForward ? { savedProgress: readProgress(this.context) } : {}),
      }
    } else if (action === 'new') {
      if (openSpecPolicy(this.context).artifacts !== 'all') throw new Error('Role cannot create a change')
      const target = artifactPath(this.context.root, `openspec/changes/${this.context.change}`)
      result = existsSync(target) ? await this.status() : await this.call(['new', 'change', this.context.change, '--json'])
      await this.status()
    } else if (action === 'read_progress') result = readProgress(this.context)
    else if (action === 'write_progress') result = writeProgress(this.context, input.progress)
    else if (action === 'status') result = await this.status()
    else if (action === 'instructions') {
      const status = await this.status()
      if (input.artifact !== 'apply' && !status.artifacts.some(item => item.id === input.artifact)) throw new Error('Unknown OpenSpec artifact')
      result = await this.call(['instructions', input.artifact!, '--change', this.context.change, '--json'])
    } else if (action === 'validate') result = await this.validate()
    else if (action === 'write_artifact') {
      if (openSpecPolicy(this.context).artifacts === 'none') throw new Error(this.context.role === 'reviewer' ? 'Reviewer cannot write artifacts' : 'Role cannot write artifacts')
      const status = await this.status()
      // Each refusal names what to send instead: a model that reads "invalid" retries the same call.
      if (typeof input.content !== 'string') throw new Error('Invalid artifact content: write_artifact needs content, the complete Markdown text of the artifact')
      if (Buffer.byteLength(input.content) > 256 * 1024) throw new Error('Invalid artifact content: an artifact is at most 256 KB')
      const relative = changeRelativeArtifact(input.path, status.changeRoot, this.context.change)
      if (!relative) throw new Error(`Not a spec-driven artifact: write_artifact path is change-relative, one of ${ARTIFACT_PATHS} (got ${JSON.stringify(String(input.path ?? '')).slice(0, 200)})`)
      const content = input.content
      input = { ...input, path: relative }
      const policy = openSpecPolicy(this.context).artifacts
      if (policy === 'tasks-checkboxes' && relative !== 'tasks.md') throw new Error('Developer may update only OpenSpec tasks')
      if (policy === 'test-evidence' && relative !== 'tasks.md' && relative !== 'design.md') throw new Error('This turn may update only the test evidence in tasks.md and design.md')
      const artifact = relative.startsWith('specs/') ? 'specs' : relative.replace('.md', '')
      if (!['ready', 'done'].includes(status.artifacts.find(item => item.id === artifact)?.status ?? '')) throw new Error('OpenSpec dependencies are incomplete for this artifact')
      const required = policy === 'tasks-checkboxes' || policy === 'test-evidence' ? 'apply' : artifact
      if (!history.some(item => item.action === 'instructions' && item.artifact === required)) throw new Error(`Read OpenSpec instructions before writing this artifact: call ${JSON.stringify({ action: 'instructions', artifact: required })} first`)
      const target = artifactPath(status.changeRoot, relative)
      if (policy === 'tasks-checkboxes') {
        const normalize = (text: string): string => text.replace(/^(\s*-\s+)\[[ x]\]/gm, '$1[ ]')
        if (normalize(readFileSync(target, 'utf8')) !== normalize(content)) throw new Error('Developer may change only task checkboxes')
      }
      if (policy === 'test-evidence') {
        // Evidence and file notes only: the tasks (text and state) and the design's sections stay as derived.
        const frame = relative === 'tasks.md' ? /^\s*-\s+\[[ xX]\].*$/gm : /^#{1,6}\s.*$/gm
        const lines = (text: string): string[] => (text.match(frame) ?? []).map(line => line.trimEnd())
        if (JSON.stringify(lines(readFileSync(target, 'utf8'))) !== JSON.stringify(lines(content))) throw new Error(relative === 'tasks.md' ? 'This turn may add or change evidence lines only: keep every task line and checkbox as it is' : 'This turn may change design.md text only within its sections: keep every heading as it is')
      }
      this.signal?.throwIfAborted()
      mkdirSync(path.dirname(target), { recursive: true })
      writeFileSync(target, content, 'utf8')
      result = { written: target, sha256: hash(content) }
    } else throw new Error('Unsupported OpenSpec operation')
    this.signal?.throwIfAborted()
    const timestamp = new Date().toISOString()
    appendFileSync(log, [{ action, artifact: input.artifact, path: input.path }, ...prerequisites]
      .map(event => JSON.stringify({ ...event, timestamp, ...(origin === 'host' ? { origin } : {}) }) + '\n').join(''), { mode: 0o600 })
    return result
  }
  private participationEvents(): { action: string; artifact?: string }[] {
    const log = path.join(this.context.stateDirectory, `openspec-${this.context.role}.jsonl`)
    return existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
  }
  participationCursor(): number { return this.participationEvents().length }
  /** The required workflow steps this role has not executed since `after` (`load_skill`, `instructions tasks|apply`). */
  missingParticipation(after = 0): string[] {
    const rows = this.participationEvents().slice(after)
    const artifact = openSpecSkill(this.context) === 'openspec-ff-change' ? 'tasks' : 'apply'
    return [!rows.some(row => row.action === 'load_skill') ? 'load_skill' : '', !rows.some(row => row.action === 'instructions' && row.artifact === artifact) ? `instructions ${artifact}` : ''].filter(Boolean)
  }
  assertParticipation(after = 0): void {
    const missing = this.missingParticipation(after)
    if (missing.length) throw new OpenSpecParticipationError(`Required OpenSpec role workflow was not executed: ${this.context.role} must execute ${openSpecSkill(this.context)} (missing ${missing.join(', ')})`, missing)
  }
  /**
   * The exact scoped-tool calls that complete the workflow from the change's current
   * state, in order: what a corrective turn names instead of "follow the skill".
   * Read-only; an OpenSpec query that fails only shortens the list to its defaults.
   */
  async remainingSteps(missing: readonly string[]): Promise<string[]> {
    const call = (args: Record<string, string>): string => JSON.stringify(args)
    const steps: string[] = []
    if (missing.includes('load_skill')) steps.push(call({ action: 'load_skill' }))
    if (openSpecSkill(this.context) !== 'openspec-ff-change') {
      if (missing.some(item => item.startsWith('instructions '))) steps.push(call({ action: 'instructions', artifact: 'apply' }))
      return steps
    }
    // load_skill creates the change and runs status and every pending instructions query itself.
    const prefetched = missing.includes('load_skill') && openSpecPolicy(this.context).artifacts === 'all'
    let status: OpenSpecStatus | undefined
    if (existsSync(artifactPath(this.context.root, `openspec/changes/${this.context.change}/.openspec.yaml`))) {
      try { status = await this.status() } catch { status = undefined }
    } else if (!prefetched) steps.push(call({ action: 'new' }))
    const pending = status ? status.artifacts.filter(item => item.status !== 'done').map(item => item.id) : ['proposal', 'design', 'specs', 'tasks']
    for (const artifact of pending) {
      if (!prefetched) steps.push(call({ action: 'instructions', artifact }))
      steps.push(call({ action: 'write_artifact', path: artifact === 'specs' ? 'specs/<capability>/spec.md' : `${artifact}.md` }) + ' with content: the complete Markdown')
    }
    // tasks.md may exist (written outside the tool, or reused) without its instructions read.
    if (!pending.includes('tasks') && missing.includes('instructions tasks')) {
      steps.push(call({ action: 'instructions', artifact: 'tasks' }))
      steps.push(call({ action: 'write_artifact', path: 'tasks.md' }) + ' with content: tasks.md reconciled with those instructions')
    }
    steps.push(call({ action: 'validate' }))
    return steps
  }
  /**
   * The current text of the change artifacts an apply context names (`contextFiles`), keyed by their
   * change-relative path, confined to the change and bounded in total (later files are left out, never cut).
   */
  contextFileTexts(apply: unknown, limitBytes = CONTEXT_FILE_TEXT_LIMIT): Record<string, string> {
    const files = apply && typeof apply === 'object' && 'contextFiles' in apply ? (apply as OpenSpecApply).contextFiles : undefined
    if (!files || typeof files !== 'object') return {}
    const root = artifactPath(this.context.root, `openspec/changes/${this.context.change}`)
    const texts: Record<string, string> = {}
    let total = 0
    for (const entry of Object.values(files)) for (const file of (Array.isArray(entry) ? entry : [entry])) {
      if (typeof file !== 'string') continue
      // The CLI may spell the change root differently than realpathSync (Windows short names, case,
      // /var vs /private/var); resolve through the canonical spellings, never by text alone.
      const relative = changeRelativeArtifact(file, root, this.context.change)
      if (!relative || !path.isAbsolute(file)) continue
      let text: string
      try { text = readFileSync(artifactPath(root, relative), 'utf8') } catch { continue }
      total += Buffer.byteLength(text)
      if (total > limitBytes) return texts
      texts[relative] = text
    }
    return texts
  }
  async assertReady(): Promise<OpenSpecApply> {
    const status = await this.status()
    if (!status.isComplete) throw new Error('OpenSpec planning artifacts remain incomplete')
    const apply = await this.call(['instructions', 'apply', '--change', this.context.change, '--json']) as OpenSpecApply
    if (apply.state === 'blocked' || !apply.progress.total) throw new Error('OpenSpec apply is blocked')
    for (const files of Object.values(apply.contextFiles)) for (const file of (Array.isArray(files) ? files : [files])) {
      const relative = path.relative(status.changeRoot, file)
      const safe = artifactPath(status.changeRoot, relative)
      if (!readFileSync(safe, 'utf8').trim()) throw new Error('Empty OpenSpec artifact: ' + relative)
    }
    for (const name of ['proposal.md', 'design.md', 'tasks.md']) {
      if (!readFileSync(artifactPath(status.changeRoot, name), 'utf8').trim()) throw new Error('Empty OpenSpec artifact: ' + name)
    }
    await this.call(['validate', this.context.change, '--strict', '--json'])
    return apply
  }
}
/** Total size of the artifact texts a host-loaded apply or verify context carries. */
export const CONTEXT_FILE_TEXT_LIMIT = 96 * 1024
const OPENSPEC_BRIDGE_ENTRY = fileURLToPath(new URL('./openspec-tool-server.js', import.meta.url))

export const OPENSPEC_TOOL_ACTIONS = ['load_skill', 'new', 'status', 'instructions', 'validate', 'write_artifact', 'read_progress', 'write_progress'] as const
export const OPENSPEC_TOOL_DEFINITION = { type: 'function', function: { name: 'openspec_workflow', description: 'Run the official OpenSpec role workflow. Load the skill first unless your instructions say the host already loaded it for this turn (developer/reviewer also receive real status, apply context and saved progress), then use its CLI instructions and write artifacts within the fixed change. Developer may save a bounded advisory handoff with write_progress; read_progress refreshes it. Progress never substitutes for verification.', parameters: { type: 'object', additionalProperties: false, required: ['action'], properties: { action: { type: 'string', enum: OPENSPEC_TOOL_ACTIONS }, artifact: { type: 'string' }, path: { type: 'string' }, content: { type: 'string' }, progress: {
  type: 'object', additionalProperties: false, required: ['summary', 'completedTasks', 'nextTasks', 'checks', 'blockers'], properties: {
    summary: { type: 'string', minLength: 1, maxLength: 1600 },
    completedTasks: { type: 'array', maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 400 } },
    nextTasks: { type: 'array', maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 400 } },
    checks: { type: 'array', maxItems: 12, items: { type: 'object', additionalProperties: false, required: ['command', 'outcome'], properties: { command: { type: 'string', minLength: 1, maxLength: 1000 }, outcome: { type: 'string', minLength: 1, maxLength: 500 } } } },
    blockers: { type: 'array', maxItems: 12, items: { type: 'string', minLength: 1, maxLength: 500 } },
  },
} } } } }
/** How the role sees the scoped tool: an OpenAI-compatible function, or the `workflow` tool of a CLI's MCP server. */
export type OpenSpecToolTransport = 'function' | 'mcp'
function openSpecToolReference(transport: OpenSpecToolTransport): string {
  const actions = 'Its operations (' + OPENSPEC_TOOL_ACTIONS.join(', ') + ') are values of its action argument, not separate tools.'
  return transport === 'function'
    ? 'the openspec_workflow tool. ' + actions
    : 'the workflow tool of MCP server specrails_openspec (shown as mcp__specrails_openspec__workflow on Claude, Codex and Kimi; there is no tool named openspec_workflow on this provider). If your tools load on demand, search for specrails_openspec. ' + actions
}
export function openSpecPrompt(context: OpenSpecRoleContext, transport: OpenSpecToolTransport = 'function'): string {
  const tool = openSpecToolReference(transport)
  if (context.hostLoaded) {
    // The role invoker executed load_skill and inlined its result: asking for a load here would
    // contradict that section and cost a round trip that returns text the role already has.
    const loaded = `The host already loaded the pinned official skill for this turn: its complete text (content), the real outputs of status and instructions apply (planning) and savedProgress are under the heading "## ${hostLoadedWorkflowHeading(openSpecSkill(context))}" in the host's instructions for this turn (in this message, or earlier in this conversation when this message is a follow-up). Do not call action=load_skill: the load is already recorded for this turn and a repeated one returns no new text. Follow that complete official skill.`
    if (!isBuiltinRole(context.role)) return `\n## Official OpenSpec workflow binding\nExecute ${openSpecSkill(context)} for change ${context.change}. ${loaded} The scoped tool is ${tool} Use it for validation and permitted artifact writes, and repeat status or instructions only after an artifact changed in this turn. Workspace access: ${openSpecPolicy(context).access}; artifacts: ${openSpecPolicy(context).artifacts}. The instructions an artifact write requires are already recorded for this turn. Never archive or coordinate another role.\n`

    return `\n## Official OpenSpec workflow binding\nExecute ${openSpecSkill(context)} for change ${context.change}. This headless transport delivers the official, version-pinned skill through ${tool} This is explicit skill-document adaptation, not a native slash command.\n${loaded} Bind its openspec CLI commands to this tool: status -> status; instructions <artifact> -> instructions with artifact; validate -> validate. Write a permitted artifact yourself using write_artifact with its change-relative path and complete content. Do not reproduce templates from memory or return the artifacts in final JSON. The tool fixes the change identity and runs OpenSpec ${OPENSPEC_VERSION}.\nRead source/dependencies with your normal read tools. For this frozen scope, change selection is already answered, and so are the skill's store selection and project check: no store is selected (never pass --store or run store commands), and the host has admitted this repository as the OpenSpec project; do not run openspec list to check for one. Bind AskUserQuestion to a reported blocking issue; LangGraph asks the requester. Bind TodoWrite to concise progress narration and, for developer, persist the current handoff through action=write_progress with progress {summary, completedTasks, nextTasks, checks: [{command, outcome}], blockers}. Save after each completed task or changed blocker, at most 8 KB. This host journal is separate from frozen OpenSpec artifacts; never write runtime files directly. Refresh savedProgress with read_progress. Reconcile this advisory history with current files; old test outcomes never replace required host verification, and a blocker an earlier session recorded counts only after you reproduce it in this turn. Do not invoke another role or archive. Return the Specrails JSON report after the official workflow. Read planning.apply.contextFiles and perform the rest of the official skill. Repeat status or instructions apply only after an artifact changed in this turn. Verify is a skill, not an instructions artifact.\n`
  }
  if (!isBuiltinRole(context.role)) return `\n## Official OpenSpec workflow binding\nExecute ${openSpecSkill(context)} for change ${context.change}. Load action=load_skill using ${tool} Follow the pinned official skill. Use scoped tools for status, instructions, validation and permitted artifact writes. Workspace access: ${openSpecPolicy(context).access}; artifacts: ${openSpecPolicy(context).artifacts}. Read required artifact instructions before writing. Never archive or coordinate another role.\n`

  return `\n## Official OpenSpec workflow binding\nExecute ${openSpecSkill(context)} for change ${context.change}. This headless transport loads the official, version-pinned skill through ${tool} This is explicit skill-document adaptation, not a native slash command.\nFirst call action=load_skill and follow the returned complete official skill. Bind its openspec CLI commands to this tool: new change -> action=new; status -> status; instructions <artifact> -> instructions with artifact; validate -> validate. Author each artifact yourself using write_artifact with its change-relative path and content; read the official instructions first. Do not reproduce templates from memory or return the artifacts in final JSON. The tool fixes the change identity and runs OpenSpec ${OPENSPEC_VERSION}.\nRead source/dependencies with your normal read tools. For this frozen scope, change selection is already answered, and so are the skill's store selection and project check: no store is selected (never pass --store or run store commands), and the host has admitted this repository as the OpenSpec project, so action=new may create its repo-local openspec/ root; do not run openspec list to check for one. Bind AskUserQuestion to a low-confidence final result with question (architect), or a reported blocking issue (other roles); LangGraph asks the requester. Bind TodoWrite to concise progress narration and, for developer, persist the current handoff through action=write_progress with progress {summary, completedTasks, nextTasks, checks: [{command, outcome}], blockers}. Save after each completed task or changed blocker, at most 8 KB. This host journal is separate from frozen OpenSpec artifacts; never write runtime files directly. Developer/reviewer receive savedProgress from load_skill and can refresh with read_progress. Reconcile this advisory history with current files; old test outcomes never replace required host verification. Do not invoke another role, apply/archive from architect, or archive from developer/reviewer. Return the Specrails JSON report after the official workflow. For the architect, load_skill already creates the change and executes status and the instructions of every artifact still to write, and returns their real outputs in planning.instructions. For developer and reviewer, load_skill already executes status and instructions apply and returns their real outputs in planning; read planning.apply.contextFiles and perform the rest of the official skill. You may refresh instructions apply when needed. Verify is a skill, not an instructions artifact.\n`
}
export function writeOpenSpecBridge(context: OpenSpecRoleContext, directory: string): { command: string; args: string[] } {
  const file = path.join(directory, 'openspec-context.json')
  writeFileSync(file, JSON.stringify(context), { mode: 0o600 })
  return { command: process.execPath, args: [OPENSPEC_BRIDGE_ENTRY, file] }
}

/** A repairable protocol omission, distinct from invalid artifacts or failed verification. */
export class OpenSpecParticipationError extends Error {
  constructor(message: string, readonly missing: readonly string[] = []) { super(message) }
}
/** Accepted artifact paths of the spec-driven schema, relative to the change directory. */
const ARTIFACT_PATHS = 'proposal.md, design.md, specs/<capability>/spec.md or tasks.md'
const CHANGE_ARTIFACT = /^(?:proposal|design|tasks)\.md$|^specs\/[a-z0-9-]+\/spec\.md$/
/**
 * The change-relative artifact a `write_artifact` path names. Models also send the
 * repository-relative (`openspec/changes/<change>/proposal.md`) or absolute spelling of
 * the same file; those resolve to the same artifact of this change and nothing else.
 */
export function changeRelativeArtifact(raw: unknown, changeRoot: string, change: string): string | undefined {
  if (typeof raw !== 'string') return undefined
  let candidate = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '')
  if (path.isAbsolute(raw.trim())) {
    // Compare canonical spellings too: a temp or home path may reach the change through a symlink (/var vs /private/var).
    const canonical = (value: string): string[] => { try { return [value, realpathSync.native(value)] } catch { return [value] } }
    const absolute = raw.trim(), parent = path.dirname(absolute)
    const spellings = [absolute, ...canonical(parent).map(directory => path.join(directory, path.basename(absolute)))]
    const relative = canonical(changeRoot).flatMap(root => spellings.map(spelling => path.relative(root, spelling)))
      .find(item => item && !item.startsWith('..') && !path.isAbsolute(item))
    if (!relative) return undefined
    candidate = relative.replace(/\\/g, '/')
  } else {
    const prefix = `openspec/changes/${change}/`
    if (candidate.startsWith(prefix)) candidate = candidate.slice(prefix.length)
  }
  return CHANGE_ARTIFACT.test(candidate) ? candidate : undefined
}
/**
 * The single corrective turn after a role ended without its required workflow steps.
 * `reminder` names the steps that are missing and the exact scoped-tool calls that
 * complete them from the change's current state.
 */
export function openSpecRepairPrompt(context: OpenSpecRoleContext, reminder?: { missing: readonly string[]; steps: readonly string[] }): string {
  const explicit = reminder && reminder.missing.length
    ? `\nYour turn ended without these required steps: ${reminder.missing.join(', ')}. The host checks the OpenSpec workflow log, not your report, so call the scoped OpenSpec workflow tool named in the workflow binding now, in this order, one call per line (the JSON is the tool's arguments):\n${reminder.steps.map((step, index) => `${index + 1}. ${step}`).join('\n')}\nA call that returns an error tells you what to change; correct it and call again instead of stopping.${openSpecSkill(context) === 'openspec-ff-change' ? ' If the change cannot be planned without a decision only the requester can make, return the result with confidence low and that question instead.' : ''}\n`
    : ''
  if (!isBuiltinRole(context.role)) return `Continue the same ${context.role} turn. Load ${openSpecSkill(context)} and execute its official scoped workflow, including instructions ${openSpecSkill(context) === 'openspec-ff-change' ? 'tasks' : 'apply'}. Respect workspace access ${openSpecPolicy(context).access} and artifact permission ${openSpecPolicy(context).artifacts}. Keep already-correct work. Return the originally requested result without starting another role.\n` + explicit

  return `The previous ${context.role} result cannot be accepted because you omitted the required official OpenSpec workflow. Do not merely resend the JSON. Continue this same role with the work already available. Load ${openSpecSkill(context)} using the scoped workflow tool (action=load_skill), consult status and instructions ${context.role === 'architect' ? 'tasks' : 'apply'}, and execute the complete returned skill procedure against the current artifacts and code. Reconcile your previous conclusions with that procedure; correct your report if necessary. Do not rerun the implementation or the host verification commands. ${context.role === 'reviewer' ? 'Stay read-only; do not modify code or artifacts.' : 'Keep already-correct work and respect the same frozen scope.'} Finish with the originally requested JSON report.
` + explicit
}

// The change a body of work makes, measured by the host from git rather than
// taken from an agent's own summary, and the default working directory of a
// command in a repository confined to a scope (a package inside a larger
// checkout: its commands run in the package, never at the checkout root).
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { pipelineStateDirectory, type PipelineContext, type PipelineRepository } from './checks.js'

export interface ChangedFile { path: string; status: 'added' | 'modified' | 'deleted' }
const AGENT_MEMORY = ['.claude', '.codex', '.gemini', '.kimi-code'].map(root => root + '/agent-memory')
const GENERATED = new Set(['node_modules', 'coverage', '.nyc_output', '.jest-cache', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.venv', 'venv', '.tox', '.gradle', '.cache', '.turbo'])
function gitEnv(): NodeJS.ProcessEnv {
  // An inherited GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE must not redirect the inspection.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')))
  return { ...env, GIT_OPTIONAL_LOCKS: '0', GIT_LITERAL_PATHSPECS: '1', GIT_TERMINAL_PROMPT: '0' }
}
function git(root: string, args: string[], allowFailure = false): { ok: boolean; stdout: string; overflow: boolean } {
  const result = spawnSync('git', ['-c', 'core.quotePath=false', '-c', 'core.fsmonitor=false', '-C', root, ...args], { env: gitEnv(), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true })
  const overflow = (result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOBUFS'
  const ok = !result.error && result.status === 0
  if (!ok && !allowFailure) throw new Error(`git ${args[0]} failed in ${root}: ${String(result.error?.message ?? result.stderr ?? '').trim().slice(0, 400)}`)
  return { ok, stdout: result.stdout ?? '', overflow }
}
/** A command without `cwd` runs in its repository's scope directory, never at the root of a larger checkout. */
export function withScopeDefault<T extends { repositoryId: string; cwd?: string }>(context: PipelineContext, command: T): T {
  if (command.cwd !== undefined) return command
  const scope = context.repositories.find(repo => repo.id === command.repositoryId)?.scope
  if (scope && scope.length > 1) throw new Error('Verification must name an explicit cwd for each selected code workspace')
  return scope?.length ? { ...command, cwd: scope[0] } : command
}
/** Untracked, non-ignored paths; a checkout with an enormous untracked tree reports directories instead of files. */
function untracked(root: string): string[] {
  const files = git(root, ['ls-files', '--others', '--exclude-standard', '-z'], true)
  if (files.ok) return files.stdout.split('\0').filter(Boolean)
  if (!files.overflow) git(root, ['ls-files', '--others', '--exclude-standard', '-z'])
  return git(root, ['ls-files', '--others', '--exclude-standard', '--directory', '-z']).stdout.split('\0').filter(Boolean)
}

/** `atStart`: recorded before any agent could write, so the untracked files listed then are not the work's. */
export interface BaseRecord { base: string; preexisting?: string[]; atStart?: true }
function baseFile(context: PipelineContext): string { return path.join(pipelineStateDirectory(context), 'change-base.json') }
/** The recorded base per repository id, read without recording anything. */
export function recordedChangeBases(context: PipelineContext): Record<string, BaseRecord> {
  try {
    const value = JSON.parse(readFileSync(baseFile(context), 'utf8')) as { schemaVersion?: number; repositories?: Record<string, BaseRecord> }
    if (value.schemaVersion !== 1 || !value.repositories || typeof value.repositories !== 'object') return {}
    return Object.fromEntries(Object.entries(value.repositories).filter(([, record]) => record && typeof record.base === 'string' && /^[a-f0-9]{40,64}$/.test(record.base))
      .map(([id, record]) => [id, { base: record.base, ...(Array.isArray(record.preexisting) ? { preexisting: record.preexisting.filter((item): item is string => typeof item === 'string') } : {}), ...(record.atStart === true ? { atStart: true as const } : {}) }]))
  } catch { return {} }
}
/** Host and runtime state and generated trees are never part of the code change. */
function ignored(file: string, fresh: boolean): boolean {
  if (file === '.specrails' || file.startsWith('.specrails/')) return true
  if (!fresh) return false
  return AGENT_MEMORY.some(root => file === root || file.startsWith(root + '/')) || file.split('/').some(segment => GENERATED.has(segment))
}

/** Every path that differs from the base: tracked edits (staged or not), deletions and new untracked files. */
export function repositoryChanges(repository: PipelineRepository, base: string): ChangedFile[] {
  const files = new Map<string, ChangedFile['status']>()
  const diff = git(repository.path, ['diff', '--name-status', '-z', '--no-renames', '--ignore-submodules=all', base, '--']).stdout.split('\0')
  for (let i = 0; i + 1 < diff.length; i += 2) {
    const status = diff[i]!, file = diff[i + 1]!
    if (!status || !file || ignored(file, false)) continue
    files.set(file, status.startsWith('A') ? 'added' : status.startsWith('D') ? 'deleted' : 'modified')
  }
  for (const file of untracked(repository.path)) {
    const relative = file.replace(/\/$/, '')
    if (!files.has(relative) && !ignored(relative, true)) files.set(file, 'added')
  }
  return [...files].map(([file, status]) => ({ path: file, status })).sort((a, b) => a.path.localeCompare(b.path))
}

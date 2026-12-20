import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { repositoryWorkingDirectory, validatePipelineContext, withinRepositoryScope, type PipelineContext } from './checks.js'
import { repositoryChanges, withScopeDefault } from './change-scope.js'

let root: string, checkout: string
function write(file: string, text: string): void { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, text) }
function git(args: string[]): string {
  const result = spawnSync('git', ['-C', checkout, ...args], { encoding: 'utf8' })
  if (result.status !== 0) throw new Error(result.stderr)
  return result.stdout.trim()
}
function context(scope?: unknown): PipelineContext {
  return validatePipelineContext({
    schemaVersion: 1, runId: 'scope-fixture', backlogRoot: path.join(root, 'workspace'), artifactRoot: checkout, artifactRepositoryId: 'app',
    repositories: [{ id: 'app', name: 'app', path: checkout, ...(scope === undefined ? {} : { scope }) }],
    ownership: { git: 'host', backlog: 'host', worktrees: 'host' },
    specs: [{ id: 1, title: 'Navigation', description: 'Fix the app navigation', repositoryIds: ['app'] }],
  })
}
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'change scope '))
  checkout = path.join(root, 'monorepo')
  mkdirSync(path.join(root, 'workspace'))
  write(path.join(checkout, 'package.json'), '{"scripts":{"test":"turbo run test"}}\n')
  write(path.join(checkout, 'yarn.lock'), '# root lock\n')
  write(path.join(checkout, '.yarnrc.yml'), 'npmAuthToken: "${NODE_AUTH_TOKEN}"\n')
  write(path.join(checkout, 'apps/app/package.json'), '{"scripts":{"test":"jest"}}\n')
  write(path.join(checkout, 'apps/app/src/nav.js'), 'module.exports = 1\n')
  write(path.join(checkout, 'apps/app/AGENTS.md'), '# App rules\nUse yarn test:app for focused tests.\n')
  write(path.join(checkout, 'apps/other/src/mappings.js'), 'module.exports = {}\n')
  spawnSync('git', ['init', '-q', checkout])
  git(['add', '.'])
  git(['-c', 'user.name=Scope', '-c', 'user.email=scope@example.invalid', 'commit', '-qm', 'baseline'])
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('repository scope in the execution context', () => {
  it('normalizes directories as spelled on disk, drops nested entries and treats the root as the whole checkout', () => {
    expect(context(['./apps/app/', 'apps/app/src']).repositories[0]!.scope).toEqual(['apps/app'])
    expect(context(['.']).repositories[0]!.scope).toBeUndefined()
    expect(context(['apps/other', 'apps/app']).repositories[0]!.scope).toEqual(['apps/other', 'apps/app'])
    if (process.platform === 'darwin' || process.platform === 'win32') expect(context(['Apps/App']).repositories[0]!.scope).toEqual(['apps/app'])
  })

  it.each([[[]], [['../outside']], [['/abs']], [['apps/missing']], [['apps/app/src/nav.js']], ['apps/app']])('rejects invalid scope %j', scope => {
    expect(() => context(scope)).toThrow(/scope/i)
  })

  it('rejects a symlinked scope directory', () => {
    symlinkSync(path.join(checkout, 'apps/app'), path.join(checkout, 'apps/link'), process.platform === 'win32' ? 'junction' : 'dir')
    expect(() => context(['apps/link'])).toThrow(/real directory/)
  })

  it('answers membership and the default working directory', () => {
    const repository = context(['apps/app']).repositories[0]!
    expect(withinRepositoryScope(repository, 'apps/app/src/nav.js')).toBe(true)
    expect(withinRepositoryScope(repository, 'apps/app')).toBe(true)
    expect(withinRepositoryScope(repository, 'apps/application/x.js')).toBe(false)
    expect(withinRepositoryScope(repository, '.yarnrc.yml')).toBe(false)
    expect(repositoryWorkingDirectory(repository)).toBe(path.join(realpathSync(checkout), 'apps', 'app'))
    expect(withinRepositoryScope(context().repositories[0]!, '.yarnrc.yml')).toBe(true)
  })
})

describe('commands and changes in a scoped repository', () => {
  it('runs a command without cwd in the scope directory and keeps an explicit cwd', () => {
    const scoped = context(['apps/app'])
    expect(withScopeDefault(scoped, { repositoryId: 'app', command: 'yarn', args: ['test'] })).toMatchObject({ cwd: 'apps/app' })
    expect(withScopeDefault(scoped, { repositoryId: 'app', command: 'yarn', args: ['test'], cwd: 'apps/app/src' })).toMatchObject({ cwd: 'apps/app/src' })
    expect(withScopeDefault(context(), { repositoryId: 'app', command: 'yarn', args: ['test'] })).not.toHaveProperty('cwd')
    expect(() => withScopeDefault(context(['apps/app', 'apps/other']), { repositoryId: 'app', command: 'yarn', args: ['test'] })).toThrow(/explicit cwd/)
  })

  it('measures the change from git against a base, without host state or generated trees', () => {
    const base = git(['rev-parse', 'HEAD'])
    write(path.join(checkout, 'apps/app/src/nav.js'), 'module.exports = 2\n')
    write(path.join(checkout, 'apps/app/src/new.js'), 'module.exports = 3\n')
    write(path.join(checkout, '.specrails/state.json'), '{}')
    write(path.join(checkout, 'apps/app/node_modules/x/index.js'), '')
    rmSync(path.join(checkout, 'apps/other/src/mappings.js'))
    expect(repositoryChanges(context().repositories[0]!, base)).toEqual([
      { path: 'apps/app/src/nav.js', status: 'modified' },
      { path: 'apps/app/src/new.js', status: 'added' },
      { path: 'apps/other/src/mappings.js', status: 'deleted' },
    ])
  })
})

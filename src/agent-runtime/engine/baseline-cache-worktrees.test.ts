import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { baselineInputIdentity, candidateContentIdentity, candidateManifest, candidateManifestHash, fingerprintCandidate, validatePipelineContext, type CandidateScope, type PipelineContext, type VerificationCommand } from '../../pipeline/pipeline-state.js'
import type { RuntimeConfig } from '../executor-types.js'
import { ExecutorRegistry } from '../executors.js'
import { validateWorkflowDefinition } from './definition-validator.js'
import { validationPieceRegistry } from './pieces/index.js'
import { createRun, definitionRunDirectory } from './runs.js'
import { statusRun } from './run-status.js'

// The baseline cache across real git worktrees, on the real engine and the real project store: a host
// that gives every run its own worktree must find the baseline another run measured on the same commit
// and the same files, and must never be served one measured on anything else. The candidate hash digests
// the checkout path, so the cache is keyed and compared on `baselineInputIdentity` instead: the
// checkout-independent content of the candidate (`candidateContentIdentity`) plus what the checks can
// read and the candidate does not name (git-ignored local files, the state of submodules).
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
const timeout = process.platform === 'win32' ? 240_000 : 120_000
const git = (repository: string, ...args: string[]): string => execFileSync('git', ['-C', repository, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', '-c', 'protocol.file.allow=always', ...args], { encoding: 'utf8' }).trim()

interface Baseline { valid: boolean; candidateHash: string; baseline: boolean; baselineCache?: string; baselineNote: string; baselineFacts: { status: string; source: string; candidateHash: string; commands: Array<{ classification: string }> } }

/** A project of one or more repositories; the first main checkout holds the project store, every run works in worktrees. */
function project(repositoryIds: string[] = ['repo'], prepare: (main: string, id: string) => void = () => {}) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'baseline worktrees '))); roots.push(root)
  const executions = path.join(root, 'executions.log')
  const main = (id: string): string => path.join(root, 'main', id)
  for (const id of repositoryIds) {
    mkdirSync(main(id), { recursive: true })
    git(main(id), 'init', '-q')
    writeFileSync(path.join(main(id), 'code.cjs'), 'module.exports = 2\n')
    // The same bytes in every checkout: a machine-wide autocrlf (Windows) would rewrite the worktrees' files only.
    writeFileSync(path.join(main(id), '.gitattributes'), '* -text\n')
    // The configured check leaves a line every time it really executes.
    writeFileSync(path.join(main(id), 'check.cjs'), 'if (require("./code.cjs") !== 2) process.exit(9)\nrequire("node:fs").appendFileSync(process.argv[2], process.argv[3] + "\\n")\n')
    writeFileSync(path.join(main(id), '.gitignore'), '.specrails/\nignored/\nnode_modules/\n')
    prepare(main(id), id)
    git(main(id), 'add', '-A'); git(main(id), 'commit', '-qm', 'base')
  }
  /** One worktree per repository, all under `<root>/worktrees/<name>/`. */
  const worktrees = (name: string): Record<string, string> => Object.fromEntries(repositoryIds.map(id => {
    const target = path.join(root, 'worktrees', name, id)
    git(main(id), 'worktree', 'add', '-q', '--detach', target, 'HEAD')
    return [id, realpathSync(target)]
  }))
  const check = (id: string, ...extra: string[]): VerificationCommand => ({ repositoryId: id, command: process.execPath, args: ['check.cjs', executions, id, ...extra] })
  const role = { provider: 'fixture' }
  const config = (verification: VerificationCommand[] = repositoryIds.map(id => check(id))): RuntimeConfig => ({ schemaVersion: 1, enabled: true, providers: [], agents: { architect: role, developer: role, reviewer: role }, verification })
  const published = validateWorkflowDefinition({ schemaVersion: 1, id: 'baseline-cache', title: 'Baseline cache', journal: 'ledger-only', change: 'none', roles: [], entry: 'baseline', maxTransitions: 10, delivery: { requiresVerified: false },
    nodes: {
      baseline: { kind: 'verify', params: { commands: 'configured', baseline: true }, ends: { pass: 'done', fail: 'done', failed: 'stop' } },
      done: { kind: 'end', params: { outcome: 'success' }, ends: {} },
      stop: { kind: 'end', params: { outcome: 'failure', reason: 'The baseline could not be measured' }, ends: {} },
    } }, validationPieceRegistry(), {})
  if (!published.ok) throw new Error(JSON.stringify(published.errors))
  const context = (runId: string, checkouts: Record<string, string>): PipelineContext => validatePipelineContext({ schemaVersion: 1, runId, backlogRoot: main(repositoryIds[0]!), artifactRoot: checkouts[repositoryIds[0]!]!, artifactRepositoryId: repositoryIds[0]!,
    repositories: repositoryIds.map(id => ({ id, name: id, path: checkouts[id]! })), ownership: { git: 'host', backlog: 'host', worktrees: 'host' },
    specs: [{ id: 1, title: 'Anything', description: 'The baseline runs before any plan.' }] })
  let runs = 0
  /** One run in its own checkouts and under its own run id, as a host launches a ticket. */
  const run = async (checkouts: Record<string, string>, runConfig: RuntimeConfig = config()): Promise<Baseline> => {
    const runContext = context(`baseline-run-${++runs}`, checkouts)
    const registry = new ExecutorRegistry().register('fixture', { async execute() { throw new Error('The baseline must not call a provider') } })
    const result = await createRun({ context: runContext, config: runConfig, definition: published.definition, registry })
    expect(result.state.status, JSON.stringify(result.completion)).toBe('succeeded')
    const output = (await statusRun(definitionRunDirectory(runContext), false)).state.scopes.find(scope => scope.nodePath === 'baseline')?.output
    expect(output, 'the baseline node committed no output').toBeDefined()
    return output as unknown as Baseline
  }
  const executed = (): string[] => existsSync(executions) ? readFileSync(executions, 'utf8').trim().split('\n').filter(Boolean) : []
  const scope = (checkouts: Record<string, string>): CandidateScope => ({ context: context('scope-only-run', checkouts), scopeHash: 'scope', artifactExclusions: [] })
  return { root, main, worktrees, check, config, run, executed, scope }
}
const measured = { valid: true, baseline: true, baselineCache: 'stored', baselineFacts: { status: 'green', source: 'executed' } }
const restated = { valid: true, baseline: true, baselineCache: 'hit', baselineFacts: { status: 'green', source: 'cache' } }

describe('the content identity a baseline is keyed on', () => {
  it('is the same in two worktrees of one commit, where the candidate hash is not', () => {
    const p = project()
    const one = p.scope(p.worktrees('ticket-1')), two = p.scope(p.worktrees('ticket-2'))
    expect(fingerprintCandidate(one)).not.toBe(fingerprintCandidate(two))
    const identity = candidateContentIdentity(one)
    expect(identity).toMatch(/^[a-f0-9]{64}$/)
    expect(candidateContentIdentity(two)).toBe(identity)
    // The main checkout is one more checkout of the same commit.
    expect(candidateContentIdentity(p.scope({ repo: p.main('repo') }))).toBe(identity)
  })

  it('differs for any tracked or untracked content difference and for another commit, and ignores what the candidate ignores', () => {
    const p = project()
    const base = candidateContentIdentity(p.scope(p.worktrees('base')))!
    const other = (name: string, change: (directory: string) => void): string | null => { const checkouts = p.worktrees(name); change(checkouts.repo!); return candidateContentIdentity(p.scope(checkouts)) }
    const differing = [
      other('modified', directory => writeFileSync(path.join(directory, 'code.cjs'), 'module.exports = 2 // edited\n')),
      other('untracked', directory => writeFileSync(path.join(directory, 'new.cjs'), 'module.exports = 3\n')),
      other('removed', directory => rmSync(path.join(directory, 'code.cjs'))),
      other('renamed', directory => { writeFileSync(path.join(directory, 'moved.cjs'), readFileSync(path.join(directory, 'code.cjs'))); rmSync(path.join(directory, 'code.cjs')) }),
      other('staged', directory => { writeFileSync(path.join(directory, 'staged.cjs'), 'module.exports = 4\n'); git(directory, 'add', 'staged.cjs') }),
      other('committed', directory => { writeFileSync(path.join(directory, 'extra.cjs'), 'module.exports = 5\n'); git(directory, 'add', '-A'); git(directory, 'commit', '-qm', 'another base') }),
      // The same files on another commit are another base: what a check reads from history is not in the files.
      other('empty-commit', directory => git(directory, 'commit', '-q', '--allow-empty', '-m', 'same tree, another commit')),
      ...(process.platform === 'win32' ? [] : [other('mode', directory => chmodSync(path.join(directory, 'check.cjs'), 0o755))]),
    ]
    for (const identity of differing) expect(identity).toMatch(/^[a-f0-9]{64}$/)
    expect(new Set([base, ...differing]).size).toBe(differing.length + 1)
    // Ignored files are not candidate content in any checkout (the candidate hash does not see them either).
    expect(other('ignored', directory => { mkdirSync(path.join(directory, 'ignored')); writeFileSync(path.join(directory, 'ignored', 'cache.bin'), 'x') })).toBe(base)
  })

  it('names every repository of the context: a difference in any one of them is another identity', () => {
    const p = project(['api', 'web'])
    const base = candidateContentIdentity(p.scope(p.worktrees('base')))!
    expect(candidateContentIdentity(p.scope(p.worktrees('same')))).toBe(base)
    const changed = p.worktrees('web-changed')
    writeFileSync(path.join(changed.web!, 'code.cjs'), 'module.exports = 2 // web only\n')
    expect(candidateContentIdentity(p.scope(changed))).not.toBe(base)
    // The same files under the other repository id are not the same project content.
    const swapped = p.worktrees('swapped')
    writeFileSync(path.join(swapped.api!, 'only-api.cjs'), '')
    const apiOnly = candidateContentIdentity(p.scope(swapped))
    expect(apiOnly).not.toBe(base)
    expect(candidateContentIdentity(p.scope({ api: swapped.web!, web: swapped.api! }))).not.toBe(apiOnly)
  })

  it('is not computed for a manifest of another context, and a repository without a commit is its own base', () => {
    const p = project()
    const one = p.scope(p.worktrees('ticket-1')), two = p.scope(p.worktrees('ticket-2'))
    // A manifest read in another checkout does not describe this one.
    expect(candidateContentIdentity(one, candidateManifest(two))).toBeNull()
    expect(candidateManifestHash(candidateManifest(one))).toBe(fingerprintCandidate(one))
    const fresh = (name: string): CandidateScope => { const directory = path.join(p.root, name); mkdirSync(directory); git(directory, 'init', '-q'); writeFileSync(path.join(directory, 'a.txt'), 'a'); return p.scope({ repo: realpathSync(directory) }) }
    const unborn = candidateContentIdentity(fresh('fresh-1'))
    expect(unborn).toMatch(/^[a-f0-9]{64}$/)
    expect(candidateContentIdentity(fresh('fresh-2'))).toBe(unborn)
    const committed = fresh('fresh-3')
    git(committed.context.repositories[0]!.path, 'add', '-A'); git(committed.context.repositories[0]!.path, 'commit', '-qm', 'first')
    expect(candidateContentIdentity(committed)).not.toBe(unborn)
  })
})

describe('the baseline cache between worktrees', () => {
  it('restates in a second worktree of the same commit what the first one measured, under that checkout\'s own candidate hash', async () => {
    const p = project()
    const first = await p.run(p.worktrees('ticket-1'))
    expect(first).toMatchObject(measured)
    const ranOnce = p.executed()
    expect(ranOnce).toEqual(['repo'])
    const second = await p.run(p.worktrees('ticket-2'))
    expect(second).toMatchObject(restated)
    expect(p.executed()).toEqual(ranOnce)
    expect(second.baselineNote).toBe(first.baselineNote)
    // The two checkouts keep their own candidate hashes; the restated facts name the second one's.
    expect(second.candidateHash).not.toBe(first.candidateHash)
    expect(second.baselineFacts.candidateHash).toBe(second.candidateHash)
    expect(first.baselineFacts.candidateHash).toBe(first.candidateHash)
  }, timeout)

  it('measures again when a tracked file is modified, and that result is not served to an unmodified worktree', async () => {
    const p = project()
    expect(await p.run(p.worktrees('ticket-1'))).toMatchObject(measured)
    const modified = p.worktrees('ticket-2')
    writeFileSync(path.join(modified.repo!, 'code.cjs'), 'module.exports = 2 // edited\n')
    expect(await p.run(modified)).toMatchObject(measured)
    expect(p.executed()).toHaveLength(2)
    // A third, unmodified worktree is served the first baseline; a fourth with the same edit is served the second.
    expect(await p.run(p.worktrees('ticket-3'))).toMatchObject(restated)
    const sameEdit = p.worktrees('ticket-4')
    writeFileSync(path.join(sameEdit.repo!, 'code.cjs'), 'module.exports = 2 // edited\n')
    expect(await p.run(sameEdit)).toMatchObject(restated)
    expect(p.executed()).toHaveLength(2)
  }, timeout)

  it('never serves a green baseline to a worktree whose content makes the check fail', async () => {
    const p = project()
    expect(await p.run(p.worktrees('ticket-1'))).toMatchObject(measured)
    const broken = p.worktrees('ticket-2')
    writeFileSync(path.join(broken.repo!, 'code.cjs'), 'module.exports = 3\n')
    const result = await p.run(broken)
    expect(result).toMatchObject({ valid: false, baselineCache: 'stored', baselineFacts: { status: 'red', source: 'executed', commands: [{ classification: 'preexisting' }] } })
  }, timeout)

  it('measures again when an untracked file is added', async () => {
    const p = project()
    expect(await p.run(p.worktrees('ticket-1'))).toMatchObject(measured)
    const added = p.worktrees('ticket-2')
    writeFileSync(path.join(added.repo!, 'new.cjs'), 'module.exports = 3\n')
    expect(await p.run(added)).toMatchObject(measured)
    expect(p.executed()).toHaveLength(2)
  }, timeout)

  it('measures again on another commit, with other files or with the very same files', async () => {
    const p = project()
    expect(await p.run(p.worktrees('ticket-1'))).toMatchObject(measured)
    const committed = p.worktrees('ticket-2')
    writeFileSync(path.join(committed.repo!, 'extra.cjs'), 'module.exports = 5\n')
    git(committed.repo!, 'add', '-A'); git(committed.repo!, 'commit', '-qm', 'another base')
    expect(await p.run(committed)).toMatchObject(measured)
    const sameTree = p.worktrees('ticket-3')
    git(sameTree.repo!, 'commit', '-q', '--allow-empty', '-m', 'same tree, another commit')
    expect(await p.run(sameTree)).toMatchObject(measured)
    expect(p.executed()).toHaveLength(3)
  }, timeout)

  it('measures again under a different plan', async () => {
    const p = project()
    expect(await p.run(p.worktrees('ticket-1'))).toMatchObject(measured)
    expect(await p.run(p.worktrees('ticket-2'), p.config([p.check('repo', '--another-plan')]))).toMatchObject(measured)
    expect(p.executed()).toHaveLength(2)
    // Each plan finds its own baseline afterwards.
    expect(await p.run(p.worktrees('ticket-3'), p.config([p.check('repo', '--another-plan')]))).toMatchObject(restated)
    expect(await p.run(p.worktrees('ticket-4'))).toMatchObject(restated)
    expect(p.executed()).toHaveLength(2)
  }, timeout)

  it('covers every repository of a multi-repository run: all the same is a hit, one of them different is a miss', async () => {
    const p = project(['api', 'web'])
    expect(await p.run(p.worktrees('ticket-1'))).toMatchObject(measured)
    expect(p.executed().sort()).toEqual(['api', 'web'])
    expect(await p.run(p.worktrees('ticket-2'))).toMatchObject(restated)
    expect(p.executed()).toHaveLength(2)
    const changed = p.worktrees('ticket-3')
    writeFileSync(path.join(changed.web!, 'notes.txt'), 'only the second repository differs\n')
    expect(await p.run(changed)).toMatchObject(measured)
    expect(p.executed()).toHaveLength(4)
  }, timeout)
})

describe('the identity of what a check can read beyond the candidate', () => {
  const HEX = /^[a-f0-9]{64}$/
  it('is shared by fresh worktrees and differs for any git-ignored file that differs, is added or is removed', () => {
    const p = project()
    const base = baselineInputIdentity(p.scope(p.worktrees('base')))!
    expect(base).toMatch(HEX)
    expect(baselineInputIdentity(p.scope(p.worktrees('same')))).toBe(base)
    const other = (name: string, change: (directory: string) => void): string | null => { const checkouts = p.worktrees(name); change(checkouts.repo!); return baselineInputIdentity(p.scope(checkouts)) }
    const local = (content: string, file = '.env') => (directory: string): void => { mkdirSync(path.join(directory, 'ignored', path.dirname(file)), { recursive: true }); writeFileSync(path.join(directory, 'ignored', file), content) }
    const differing = [
      other('env', local('TOKEN=1\n')),
      other('env-other', local('TOKEN=2\n')),
      other('env-empty', local('')),
      other('env-elsewhere', local('TOKEN=1\n', 'local/.env')),
      ...(process.platform === 'win32' ? [] : [
        other('env-mode', directory => { local('TOKEN=1\n')(directory); chmodSync(path.join(directory, 'ignored', '.env'), 0o755) }),
        other('env-link', directory => { local('TOKEN=1\n', 'real.env')(directory); symlinkSync('real.env', path.join(directory, 'ignored', '.env')) }),
        other('env-dangling', directory => { mkdirSync(path.join(directory, 'ignored')); symlinkSync('missing.env', path.join(directory, 'ignored', '.env')) }),
      ]),
      // What the candidate names still counts.
      other('untracked', directory => writeFileSync(path.join(directory, 'new.cjs'), 'module.exports = 3\n')),
    ]
    for (const identity of differing) expect(identity).toMatch(HEX)
    expect(new Set([base, ...differing]).size).toBe(differing.length + 1)
    // The same ignored file in another checkout is the same input.
    expect(other('env-again', local('TOKEN=1\n'))).toBe(differing[0])
    // The candidate content identity does not see any of it.
    const withEnv = p.worktrees('content-only'); local('TOKEN=1\n')(withEnv.repo!)
    expect(candidateContentIdentity(p.scope(withEnv))).toBe(candidateContentIdentity(p.scope(p.worktrees('content-base'))))
  })

  it('leaves out dependency trees, tool caches, agent memory and the engine\'s own state, as the candidate does', () => {
    const p = project()
    const base = baselineInputIdentity(p.scope(p.worktrees('base')))!
    const noisy = p.worktrees('noisy').repo!
    const write = (file: string): void => { mkdirSync(path.dirname(path.join(noisy, file)), { recursive: true }); writeFileSync(path.join(noisy, file), 'generated ' + file) }
    for (const file of ['node_modules/dependency/index.js', 'ignored/node_modules/dependency/index.js', 'ignored/.cache/tool.bin', '.specrails/agent-memory/notes.md', '.specrails/pipeline/another-run/state.json', '.specrails/engine-store.sqlite', '.specrails/engine-store.sqlite-wal', '.specrails/runtime/pipeline-state.mjs']) write(file)
    expect(baselineInputIdentity(p.scope({ repo: noisy }))).toBe(base)
    // Anything else under an ignored engine directory is a local file like any other.
    write('.specrails/local-settings.json')
    expect(baselineInputIdentity(p.scope({ repo: noisy }))).not.toBe(base)
  })

  it('is not computed beyond its bounds or for an ignored entry that is not a regular file', () => {
    const p = project()
    const many = p.worktrees('many')
    mkdirSync(path.join(many.repo!, 'ignored'))
    for (const name of ['a', 'b', 'c']) writeFileSync(path.join(many.repo!, 'ignored', name), '1234')
    const scope = p.scope(many)
    expect(baselineInputIdentity(scope, undefined, { entries: 3, bytes: 12 })).toMatch(HEX)
    expect(baselineInputIdentity(scope, undefined, { entries: 2, bytes: 12 })).toBeNull()
    expect(baselineInputIdentity(scope, undefined, { entries: 3, bytes: 11 })).toBeNull()
    expect(baselineInputIdentity(scope)).toMatch(HEX)
    if (process.platform === 'win32') return
    // A link back into the checkout has no end.
    const linked = p.worktrees('linked')
    mkdirSync(path.join(linked.repo!, 'ignored'))
    symlinkSync(linked.repo!, path.join(linked.repo!, 'ignored', 'tree'))
    expect(baselineInputIdentity(p.scope(linked))).toBeNull()
    expect(candidateContentIdentity(p.scope(linked))).toMatch(HEX)
  })

  it.skipIf(process.platform === 'win32')('names a linked directory by the tree behind it: worktrees that link the same shared files share it', () => {
    const p = project()
    const shared = path.join(p.root, 'shared framework')
    mkdirSync(path.join(shared, 'commands'), { recursive: true })
    writeFileSync(path.join(shared, 'commands', 'run.md'), 'one')
    const linking = (name: string): CandidateScope => { const checkouts = p.worktrees(name); mkdirSync(path.join(checkouts.repo!, 'ignored')); symlinkSync(shared, path.join(checkouts.repo!, 'ignored', 'framework')); return p.scope(checkouts) }
    const one = linking('ticket-1'), two = linking('ticket-2')
    const identity = baselineInputIdentity(one)
    expect(identity).toMatch(HEX)
    expect(baselineInputIdentity(two)).toBe(identity)
    expect(identity).not.toBe(baselineInputIdentity(p.scope(p.worktrees('plain'))))
    // The linked tree counts against the bounds like any other local input.
    expect(baselineInputIdentity(one, undefined, { entries: 2, bytes: 1024 })).toBeNull()
    expect(baselineInputIdentity(one, undefined, { entries: 3, bytes: 2 })).toBeNull()
    // What the link resolves to is the input: another shared content is another identity, in every worktree that links it.
    writeFileSync(path.join(shared, 'commands', 'run.md'), 'two')
    const changed = baselineInputIdentity(one)
    expect(changed).toMatch(HEX)
    expect(changed).not.toBe(identity)
    expect(baselineInputIdentity(two)).toBe(changed)
  })
})

describe('the baseline cache and what the candidate does not name', () => {
  const needsLocalFile = 'const fs = require("node:fs")\nfs.appendFileSync(process.argv[2], process.argv[3] + "\\n")\nif (!fs.existsSync("ignored/.env")) { console.error("FAIL config.test.js > needs local configuration"); process.exit(1) }\n'
  const failing = { valid: false, baseline: true, baselineCache: 'stored', baselineFacts: { status: 'red', source: 'executed', commands: [{ classification: 'preexisting' }] } }
  const withLocalFile = (checkouts: Record<string, string>): Record<string, string> => { mkdirSync(path.join(checkouts.repo!, 'ignored')); writeFileSync(path.join(checkouts.repo!, 'ignored', '.env'), 'TOKEN=1\n'); return checkouts }

  it('never serves a baseline measured with a git-ignored local file to a worktree without it', async () => {
    const p = project(['repo'], main => writeFileSync(path.join(main, 'check.cjs'), needsLocalFile))
    expect(await p.run(withLocalFile(p.worktrees('with-1')))).toMatchObject(measured)
    expect(p.executed()).toHaveLength(1)
    // The same commit without the file: the check really runs there (twice: a red result is confirmed), and it fails.
    const without = await p.run(p.worktrees('without-1'))
    expect(without).toMatchObject(failing)
    expect(without.baselineNote).toContain('fails on the unchanged code')
    expect(p.executed()).toHaveLength(3)
    // Each state finds its own baseline afterwards.
    expect(await p.run(withLocalFile(p.worktrees('with-2')))).toMatchObject(restated)
    expect(await p.run(p.worktrees('without-2'))).toMatchObject({ valid: false, baselineCache: 'hit', baselineFacts: { status: 'red', source: 'cache' } })
    expect(p.executed()).toHaveLength(3)
  }, timeout)

  it('never serves a baseline measured without a git-ignored local file to a worktree that has it', async () => {
    const p = project(['repo'], main => writeFileSync(path.join(main, 'check.cjs'), needsLocalFile))
    expect(await p.run(p.worktrees('without-1'))).toMatchObject(failing)
    expect(p.executed()).toHaveLength(2)
    const present = await p.run(withLocalFile(p.worktrees('with-1')))
    expect(present).toMatchObject(measured)
    expect(present.baselineNote).toBe('The configured check passes on the unchanged code.')
    expect(p.executed()).toHaveLength(3)
    // Another content of the same file is another input.
    const edited = p.worktrees('with-2'); mkdirSync(path.join(edited.repo!, 'ignored')); writeFileSync(path.join(edited.repo!, 'ignored', '.env'), 'TOKEN=2\n')
    expect(await p.run(edited)).toMatchObject(measured)
    expect(p.executed()).toHaveLength(4)
  }, timeout)

  it('keeps what a check writes under an ignored path as its result: a fresh worktree is served, the checkout that now holds the output is measured again', async () => {
    const p = project(['repo'], main => writeFileSync(path.join(main, 'check.cjs'), 'const fs = require("node:fs")\nfs.appendFileSync(process.argv[2], process.argv[3] + "\\n")\nfs.mkdirSync("ignored", { recursive: true })\nfs.writeFileSync("ignored/build.txt", "built")\n'))
    const first = p.worktrees('ticket-1')
    expect(await p.run(first)).toMatchObject(measured)
    expect(existsSync(path.join(first.repo!, 'ignored', 'build.txt'))).toBe(true)
    expect(await p.run(p.worktrees('ticket-2'))).toMatchObject(restated)
    expect(p.executed()).toHaveLength(1)
    expect(await p.run(first)).toMatchObject(measured)
    expect(p.executed()).toHaveLength(2)
  }, timeout)

  it('serves the main checkout too, whose engine state is not an input', async () => {
    const p = project()
    expect(await p.run(p.worktrees('ticket-1'))).toMatchObject(measured)
    expect(existsSync(path.join(p.main('repo'), '.specrails'))).toBe(true)
    expect(await p.run({ repo: p.main('repo') })).toMatchObject(restated)
    expect(p.executed()).toHaveLength(1)
  }, timeout)

  it.skipIf(process.platform === 'win32')('shares a baseline whose check is an executable inside the repository', async () => {
    const p = project(['repo'], main => { writeFileSync(path.join(main, 'check.sh'), '#!/bin/sh\necho "$2" >> "$1"\n'); chmodSync(path.join(main, 'check.sh'), 0o755) })
    const config = p.config([{ repositoryId: 'repo', command: './check.sh', args: [path.join(p.root, 'executions.log'), 'repo'] }])
    const first = p.worktrees('ticket-1'), second = p.worktrees('ticket-2')
    // Each checkout wrote its own copy of the file at its own moment.
    utimesSync(path.join(first.repo!, 'check.sh'), new Date('2020-01-01T00:00:00Z'), new Date('2020-01-01T00:00:00Z'))
    expect(await p.run(first, config)).toMatchObject(measured)
    expect(await p.run(second, config)).toMatchObject(restated)
    expect(p.executed()).toEqual(['repo'])
    // Another script under the same name is another candidate and another executable.
    const edited = p.worktrees('ticket-3')
    writeFileSync(path.join(edited.repo!, 'check.sh'), '#!/bin/sh\necho "$2" >> "$1"\nexit 0\n')
    expect(await p.run(edited, config)).toMatchObject(measured)
    expect(p.executed()).toHaveLength(2)
  }, timeout)

  it('tells a populated submodule from one a new worktree left empty', async () => {
    const library = realpathSync(mkdtempSync(path.join(tmpdir(), 'baseline submodule '))); roots.push(library)
    git(library, 'init', '-q'); writeFileSync(path.join(library, '.gitattributes'), '* -text\n'); writeFileSync(path.join(library, 'lib.cjs'), 'module.exports = 2\n'); git(library, 'add', '-A'); git(library, 'commit', '-qm', 'library')
    const p = project(['repo'], main => {
      git(main, 'submodule', 'add', '-q', library, 'vendor')
      writeFileSync(path.join(main, 'check.cjs'), 'require("node:fs").appendFileSync(process.argv[2], process.argv[3] + "\\n")\nrequire("./vendor/lib.cjs")\n')
    })
    const populatedMain = { repo: p.main('repo') }, empty = p.worktrees('empty-1')
    expect(existsSync(path.join(populatedMain.repo, 'vendor', 'lib.cjs'))).toBe(true)
    expect(existsSync(path.join(empty.repo!, 'vendor', 'lib.cjs'))).toBe(false)
    // The candidate hash names the commit either way; across checkouts the two are different content.
    expect(candidateContentIdentity(p.scope(populatedMain))).toMatch(/^[a-f0-9]{64}$/)
    expect(candidateContentIdentity(p.scope(empty))).not.toBe(candidateContentIdentity(p.scope(populatedMain)))
    expect(await p.run(populatedMain)).toMatchObject(measured)
    expect(p.executed()).toHaveLength(1)
    // The worktree cannot pass: it is measured, not told that the check passes.
    expect(await p.run(empty)).toMatchObject({ valid: false, baselineCache: 'stored', baselineFacts: { status: 'red', source: 'executed' } })
    expect(p.executed()).toHaveLength(3)
    // Two empty worktrees are the same content; a worktree that populated the submodule is the main checkout's.
    expect(await p.run(p.worktrees('empty-2'))).toMatchObject({ valid: false, baselineCache: 'hit', baselineFacts: { status: 'red', source: 'cache' } })
    const populated = p.worktrees('populated')
    git(populated.repo!, 'submodule', 'update', '-q', '--init')
    expect(await p.run(populated)).toMatchObject(restated)
    expect(p.executed()).toHaveLength(3)
    // A submodule checkout with a file its commit does not name has no identity: measured, nothing kept or served.
    const dirty = p.worktrees('dirty')
    git(dirty.repo!, 'submodule', 'update', '-q', '--init')
    writeFileSync(path.join(dirty.repo!, 'vendor', 'local.cjs'), 'module.exports = 9\n')
    expect(baselineInputIdentity(p.scope(dirty))).toBeNull()
    const unkeyed = await p.run(dirty)
    expect(unkeyed).toMatchObject({ valid: true, baselineFacts: { status: 'green', source: 'executed' } })
    expect(unkeyed).not.toHaveProperty('baselineCache')
    expect(p.executed()).toHaveLength(4)
    // So does an empty submodule directory that is not empty.
    const stray = p.worktrees('stray')
    mkdirSync(path.join(stray.repo!, 'vendor'), { recursive: true }); writeFileSync(path.join(stray.repo!, 'vendor', 'lib.cjs'), 'module.exports = 2\n')
    expect(baselineInputIdentity(p.scope(stray))).toBeNull()
  }, timeout)
})

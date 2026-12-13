import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { admitVerificationProposals, packageScriptOf, runsRepositoryScript, shebangInterpreter } from './verification-proposals.js'
import type { PipelineContext } from '../pipeline/pipeline-state.js'

describe('packageScriptOf', () => {
  it('names the one script a package-manager command runs', () => {
    expect(packageScriptOf({ command: 'npm', args: ['test'] })).toBe('test')
    expect(packageScriptOf({ command: 'npm', args: ['run', 'test:e2e'] })).toBe('test:e2e')
    expect(packageScriptOf({ command: 'npm', args: ['run-script', 'build'] })).toBe('build')
    expect(packageScriptOf({ command: 'pnpm', args: ['run', 'e2e'] })).toBe('e2e')
    expect(packageScriptOf({ command: 'pnpm', args: ['e2e'] })).toBe('e2e')
    expect(packageScriptOf({ command: 'yarn', args: ['test:e2e'] })).toBe('test:e2e')
  })
  it('rejects anything else: extra arguments, other tools, flags, bare installs', () => {
    expect(packageScriptOf({ command: 'npm', args: ['run', 'e2e', '--', '--grep', 'x'] })).toBeUndefined()
    expect(packageScriptOf({ command: 'npm', args: ['install'] })).toBeUndefined()
    expect(packageScriptOf({ command: 'npm', args: ['test', '--watch'] })).toBeUndefined()
    expect(packageScriptOf({ command: 'npx', args: ['playwright', 'test'] })).toBeUndefined()
    expect(packageScriptOf({ command: 'yarn', args: ['--version'] })).toBeUndefined()
    expect(packageScriptOf({ command: 'sh', args: ['-c', 'npm test'] })).toBeUndefined()
  })
})

describe('repository script proposals next to configured checks', () => {
  // The deckdex-mtg shape: pytest is configured, the change adds a real-container startup check.
  const repo = () => {
    const root = mkdtempSync(path.join(tmpdir(), 'proposals-'))
    mkdirSync(path.join(root, 'scripts'))
    writeFileSync(path.join(root, 'scripts/check_backend_startup.py'), 'print("ok")\n')
    return root
  }
  const configured = (root: string) => [{ repositoryId: 'app', command: '.venv/bin/python', args: ['-m', 'pytest'], cwd: root }]
  const context = (root: string) => ({ repositories: [{ id: 'app', name: 'App', path: root }] }) as unknown as PipelineContext

  it('admits a file the repository holds, run by a plain interpreter', () => {
    const root = repo()
    try {
      const proposals = [
        { repositoryId: 'app', command: 'python3.11', args: ['scripts/check_backend_startup.py', '--diagnose-baseline'] },
        { repositoryId: 'app', command: 'python3.11', args: ['scripts/check_backend_startup.py'] },
      ]
      // Acceptance scripts get the 60-minute limit; the configured tests keep the ordinary default.
      expect(admitVerificationProposals(context(root), configured(root), proposals, command => command)).toEqual(proposals.map(proposal => ({ ...proposal, timeoutMs: 60 * 60_000 })))
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('still refuses arbitrary commands, inline code, missing files and paths outside the repository', () => {
    const root = repo()
    try {
      const refused = [
        { repositoryId: 'app', command: 'docker', args: ['compose', 'up'] },
        { repositoryId: 'app', command: 'python3', args: ['-c', 'import os'] },
        { repositoryId: 'app', command: 'bash', args: ['scripts/missing.sh'] },
        { repositoryId: 'app', command: 'python3', args: ['../outside.py'] },
        { repositoryId: 'app', command: 'python3', args: ['/etc/passwd'] },
        { repositoryId: 'app', command: 'curl', args: ['scripts/check_backend_startup.py'] },
      ]
      expect(admitVerificationProposals(context(root), configured(root), refused, command => command)).toEqual([])
      expect(runsRepositoryScript(root, { command: '.venv/bin/python', args: ['scripts/check_backend_startup.py'] })).toBe(true)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})

it('keeps the ordinary limit for package scripts and an explicit timeout', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'proposals-'))
  try {
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { 'test:e2e': 'playwright test' } }))
    writeFileSync(path.join(root, 'check.sh'), 'exit 0\n')
    const context = { repositories: [{ id: 'app', name: 'App', path: root }] } as unknown as PipelineContext
    const configured = [{ repositoryId: 'app', command: 'npm', args: ['test'] }]
    expect(admitVerificationProposals(context, configured, [{ repositoryId: 'app', command: 'npm', args: ['run', 'test:e2e'] }, { repositoryId: 'app', command: 'bash', args: ['check.sh'], timeoutMs: 120_000 }], command => command))
      .toEqual([{ repositoryId: 'app', command: 'npm', args: ['run', 'test:e2e'] }, { repositoryId: 'app', command: 'bash', args: ['check.sh'], timeoutMs: 120_000 }])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

describe('toolchain checks next to configured checks', () => {
  // The shapes that stalled real runs: a Swift package whose acceptance needs the iOS Simulator
  // build, a Tauri app whose Rust core is tested with cargo next to `npm test`, and the
  // `node --check` of browser-only code no test imports.
  const repo = () => {
    const root = mkdtempSync(path.join(tmpdir(), 'toolchain-'))
    mkdirSync(path.join(root, 'src-tauri'))
    mkdirSync(path.join(root, 'web'))
    writeFileSync(path.join(root, 'src-tauri/Cargo.toml'), '[package]\nname = "x"\n')
    writeFileSync(path.join(root, 'web/main.js'), 'export {}\n')
    writeFileSync(path.join(root, 'compose.yaml'), 'services: {}\n')
    return root
  }
  const configured = (root: string) => [{ repositoryId: 'app', command: 'npm', args: ['test'], cwd: root }]
  const context = (root: string) => ({ repositories: [{ id: 'app', name: 'App', path: root }] }) as unknown as PipelineContext

  it('admits build and test verbs of the repository toolchain', () => {
    const root = repo()
    try {
      const proposals = [
        { repositoryId: 'app', command: 'xcodebuild', args: ['-scheme', 'Habits', '-destination', 'generic/platform=iOS Simulator', 'build'] },
        { repositoryId: 'app', command: 'cargo', args: ['test', '--manifest-path', 'src-tauri/Cargo.toml'] },
        { repositoryId: 'app', command: 'swift', args: ['build'] },
        { repositoryId: 'app', command: 'go', args: ['vet', './...'] },
        { repositoryId: 'app', command: 'node', args: ['--check', 'web/main.js'] },
        { repositoryId: 'app', command: 'docker', args: ['compose', '-f', 'compose.yaml', 'config'] },
      ]
      expect(admitVerificationProposals(context(root), configured(root), proposals, command => command)).toEqual(proposals)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('refuses publishing, archiving, running, output redirection and paths outside the repository', () => {
    const root = repo()
    try {
      const refused = [
        { repositoryId: 'app', command: 'cargo', args: ['publish'] },
        { repositoryId: 'app', command: 'cargo', args: ['run'] },
        { repositoryId: 'app', command: 'cargo', args: ['fmt'] },
        { repositoryId: 'app', command: 'cargo', args: ['+nightly', 'test'] },
        { repositoryId: 'app', command: 'cargo', args: ['test', '--manifest-path', '../other/Cargo.toml'] },
        { repositoryId: 'app', command: 'xcodebuild', args: ['-scheme', 'Habits', 'archive'] },
        { repositoryId: 'app', command: 'xcodebuild', args: ['-exportArchive', '-archivePath', 'x'] },
        { repositoryId: 'app', command: 'go', args: ['build', '-o', '/usr/local/bin/x'] },
        { repositoryId: 'app', command: 'go', args: ['run', '.'] },
        { repositoryId: 'app', command: 'node', args: ['--check', '../outside.js'] },
        { repositoryId: 'app', command: 'node', args: ['-e', 'process.exit(0)'] },
        { repositoryId: 'app', command: 'docker', args: ['compose', 'up'] },
        { repositoryId: 'app', command: 'docker', args: ['run', 'alpine'] },
        { repositoryId: 'app', command: 'swift', args: ['package', 'update'] },
      ]
      expect(admitVerificationProposals(context(root), configured(root), refused, command => command)).toEqual([])
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})

describe('one subprocess appears once in the plan', () => {
  // The shape that ran `npm test` twice per verify node: the check is configured without a cwd
  // and the architect proposes it again with the checkout's absolute path.
  const scripts = JSON.stringify({ scripts: { test: 'vitest run', 'test:e2e': 'playwright test' } })
  const repo = () => {
    const root = mkdtempSync(path.join(tmpdir(), 'dedupe-'))
    writeFileSync(path.join(root, 'package.json'), scripts)
    mkdirSync(path.join(root, 'packages/api'), { recursive: true })
    writeFileSync(path.join(root, 'packages/api/package.json'), scripts)
    writeFileSync(path.join(root, 'check.sh'), 'exit 0\n')
    return root
  }
  const context = (...repositories: Array<{ id: string; path: string; scope?: string[] }>) => ({ repositories: repositories.map(repository => ({ name: repository.id, ...repository })) }) as unknown as PipelineContext
  const identity = <T>(command: T): T => command
  const cleanup = (...roots: string[]) => { for (const root of roots) rmSync(root, { recursive: true, force: true }) }

  it('drops a proposal that repeats a configured command with another spelling of the same directory', () => {
    const root = repo()
    try {
      const planned = [{ repositoryId: 'app', command: 'npm', args: ['test'] }]
      const repeats = [
        { repositoryId: 'app', command: 'npm', args: ['test'] },
        { repositoryId: 'app', command: 'npm', args: ['test'], cwd: root },
        { repositoryId: 'app', command: 'npm', args: ['test'], cwd: realpathSync(root) },
        { repositoryId: 'app', command: 'npm', args: ['test'], cwd: root + path.sep },
        { repositoryId: 'app', command: 'npm', args: ['test'], cwd: '.' },
        { repositoryId: 'app', command: 'npm', args: ['test'], cwd: './' },
        { repositoryId: 'app', command: 'npm', args: ['test'], cwd: 'packages/..' },
        { repositoryId: 'app', command: 'npm', args: ['test'], env: {} },
      ]
      expect(admitVerificationProposals(context({ id: 'app', path: root }), planned, repeats, identity)).toEqual([])
      // The other direction: configured with the absolute path, proposed without one.
      expect(admitVerificationProposals(context({ id: 'app', path: root }), [{ repositoryId: 'app', command: 'npm', args: ['test'], cwd: root }], [{ repositoryId: 'app', command: 'npm', args: ['test'] }], identity)).toEqual([])
    } finally { cleanup(root) }
  })

  it('compares a symlinked checkout and its real location as one directory', () => {
    const root = repo()
    const link = `${root}-link`
    try {
      symlinkSync(root, link, 'dir')
      const planned = [{ repositoryId: 'app', command: 'npm', args: ['test'] }]
      expect(admitVerificationProposals(context({ id: 'app', path: link }), planned, [{ repositoryId: 'app', command: 'npm', args: ['test'], cwd: realpathSync(root) }], identity)).toEqual([])
    } finally { cleanup(link, root) }
  })

  it('keeps a nested directory distinct from the root and dedupes its own spellings', () => {
    const root = repo()
    try {
      const planned = [{ repositoryId: 'app', command: 'npm', args: ['test'] }]
      const nested = { repositoryId: 'app', command: 'npm', args: ['test'], cwd: 'packages/api' }
      const proposals = [
        nested,
        { repositoryId: 'app', command: 'npm', args: ['test'], cwd: path.join(root, 'packages', 'api') },
        { repositoryId: 'app', command: 'npm', args: ['test'], cwd: './packages/api/' },
        { repositoryId: 'app', command: 'npm', args: ['test'], cwd: root },
      ]
      expect(admitVerificationProposals(context({ id: 'app', path: root }), planned, proposals, identity)).toEqual([nested])
      // Configured in the nested package: the root run is another command, the nested one is a repeat.
      expect(admitVerificationProposals(context({ id: 'app', path: root }), [nested], [{ repositoryId: 'app', command: 'npm', args: ['test'], cwd: path.join(root, 'packages/api') }, { repositoryId: 'app', command: 'npm', args: ['test'] }], identity))
        .toEqual([{ repositoryId: 'app', command: 'npm', args: ['test'] }])
    } finally { cleanup(root) }
  })

  it('resolves a missing cwd to the scope directory of a scoped repository', () => {
    const root = repo()
    try {
      const scoped = context({ id: 'app', path: root, scope: ['packages/api'] })
      // Configured commands reach admission scope-defaulted; a raw one without cwd runs in the same place.
      const planned = [{ repositoryId: 'app', command: 'npm', args: ['test'], cwd: 'packages/api' }]
      const proposals = [
        { repositoryId: 'app', command: 'npm', args: ['test'] },
        { repositoryId: 'app', command: 'npm', args: ['test'], cwd: path.join(root, 'packages/api') },
      ]
      expect(admitVerificationProposals(scoped, planned, proposals, identity)).toEqual([])
      expect(admitVerificationProposals(scoped, [{ repositoryId: 'app', command: 'npm', args: ['test'] }], proposals, identity)).toEqual([])
    } finally { cleanup(root) }
  })

  it('never merges the same command across repositories', () => {
    const app = repo()
    const api = repo()
    try {
      const both = context({ id: 'app', path: app }, { id: 'api', path: api })
      const planned = [{ repositoryId: 'app', command: 'npm', args: ['test'] }, { repositoryId: 'api', command: 'npm', args: ['run', 'test:e2e'] }]
      const proposals = [
        { repositoryId: 'app', command: 'npm', args: ['test'], cwd: app }, // repeat in app
        { repositoryId: 'api', command: 'npm', args: ['test'] }, // new in api: only app runs it
        { repositoryId: 'api', command: 'npm', args: ['test'], cwd: api }, // repeat of the previous proposal
        { repositoryId: 'api', command: 'npm', args: ['run', 'test:e2e'], cwd: '.' }, // repeat in api
        { repositoryId: 'app', command: 'npm', args: ['run', 'test:e2e'] }, // new in app: only api runs it
      ]
      expect(admitVerificationProposals(both, planned, proposals, identity)).toEqual([
        { repositoryId: 'api', command: 'npm', args: ['test'] },
        { repositoryId: 'app', command: 'npm', args: ['run', 'test:e2e'] },
      ])
    } finally { cleanup(app, api) }
  })

  it('dedupes proposals of a repository without configured checks among themselves', () => {
    const root = repo()
    try {
      const proposals = [
        { repositoryId: 'app', command: 'npx', args: ['vitest', 'run'] },
        { repositoryId: 'app', command: 'npx', args: ['vitest', 'run'], cwd: root },
        { repositoryId: 'app', command: 'npx', args: ['vitest', 'run', '--coverage'] },
      ]
      expect(admitVerificationProposals(context({ id: 'app', path: root }), [], proposals, identity)).toEqual([proposals[0], proposals[2]])
    } finally { cleanup(root) }
  })

  it('keeps commands that differ in executable, arguments or environment', () => {
    const root = repo()
    try {
      const planned = [{ repositoryId: 'app', command: 'npm', args: ['test'] }]
      // No configured check for this repository in the second call, so arbitrary executables are admitted
      // and only the identity decides.
      const variants = [
        { repositoryId: 'app', command: 'env', args: ['SPECRAILS_HEADLESS=1', 'npm', 'test'], cwd: root }, // env-prefixed: another executable
        { repositoryId: 'app', command: 'npm', args: ['test'], env: { SPECRAILS_HEADLESS: '1' } }, // env override
        { repositoryId: 'app', command: 'npm', args: ['test'], env: { SPECRAILS_HEADLESS: '0' } }, // another value
        { repositoryId: 'app', command: 'npm', args: ['test', '--silent'] }, // another flag
        { repositoryId: 'app', command: 'pnpm', args: ['test'] }, // another executable
      ]
      const other = context({ id: 'app', path: root }, { id: 'docs', path: root })
      expect(admitVerificationProposals(other, [{ repositoryId: 'docs', command: 'npm', args: ['test'] }, { repositoryId: 'docs', command: 'true', args: [] }], variants, identity)).toEqual(variants)
      // Next to the configured `npm test`: the env override still runs (it declares the `test` script), the plain repeat does not.
      const withEnv = { repositoryId: 'app', command: 'npm', args: ['test'], env: { SPECRAILS_HEADLESS: '1' } }
      expect(admitVerificationProposals(context({ id: 'app', path: root }), planned, [withEnv, { ...withEnv, cwd: root, env: { SPECRAILS_HEADLESS: '1' } }, { repositoryId: 'app', command: 'npm', args: ['test'], cwd: root }], identity)).toEqual([withEnv])
      // The order of environment keys is not a difference.
      const two = { repositoryId: 'app', command: 'npm', args: ['test'], env: { A: '1', B: '2' } }
      expect(admitVerificationProposals(context({ id: 'app', path: root }), planned, [two, { ...two, env: { B: '2', A: '1' } }], identity)).toEqual([two])
    } finally { cleanup(root) }
  })

  it('drops a proposal without env that repeats a configured command declaring one', () => {
    const root = repo()
    try {
      const only = context({ id: 'app', path: root })
      // The role output schemas cannot express `env`, so this proposal could never equal the configured
      // check; admitted, the suite ran twice and the second run lacked the configured environment.
      const configured = { key: 'unit', repositoryId: 'app', command: 'npm', args: ['test'], env: { NODE_ENV: 'test', DATABASE_URL: 'postgres://localhost/test' } }
      const plain = { repositoryId: 'app', command: 'npm', args: ['test'] }
      expect(admitVerificationProposals(only, [configured], [plain, { ...plain, cwd: root }, { ...plain, env: {} }, { ...plain, cwd: '.', timeoutMs: 60_000 }], identity)).toEqual([])
      // The same environment, in any key order, is the same command too.
      expect(admitVerificationProposals(only, [configured], [{ ...plain, env: { DATABASE_URL: 'postgres://localhost/test', NODE_ENV: 'test' } }], identity)).toEqual([])
      // An explicit, different environment is another command (and `npm test` is a declared script).
      const other = { ...plain, env: { NODE_ENV: 'production' } }
      expect(admitVerificationProposals(only, [configured], [other], identity)).toEqual([other])
      // Only configured commands absorb an env-less repeat: between proposals the environment still tells them apart.
      const e2e = { repositoryId: 'app', command: 'npm', args: ['run', 'test:e2e'] }
      expect(admitVerificationProposals(only, [configured], [{ ...e2e, env: { HEADED: '1' } }, e2e], identity)).toEqual([{ ...e2e, env: { HEADED: '1' } }, e2e])
    } finally { cleanup(root) }
  })

  it('ignores a proposal whose env names a host installation variable', () => {
    const root = repo()
    try {
      const only = context({ id: 'app', path: root })
      const e2e = { repositoryId: 'app', command: 'npm', args: ['run', 'test:e2e'] }
      for (const name of ['SPECRAILS_REGISTRY_HOME', 'SPECRAILS_PORT', 'SPECRAILS_HOST_CONTROL_TOKEN', 'specrails_registry_home']) {
        expect(admitVerificationProposals(only, [], [{ ...e2e, env: { [name]: '/somewhere' } }], identity)).toEqual([])
        expect(admitVerificationProposals(only, [{ repositoryId: 'app', command: 'npm', args: ['test'] }], [{ ...e2e, env: { CI: '1', [name]: '/somewhere' } }], identity)).toEqual([])
      }
      // The names verification passes through, and ordinary application variables, are not host variables.
      const allowed: Array<typeof e2e & { env: Record<string, string> }> = [{ ...e2e, env: { SPECRAILS_HEADLESS: '1' } }, { ...e2e, env: { SPECRAILS_RUN_PORT: '4310' } }, { ...e2e, env: { DATABASE_URL: 'x' } }]
      expect(admitVerificationProposals(only, [], allowed, identity)).toEqual(allowed)
    } finally { cleanup(root) }
  })

  it('lets the configured command win whatever timeout the repeat names', () => {
    const root = repo()
    try {
      const only = context({ id: 'app', path: root })
      const configured = { key: 'unit', label: 'Unit tests', repositoryId: 'app', command: 'npm', args: ['test'], timeoutMs: 10 * 60_000 }
      const repeat = (timeoutMs?: number) => ({ repositoryId: 'app', command: 'npm', args: ['test'], cwd: root, ...(timeoutMs === undefined ? {} : { timeoutMs }) })
      // No opinion, the same limit, a looser one or a stricter one: the configured entry (with its key,
      // label and limit) is the only run. A stricter repeat used to be dropped as well; admitting it ran
      // the suite twice, the second time under a limit the project never configured.
      expect(admitVerificationProposals(only, [configured], [repeat(), repeat(10 * 60_000), repeat(60 * 60_000), repeat(60_000), repeat(5 * 60_000)], identity)).toEqual([])
      // A configured command without a timeout runs under the 15-minute default; a shorter proposed limit does not add a run.
      expect(admitVerificationProposals(only, [{ repositoryId: 'app', command: 'npm', args: ['test'] }], [repeat(15 * 60_000), repeat(30 * 60_000), repeat(600_000)], identity)).toEqual([])
    } finally { cleanup(root) }
  })

  it('keeps the first of repeated proposals exactly as written', () => {
    const root = repo()
    try {
      const only = context({ id: 'app', path: root })
      const planned = [{ repositoryId: 'app', command: 'npm', args: ['test'] }]
      const e2e = (extra: Record<string, unknown> = {}) => ({ repositoryId: 'app', command: 'npm', args: ['run', 'test:e2e'], ...extra })
      // A later repeat never tightens or loosens the first one's limit.
      expect(admitVerificationProposals(only, planned, [e2e({ label: 'E2E', timeoutMs: 20 * 60_000 }), e2e({ cwd: root, timeoutMs: 5 * 60_000 }), e2e({ cwd: '.', timeoutMs: 30 * 60_000 }), e2e()], identity))
        .toEqual([e2e({ label: 'E2E', timeoutMs: 20 * 60_000 })])
      expect(admitVerificationProposals(only, planned, [e2e(), e2e({ cwd: root, timeoutMs: 60_000 })], identity)).toEqual([e2e()])
      // A repository script without a timeout gets the acceptance limit; a repeat does not change it.
      const script = { repositoryId: 'app', command: 'bash', args: ['check.sh'] }
      expect(admitVerificationProposals(only, planned, [script, { ...script, cwd: root }], identity)).toEqual([{ ...script, timeoutMs: 60 * 60_000 }])
      expect(admitVerificationProposals(only, planned, [script, { ...script, cwd: root, timeoutMs: 120_000 }], identity)).toEqual([{ ...script, timeoutMs: 60 * 60_000 }])
    } finally { cleanup(root) }
  })
})

describe('a proposal that runs a script with the wrong interpreter', () => {
  const repo = (files: Record<string, string>) => {
    const root = mkdtempSync(path.join(tmpdir(), 'shebang-'))
    for (const [file, content] of Object.entries(files)) { mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); writeFileSync(path.join(root, file), content) }
    return root
  }
  const context = (root: string) => ({ repositories: [{ id: 'app', name: 'App', path: root }] }) as unknown as PipelineContext
  const same = (command: Parameters<typeof admitVerificationProposals>[2][number]) => command

  it('runs the script with the interpreter its shebang names', () => {
    const root = repo({ 'tools/test.sh': '#!/bin/zsh\ncd ${0:A:h:h}\n', 'tools/check.py': '#!/usr/bin/env python3\nprint(1)\n', 'tools/run': '#! /usr/bin/env  bash\n' })
    try {
      expect(shebangInterpreter(root, { command: 'bash', args: ['tools/test.sh'] })).toBe('zsh')
      expect(shebangInterpreter(root, { command: 'sh', args: ['tools/run', '--check'] })).toBe('bash')
      expect(shebangInterpreter(root, { command: 'node', args: ['tools/check.py'] })).toBe('python3')
      const admitted = admitVerificationProposals(context(root), [], [
        { repositoryId: 'app', command: 'bash', args: ['tools/test.sh'] },
        { repositoryId: 'app', command: 'bash', args: ['tools/test.sh', '--check'] },
      ], same)
      expect(admitted.map(command => [command.command, ...command.args])).toEqual([['zsh', 'tools/test.sh'], ['zsh', 'tools/test.sh', '--check']])
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('leaves a proposal as written when the interpreter already matches or the shebang is not a plain one', () => {
    const root = repo({
      'a.sh': '#!/bin/bash\n', 'b.py': '#!/usr/bin/env python3.12\n', 'c.sh': 'echo no shebang\n', 'd.ts': '#!/usr/bin/env -S deno run\n', 'e.sh': '#!/bin/bash -e\n', 'f.sh': '#!/opt/tools/custom\n',
    })
    try {
      expect(shebangInterpreter(root, { command: 'bash', args: ['a.sh'] })).toBeUndefined()
      expect(shebangInterpreter(root, { command: 'python3', args: ['b.py'] })).toBeUndefined()
      expect(shebangInterpreter(root, { command: 'bash', args: ['c.sh'] })).toBeUndefined()
      expect(shebangInterpreter(root, { command: 'node', args: ['d.ts'] })).toBeUndefined()
      expect(shebangInterpreter(root, { command: 'sh', args: ['e.sh'] })).toBeUndefined()
      expect(shebangInterpreter(root, { command: 'sh', args: ['f.sh'] })).toBeUndefined()
      // Not a script run: options first, a file outside the repository, another executable.
      expect(shebangInterpreter(root, { command: 'sh', args: ['-c', 'a.sh'] })).toBeUndefined()
      expect(shebangInterpreter(root, { command: 'sh', args: ['../a.sh'] })).toBeUndefined()
      expect(shebangInterpreter(root, { command: 'npm', args: ['a.sh'] })).toBeUndefined()
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('judges admission next to configured checks by the proposal as written, then corrects what runs', () => {
    const root = repo({ 'scripts/smoke.sh': '#!/bin/zsh\n' })
    try {
      const planned = [{ repositoryId: 'app', command: 'npm', args: ['test'], cwd: root }]
      const admitted = admitVerificationProposals(context(root), planned, [{ repositoryId: 'app', command: 'bash', args: ['scripts/smoke.sh'] }], same)
      expect(admitted).toHaveLength(1)
      expect(admitted[0]).toMatchObject({ command: 'zsh', args: ['scripts/smoke.sh'] })
      expect(admitted[0]!.timeoutMs).toBeGreaterThan(0)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})

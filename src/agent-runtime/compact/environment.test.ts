import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { describeDrift, driftedNodeDependencies, configuredPlaywrightBrowsers, detectCheckCommand, hostPreconditionFailure, hostSpawn, missingPlaywrightBrowsers, prepareEnvironment, hostPreconditionKind, installEnvironment, isEnvironmentFailure, isPlaywrightBrowserFailure, missingNodeDependencies, nativeAddonMismatch, plannedInstalls, playwrightBrowser, runGroupCheck, suggestedPackages } from './environment.js'

const temporary: string[] = []
function root(files: Record<string, string> = {}, dirs: string[] = []): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'env-'))
  temporary.push(dir)
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(dir, name), text)
  for (const name of dirs) mkdirSync(path.join(dir, name), { recursive: true })
  return dir
}
afterEach(() => { for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true }) })

const ABI_ERROR = `Error: The module '/Users/me/app/node_modules/better-sqlite3/build/Release/better_sqlite3.node'
was compiled against a different Node.js version using
NODE_MODULE_VERSION 127. This version of Node.js requires
NODE_MODULE_VERSION 141. Please try re-compiling or re-installing
the module (for instance, using \`npm rebuild\` or \`npm install\`).`

describe('native addon built for another Node', () => {
  it('is an environment failure even when the summary tail does not show it', () => {
    const output = ABI_ERROR + '\n' + 'x'.repeat(20_000) + '\n Test Files  20 failed (20)\n'
    expect(isEnvironmentFailure(1, output)).toBe(true)
    expect(isEnvironmentFailure(1, 'FAIL server/db.test.ts > expected 1 to be 2')).toBe(false)
  })

  it('names each stale package once, scoped ones included', () => {
    const scoped = ABI_ERROR.replace('better-sqlite3/build/Release/better_sqlite3.node', '@scope/native/prebuilds/addon.node')
    expect(nativeAddonMismatch([ABI_ERROR, ABI_ERROR, scoped].join('\n'))).toEqual(['@scope/native', 'better-sqlite3'])
    expect(nativeAddonMismatch('was compiled against a different Node.js version using NODE_MODULE_VERSION 127')).toEqual([])
    expect(nativeAddonMismatch('all good')).toBeUndefined()
  })

  it('plans a rebuild with the verifying Node for an installed tree', () => {
    const app = root({ 'package.json': '{"name":"app"}', 'package-lock.json': '{}' }, ['node_modules'])
    expect(plannedInstalls(app, ABI_ERROR)).toEqual([expect.objectContaining({ command: 'npm', args: ['rebuild', 'better-sqlite3'] })])
    const pnpm = root({ 'package.json': '{"name":"app"}', 'pnpm-lock.yaml': '' }, ['node_modules'])
    expect(plannedInstalls(pnpm, ABI_ERROR)).toEqual([expect.objectContaining({ command: 'pnpm', args: ['rebuild', 'better-sqlite3'] })])
    expect(plannedInstalls(app, 'plain test failure')).toEqual([])
  })
})

describe('isEnvironmentFailure', () => {
  it('recognises missing tools and modules, not ordinary test failures', () => {
    expect(isEnvironmentFailure(127, '')).toBe(true)
    expect(isEnvironmentFailure(1, '> jest\n\nsh: jest: command not found\n')).toBe(true)
    expect(isEnvironmentFailure(1, "Error: Cannot find module 'ts-jest'")).toBe(true)
    expect(isEnvironmentFailure(1, 'ModuleNotFoundError: No module named pytest')).toBe(true)
    expect(isEnvironmentFailure(1, "Error: Cannot find module './board' — relative imports are code, not environment")).toBe(false)
    expect(isEnvironmentFailure(1, 'FAIL src/game.spec.ts\n  ● clears lines\n    expect(received).toBe(expected)')).toBe(false)
    expect(isEnvironmentFailure(0, 'sh: jest: command not found')).toBe(true)
  })
})

describe('hostPreconditionFailure', () => {
  it('names a system Python that refuses installs (PEP 668) and an unreachable Docker daemon', async () => {
    const { hostPrecondition } = await import('./environment.js')
    expect(hostPrecondition('error: externally-managed-environment\n\n× This environment is externally managed')).toMatchObject({ kind: 'toolchain', requiredAction: expect.stringContaining('venv') })
    // wasm-rs: `cargo build --target wasm32-unknown-unknown` without the target ran three corrections and ended tests_failed.
    expect(hostPrecondition("error[E0463]: can't find crate for `std`\n  |\n  = note: the `wasm32-unknown-unknown` target may not be installed\n  = help: consider downloading the target with `rustup target add wasm32-unknown-unknown`"))
      .toEqual({ kind: 'toolchain', reason: 'the Rust target wasm32-unknown-unknown is not installed on this machine', requiredAction: expect.stringContaining('`rustup target add wasm32-unknown-unknown`'),
        install: 'rustup target add wasm32-unknown-unknown', tool: 'the Rust target wasm32-unknown-unknown' })
    expect(hostPrecondition("error: 'cargo-clippy' is not installed for the toolchain 'stable-aarch64-apple-darwin'")).toMatchObject({ kind: 'toolchain', requiredAction: expect.stringContaining('`rustup component add clippy`'), install: 'rustup component add clippy' })
    expect(hostPrecondition("* What went wrong:\nSDK location not found. Define a valid SDK location with an ANDROID_HOME environment variable or by setting the sdk.dir path in your project's local properties file")).toMatchObject({ kind: 'toolchain', requiredAction: expect.stringContaining('ANDROID_HOME') })
    expect(hostPrecondition('error[E0308]: mismatched types')).toBeUndefined()
    // lowdisk: npm install hit ENOSPC and three correction rounds retried it on a full volume.
    expect(hostPrecondition("npm error code ENOSPC\nnpm error nospc ENOSPC: no space left on device, open '/w/ticket-1/package.json'\nnpm error nospc Clear up some disk space and try again.")).toMatchObject({ kind: 'environment', requiredAction: expect.stringContaining('Free disk space') })
    expect(hostPrecondition('fatal: write error: No space left on device')).toMatchObject({ kind: 'environment' })
    expect(hostPrecondition('permission denied while trying to connect to the Docker daemon socket at unix:///Users/x/.docker/run/docker.sock: connect: operation not permitted')).toMatchObject({ kind: 'environment', requiredAction: expect.stringContaining('Start Docker') })
    expect(hostPrecondition('Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?')).toMatchObject({ kind: 'environment' })
    expect(hostPrecondition('AssertionError: expected 3 to equal 4')).toBeUndefined()
  })
  it('names failures only the host can repair: missing variables, rejected credentials, unreachable registries', () => {
    // Observed verbatim: Yarn Berry refusing to run any script without the token its .yarnrc.yml references.
    expect(hostPreconditionFailure('Usage Error: Environment variable not found (NODE_AUTH_TOKEN) in /w/ticket-199/.yarnrc.yml (in /w/ticket-199/.yarnrc.yml)\n\nYarn Package Manager - 4.5.0')).toContain('NODE_AUTH_TOKEN')
    expect(hostPreconditionFailure('➤ YN0035: │ @acme/experiments@npm:5.17.1: The remote server failed to provide the requested resource\n➤ YN0035: │   Response Code: 403 (Forbidden)')).toContain('401/403')
    expect(hostPreconditionFailure('➤ YN0041: │ Invalid authentication (as an anonymous user)')).toContain('credentials')
    expect(hostPreconditionFailure('npm error code E401\nnpm error 401 Unauthorized - GET https://npm.pkg.github.com/@acme%2fui')).toContain('credentials')
    expect(hostPreconditionFailure('npm ERR! code ENEEDAUTH\nnpm ERR! need auth This command requires you to be logged in')).toContain('credentials')
    expect(hostPreconditionFailure(' ERR_PNPM_FETCH_403  GET https://registry.example.com/@acme%2Fui: Forbidden - 403')).toContain('credentials')
    expect(hostPreconditionFailure('npm error code ENOTFOUND\nnpm error network request to https://registry.npmjs.org/left-pad failed, reason: getaddrinfo ENOTFOUND registry.npmjs.org')).toContain('cannot be reached')
    expect(hostPreconditionFailure("fatal: could not read Username for 'https://github.com': terminal prompts disabled")).toContain('git credentials')
  })

  it('leaves code failures to the fixer, even when they mention status codes or missing modules', () => {
    for (const output of [
      'FAIL src/api.spec.ts\n  ● rejects anonymous users\n    expect(received).toBe(expected)\n    Expected: 401\n    Received: 403 Forbidden',
      "Error: Cannot find module './navigation' from 'src/app.ts'",
      'sh: jest: command not found',
      'TypeError: Cannot read properties of undefined (reading \'env\')',
      'Error: process.env.API_TOKEN is not defined',
    ]) expect(hostPreconditionFailure(output)).toBeUndefined()
  })

  it('treats a Yarn checkout that was never installed as an installable environment failure', () => {
    expect(isEnvironmentFailure(1, "Usage Error: The project in /w/app/package.json doesn't seem to have been installed - running an install there might help")).toBe(true)
  })
})

describe('plannedInstalls', () => {
  it('plans one install per ecosystem whose output is absent', () => {
    const node = root({ 'package.json': '{}' })
    expect(plannedInstalls(node)).toMatchObject([{ ecosystem: 'node', command: 'npm' }])
    expect(plannedInstalls(root({ 'package.json': '{}' }, ['node_modules']))).toEqual([])
    expect(plannedInstalls(root({ 'package.json': '{}', 'pnpm-lock.yaml': '' }))).toMatchObject([{ command: expect.stringMatching(/^(pnpm|npx)$/), args: expect.arrayContaining(['install']) }])
    // Never the system Python: a project .venv, then an install into it.
    expect(plannedInstalls(root({ 'requirements.txt': 'pytest\n' }))).toMatchObject([{ ecosystem: 'python', args: ['-m', 'venv', '.venv'] }, { ecosystem: 'python', command: expect.stringMatching(/\.venv[\\/](bin|Scripts)[\\/]python/), args: ['-m', 'pip', 'install', '-q', '-r', 'requirements.txt'] }])
    expect(plannedInstalls(root({ 'go.mod': 'module x\n' }))).toMatchObject([{ ecosystem: 'go' }])
    expect(plannedInstalls(root({ 'Cargo.toml': '' }))).toMatchObject([{ ecosystem: 'rust' }])
    expect(plannedInstalls(root())).toEqual([])
  })

  it('never creates an npm lockfile in a repository that keeps none', () => {
    expect(plannedInstalls(root({ 'package.json': '{}' }))[0]!.args).toContain('--no-package-lock')
    expect(plannedInstalls(root({ 'package.json': '{}', 'package-lock.json': '{}' }))[0]!.args).not.toContain('--no-package-lock')
    expect(plannedInstalls(root({ 'package.json': '{}', 'npm-shrinkwrap.json': '{}' }))[0]!.args).not.toContain('--no-package-lock')
  })
})

describe('installEnvironment', () => {
  it('runs each planned install once with a bounded spawn, reports outcomes and never throws', async () => {
    const node = root({ 'package.json': '{}' })
    const spawn = vi.fn((command: string, _args?: string[], _options?: unknown) => ({ status: command === 'npm' ? 0 : 1, stdout: '', stderr: 'boom', pid: 1, output: [], signal: null }))
    const events: unknown[] = []
    const outcomes = await installEnvironment([node, root({ 'go.mod': '' })], { spawn: spawn as never, onEvent: event => events.push(event) })
    expect(spawn).toHaveBeenCalledTimes(2)
    expect(spawn.mock.calls[0]![1]).toEqual(['install', '--no-audit', '--no-fund', '--loglevel=error', '--no-package-lock'])
    expect((spawn.mock.calls[0]![2] as { cwd: string; timeout: number }).cwd).toBe(node)
    expect(outcomes.map(item => item.ok)).toEqual([true, false])
    expect(outcomes[1]!.detail).toContain('boom')
    expect(events.filter(event => (event as { kind: string }).kind === 'tool-start')).toHaveLength(2)
    const throwing = vi.fn(() => { throw new Error('spawn exploded') }) as never
    expect((await installEnvironment([node], { spawn: throwing }))[0]).toMatchObject({ ok: false })
  })
})


describe('suggested packages from failure output', () => {
  it('recognises the TypeScript type-definition hint and installs exactly the named packages', async () => {
    const output = "error TS2582: Cannot find name 'test'. Do you need to install type definitions for a test runner? Try `npm i --save-dev @types/jest` or `npm i --save-dev @types/mocha`."
    expect(isEnvironmentFailure(1, output)).toBe(true)
    expect(suggestedPackages(output)).toEqual(['@types/jest', '@types/mocha'])
    const node = root({ 'package.json': '{}' }, ['node_modules'])
    expect(plannedInstalls(node)).toEqual([])
    expect(plannedInstalls(node, output)).toMatchObject([{ command: 'npm', args: ['install', '--save-dev', '--no-audit', '--no-fund', '--loglevel=error', '--no-package-lock', '@types/jest', '@types/mocha'] }])
    const spawn = vi.fn(() => ({ status: 0, stdout: '', stderr: '', pid: 1, output: [], signal: null })) as never
    expect((await installEnvironment([node], { spawn, failureOutput: output }))[0]).toMatchObject({ ok: true })
    expect(suggestedPackages('FAIL: expect(received).toBe(expected)')).toEqual([])
  })
})


describe('jest transform/preset modules', () => {
  it('recognises a missing ts-jest transform and installs it with typescript', () => {
    const output = '● Validation Error:\n\n  Module ts-jest in the transform option was not found.\n         <rootDir> is: /repo'
    expect(isEnvironmentFailure(1, output)).toBe(true)
    expect(suggestedPackages(output)).toEqual(['ts-jest', 'typescript'])
    expect(suggestedPackages('Preset babel-jest not found')).toEqual(['babel-jest'])
  })
})

describe('manifest drift + Jest option modules', () => {
  const dirs: string[] = []
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
  const repo = (): string => { const dir = mkdtempSync(path.join(tmpdir(), 'drift-')); dirs.push(dir); return dir }

  it('plans a reinstall when package.json declares a dependency node_modules lacks', () => {
    const dir = repo()
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ devDependencies: { jest: '^29', 'jest-extended': '^3' } }))
    mkdirSync(path.join(dir, 'node_modules', 'jest'), { recursive: true })
    expect(missingNodeDependencies(dir)).toEqual(['jest-extended'])
    expect(plannedInstalls(dir).map(plan => plan.args[0])).toEqual(['install'])
    mkdirSync(path.join(dir, 'node_modules', 'jest-extended'), { recursive: true })
    expect(missingNodeDependencies(dir)).toEqual([])
    expect(plannedInstalls(dir)).toEqual([])
  })
  it('recognises any missing Jest option module and names it', () => {
    const output = '● Validation Error:\n\n  Module jest-extended in the setupFilesAfterEnv option was not found.\n'
    expect(isEnvironmentFailure(1, output)).toBe(true)
    expect(suggestedPackages(output)).toEqual(['jest-extended'])
    expect(isEnvironmentFailure(1, 'Module @swc/jest in the transform option was not found')).toBe(true)
  })
})

describe('hand-written lockfiles', () => {
  it('drops a lockfile npm rejects (EINTEGRITY) and retries the install once', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lock-'))
    try {
      writeFileSync(path.join(dir, 'package.json'), '{"devDependencies":{"jest":"^29"}}')
      writeFileSync(path.join(dir, 'package-lock.json'), '{"lockfileVersion":3,"packages":{"node_modules/jest":{"integrity":"sha512-fake"}}}')
      const calls: string[][] = []
      const spawn = vi.fn((cmd: string, args: string[]) => {
        calls.push([cmd, ...args])
        const first = calls.length === 1
        return { status: first ? 1 : 0, stderr: first ? 'npm error code EINTEGRITY\nnpm error sha512-fake integrity checksum failed' : '', stdout: '', pid: 1, output: [], signal: null } as never
      })
      const events: string[] = []
      const outcomes = await installEnvironment([dir], { spawn: spawn as never, onEvent: e => { if (e.kind === 'text') events.push(e.text ?? '') } })
      expect(calls).toHaveLength(2)
      expect(existsSync(path.join(dir, 'package-lock.json'))).toBe(false)
      expect(outcomes[0]?.ok).toBe(true)
      expect(events.some(text => /package-lock\.json did not match/.test(text))).toBe(true)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

describe('unpublished pins', () => {
  it('relaxes an exact version the registry never published and retries once', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pin-'))
    try {
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ devDependencies: { '@babel/preset-env': '7.23.0', jest: '^29' } }))
      const calls: string[][] = []
      const spawn = vi.fn((cmd: string, args: string[]) => {
        calls.push([cmd, ...args])
        const first = calls.length === 1
        return { status: first ? 1 : 0, stderr: first ? 'npm error code ETARGET\nnpm error notarget No matching version found for @babel/preset-env@7.23.0.\nnpm error notarget In most cases you or one of your dependencies are requesting' : '', stdout: '', pid: 1, output: [], signal: null } as never
      })
      const events: string[] = []
      const outcomes = await installEnvironment([dir], { spawn: spawn as never, onEvent: e => { if (e.kind === 'text') events.push(e.text ?? '') } })
      expect(calls).toHaveLength(2)
      expect(JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')).devDependencies['@babel/preset-env']).toBe('^7.0.0')
      expect(outcomes[0]?.ok).toBe(true)
      expect(events.some(text => /is not published; relaxed the pin/.test(text))).toBe(true)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

describe('group check', () => {
  it('detects the repository test command per ecosystem and skips the npm placeholder', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'check-'))
    try {
      expect(detectCheckCommand(dir)).toBeUndefined()
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }))
      expect(detectCheckCommand(dir)).toBeUndefined()
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node tests/smoke.test.js' } }))
      expect(detectCheckCommand(dir)).toEqual({ command: 'npm', args: ['test', '--silent'] })
      writeFileSync(path.join(dir, 'pnpm-lock.yaml'), '')
      expect(detectCheckCommand(dir)).toEqual({ command: 'pnpm', args: ['test'] })
      rmSync(path.join(dir, 'package.json')); rmSync(path.join(dir, 'pnpm-lock.yaml'))
      writeFileSync(path.join(dir, 'go.mod'), 'module x')
      expect(detectCheckCommand(dir)?.command).toBe('go')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
  it('runs the whole pytest suite: no stop-at-first-failure flag, so one round reports every failure', () => {
    for (const marker of ['pytest.ini', 'pyproject.toml', 'setup.cfg']) {
      const dir = mkdtempSync(path.join(tmpdir(), 'check-'))
      try {
        writeFileSync(path.join(dir, marker), '')
        const detected = detectCheckCommand(dir)
        expect(detected).toEqual({ command: process.platform === 'win32' ? 'python' : 'python3', args: ['-m', 'pytest', '-q'] })
        expect(detected?.args.some(arg => arg === '-x' || arg === '--exitfirst' || arg.startsWith('--maxfail'))).toBe(false)
      } finally { rmSync(dir, { recursive: true, force: true }) }
    }
    const dir = mkdtempSync(path.join(tmpdir(), 'check-'))
    try {
      mkdirSync(path.join(dir, 'tests'))
      writeFileSync(path.join(dir, 'requirements.txt'), 'pytest\n')
      expect(detectCheckCommand(dir)?.args).toEqual(['-m', 'pytest', '-q'])
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
  it('runs the check once, bounded, and reports a failure with the output tail', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'check-'))
    try {
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node t.js' } }))
      const spawn = vi.fn(() => ({ status: 1, stdout: 'x'.repeat(10), stderr: 'AssertionError: expected 1 to be 2\n    at t.js:3:1', pid: 1, output: [], signal: null }) as never)
      const outcome = await runGroupCheck([dir], { spawn: spawn as never })
      expect(outcome).toMatchObject({ ran: true, ok: false, command: 'npm test --silent' })
      expect(outcome.output).toContain('AssertionError')
      expect(spawn).toHaveBeenCalledWith('npm', ['test', '--silent'], expect.objectContaining({ cwd: dir }))
      expect(await runGroupCheck([mkdtempSync(path.join(tmpdir(), 'empty-'))])).toEqual({ ran: false, ok: true, output: '' })
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
  it('runs the suite behind the verification boundary: no host installation variables, a scratch Specrails home', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'check-'))
    const host = { SPECRAILS_REGISTRY_HOME: '/live/home/.specrails', SPECRAILS_PORT: '4200', SPECRAILS_HOST_CONTROL_TOKEN: 'secret', SPECRAILS_STATE_DIR: '/live/state', SPECRAILS_RUN_PORT: '4310', CLAUDECODE: '1', GROUP_CHECK_APP_INPUT: 'kept' }
    const before = Object.fromEntries(Object.keys(host).map(key => [key, process.env[key]]))
    Object.assign(process.env, host)
    try {
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node t.js' } }))
      let seen: NodeJS.ProcessEnv = {}
      let homeExisted = false
      const spawn = vi.fn((_command: string, _args: readonly string[], options: { env?: NodeJS.ProcessEnv }) => {
        seen = options.env ?? {}
        homeExisted = !!seen.SPECRAILS_REGISTRY_HOME && existsSync(seen.SPECRAILS_REGISTRY_HOME) && readdirSync(seen.SPECRAILS_REGISTRY_HOME).length === 0
        return { status: 0, stdout: 'ok', stderr: '', pid: 1, output: [], signal: null } as never
      })
      expect(await runGroupCheck([dir], { spawn: spawn as never })).toMatchObject({ ran: true, ok: true })
      expect(seen.SPECRAILS_REGISTRY_HOME).not.toBe(host.SPECRAILS_REGISTRY_HOME)
      expect(homeExisted).toBe(true)
      // The scratch home lives for this one run.
      expect(existsSync(seen.SPECRAILS_REGISTRY_HOME!)).toBe(false)
      for (const withheld of ['SPECRAILS_PORT', 'SPECRAILS_HOST_CONTROL_TOKEN', 'SPECRAILS_STATE_DIR', 'CLAUDECODE']) expect(seen).not.toHaveProperty(withheld)
      expect(seen).toMatchObject({ SPECRAILS_RUN_PORT: '4310', SPECRAILS_HEADLESS: '1', GROUP_CHECK_APP_INPUT: 'kept', CI: '1', FORCE_COLOR: '0' })
      expect(seen.PATH).toBeTruthy()
    } finally {
      for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
      rmSync(dir, { recursive: true, force: true })
    }
  })
  it('stops pytest at the first failure in the group check only, so a suite killed at the limit still shows a traceback', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'check-'))
    try {
      writeFileSync(path.join(dir, 'pytest.ini'), '')
      const python = process.platform === 'win32' ? 'python' : 'python3'
      const spawn = vi.fn(() => ({ status: 1, stdout: 'F\n___ test_first ___\nAssertionError', stderr: '', pid: 1, output: [], signal: null }) as never)
      const outcome = await runGroupCheck([dir], { spawn: spawn as never })
      expect(spawn).toHaveBeenCalledWith(python, ['-m', 'pytest', '-q', '-x'], expect.objectContaining({ cwd: dir }))
      expect(outcome).toMatchObject({ ran: true, ok: false, command: `${python} -m pytest -q -x` })
      // The plan the verify node runs is the complete suite.
      expect(detectCheckCommand(dir)?.args).toEqual(['-m', 'pytest', '-q'])
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

describe('Playwright browser builds', () => {
  // Observed verbatim on 2026-10-06 (pixel-depths, ticket 1): the package was installed by `npm ci`, the browser build was not.
  const missing = "Error: browserType.launch: Executable doesn't exist at /Users/dev/Library/Caches/ms-playwright/chromium_headless_shell-1243/chrome-mac-arm64/headless_shell\n╔═══╗\n║ Looks like Playwright Test or Playwright was just installed or updated. ║\n║ Please run the following command to download new browsers:             ║\n║     npx playwright install                                              ║"
  it('recognises each missing-browser signature as an environment failure and parses the browser from the path', () => {
    expect(isEnvironmentFailure(1, missing)).toBe(true)
    expect(isPlaywrightBrowserFailure("browserType.launch: Executable doesn't exist at C:\\Users\\dev\\AppData\\Local\\ms-playwright\\firefox-1466\\firefox\\firefox.exe")).toBe(true)
    expect(isPlaywrightBrowserFailure('Looks like Playwright was just installed or updated.')).toBe(true)
    expect(isPlaywrightBrowserFailure('Error: page.goto: net::ERR_CONNECTION_REFUSED at http://localhost:3000/')).toBe(false)
    expect(playwrightBrowser(missing)).toBe('chromium')
    expect(playwrightBrowser('at C:\\Users\\dev\\AppData\\Local\\ms-playwright\\firefox-1466\\firefox\\firefox.exe')).toBe('firefox')
    expect(playwrightBrowser('/home/ci/.cache/ms-playwright/webkit-2104/pw_run.sh')).toBe('webkit')
    expect(playwrightBrowser('Looks like Playwright was just installed or updated.')).toBeUndefined()
  })
  it('treats a browser download that cannot reach the CDN as a network precondition', () => {
    const offline = 'Downloading Chromium 131.0.6778.33 (playwright build v1148) from https://cdn.playwright.dev/dbazure/download/playwright/builds/chromium/1148/chromium-mac-arm64.zip\nError: getaddrinfo ENOTFOUND cdn.playwright.dev\nFailed to download Chromium 131.0.6778.33 (playwright build v1148), caused by\nError: getaddrinfo ENOTFOUND cdn.playwright.dev'
    expect(hostPreconditionFailure(offline)).toContain('Playwright browser download')
    expect(hostPreconditionKind(offline)).toBe('network')
    expect(hostPreconditionKind('Error: connect ETIMEDOUT 13.107.246.64:443 while fetching https://playwright.azureedge.net/builds/chromium/1148/chromium-linux.zip')).toBe('network')
    // A test that times out against the app under test is a code failure, even inside a Playwright suite.
    expect(hostPreconditionFailure('Error: connect ETIMEDOUT 127.0.0.1:3000\n    at node_modules/playwright-core/lib/client/page.js:12:1')).toBeUndefined()
    expect(hostPreconditionKind('npm error code E401\nnpm error 401 Unauthorized - GET https://npm.pkg.github.com/@acme%2fui')).toBe('credential')
    expect(hostPreconditionKind('Usage Error: Environment variable not found (NODE_AUTH_TOKEN) in /w/app/.yarnrc.yml')).toBe('environment-variable')
    expect(hostPreconditionKind('npm error code ENOTFOUND\nnpm error network request to https://registry.npmjs.org/left-pad failed, reason: getaddrinfo ENOTFOUND registry.npmjs.org')).toBe('network')
    expect(hostPreconditionKind("fatal: could not read Username for 'https://github.com': terminal prompts disabled")).toBe('credential')
    expect(hostPreconditionKind('FAIL src/app.spec.ts\n  ● renders\n    expect(received).toBe(expected)')).toBeUndefined()
  })
  it('plans the browser install only for manifests that declare Playwright, after the dependency plan, with its own timeout', () => {
    const manifest = JSON.stringify({ devDependencies: { '@playwright/test': '^1.48' } })
    const installed = root({ 'package.json': manifest }, ['node_modules/@playwright/test'])
    expect(plannedInstalls(installed, missing)).toEqual([{ ecosystem: 'node', root: installed, command: 'npx', args: ['playwright', 'install', 'chromium'], timeoutMs: 600_000, installs: 'Playwright chromium' }])
    expect(plannedInstalls(installed, 'FAIL src/app.spec.ts')).toEqual([])
    expect(plannedInstalls(root({ 'package.json': JSON.stringify({ devDependencies: { playwright: '^1.48' } }) }, ['node_modules/playwright']), 'Looks like Playwright was just installed or updated.')).toMatchObject([{ command: 'npx', args: ['playwright', 'install'], installs: 'Playwright browsers' }])
    expect(plannedInstalls(root({ 'package.json': JSON.stringify({ devDependencies: { jest: '^29' } }) }, ['node_modules/jest']), missing)).toEqual([])
    // A fresh worktree installs node_modules first: `npx playwright` needs the package.
    expect(plannedInstalls(root({ 'package.json': manifest }), missing).map(plan => [plan.command, ...plan.args])).toEqual([['npm', 'install', '--no-audit', '--no-fund', '--loglevel=error', '--no-package-lock'], ['npx', 'playwright', 'install', 'chromium']])
    expect(plannedInstalls(root({ 'package.json': manifest, 'pnpm-lock.yaml': '' }, ['node_modules/@playwright/test']), missing)).toMatchObject([{ command: 'pnpm', args: ['exec', 'playwright', 'install', 'chromium'] }])
    expect(plannedInstalls(root({ 'package.json': manifest, 'yarn.lock': '' }, ['node_modules/@playwright/test']), missing)).toMatchObject([{ command: 'yarn', args: ['playwright', 'install', 'chromium'] }])
  })
  it('runs the browser install with the plan timeout and names what it installed', async () => {
    const dir = root({ 'package.json': JSON.stringify({ devDependencies: { '@playwright/test': '^1.48' } }) }, ['node_modules/@playwright/test'])
    const spawn = vi.fn(() => ({ status: 0, stdout: '', stderr: '', pid: 1, output: [], signal: null })) as never
    const events: string[] = []
    const outcomes = await installEnvironment([dir], { spawn, failureOutput: missing, onEvent: event => { if (event.kind === 'text') events.push(event.text ?? '') } })
    expect(spawn).toHaveBeenCalledWith('npx', ['playwright', 'install', 'chromium'], expect.objectContaining({ cwd: dir, timeout: 600_000 }))
    expect(outcomes).toMatchObject([{ ok: true, detail: `installed Playwright chromium in ${path.basename(dir)}` }])
    expect(events).toContain(`Environment: installed Playwright chromium in ${path.basename(dir)}`)
    const offline = vi.fn(() => ({ status: 1, stdout: '', stderr: 'Failed to download Chromium 131.0.6778.33 (playwright build v1148), caused by\nError: getaddrinfo ENOTFOUND cdn.playwright.dev', pid: 1, output: [], signal: null })) as never
    expect((await installEnvironment([dir], { spawn: offline, failureOutput: missing }))[0]).toMatchObject({ ok: false, precondition: expect.stringContaining('CDN') })
  })
})

describe('host preparation before writer turns', () => {
  const manifest = JSON.stringify({ devDependencies: { '@playwright/test': '^1.63.0' } })
  /** A repository with Playwright installed; `browsers` are the dry-run install locations. */
  function playwrightRepo(config = '') {
    const dir = root({ 'package.json': manifest, ...(config ? { 'playwright.config.ts': config } : {}) }, ['node_modules/.bin', 'node_modules/@playwright/test'])
    writeFileSync(path.join(dir, 'node_modules/.bin/playwright'), '')
    return dir
  }
  function dryRun(locations: string[]) {
    return vi.fn((_command: string, args: readonly string[]) => ({ status: 0, stdout: args.includes('--dry-run') ? locations.map(location => `Browser (playwright v1)\n  Install location:    ${location}\n  Download url: https://cdn\n`).join('\n') : '', stderr: '', pid: 1, output: [], signal: null }))
  }

  it('reads the browsers a Playwright config runs, defaulting to chromium', () => {
    expect(configuredPlaywrightBrowsers(playwrightRepo())).toEqual(['chromium'])
    expect(configuredPlaywrightBrowsers(playwrightRepo("projects: [{ name: 'firefox', use: devices['Desktop Firefox'] }, { name: 'Mobile Safari', use: devices['iPhone 15'] }]"))).toEqual(['firefox', 'webkit'])
    expect(configuredPlaywrightBrowsers(playwrightRepo("use: { browserName: 'chromium' }, projects: [{ use: devices['Desktop Safari'] }]"))).toEqual(['chromium', 'webkit'])
  })

  it('reports browsers only when a pinned build is missing, without downloading', async () => {
    const dir = playwrightRepo()
    const present = path.join(dir, 'cache/chromium-1243')
    mkdirSync(present, { recursive: true })
    const missing = dryRun([present, path.join(dir, 'cache/chromium_headless_shell-1243')])
    expect(await missingPlaywrightBrowsers(dir, missing as never)).toEqual(['chromium'])
    expect(missing).toHaveBeenCalledWith('npx', ['--no', 'playwright', 'install', '--dry-run', 'chromium'], expect.objectContaining({ cwd: dir }))
    expect(await missingPlaywrightBrowsers(dir, dryRun([present]) as never)).toEqual([])
    // Unknown is never an install: a failing dry-run, no parsable location, or no local Playwright package.
    expect(await missingPlaywrightBrowsers(dir, vi.fn(() => ({ status: 1, stdout: '', stderr: 'boom' })) as never)).toEqual([])
    expect(await missingPlaywrightBrowsers(dir, vi.fn(() => ({ status: 0, stdout: 'nothing', stderr: '' })) as never)).toEqual([])
    const uninstalled = root({ 'package.json': manifest })
    const spawn = dryRun([path.join(dir, 'nope')])
    expect(await missingPlaywrightBrowsers(uninstalled, spawn as never)).toEqual([])
    expect(spawn).not.toHaveBeenCalled()
  })

  it('installs missing dependencies first, then the missing browser builds, and nothing when ready', async () => {
    const dir = root({ 'package.json': manifest })
    const calls: string[] = []
    const spawn = vi.fn((command: string, args: readonly string[]) => {
      calls.push([command, ...args].join(' '))
      // npm install creates the local Playwright package the browser check needs.
      if (command === 'npm') { mkdirSync(path.join(dir, 'node_modules/.bin'), { recursive: true }); mkdirSync(path.join(dir, 'node_modules/@playwright/test'), { recursive: true }); writeFileSync(path.join(dir, 'node_modules/.bin/playwright'), '') }
      const stdout = args.includes('--dry-run') ? `  Install location:    ${path.join(dir, 'cache/chromium-1243')}\n` : ''
      if (args[2] === 'install' && !args.includes('--dry-run')) mkdirSync(path.join(dir, 'cache/chromium-1243'), { recursive: true })
      return { status: 0, stdout, stderr: '', pid: 1, output: [], signal: null }
    })
    const outcomes = await prepareEnvironment([dir], { spawn: spawn as never })
    expect(outcomes.map(outcome => [outcome.command, ...outcome.args].join(' '))).toEqual(['npm install --no-audit --no-fund --loglevel=error --no-package-lock', 'npx --no playwright install chromium'])
    expect(outcomes.every(outcome => outcome.ok)).toBe(true)
    expect(outcomes[1]).toMatchObject({ installs: 'Playwright chromium', timeoutMs: 10 * 60_000 })
    calls.length = 0
    expect(await prepareEnvironment([dir], { spawn: spawn as never })).toEqual([])
    expect(calls).toEqual(['npx --no playwright install --dry-run chromium'])
  })

  it('retries a browser download that timed out over IPv4, once, and only for Playwright', async () => {
    const dir = playwrightRepo()
    const envs: Array<string | undefined> = []
    const spawn = vi.fn((_command: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv }) => {
      if (args.includes('--dry-run')) return { status: 0, stdout: `  Install location:    ${path.join(dir, 'cache/chromium-1243')}\n`, stderr: '', pid: 1, output: [], signal: null }
      envs.push(options.env?.NODE_OPTIONS)
      // A host with an AAAA record but no IPv6 route: only the IPv4-first retry connects.
      return options.env?.NODE_OPTIONS?.includes('specrails-ipv4-first')
        ? { status: 0, stdout: '', stderr: '', pid: 1, output: [], signal: null }
        : { status: 1, stdout: '', stderr: 'Error: Request to https://cdn.playwright.dev/builds/x.zip timed out after 30000ms', pid: 1, output: [], signal: null }
    })
    const events: string[] = []
    const [outcome] = await prepareEnvironment([dir], { spawn: spawn as never, onEvent: event => { if (event.text) events.push(event.text) } })
    expect(outcome).toMatchObject({ ok: true, installs: 'Playwright chromium' })
    expect(envs).toHaveLength(2)
    expect(envs[1]).toContain('--require')
    expect(existsSync(JSON.parse(envs[1]!.slice(envs[1]!.indexOf('--require') + 10)))).toBe(true)
    expect(events).toContain('Environment: the browser download timed out; retrying npx --no playwright install chromium over IPv4')
    // Other failures are not retried.
    const other = vi.fn((_command: string, args: readonly string[]) => args.includes('--dry-run')
      ? { status: 0, stdout: `  Install location:    ${path.join(dir, 'cache/x')}\n`, stderr: '', pid: 1, output: [], signal: null }
      : { status: 1, stdout: '', stderr: 'ENOSPC: no space left on device', pid: 1, output: [], signal: null })
    expect((await prepareEnvironment([dir], { spawn: other as never }))[0]).toMatchObject({ ok: false })
    expect(other.mock.calls.filter(([, args]) => !args.includes('--dry-run'))).toHaveLength(1)
  })

  it('never prepares other ecosystems ahead of a failure', async () => {
    const dir = root({ 'requirements.txt': 'pytest\n', 'go.mod': 'module x\n' })
    const spawn = vi.fn()
    expect(await prepareEnvironment([dir], { spawn: spawn as never })).toEqual([])
    expect(spawn).not.toHaveBeenCalled()
  })
})

/** A package root whose manifest declares `declared` and whose node_modules holds `installed` (name → version, or raw manifest text). */
function nodeRoot(declared: Record<string, Record<string, string>>, installed: Record<string, string>): string {
  const dir = root({ 'package.json': JSON.stringify(declared) }, ['node_modules'])
  for (const [name, version] of Object.entries(installed)) {
    mkdirSync(path.join(dir, 'node_modules', name), { recursive: true })
    writeFileSync(path.join(dir, 'node_modules', name, 'package.json'), version.startsWith('{') || version.startsWith('<') ? version : JSON.stringify({ name, version }))
  }
  return dir
}

describe('driftedNodeDependencies', () => {
  it('reports a stale minor version and accepts a satisfied range', () => {
    expect(driftedNodeDependencies(nodeRoot({ dependencies: { '@acme/experiments': '^5.24.0' } }, { '@acme/experiments': '5.23.0' })))
      .toEqual([{ name: '@acme/experiments', declared: '^5.24.0', installed: '5.23.0' }])
    expect(driftedNodeDependencies(nodeRoot({ dependencies: { '@acme/experiments': '^5.24.0' } }, { '@acme/experiments': '5.26.1' }))).toEqual([])
  })
  it('checks dev and optional dependencies, `||` ranges and prereleases with npm semantics', () => {
    const dir = nodeRoot({ devDependencies: { either: '^1.2.0 || ^2.0.0', old: '~3.1.0' }, optionalDependencies: { pre: '^1.2.0', ok: '1.x' } },
      { either: '2.4.0', old: '3.0.9', pre: '1.3.0-beta.1', ok: '1.9.9' })
    expect(driftedNodeDependencies(dir)).toEqual([{ name: 'old', declared: '~3.1.0', installed: '3.0.9' }, { name: 'pre', declared: '^1.2.0', installed: '1.3.0-beta.1' }])
  })
  it('ignores specifiers without a locally checkable version contract', () => {
    const specifiers = { ws: 'workspace:*', file: 'file:../lib', link: 'link:../lib', portal: 'portal:../p', patch: 'patch:x@1.0.0#p.patch', alias: 'npm:other@^9.0.0',
      git: 'git+https://github.com/acme/x.git#v2', short: 'acme/x', url: 'https://example.com/x.tgz', tag: 'latest', next: 'next' }
    expect(driftedNodeDependencies(nodeRoot({ dependencies: specifiers }, Object.fromEntries(Object.keys(specifiers).map(name => [name, '0.0.1']))))).toEqual([])
  })
  it('never reports absent packages or unreadable manifests, never throws and stays bounded', () => {
    expect(driftedNodeDependencies(nodeRoot({ dependencies: { absent: '^1.0.0', broken: '^1.0.0', noversion: '^1.0.0', bad: '^1.0.0' } }, { broken: '<not json', noversion: '{"name":"noversion"}', bad: '{"version":"banana"}' }))).toEqual([])
    expect(driftedNodeDependencies(root())).toEqual([])
    expect(driftedNodeDependencies(root({ 'package.json': '{ nope' }))).toEqual([])
    const many = Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`pkg${index}`, '^2.0.0']))
    expect(driftedNodeDependencies(nodeRoot({ dependencies: many }, Object.fromEntries(Object.keys(many).map(name => [name, '1.0.0']))))).toHaveLength(20)
  })
})

describe('drift-driven installs', () => {
  const stale = () => nodeRoot({ dependencies: { '@acme/experiments': '^5.24.0', react: '^18.2.0' } }, { '@acme/experiments': '5.23.0', react: '18.3.1' })
  it('plans the runner install on drift and names the packages in the outcome detail', () => {
    const dir = stale()
    writeFileSync(path.join(dir, 'yarn.lock'), '')
    const bin = mkdtempSync(path.join(tmpdir(), 'yarn-bin-')); writeFileSync(path.join(bin, process.platform === 'win32' ? 'yarn.cmd' : 'yarn'), '') // Windows runs the .cmd shim
    vi.stubEnv('PATH', bin)
    try {
      expect(plannedInstalls(dir)).toEqual([{ ecosystem: 'node', root: dir, command: 'yarn', args: ['install'], drift: [{ name: '@acme/experiments', declared: '^5.24.0', installed: '5.23.0' }] }])
      // A host without yarn installs through npx at the pinned version instead of failing to spawn.
      vi.stubEnv('PATH', path.join(bin, 'none'))
      expect(plannedInstalls(dir)[0]).toMatchObject({ command: 'npx', args: ['--yes', 'yarn@1', 'install'] })
    } finally { vi.unstubAllEnvs(); rmSync(bin, { recursive: true, force: true }) }
    expect(describeDrift([...Array(6)].map((_, index) => ({ name: `p${index}`, declared: '^2', installed: '1.0.0' })))).toBe('p0 1.0.0 does not satisfy ^2, p1 1.0.0 does not satisfy ^2, p2 1.0.0 does not satisfy ^2, p3 1.0.0 does not satisfy ^2, p4 1.0.0 does not satisfy ^2 and 1 more')
  })
  it('repairs a drifted tree once before the first role turn and plans nothing for a healthy one', async () => {
    const dir = stale()
    const spawn = vi.fn((_command: string, _args: string[], options: { cwd: string }) => {
      writeFileSync(path.join(options.cwd, 'node_modules', '@acme', 'experiments', 'package.json'), JSON.stringify({ version: '5.24.2' }))
      return { status: 0, stdout: '', stderr: '', pid: 1, output: [], signal: null }
    })
    const events: string[] = []
    const outcomes = await prepareEnvironment([dir], { spawn: spawn as never, onEvent: event => { if (event.text) events.push(event.text) } })
    expect(spawn.mock.calls.filter(([command]) => command === 'npm')).toHaveLength(1)
    expect(outcomes[0]).toMatchObject({ ok: true, detail: `installed node dependencies in ${path.basename(dir)} (@acme/experiments 5.23.0 does not satisfy ^5.24.0)` })
    expect(outcomes[0]).not.toHaveProperty('driftPersists')
    expect(events.some(text => text.includes('lockfile'))).toBe(false)
    expect((await prepareEnvironment([dir], { spawn: spawn as never })).filter(outcome => outcome.command === 'npm')).toEqual([])
    expect(plannedInstalls(nodeRoot({ dependencies: { react: '^18.2.0' } }, { react: '18.3.1' }))).toEqual([])
  })
  it('reports drift a successful install leaves in place as a lockfile problem, without installing again', async () => {
    const dir = stale()
    const spawn = vi.fn(() => ({ status: 0, stdout: '', stderr: '', pid: 1, output: [], signal: null }))
    const events: string[] = []
    const [outcome] = await installEnvironment([dir], { spawn: spawn as never, onEvent: event => { if (event.text) events.push(event.text) } })
    expect(spawn).toHaveBeenCalledTimes(1)
    expect(outcome).toMatchObject({ ok: true, driftPersists: [{ name: '@acme/experiments', installed: '5.23.0' }] })
    expect(events).toContain(`Environment: @acme/experiments 5.23.0 does not satisfy ^5.24.0 after installing in ${path.basename(dir)}; the lockfile still resolves the drifted version, so update the lockfile or the declared range.`)
  })
})

describe('drift repair over a warm-linked package entry', () => {
  it('replaces the symlinked entry with the declared version and leaves the link target untouched', async () => {
    // The warm-link shape: node_modules/exp links into a base checkout outside the root.
    const dir = realpathSync(root({}, ['app/vendor', 'app/node_modules', 'base/exp', 'pack/package']))
    const app = path.join(dir, 'app'), base = path.join(dir, 'base', 'exp')
    writeFileSync(path.join(dir, 'pack', 'package', 'package.json'), JSON.stringify({ name: 'exp', version: '2.1.0' }))
    execFileSync('tar', ['-czf', path.join(app, 'vendor', 'exp-2.1.0.tgz'), '-C', path.join(dir, 'pack'), 'package'])
    const integrity = 'sha512-' + createHash('sha512').update(readFileSync(path.join(app, 'vendor', 'exp-2.1.0.tgz'))).digest('base64')
    writeFileSync(path.join(base, 'package.json'), JSON.stringify({ name: 'exp', version: '1.0.0' }))
    symlinkSync(base, path.join(app, 'node_modules', 'exp'), 'junction')
    writeFileSync(path.join(app, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', dependencies: { exp: '^2.0.0' } }))
    writeFileSync(path.join(app, 'package-lock.json'), JSON.stringify({ name: 'app', version: '1.0.0', lockfileVersion: 3, requires: true, packages: {
      '': { name: 'app', version: '1.0.0', dependencies: { exp: '^2.0.0' } }, 'node_modules/exp': { version: '2.1.0', resolved: 'file:vendor/exp-2.1.0.tgz', integrity } } }))
    expect(driftedNodeDependencies(app)).toEqual([{ name: 'exp', declared: '^2.0.0', installed: '1.0.0' }])
    vi.stubEnv('npm_config_offline', 'true')
    try {
      const outcomes = await installEnvironment([app])
      expect(outcomes, outcomes.map(outcome => outcome.detail).join('\n')).toMatchObject([{ command: 'npm', ok: true, drift: [{ name: 'exp' }] }])
      expect(outcomes[0]).not.toHaveProperty('driftPersists')
    } finally { vi.unstubAllEnvs() }
    expect(driftedNodeDependencies(app)).toEqual([])
    expect(JSON.parse(readFileSync(path.join(base, 'package.json'), 'utf8'))).toEqual({ name: 'exp', version: '1.0.0' })
    expect(readdirSync(base)).toEqual(['package.json'])
  }, 120_000)
})


describe('hostSpawn', () => {
  // Regression: a synchronous install blocked the event loop, so the engine's
  // lease heartbeat (a timer on the same thread) could not renew and a ~50 s
  // `yarn install` ended the run with `lease_lost`.
  it('keeps the event loop free while a host command runs', async () => {
    let ticks = 0
    const timer = setInterval(() => { ticks++ }, 25)
    try {
      const result = await hostSpawn(process.execPath, ['-e', 'setTimeout(() => {}, 600)'], { cwd: process.cwd(), encoding: 'utf8', timeout: 10_000, env: process.env })
      expect(result.status).toBe(0)
    } finally {
      clearInterval(timer)
    }
    expect(ticks).toBeGreaterThanOrEqual(10)
  })

  it('returns exit status and output like spawnSync', async () => {
    const result = await hostSpawn(process.execPath, ['-e', 'process.stdout.write("out"); process.stderr.write("err"); process.exit(3)'], { cwd: process.cwd(), encoding: 'utf8', env: process.env })
    expect(result).toMatchObject({ status: 3, stdout: 'out', stderr: 'err' })
    expect(result.error).toBeUndefined()
  })

  it('kills a command that outlives its timeout and reports ETIMEDOUT', async () => {
    const started = Date.now()
    const result = await hostSpawn(process.execPath, ['-e', 'setTimeout(() => {}, 30_000)'], { cwd: process.cwd(), encoding: 'utf8', timeout: 200, env: process.env })
    expect(Date.now() - started).toBeLessThan(10_000)
    expect(result.status).toBeNull()
    expect(result.error?.message).toContain('ETIMEDOUT')
  })

  it('keeps only the tail of very large output', async () => {
    const result = await hostSpawn(process.execPath, ['-e', 'process.stdout.write("a".repeat(5000) + "END")'], { cwd: process.cwd(), encoding: 'utf8', env: process.env, maxBuffer: 100 })
    expect(result.stdout).toHaveLength(100)
    expect(result.stdout.endsWith('END')).toBe(true)
  })

  it('reports a missing command as an error result instead of throwing', async () => {
    const result = await hostSpawn('specrails-no-such-command-xyz', [], { cwd: process.cwd(), encoding: 'utf8', env: process.env })
    expect(result.status).toBeNull()
    expect(result.error).toBeDefined()
  })

  it('lets installEnvironment run its install without blocking timers', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'host-spawn-'))
    let ticks = 0
    const timer = setInterval(() => { ticks++ }, 25)
    try {
      const outcomes = await installEnvironment([dir], {
        plan: root => [{ ecosystem: 'node', root, command: process.execPath, args: ['-e', 'setTimeout(() => {}, 500)'], installs: 'slow dependencies' }],
      })
      expect(outcomes).toMatchObject([{ ok: true, detail: `installed slow dependencies in ${path.basename(dir)}` }])
    } finally {
      clearInterval(timer)
      rmSync(dir, { recursive: true, force: true })
    }
    expect(ticks).toBeGreaterThanOrEqual(8)
  })
})

describe('python environment preparation', () => {
  it('keeps the project .venv out of the delivery through the checkout exclude, also in a linked worktree', () => {
    const main = root({ 'requirements.txt': 'pytest\n' })
    execFileSync('git', ['init', '-q'], { cwd: main })
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x'], { cwd: main })
    const linked = path.join(main, '..', path.basename(main) + '-wt')
    execFileSync('git', ['worktree', 'add', '-q', linked], { cwd: main })
    writeFileSync(path.join(linked, 'requirements.txt'), 'pytest\n')
    plannedInstalls(linked)
    plannedInstalls(linked)
    const exclude = readFileSync(path.join(main, '.git', 'info', 'exclude'), 'utf8')
    expect(exclude.split('\n').filter(line => line === '/.venv/')).toHaveLength(1)
    mkdirSync(path.join(linked, '.venv'))
    writeFileSync(path.join(linked, '.venv', 'pyvenv.cfg'), 'home = /usr/bin\n')
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: linked, encoding: 'utf8' })).not.toContain('.venv')
    rmSync(linked, { recursive: true, force: true })
  })
})

describe('install robustness', () => {
  it('names a multi-repository worktree by its package, not ticket-<n>', async () => {
    const { rootLabel } = await import('./environment.js')
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const path = await import('node:path')
    const base = mkdtempSync(path.join(tmpdir(), 'label-'))
    try {
      const root = path.join(base, 'repo-id', 'flow', 'ticket-3')
      mkdirSync(root, { recursive: true })
      expect(rootLabel(root)).toBe('ticket-3')
      writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'admin-web' }))
      expect(rootLabel(root)).toBe('admin-web')
      expect(rootLabel(path.join(base, 'my-app'))).toBe('my-app')
    } finally { rmSync(base, { recursive: true, force: true }) }
  })

  it('retries a yarn install refused only by the engines range with --ignore-engines', async () => {
    const { installEnvironment } = await import('./environment.js')
    const calls: string[][] = []
    const spawn = (async (command: string, args: readonly string[]) => {
      calls.push([command, ...args])
      return args.includes('--ignore-engines')
        ? { status: 0, signal: null, stdout: 'done', stderr: '' }
        : { status: 1, signal: null, stdout: '', stderr: 'error admin-web@2.13.4: The engine "node" is incompatible with this module. Expected version "^22". Got "26.13.1"\nerror Found incompatible module.' }
    }) as never
    const events: string[] = []
    const outcomes = await installEnvironment(['/tmp/ws/ticket-1'], { spawn, plan: (root) => [{ ecosystem: 'node', root, command: 'yarn', args: ['install'] }], onEvent: (event) => { if (event.text) events.push(event.text) } })
    expect(calls).toEqual([['yarn', 'install'], ['yarn', 'install', '--ignore-engines']])
    expect(outcomes[0]!.ok).toBe(true)
    expect(events.join('\n')).toContain('declares Node ^22 but this machine runs 26.13.1')
  })
})

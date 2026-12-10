// Environment repair for the small-model (compact) runtime.
//
// A greenfield repository built by the developer has manifests but no
// installed dependencies, so every verification command fails for reasons the
// model cannot fix by editing code ("jest: command not found", exit 127,
// "Cannot find module", ModuleNotFoundError…). Feeding that back as review
// feedback makes a small model "correct" healthy code until the attempt budget
// is gone. The host owns the environment: it recognises these signatures,
// installs once per ecosystem, and only then hands a real failure to the model.
import type { SpawnSyncOptionsWithStringEncoding, SpawnSyncReturns } from 'node:child_process'
import crossSpawn from 'cross-spawn'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import semver from 'semver'
import { headlessEnvironment, packageManagerFallback, projectCommandEnvironment, verificationEnvironment } from '../../pipeline/pipeline-state.js'

// npm/pnpm/yarn are `.cmd` shims on Windows: a bare `spawnSync('npm')` is
// ENOENT there, which read as an environment failure of its own and sent the
// install/check round in circles. cross-spawn resolves the shim on every OS.
//
// Host commands run ASYNCHRONOUSLY. A synchronous spawn blocks the event loop
// for the whole install, so the engine's execution-lease heartbeat (a timer on
// the same thread) cannot renew: a ~50 s `yarn install` let the 60 s lease
// expire and the run failed with `lease_lost` right after the install.

/** The parts of a finished host command the environment logic reads. */
export interface HostRun { status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; error?: Error }
/** Runs one host command. Injectable for tests; a synchronous result is accepted too. */
export type HostSpawn = (command: string, args: readonly string[], options: SpawnSyncOptionsWithStringEncoding) => HostRun | SpawnSyncReturns<string> | Promise<HostRun>

/** Bytes of each stream retained (the tail): installs can print far more than any caller reads. */
const OUTPUT_TAIL_BYTES = 4 * 1024 * 1024

/**
 * Async counterpart of `spawnSync` with the same result shape: `status` null
 * and an `ETIMEDOUT` error after `timeout` (the child is sent `killSignal`),
 * stdout/stderr kept as bounded tails instead of failing with ENOBUFS.
 */
export const hostSpawn: HostSpawn = (command, args, options) => new Promise<HostRun>(resolve => {
  let settled = false, timedOut = false, stdout = '', stderr = ''
  const limit = options.maxBuffer ?? OUTPUT_TAIL_BYTES
  const finish = (result: HostRun): void => {
    if (settled) return
    settled = true
    if (timer) clearTimeout(timer)
    resolve(result)
  }
  let child: ReturnType<typeof crossSpawn>
  try {
    child = crossSpawn(command, [...args], { cwd: options.cwd, env: options.env, windowsHide: options.windowsHide ?? true, stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    resolve({ status: null, signal: null, stdout: '', stderr: '', error: error as Error })
    return
  }
  const timer = options.timeout ? setTimeout(() => {
    timedOut = true
    try { child.kill(options.killSignal as NodeJS.Signals | undefined ?? 'SIGTERM') } catch { /* already gone */ }
  }, options.timeout) : undefined
  const tail = (current: string, chunk: string): string => {
    const next = current + chunk
    return next.length > limit ? next.slice(next.length - limit) : next
  }
  child.stdout?.setEncoding('utf8').on('data', (chunk: string) => { stdout = tail(stdout, chunk) })
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => { stderr = tail(stderr, chunk) })
  child.on('error', error => finish({ status: null, signal: null, stdout, stderr, error }))
  child.on('close', (code, signal) => finish({
    status: timedOut ? null : code, signal, stdout, stderr,
    ...(timedOut ? { error: Object.assign(new Error(`spawn ${command} ETIMEDOUT`), { code: 'ETIMEDOUT' }) } : {}),
  }))
})
const defaultSpawn: HostSpawn = hostSpawn
const failedRun = (error: unknown): HostRun => ({ status: null, signal: null, stdout: '', stderr: '', error: error as Error })
async function runHost(spawn: HostSpawn, command: string, args: readonly string[], options: SpawnSyncOptionsWithStringEncoding): Promise<HostRun> {
  try {
    const result = await spawn(command, args, options)
    return { status: result.status, signal: result.signal, stdout: String(result.stdout ?? ''), stderr: String(result.stderr ?? ''), ...(result.error ? { error: result.error } : {}) }
  } catch (error) {
    return failedRun(error)
  }
}

/** `timeoutMs` overrides the default bound for one plan (a browser download is far larger than a dependency install). `drift`: installed direct dependencies the install must bring back inside their declared ranges. */
export interface EnvironmentInstall { ecosystem: 'node' | 'python' | 'go' | 'rust'; root: string; command: string; args: string[]; timeoutMs?: number; installs?: string; drift?: DriftedDependency[] }
/** `precondition`: the install failed for a reason only the host can repair (see hostPreconditionFailure). `driftPersists`: drifted packages a successful install left drifted (the lockfile pins them). */
export interface InstallOutcome extends EnvironmentInstall { ok: boolean; detail: string; precondition?: string; driftPersists?: DriftedDependency[] }
/** An installed direct dependency whose version does not satisfy the range package.json declares. */
export interface DriftedDependency { name: string; declared: string; installed: string }

export type HostPreconditionKind = 'network' | 'credential' | 'environment-variable' | 'toolchain' | 'setup' | 'environment'
export interface HostPrecondition {
  kind: HostPreconditionKind; reason: string; requiredAction: string
  /** The exact machine-wide install the person may approve (`rustup target add …`); never run by Core. */
  install?: string
  tool?: string
}

// A Playwright test run on a host whose browser cache was never populated (a
// fresh machine, a new Playwright version): the package is installed, the
// browser build it pins is not. `playwright install` is the documented fix.
const PLAYWRIGHT_SIGNATURES: RegExp[] = [
  /browserType\.launch: Executable doesn't exist at/i,
  /Looks like Playwright was just installed or updated/i,
  /ms-playwright[\\/](?:chromium|firefox|webkit|chromium_headless_shell)[-_]\d+/i,
]
/** True when a verification failure names a missing Playwright browser build. */
export function isPlaywrightBrowserFailure(output: string): boolean {
  const tail = output.slice(-6000)
  return PLAYWRIGHT_SIGNATURES.some(pattern => pattern.test(tail))
}
/** The browser the missing build path names (`chromium_headless_shell-1243` → `chromium`), undefined when none is parsable. */
export function playwrightBrowser(output: string): 'chromium' | 'firefox' | 'webkit' | undefined {
  const match = /ms-playwright[\\/](chromium|firefox|webkit|chromium_headless_shell)[-_]\d+/i.exec(output.slice(-6000))
  if (!match) return undefined
  const name = match[1]!.toLowerCase()
  return name === 'chromium_headless_shell' ? 'chromium' : name as 'chromium' | 'firefox' | 'webkit'
}

const ENVIRONMENT_SIGNATURES: RegExp[] = [
  /command not found/i,
  /is not recognized as an internal or external command/i,
  /\bENOENT\b.*\b(?:spawn|npm|npx|node|pnpm|yarn|pytest|python3?|go|cargo)\b/i,
  /Cannot find module '(?!\.{1,2}\/)/i,
  /Cannot find package '/i,
  /ModuleNotFoundError: No module named/i,
  /No module named/i,
  /npm ERR! (?:missing|404|code ENOENT)/i,
  /error: could not find `.*` in registry|failed to load manifest for dependency/i,
  /cannot find package ".*" in any of/i,
  /jest: not found|vitest: not found|mocha: not found|tsc: not found|pytest: not found/i,
  /TS2582|Do you need to install type definitions|Try `npm i --save-dev @types\//i,
  /Module (?:[\w@./-]+) in the \w+ option was not found|Preset [\w@./-]+ not found|Cannot find module '(?:ts-jest|babel-jest|@swc\/jest|ts-node|tsx)'/i,
  // Yarn Berry refuses to run scripts in a checkout that was never installed.
  /doesn't seem to have been installed - running an install there might help|Couldn't find the node_modules state file - running an install might help/i,
  ...PLAYWRIGHT_SIGNATURES,
]

// A native addon built by a different Node than the one running the check
// ("was compiled against a different Node.js version using NODE_MODULE_VERSION
// 127. This version of Node.js requires NODE_MODULE_VERSION 141"). Every test
// that loads it fails at once, whatever the change: the install is stale for
// this Node, and `npm rebuild` with the verifying Node is the fix.
const NATIVE_ABI_MISMATCH = /compiled against a different Node\.js version using\s+NODE_MODULE_VERSION\s+\d+/i
const NATIVE_ADDON_PATH = /The module '([^']+\.node)'\s*\n?\s*was compiled against a different Node\.js version/gi
/** The output is scanned whole (bounded): the mismatch is reported once per failing file, often far from the summary tail. */
const NATIVE_SCAN_LIMIT = 400_000
/**
 * Packages whose native addon was built for another Node, named from the
 * addon paths the error reports (`…/node_modules/better-sqlite3/build/…` →
 * `better-sqlite3`). An empty list means the mismatch was reported without a
 * parsable path; undefined means the output shows no mismatch at all.
 */
export function nativeAddonMismatch(output: string): string[] | undefined {
  const text = output.slice(-NATIVE_SCAN_LIMIT)
  if (!NATIVE_ABI_MISMATCH.test(text)) return undefined
  const packages = new Set<string>()
  for (const match of text.matchAll(NATIVE_ADDON_PATH)) {
    const parts = match[1]!.split(/[\\/]/)
    const index = parts.lastIndexOf('node_modules')
    const first = index >= 0 ? parts[index + 1] : undefined
    if (!first) continue
    const name = first.startsWith('@') && parts[index + 2] ? `${first}/${parts[index + 2]}` : first
    if (/^(?:@[\w.-]+\/)?[\w.-]+$/.test(name)) packages.add(name)
  }
  return [...packages].sort()
}

/** True when a verification failure looks like a missing toolchain/dependency rather than a code defect. */
export function isEnvironmentFailure(exitCode: number | null | undefined, output: string): boolean {
  if (exitCode === 127) return true
  const tail = output.slice(-6000)
  return ENVIRONMENT_SIGNATURES.some(pattern => pattern.test(tail)) || nativeAddonMismatch(output) !== undefined
}

const REGISTRY = String.raw`(?:registry|npmjs\.org|yarnpkg\.com|npm\.pkg\.github\.com|pkgs\.dev\.azure\.com|jfrog|artifactory|nexus|pypi\.org|crates\.io|proxy\.golang\.org)`
/**
 * Failures that no edit to the change can repair, because the verification
 * process itself lacks something only the host can grant: an environment
 * variable a configuration file references, registry credentials, registry
 * network access, git credentials for a dependency. Feeding them to a fixer
 * makes it edit package-manager configuration to route around the missing
 * secret (observed: `.yarnrc.yml` rewritten, reverted by review, rewritten
 * again). Returns a short host-facing reason, or undefined.
 */
export function hostPreconditionFailure(output: string): string | undefined {
  return hostPrecondition(output)?.reason
}
/** The blocker kind the matched precondition belongs to; undefined when the output is not a host precondition. */
export function hostPreconditionKind(output: string): HostPreconditionKind | undefined {
  return hostPrecondition(output)?.kind
}
const PLAYWRIGHT_CDN = String.raw`(?:cdn\.playwright\.dev|playwright\.azureedge\.net|playwright-akamai\.azureedge\.net|playwright-verizon\.azureedge\.net)`
/** Classifies a host precondition with its kind, host-facing reason and the action that unblocks it. */
export function hostPrecondition(output: string): HostPrecondition | undefined {
  const text = output.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '').slice(-16_000)
  const variable = /Environment variable not found \(([A-Za-z_][A-Za-z0-9_]*)\)/.exec(text)
  if (variable) return { kind: 'environment-variable', reason: `the environment variable ${variable[1]} is not available to verification commands, and a package-manager configuration file requires it`,
    requiredAction: `Make ${variable[1]} available to Specrails (for example in the login shell profile it loads), then retry the run.` }
  if (/\bYN0041\b/.test(text) || /YN0035[\s\S]{0,400}?Response Code: 40[13]\b/.test(text) || /Response code 40[13] \((?:Unauthorized|Forbidden)\)/i.test(text)
    || /npm (?:ERR!|error) code (?:E401|E403|ENEEDAUTH)\b/.test(text) || /ERR_PNPM_FETCH_40[13]\b/.test(text)
    || new RegExp(String.raw`\b40[13] (?:Unauthorized|Forbidden)\b[^\n]{0,80}https?://[^\s]*${REGISTRY}`, 'i').test(text)
    || /\b(?:401|403) Client Error: (?:Unauthorized|Forbidden) for url/.test(text)) return { kind: 'credential', reason: 'the package registry rejected the credentials available to verification commands (HTTP 401/403)',
    requiredAction: 'Refresh the registry credentials Specrails can use (for example a new token in the login shell profile it loads), then retry the run.' }
  // The browser download is checked before registry reachability: its CDN is
  // not a package registry, and the fix is a different command.
  if (/Failed to download (?:Chrome for Testing|Chromium|Firefox|WebKit|chromium|firefox|webkit|FFMPEG|ffmpeg)\b/i.test(text)
    || new RegExp(String.raw`Error: (?:getaddrinfo ENOTFOUND|connect ETIMEDOUT|connect ECONNREFUSED|ECONNRESET|ETIMEDOUT)[^\n]{0,300}${PLAYWRIGHT_CDN}`, 'i').test(text)) return { kind: 'network', reason: 'the Playwright browser download cannot reach its CDN from the verification environment',
    requiredAction: 'Download the Playwright browsers with network access (`npx playwright install`), then retry the run.' }
  if (/npm (?:ERR!|error) code (?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|ECONNRESET)\b/.test(text) || /ERR_PNPM_META_FETCH_FAIL\b/.test(text)
    || new RegExp(String.raw`\b(?:ENOTFOUND|EAI_AGAIN)\b[^\n]{0,200}${REGISTRY}|${REGISTRY}[^\n]{0,200}\b(?:ENOTFOUND|EAI_AGAIN)\b`, 'i').test(text)) return { kind: 'network', reason: 'the package registry cannot be reached from the verification environment',
    requiredAction: 'Give the verification environment network access to the package registry, then retry the run.' }
  // PEP 668: Homebrew/Debian Pythons refuse system-wide installs; the fix is a project venv, not a code edit.
  if (/error: externally-managed-environment\b/.test(text)) return { kind: 'toolchain', reason: 'the system Python refuses package installs (PEP 668 externally managed environment), so verification needs a project virtual environment',
    requiredAction: 'Add setup commands that create a project virtual environment with the Python version the project targets (for example `python3.11 -m venv .venv` and `.venv/bin/pip install -r requirements.txt`), run the checks with `.venv/bin/python`, then retry the run.' }
  // A full disk fails every install, build and test the same way; no code change frees space.
  if (/\bENOSPC\b|[Nn]o space left on device|There is not enough space on the disk/.test(text)) return { kind: 'environment', reason: 'the disk that holds the run checkout is full (no space left on device)',
    requiredAction: 'Free disk space on the volume that holds the Specrails run checkouts (at least a few GB), then retry the run.' }
  // A toolchain component the machine lacks: installing it changes every project on the
  // machine, so it is the person's step, never a correction round's.
  const rustTarget = /the `([\w.-]+)` target may not be installed/.exec(text)
  if (rustTarget) return { kind: 'toolchain', reason: `the Rust target ${rustTarget[1]} is not installed on this machine`,
    requiredAction: `Install the target once with \`rustup target add ${rustTarget[1]}\` (it is shared by every project on this machine), then retry the run.`,
    install: `rustup target add ${rustTarget[1]}`, tool: `the Rust target ${rustTarget[1]}` }
  const rustComponent = /'([\w-]+)' is not installed for the toolchain '([^']+)'|error: component '([\w-]+)' (?:for target '[^']+' )?is unavailable/.exec(text)
  if (rustComponent) { const component = (rustComponent[1] ?? rustComponent[3])!.replace(/^cargo-/, ''); return { kind: 'toolchain', reason: `the Rust component ${component} is not installed for the active toolchain`,
    requiredAction: `Install it once with \`rustup component add ${component}\`, then retry the run.`, install: `rustup component add ${component}`, tool: `the Rust component ${component}` } }
  if (/SDK location not found\. Define (?:a valid SDK location|location) with an ANDROID_HOME/.test(text)) return { kind: 'toolchain', reason: 'the Android SDK is not installed or not configured (no ANDROID_HOME or sdk.dir) for verification commands',
    requiredAction: 'Install the Android SDK (for example with Android Studio) and make ANDROID_HOME available to Specrails in the login shell profile it loads, then retry the run.' }
  if (/(?:permission denied|operation not permitted)[^\n]{0,240}docker\.sock|Cannot connect to the Docker daemon at\b/i.test(text)) return { kind: 'environment', reason: 'the Docker daemon is not reachable from the verification process',
    requiredAction: 'Start Docker (Docker Desktop or the daemon) and make its socket available to the user Specrails runs as, then retry the run.' }
  if (/fatal: could not read (?:Username|Password) for/.test(text) || /Permission denied \(publickey\)/.test(text)) return { kind: 'credential', reason: 'git credentials needed to fetch a dependency are not available to verification commands',
    requiredAction: 'Make the git credentials that fetch the dependency (an SSH key or credential helper) available to Specrails, then retry the run.' }
  return undefined
}

/** Packages a failure output names explicitly (`Try \`npm i --save-dev @types/jest\``); the host installs exactly those. */
export function suggestedPackages(output: string): string[] {
  const packages = new Set<string>()
  for (const match of output.matchAll(/npm i(?:nstall)? (?:--save-dev |-D )?((?:@[\w-]+\/)?[\w.-]+)/g)) if (match[1]) packages.add(match[1])
  // Jest names the missing transform/preset module itself.
  for (const match of output.matchAll(/Module ((?:@[\w-]+\/)?[\w.-]+) in the \w+ option was not found|Preset ((?:@[\w-]+\/)?[\w.-]+) not found/g)) { const name = match[1] ?? match[2]; if (name) { packages.add(name); if (name === 'ts-jest') packages.add('typescript') } }
  return [...packages].slice(0, 5)
}
/** Dependencies package.json declares that node_modules does not hold (bounded). */
export function missingNodeDependencies(root: string): string[] {
  let manifest: Record<string, unknown>
  try { manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as Record<string, unknown> } catch { return [] }
  const declared = new Set<string>()
  for (const field of ['dependencies', 'devDependencies']) {
    const block = manifest[field]
    if (block && typeof block === 'object') for (const name of Object.keys(block as object)) declared.add(name)
  }
  return [...declared].filter(name => !existsSync(path.join(root, 'node_modules', name))).slice(0, 20)
}
// Specifiers with no installed-version contract to check locally; reporting
// them would plan an install on every run.
const NON_SEMVER_SPECIFIER = /^(?:workspace:|file:|link:|portal:|patch:|npm:|catalog:|git[+:]|github:|gitlab:|bitbucket:|https?:|ssh:)|\//
/**
 * Installed direct dependencies whose version fails the range package.json
 * declares (bounded, never throws): a tree installed for other inputs, such as
 * a warm link from a base checkout or a manifest edited after the install,
 * passes `missingNodeDependencies` and then fails lint on an untouched file.
 * Absent packages are `missingNodeDependencies`' to report.
 */
export function driftedNodeDependencies(root: string): DriftedDependency[] {
  let manifest: Record<string, unknown>
  try { manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as Record<string, unknown> } catch { return [] }
  const drifted = new Map<string, DriftedDependency>()
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    const block = manifest[field]
    if (!block || typeof block !== 'object' || Array.isArray(block)) continue
    for (const [name, declared] of Object.entries(block as Record<string, unknown>)) {
      if (drifted.has(name) || typeof declared !== 'string' || NON_SEMVER_SPECIFIER.test(declared.trim())) continue
      const range = semver.validRange(declared)
      if (!range) continue
      let installed: unknown
      try { installed = (JSON.parse(readFileSync(path.join(root, 'node_modules', name, 'package.json'), 'utf8')) as { version?: unknown }).version } catch { continue }
      if (typeof installed !== 'string' || !semver.valid(installed)) continue
      if (!semver.satisfies(installed, range, { includePrerelease: false })) drifted.set(name, { name, declared, installed })
      if (drifted.size >= 20) return [...drifted.values()]
    }
  }
  return [...drifted.values()]
}
/** `@acme/experiments 5.23.0 does not satisfy ^5.24.0, …` for up to five packages. */
export function describeDrift(drift: readonly DriftedDependency[]): string {
  return drift.slice(0, 5).map(item => `${item.name} ${item.installed} does not satisfy ${item.declared}`).join(', ') + (drift.length > 5 ? ` and ${drift.length - 5} more` : '')
}
/** Browser builds are ~150 MB each; the default 5-minute install bound is too short on a slow link. */
const PLAYWRIGHT_INSTALL_TIMEOUT_MS = 10 * 60_000
/** True when package.json declares `@playwright/test` or `playwright`; only those repositories get a browser install plan. */
function declaresPlaywright(root: string): boolean {
  let manifest: Record<string, unknown>
  try { manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as Record<string, unknown> } catch { return false }
  return ['dependencies', 'devDependencies', 'optionalDependencies'].some(field => {
    const block = manifest[field]
    return !!block && typeof block === 'object' && ['@playwright/test', 'playwright'].some(name => Object.hasOwn(block as object, name))
  })
}
/** Adds a pattern to the checkout's own `.git/info/exclude` (never committed); best effort. */
function excludeLocally(root: string, pattern: string): void {
  try {
    const git = path.join(root, '.git')
    let gitDir = git
    if (existsSync(git) && !statSync(git).isDirectory()) {
      const pointer = /^gitdir:\s*(.+)$/m.exec(readFileSync(git, 'utf8'))?.[1]?.trim()
      if (!pointer) return
      gitDir = path.resolve(root, pointer)
      const common = path.join(gitDir, 'commondir')
      if (existsSync(common)) gitDir = path.resolve(gitDir, readFileSync(common, 'utf8').trim())
    }
    if (!existsSync(gitDir)) return
    const file = path.join(gitDir, 'info', 'exclude')
    const current = existsSync(file) ? readFileSync(file, 'utf8') : ''
    if (current.split(/\r?\n/).includes(pattern)) return
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, `${current}${current && !current.endsWith('\n') ? '\n' : ''}${pattern}\n`)
  } catch { /* the delivery's own hygiene still refuses untracked environment output */ }
}

/** The installs a repository root needs, judged from its manifests and the absence of their install output. */
export function plannedInstalls(root: string, failureOutput = ''): EnvironmentInstall[] {
  const plans: EnvironmentInstall[] = []
  const suggested = suggestedPackages(failureOutput)
  const has = (file: string): boolean => existsSync(path.join(root, file))
  // Preparing the environment is not authorship: a repository that keeps no
  // npm lockfile must not get one from the host's install, or the delivery
  // commits a package-lock.json nobody asked for.
  const npmLock = has('package-lock.json') || has('npm-shrinkwrap.json') ? [] : ['--no-package-lock']
  if (suggested.length && has('package.json')) {
    const runner = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : 'npm'
    plans.push({ ecosystem: 'node', root, command: runner, args: runner === 'npm' ? ['install', '--save-dev', '--no-audit', '--no-fund', '--loglevel=error', ...npmLock, ...suggested] : runner === 'yarn' ? ['add', '--dev', ...suggested] : ['add', '-D', ...suggested] })
  }
  // A manifest edited after the first install (a later task group adds
  // jest-extended) leaves node_modules present but incomplete; verify then
  // fails on the environment, not the code. Declared-but-absent ⇒ reinstall.
  // A version outside its declared range (a stale warm-linked tree) is the
  // same kind of gap: the same install brings it back in range.
  const drift = has('package.json') && has('node_modules') ? driftedNodeDependencies(root) : []
  if (has('package.json') && (!has('node_modules') || missingNodeDependencies(root).length || drift.length)) {
    const runner = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : 'npm'
    // A yarn/pnpm the host lacks installs through npx at the pinned version, like verification does.
    const viaNpx = runner === 'npm' ? null : packageManagerFallback(runner, root, projectCommandEnvironment(process.env))
    plans.push({ ecosystem: 'node', root, command: viaNpx ? 'npx' : runner, args: runner === 'npm' ? ['install', '--no-audit', '--no-fund', '--loglevel=error', ...npmLock] : [...(viaNpx ?? []), 'install'], ...(drift.length ? { drift } : {}) })
  }
  // A native addon built for another Node (an agent or a person ran the
  // install or `npm rebuild` with a different Node than the one verifying):
  // rebuild it with the verifying Node. The install itself is complete, so the
  // dependency plan above does not cover it.
  const stale = has('package.json') && has('node_modules') ? nativeAddonMismatch(failureOutput) : undefined
  if (stale) {
    const runner = has('pnpm-lock.yaml') ? 'pnpm' : 'npm'
    plans.push({ ecosystem: 'node', root, command: runner, args: ['rebuild', ...stale],
      installs: `native addons for this Node (${stale.length ? stale.join(', ') : 'all packages'})` })
  }
  // After the dependency plan: a fresh worktree needs node_modules before
  // `playwright install` can run at all.
  if (isPlaywrightBrowserFailure(failureOutput) && declaresPlaywright(root)) {
    const runner = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : 'npx'
    const browser = playwrightBrowser(failureOutput)
    plans.push({ ecosystem: 'node', root, command: runner, args: [...(runner === 'pnpm' ? ['exec'] : []), 'playwright', 'install', ...(browser ? [browser] : [])],
      timeoutMs: PLAYWRIGHT_INSTALL_TIMEOUT_MS, installs: `Playwright ${browser ?? 'browsers'}` })
  }
  if ((has('requirements.txt') || has('pyproject.toml')) && !has('.venv') && !has('venv')) {
    // Never install into the system Python (PEP 668 refuses it on Homebrew/Debian, and it
    // would leak packages across projects): create the project's own .venv, kept out of
    // the delivery by the worktree's local exclude, and install into it. Verification
    // commands run with that .venv activated (see activateProjectVirtualEnv).
    const windows = process.platform === 'win32'
    const python = windows ? 'python' : 'python3'
    const venvPython = path.join(root, '.venv', windows ? 'Scripts' : 'bin', windows ? 'python.exe' : 'python')
    excludeLocally(root, '/.venv/')
    plans.push({ ecosystem: 'python', root, command: python, args: ['-m', 'venv', '.venv'], installs: 'a project virtual environment (.venv)' })
    plans.push({ ecosystem: 'python', root, command: venvPython, args: has('requirements.txt') ? ['-m', 'pip', 'install', '-q', '-r', 'requirements.txt'] : ['-m', 'pip', 'install', '-q', '-e', '.'] })
  }
  if (has('go.mod')) plans.push({ ecosystem: 'go', root, command: 'go', args: ['mod', 'download'] })
  if (has('Cargo.toml') && !has('target')) plans.push({ ecosystem: 'rust', root, command: 'cargo', args: ['fetch'] })
  return plans
}

/** Rewrites an exact, unpublished version in package.json to `^<major>.0.0`; true when something changed. */
function relaxManifestPin(root: string, name: string, version: string): boolean {
  const file = path.join(root, 'package.json')
  let manifest: Record<string, unknown>
  try { manifest = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown> } catch { return false }
  const major = /^v?(\d+)/.exec(version)?.[1]
  let changed = false
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    const block = manifest[field]
    if (!block || typeof block !== 'object') continue
    const deps = block as Record<string, unknown>
    if (deps[name] === version || deps[name] === `=${version}`) { deps[name] = major ? `^${major}.0.0` : 'latest'; changed = true }
  }
  if (changed) writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n')
  return changed
}

const ENGINE_MISMATCH = /The engine "node" is incompatible with this module\. Expected version "([^"]+)"\. Got "([^"]+)"/

/** A yarn install (direct, or yarn run through npx at its pinned version). */
function isYarnInstall(plan: EnvironmentInstall): boolean {
  return (plan.command === 'yarn' || (plan.command === 'npx' && plan.args.some(arg => /^yarn(@|$)/.test(arg)))) && plan.args.includes('install') && !plan.args.includes('--ignore-engines')
}

/**
 * How an install names its repository in the log. Every worktree of a multi-repository
 * run is called `ticket-<n>`, so its package (or module) name says which repository it is.
 */
export function rootLabel(root: string): string {
  const base = path.basename(root)
  if (!/^ticket-\d+$/.test(base)) return base
  try {
    const name = (JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { name?: unknown }).name
    if (typeof name === 'string' && name.trim()) return name.trim()
  } catch { /* no package.json */ }
  try {
    const module = /^module\s+(\S+)/m.exec(readFileSync(path.join(root, 'go.mod'), 'utf8'))?.[1]
    if (module) return module.split('/').pop()!
  } catch { /* no go.mod */ }
  return base
}

/** Runs each planned install once, bounded; never throws. */
export interface InstallIo { spawn?: HostSpawn; timeoutMs?: number; failureOutput?: string; lockfileRepair?: boolean; onEvent?: (event: { kind: 'tool-start' | 'tool-end' | 'text'; tool?: string; detail?: string; text?: string }) => void
  /** The installs for one root; the failure-driven plan by default. */
  plan?: (root: string) => EnvironmentInstall[] }
export async function installEnvironment(roots: readonly string[], io: InstallIo = {}): Promise<InstallOutcome[]> {
  const spawn = io.spawn ?? defaultSpawn
  const outcomes: InstallOutcome[] = []
  for (const root of roots) {
    for (const plan of io.plan ? io.plan(root) : plannedInstalls(root, io.failureOutput ?? '')) {
      io.onEvent?.({ kind: 'tool-start', tool: plan.command, detail: `${plan.args.join(' ')} (${rootLabel(root)})` })
      const run = (): Promise<HostRun> => runHost(spawn, plan.command, plan.args, { cwd: root, encoding: 'utf8', timeout: plan.timeoutMs ?? io.timeoutMs ?? 5 * 60_000, windowsHide: true, env: projectCommandEnvironment(process.env) })
      let result = await run()
      // A model that writes package-lock.json by hand invents integrity hashes
      // (npm EINTEGRITY) or pins versions that never existed (ETARGET/E404 on a
      // locked entry). The lock is not candidate content: drop it and let npm
      // resolve the manifest once more.
      const lock = plan.ecosystem === 'node' ? ['package-lock.json', 'npm-shrinkwrap.json'].map(name => path.join(root, name)).find(file => existsSync(file)) : undefined
      if (io.lockfileRepair !== false && result.status !== 0 && lock && /EINTEGRITY|ETARGET|E404|ENOTCACHED|Invalid: lock file/.test(String(result.stderr))) {
        try { unlinkSync(lock) } catch { /* the retry below then repeats the failure honestly */ }
        io.onEvent?.({ kind: 'text', text: `Environment: ${path.basename(lock)} did not match the registry; removed it and retrying ${plan.command} ${plan.args.join(' ')}` })
        result = await run()
      }
      // A pin the registry has never published ("No matching version found for
      // @babel/preset-env@7.23.0"): the model invented the version. Relax that
      // one dependency to the caret of its major and retry once.
      const unpublished = plan.ecosystem === 'node' && result.status !== 0 ? /No matching version found for ((?:@[\w.-]+\/)?[\w.-]+)@([^\s.]+(?:\.[^\s.]+)*)\.?(?:\n|$)/.exec(String(result.stderr)) : null
      if (unpublished && relaxManifestPin(root, unpublished[1]!, unpublished[2]!)) {
        io.onEvent?.({ kind: 'text', text: `Environment: ${unpublished[1]}@${unpublished[2]} is not published; relaxed the pin in package.json and retrying ${plan.command} ${plan.args.join(' ')}` })
        result = await run()
      }
      // Yarn classic refuses a Node outside the package's `engines` range ("The engine
      // "node" is incompatible with this module") before resolving anything. The range
      // is advisory for an install whose verification runs on the host's Node anyway:
      // install once more ignoring it, and say so.
      if (result.status !== 0 && plan.ecosystem === 'node' && isYarnInstall(plan) && ENGINE_MISMATCH.test(`${result.stdout ?? ''}\n${result.stderr ?? ''}`)) {
        const engine = ENGINE_MISMATCH.exec(`${result.stdout ?? ''}\n${result.stderr ?? ''}`)
        io.onEvent?.({ kind: 'text', text: `Environment: ${rootLabel(root)} declares Node ${engine?.[1] ?? 'another version'} but this machine runs ${engine?.[2] ?? process.version}; installing once more with --ignore-engines` })
        const relaxed = [...plan.args, '--ignore-engines']
        result = await runHost(spawn, plan.command, relaxed, { cwd: root, encoding: 'utf8', timeout: plan.timeoutMs ?? io.timeoutMs ?? 5 * 60_000, windowsHide: true, env: projectCommandEnvironment(process.env) })
      }
      // Playwright's downloader tries IPv6 first; on a host whose DNS returns
      // an AAAA record without an IPv6 route, Node's family auto-selection
      // times the request out before IPv4 is tried. Retry once preferring IPv4.
      if (result.status !== 0 && plan.installs?.startsWith('Playwright') && NETWORK_TIMEOUT.test(`${result.stdout ?? ''}\n${result.stderr ?? ''}`)) {
        const preload = ipv4FirstPreload()
        if (preload) {
          io.onEvent?.({ kind: 'text', text: `Environment: the browser download timed out; retrying ${plan.command} ${plan.args.join(' ')} over IPv4` })
          result = await runHost(spawn, plan.command, plan.args, { cwd: root, encoding: 'utf8', timeout: plan.timeoutMs ?? io.timeoutMs ?? 5 * 60_000, windowsHide: true, env: { ...projectCommandEnvironment(process.env), NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --require ${JSON.stringify(preload)}`.trim() } })
        }
      }
      io.onEvent?.({ kind: 'tool-end', tool: plan.command })
      const ok = result.status === 0
      const detail = ok ? `installed ${plan.installs ?? `${plan.ecosystem} dependencies`} in ${rootLabel(root)}${plan.drift?.length ? ` (${describeDrift(plan.drift)})` : ''}` : `${plan.command} ${plan.args.join(' ')} failed in ${rootLabel(root)}: ${String(result.stderr || result.error?.message || `exit ${result.status}`).trim().slice(0, 400)}`
      io.onEvent?.({ kind: 'text', text: `Environment: ${detail}` })
      // An install that leaves the drift in place means the lockfile itself
      // resolves the old version: a code change, never a second install.
      const persisting = ok && plan.drift?.length ? driftedNodeDependencies(root).filter(item => plan.drift!.some(before => before.name === item.name)) : []
      if (persisting.length) io.onEvent?.({ kind: 'text', text: `Environment: ${describeDrift(persisting)} after installing in ${rootLabel(root)}; the lockfile still resolves the drifted version, so update the lockfile or the declared range.` })
      const precondition = ok ? undefined : hostPreconditionFailure(`${result.stdout ?? ''}\n${result.stderr ?? ''}`)
      outcomes.push({ ...plan, ok, detail, ...(precondition ? { precondition } : {}), ...(persisting.length ? { driftPersists: persisting } : {}) })
    }
  }
  return outcomes
}

const PLAYWRIGHT_CONFIGS = ['playwright.config.ts', 'playwright.config.mts', 'playwright.config.cts', 'playwright.config.js', 'playwright.config.mjs', 'playwright.config.cjs']
type PlaywrightBrowser = 'chromium' | 'firefox' | 'webkit'
/** Browsers the repository's Playwright config runs (by project names, devices or browserName); chromium when it names none. */
export function configuredPlaywrightBrowsers(root: string): PlaywrightBrowser[] {
  const file = PLAYWRIGHT_CONFIGS.map(name => path.join(root, name)).find(candidate => existsSync(candidate))
  let source = ''
  try { if (file) source = readFileSync(file, 'utf8').slice(0, 200_000) } catch { /* unreadable config: the default browser */ }
  const browsers: PlaywrightBrowser[] = []
  if (/\b(?:chromium|chrome|edge|pixel|galaxy)\b/i.test(source)) browsers.push('chromium')
  if (/\bfirefox\b/i.test(source)) browsers.push('firefox')
  if (/\b(?:webkit|safari|iphone|ipad)\b/i.test(source)) browsers.push('webkit')
  return browsers.length ? browsers : ['chromium']
}
/** How to run the repository's own Playwright CLI; undefined until its package is installed (never downloads one). */
function playwrightCli(root: string): { command: string; args: string[] } | undefined {
  const bin = path.join(root, 'node_modules', '.bin')
  if (!['playwright', 'playwright.cmd'].some(name => existsSync(path.join(bin, name)))) return undefined
  if (existsSync(path.join(root, 'pnpm-lock.yaml'))) return { command: 'pnpm', args: ['exec', 'playwright'] }
  if (existsSync(path.join(root, 'yarn.lock'))) return { command: 'yarn', args: ['playwright'] }
  return { command: 'npx', args: ['--no', 'playwright'] }
}
/**
 * The configured browsers when any build the installed Playwright pins is
 * missing from the host cache. `install --dry-run` names the exact install
 * locations without downloading; an unreadable answer means "unknown", never
 * an install.
 */
export async function missingPlaywrightBrowsers(root: string, spawn: HostSpawn = defaultSpawn): Promise<PlaywrightBrowser[]> {
  if (!declaresPlaywright(root)) return []
  const cli = playwrightCli(root)
  if (!cli) return []
  const browsers = configuredPlaywrightBrowsers(root)
  const result = await runHost(spawn, cli.command, [...cli.args, 'install', '--dry-run', ...browsers], { cwd: root, encoding: 'utf8', timeout: 30_000, windowsHide: true, env: projectCommandEnvironment(process.env) })
  if (result.status !== 0) return []
  const locations = [...String(result.stdout ?? '').matchAll(/Install location:\s+(.+?)\s*$/gm)].map(match => match[1]!)
  return locations.length && locations.some(location => !existsSync(location)) ? browsers : []
}

/**
 * Host preparation before an agent edits a repository: the dependencies its
 * manifest declares but are not installed, then the browser builds its
 * Playwright pins. Agents run sandboxed (Codex cannot write the browser cache
 * or reach it at all), so what they need must already be there. Only cheap,
 * idempotent, project-local work happens here; other ecosystems keep their
 * failure-driven repair at verification.
 */
export async function prepareEnvironment(roots: readonly string[], io: Omit<InstallIo, 'plan' | 'failureOutput'> = {}): Promise<InstallOutcome[]> {
  const spawn = io.spawn ?? defaultSpawn
  const dependencies = await installEnvironment(roots, { ...io, plan: root => plannedInstalls(root).filter(plan => plan.ecosystem === 'node') })
  // The browser plan needs the async dry-run, so it is resolved per root first.
  const browserPlans = new Map<string, EnvironmentInstall[]>()
  for (const root of roots) {
    const missing = await missingPlaywrightBrowsers(root, spawn)
    const cli = missing.length ? playwrightCli(root) : undefined
    browserPlans.set(root, cli ? [{ ecosystem: 'node', root, command: cli.command, args: [...cli.args, 'install', ...missing], timeoutMs: PLAYWRIGHT_INSTALL_TIMEOUT_MS, installs: `Playwright ${missing.join(', ')}` }] : [])
  }
  const browsers = await installEnvironment(roots, { ...io, plan: root => browserPlans.get(root) ?? [] })
  return [...dependencies, ...browsers]
}

const NETWORK_TIMEOUT = /timed out after \d+ ?ms|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH/i
/**
 * A Node preload that answers IPv6 lookups with nothing when the host has an
 * IPv4 address, so dual-stack clients connect over IPv4. Written once to the
 * temp directory; undefined when it cannot be written.
 */
export function ipv4FirstPreload(): string | undefined {
  const file = path.join(tmpdir(), 'specrails-ipv4-first-v1.cjs')
  if (existsSync(file)) return file
  try {
    writeFileSync(file, [
      "const dns = require('node:dns')",
      'const lookup = dns.promises.lookup.bind(dns.promises)',
      'dns.promises.lookup = async (hostname, options) => {',
      "  const family = typeof options === 'number' ? options : options && options.family",
      '  if (family === 6) {',
      '    const v4 = await lookup(hostname, { all: true, family: 4 }).catch(() => [])',
      "    if (v4.length) { if (options && typeof options === 'object' && options.all) return []; throw Object.assign(new Error('IPv6 skipped: ' + hostname), { code: 'ENOTFOUND' }) }",
      '  }',
      '  return lookup(hostname, options)',
      '}',
      '',
    ].join('\n'))
    return file
  } catch { return undefined }
}

/** The repository's own test command, judged from its manifest (npm/pnpm/yarn `test` script, pytest, go, cargo); undefined when none. */
export function detectCheckCommand(root: string): { command: string; args: string[] } | undefined {
  const has = (file: string): boolean => existsSync(path.join(root, file))
  if (has('package.json')) {
    try {
      const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { scripts?: Record<string, string> }
      const test = manifest.scripts?.test
      if (test && !/no test specified/i.test(test)) {
        const runner = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : 'npm'
        return { command: runner, args: runner === 'npm' ? ['test', '--silent'] : ['test'] }
      }
    } catch { /* fall through */ }
  }
  // No `-x`: stopping at the first failure made each correction round discover one failure at a time.
  // One run reports the complete failure set, like the npm, go and cargo commands here do.
  if (has('pytest.ini') || has('pyproject.toml') || has('setup.cfg') || has('tests') && has('requirements.txt')) return { command: process.platform === 'win32' ? 'python' : 'python3', args: ['-m', 'pytest', '-q'] }
  if (has('go.mod')) return { command: 'go', args: ['test', './...'] }
  if (has('Cargo.toml')) return { command: 'cargo', args: ['test', '-q'] }
  return undefined
}

interface GroupCheckOutcome { ran: boolean; ok: boolean; command?: string; output: string; timedOut?: boolean }
/**
 * Runs the repository's test command once, bounded (default 3 min, killed on
 * timeout), returning the bounded output tail. Used between developer task
 * groups (`verify-per-group`) so a broken group is fixed while its context is
 * still fresh instead of surfacing as five failed suites at the end.
 *
 * It runs the project's suite, so it gets the environment of a verification
 * command (`verificationEnvironment`): no host installation variables, and the
 * Specrails home redirected to an empty directory that lives for this one run.
 * Without that directory the check does not run.
 *
 * pytest stops at its first failure here (`-x`), unlike in the verify plan: it
 * prints failure details only when the session ends, so a long suite killed at
 * the time limit would hand the developer dots and no traceback. This check
 * feeds one in-place fix; the host verify still reports the complete set.
 */
export async function runGroupCheck(roots: readonly string[], io: { spawn?: HostSpawn; timeoutMs?: number; onEvent?: (event: { kind: 'tool-start' | 'tool-end' | 'text'; tool?: string; detail?: string; text?: string }) => void } = {}): Promise<GroupCheckOutcome> {
  const spawn = io.spawn ?? defaultSpawn
  for (const root of roots) {
    const detected = detectCheckCommand(root)
    if (!detected) continue
    const check = detected.args.includes('pytest') ? { command: detected.command, args: [...detected.args, '-x'] } : detected
    const label = `${check.command} ${check.args.join(' ')}`
    let scratchHome: string
    try { scratchHome = mkdtempSync(path.join(tmpdir(), 'specrails-group-check-')) } catch (error) {
      io.onEvent?.({ kind: 'text', text: `Group check skipped (${label}): no scratch home could be created (${error instanceof Error ? error.message : String(error)}); the host verify will run it.` })
      return { ran: false, ok: true, output: '' }
    }
    try {
      io.onEvent?.({ kind: 'tool-start', tool: check.command, detail: `${check.args.join(' ')} (${path.basename(root)}, group check)` })
      const result = await runHost(spawn, check.command, check.args, { cwd: root, encoding: 'utf8', timeout: io.timeoutMs ?? 3 * 60_000, killSignal: 'SIGKILL', windowsHide: true, env: { ...verificationEnvironment(headlessEnvironment(projectCommandEnvironment(process.env)), {}, process.platform, scratchHome), CI: '1', FORCE_COLOR: '0' }, maxBuffer: 8 * 1024 * 1024 })
      io.onEvent?.({ kind: 'tool-end', tool: check.command })
      const timedOut = result.error?.message?.includes('ETIMEDOUT') || result.signal === 'SIGKILL'
      const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.replace(/\u001b\[[0-9;]*m/g, '').trim().slice(-6000)
      return { ran: true, ok: result.status === 0 && !timedOut, command: label, output: timedOut ? `${output}\n[group check timed out after ${Math.round((io.timeoutMs ?? 180_000) / 1000)} s and was killed]` : output, timedOut }
    } finally {
      try { rmSync(scratchHome, { recursive: true, force: true, maxRetries: 2 }) } catch { /* disposable */ }
    }
  }
  return { ran: false, ok: true, output: '' }
}

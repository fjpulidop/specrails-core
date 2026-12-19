import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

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
export const inheritedByChecks = (key: string): boolean => !TRANSPORT_ENV_KEYS.has(key) && !isHostOnlyVerificationKey(key)
export function normalizeVerificationEnvironment(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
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
function fail(message: string): never { throw new Error(message) }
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
export const pathDelimiter = (platform: NodeJS.Platform): string => platform === 'win32' ? ';' : ':'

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

// Which agent-proposed verification commands the host adds to its plan.
//
// A repository without configured checks takes the proposals as its checks
// (validated like any configured command). A repository with configured
// checks keeps them and may gain only runs of a package script the
// repository itself declares, such as `npm run test:e2e`: a change whose
// acceptance needs browser or integration tests then gets host evidence for
// them, without the agent introducing arbitrary commands next to the
// configured ones. The same holds for a script file the repository holds
// (`python3.11 scripts/check_startup.py`, `bash scripts/smoke.sh`): a Python
// or shell project has no package scripts, and its acceptance check (for
// example a real-container startup) would otherwise never get host evidence.
// Finally, a repository's own toolchain may build or test what it already
// holds (`xcodebuild … build`, `cargo test --manifest-path src-tauri/Cargo.toml`,
// `swift build`, `go vet ./...`, `node --check web/main.js`): those run the
// repository's manifests like the configured check does, so refusing them
// only left a reviewer asking for evidence the host would never produce.
//
// A proposal that repeats a command the plan already holds is dropped, so one
// suite never runs twice per verification. "The same command" means the same
// subprocess (repository, resolved directory, executable, arguments,
// environment); how the directory was spelled does not matter. A proposal that
// names no environment also repeats a configured check that declares one.
//
// A proposal that runs a repository script with an interpreter other than the
// one its shebang names is corrected to that interpreter (`shebangInterpreter`).
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { ACCEPTANCE_SCRIPT_TIMEOUT_MS, repositoryWorkingDirectory, type PipelineContext, type PipelineRepository, type VerificationCommand } from './checks.js'
import { isHostOnlyVerificationKey } from '../command-environment.js'

/** The package script a command runs (`npm test`, `npm run x`, `pnpm [run] x`, `yarn [run] x`), when it runs exactly one with no extra arguments. */
export function packageScriptOf(command: Pick<VerificationCommand, 'command' | 'args'>): string | undefined {
  const [first, second, ...rest] = command.args
  if (command.command === 'npm') {
    if (first === 'test' && second === undefined) return 'test'
    if ((first === 'run' || first === 'run-script') && second && !rest.length) return second
    return undefined
  }
  if (command.command === 'pnpm' || command.command === 'yarn') {
    if (first === 'run' && second && !rest.length) return second
    if (first && second === undefined && !first.startsWith('-')) return first
  }
  return undefined
}

/** Interpreters that run one repository file; the file decides what runs, the interpreter adds nothing. */
const SCRIPT_INTERPRETER = /^(?:(?:\.venv|venv)\/bin\/)?(?:python(?:\d+(?:\.\d+)?)?|node|bash|sh|ruby|php)$/

/**
 * True when the command runs a file inside the repository with a plain interpreter
 * (`python3.11 scripts/x.py --flag`). The file must exist when verification runs and
 * stay inside the repository; interpreter options (`-c`, `-m`, `-e`) are refused.
 */
export function runsRepositoryScript(repositoryRoot: string, command: Pick<VerificationCommand, 'command' | 'args' | 'cwd'>): boolean {
  if (!SCRIPT_INTERPRETER.test(command.command)) return false
  const [file] = command.args
  if (!file || file.startsWith('-') || path.isAbsolute(file)) return false
  const root = path.resolve(repositoryRoot)
  const target = path.resolve(root, command.cwd ?? '.', file)
  const inside = path.relative(root, target)
  if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) return false
  try { return existsSync(target) && statSync(target).isFile() } catch { return false }
}

/** A path argument that must name an existing file inside the repository (relative to the command's cwd). */
function repositoryFile(repositoryRoot: string, cwd: string | undefined, file: string | undefined): boolean {
  if (!file || file.startsWith('-') || path.isAbsolute(file)) return false
  const root = path.resolve(repositoryRoot)
  const inside = path.relative(root, path.resolve(root, cwd ?? '.', file))
  if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) return false
  try { return statSync(path.resolve(root, inside)).isFile() } catch { return false }
}

/** Options whose value is a path that has to stay inside the repository. */
const PATH_OPTIONS = new Set(['--manifest-path', '--package-path', '-project', '-workspace', '-C', '--project-directory', '-f', '--file'])
/** Options that publish, sign, install, archive or change toolchains: never a verification. */
const REFUSED_OPTIONS = /^(?:-exportArchive|-exportLocalizations|-allowProvisioningUpdates|-allowProvisioningDeviceRegistration|--publish|--release-publish|-o|--output|--out-dir|--target-dir|--config|-Z|\+.*)$/

/**
 * Build/test verbs of the toolchains a repository commonly declares, keyed by executable.
 * Each verb only compiles, type-checks, lints or tests what the checkout holds.
 */
const TOOLCHAIN_VERBS: Readonly<Record<string, readonly string[]>> = {
  cargo: ['test', 'build', 'check', 'clippy'],
  swift: ['build', 'test'],
  xcodebuild: ['build', 'test', 'build-for-testing', 'test-without-building', 'analyze'],
  go: ['test', 'vet', 'build'],
  flutter: ['test', 'analyze'],
  dart: ['test', 'analyze'],
}

/**
 * True when the command builds or tests the repository with its own toolchain: a known
 * executable, one of its build/test verbs, no publishing/signing/output-redirecting option,
 * and every path option pointing inside the repository. `node --check <file>` and
 * `node --test [files]` qualify for files the repository holds; `docker compose config`
 * (a read-only validation of the compose file) does too.
 */
export function runsToolchainCheck(repositoryRoot: string, command: Pick<VerificationCommand, 'command' | 'args' | 'cwd'>): boolean {
  const { args } = command
  if (args.some(arg => REFUSED_OPTIONS.test(arg))) return false
  for (let index = 0; index < args.length; index++) {
    const option = args[index].split('=')[0]
    if (!PATH_OPTIONS.has(option)) continue
    const value = args[index].includes('=') ? args[index].slice(option.length + 1) : args[index + 1]
    const root = path.resolve(repositoryRoot)
    const target = value === undefined ? undefined : path.relative(root, path.resolve(root, command.cwd ?? '.', value))
    if (target === undefined || target.startsWith('..') || path.isAbsolute(target) || !existsSync(path.resolve(root, target))) return false
  }
  if (command.command === 'node') {
    if (args[0] === '--check') return args.length === 2 && repositoryFile(repositoryRoot, command.cwd, args[1])
    if (args[0] === '--test') return args.slice(1).every(arg => repositoryFile(repositoryRoot, command.cwd, arg))
    return false
  }
  if (command.command === 'docker') {
    if (args[0] !== 'compose' || args[args.length - 1] !== 'config') return false
    const middle = args.slice(1, -1)
    return middle.every((arg, index) => arg === '-q' || arg === '--quiet' || arg === '-f' || arg === '--file' || middle[index - 1] === '-f' || middle[index - 1] === '--file')
  }
  const verbs = TOOLCHAIN_VERBS[command.command]
  if (!verbs) return false
  return args.some(arg => verbs.includes(arg)) && !args.some(arg => ['archive', 'install', 'publish', 'run', 'login', 'upload', 'exportArchive', 'clean'].includes(arg))
}

/** Interpreters a shebang may name and a proposal may be corrected to. */
const SHEBANG_INTERPRETER = /^(?:sh|bash|zsh|dash|ksh|fish|python(?:\d+(?:\.\d+)?)?|node|ruby|php|perl)$/
const interpreterFamily = (name: string): string => path.basename(name).replace(/^python[\d.]*$/, 'python')

/**
 * The interpreter a repository script names for itself, when a proposal runs it with another one.
 *
 * `bash tools/test.sh` on a script that starts `#!/bin/zsh` does not run the suite: the wrong shell
 * stops at the first line it cannot parse, and can even exit 0 having run no test. The script says
 * what runs it, so the proposal is corrected to that interpreter instead of failing (or passing) for
 * a reason that has nothing to do with the change. Only a plain shebang is followed (`#!/bin/zsh`,
 * `#!/usr/bin/env python3`); one with options, or one that names anything else, leaves the proposal as written.
 */
export function shebangInterpreter(repositoryRoot: string, command: Pick<VerificationCommand, 'command' | 'args' | 'cwd'>): string | undefined {
  if (!SHEBANG_INTERPRETER.test(path.basename(command.command)) || !repositoryFile(repositoryRoot, command.cwd, command.args[0])) return undefined
  let first: string
  try { first = readFileSync(path.resolve(repositoryRoot, command.cwd ?? '.', command.args[0]!), 'utf8').slice(0, 256).split(/\r?\n/)[0] ?? '' } catch { return undefined }
  const shebang = /^#!\s*(\S+)(?:\s+(\S+))?\s*$/.exec(first)
  if (!shebang) return undefined
  const named = path.basename(shebang[1]!) === 'env' ? shebang[2] : shebang[2] === undefined ? path.basename(shebang[1]!) : undefined
  if (!named || !SHEBANG_INTERPRETER.test(named) || interpreterFamily(named) === interpreterFamily(command.command)) return undefined
  return named
}

function declaresScript(directory: string, script: string): boolean {
  const file = path.join(directory, 'package.json')
  if (!existsSync(file)) return false
  try {
    const scripts = (JSON.parse(readFileSync(file, 'utf8')) as { scripts?: Record<string, unknown> }).scripts
    return !!scripts && typeof scripts[script] === 'string'
  } catch { return false }
}

/** The real location of a path when it exists (so a symlinked checkout and its target compare equal), else its lexical form. */
function realPath(target: string): string {
  try { return realpathSync.native(target) } catch { return path.resolve(target) }
}

/**
 * The directory a command runs in, relative to its repository root with `/` separators
 * (`''` is the root). It resolves the way command validation does: no `cwd` means the
 * repository's working directory (its first scope directory, else the root); a relative
 * `cwd` resolves against the root; an absolute one is taken as is. `npm test` without
 * `cwd`, with `cwd: '.'` and with the checkout's absolute path are therefore one place.
 */
function planDirectory(repository: Pick<PipelineRepository, 'path' | 'scope'>, cwd: string | undefined): string {
  const root = realPath(repository.path)
  const target = realPath(cwd === undefined ? repositoryWorkingDirectory(repository) : path.resolve(repository.path, cwd))
  return path.relative(root, target).split(path.sep).join('/')
}

/**
 * What makes two plan entries the same subprocess: repository, resolved directory,
 * executable, arguments and environment overrides. Anything that differs in one of them
 * stays a separate command: another script, another flag, a nested package directory,
 * `env HEADLESS=1 npm test` (another executable) or an explicit `env` override.
 * The timeout is not part of the identity. `withEnv: false` gives the identity without
 * the environment, used to match a proposal that names none against a configured check.
 */
function planKey(repository: Pick<PipelineRepository, 'path' | 'scope'>, command: VerificationCommand, withEnv = true): string {
  const env = withEnv ? Object.entries(command.env ?? {}).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)) : []
  return JSON.stringify([command.repositoryId, planDirectory(repository, command.cwd), command.command, command.args, env])
}

/** True when a proposal's `env` names a variable of the host installation, which verification withholds from checked programs. */
const namesHostVariable = (command: VerificationCommand): boolean => Object.keys(command.env ?? {}).some(key => isHostOnlyVerificationKey(key.toUpperCase()))

/**
 * The proposals to append to `planned` (already scope-defaulted). `normalize`
 * applies the caller's scope default; proposals are expected to be
 * structurally valid.
 *
 * One subprocess appears once in the plan (same repository, resolved directory,
 * executable, arguments and environment, see `planKey`), so a suite the architect
 * re-proposes with an explicit `cwd` does not run twice per verification:
 * - The earlier entry wins and stays as written. `planned` comes first, so a
 *   configured command always wins over a proposal and keeps its own key, label,
 *   policy, environment and timeout; among proposals the first one stays. A repeat
 *   is dropped whatever timeout it names: a proposal never adds a second run of a
 *   command, nor changes the limit of the entry it repeats.
 * - A proposal that names no environment repeats a configured command with the same
 *   repository, directory, executable and arguments whatever `env` that command
 *   declares: the configured check decides how its suite runs, and the role output
 *   schemas cannot express `env` at all. Only an explicit, different `env` in the
 *   proposal makes it another command.
 * - A proposal whose `env` names a host installation variable (`SPECRAILS_*` outside
 *   the verification passthrough list) is ignored: only a configured check may hand
 *   one of those to a checked program.
 */
export function admitVerificationProposals(context: PipelineContext, planned: readonly VerificationCommand[], proposals: readonly VerificationCommand[], normalize: (command: VerificationCommand) => VerificationCommand): VerificationCommand[] {
  const configured = new Set(planned.map(command => command.repositoryId))
  const admitted: VerificationCommand[] = []
  const seen = new Set<string>()
  // Configured commands by what they run, whatever environment they declare.
  const configuredRuns = new Set<string>()
  for (const command of planned) {
    const repository = context.repositories.find(repo => repo.id === command.repositoryId)
    if (!repository) continue
    seen.add(planKey(repository, command))
    configuredRuns.add(planKey(repository, command, false))
  }
  for (const raw of proposals) {
    const repository = context.repositories.find(repo => repo.id === raw.repositoryId)
    if (!repository) continue
    const written = normalize(raw)
    if (namesHostVariable(written)) continue
    // Admission judges the proposal as written; what runs is the script with the interpreter it names.
    const interpreter = shebangInterpreter(repository.path, written)
    const command = interpreter ? { ...written, command: interpreter } : written
    if (configured.has(raw.repositoryId)) {
      const script = packageScriptOf(written)
      const packageScript = !!script && declaresScript(path.resolve(repository.path, written.cwd ?? '.'), script)
      if (!packageScript && !runsRepositoryScript(repository.path, written) && !runsToolchainCheck(repository.path, written)) continue
    }
    const key = planKey(repository, command)
    if (seen.has(key)) continue
    if (!Object.keys(command.env ?? {}).length && configuredRuns.has(key)) continue
    seen.add(key)
    // A repository script is an acceptance check (a container build, a restart): it gets the longer
    // limit. Tests and package scripts keep the ordinary default.
    admitted.push(command.timeoutMs === undefined && runsRepositoryScript(repository.path, written) ? { ...command, timeoutMs: ACCEPTANCE_SCRIPT_TIMEOUT_MS } : command)
  }
  return admitted
}

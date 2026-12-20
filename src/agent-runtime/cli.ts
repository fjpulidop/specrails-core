import { readFileSync, existsSync, realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { parseArgs } from '../shared/args.js'
import { runVerifyCommand } from './verification/cli.js'
import { HOST_VERIFICATION_API_VERSION } from './verification/host-verification.js'

/** The version of `runtime api` itself; a host refuses any other. */
export const RUNTIME_API_VERSION = 1
export const CORE_PACKAGE_VERSION = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version

/**
 * What this Core offers, by name; each is a positive version number and is mirrored in
 * integration-contract.json (`agentRuntime.capabilities`).
 * - `sessions`, `sessionBackgroundLimits`, `sessionFreshProvider`, `sessionEnv`: the session host (`runtime host --stdio`).
 * - `hostVerification`: `runtime verify --stdin [--baseline | --identify]`.
 * - `slots`: `specrails-core slot` and the execution-slot store.
 * - `rulesInventory`: `specrails-core rules inventory` writes `.specrails/rules.json`;
 *   `rulesInventoryProvider`: it classifies with `--provider`, `--model` and `--effort`.
 */
export const RUNTIME_CAPABILITIES = Object.freeze({
  sessions: 1, sessionBackgroundLimits: 1, sessionFreshProvider: 1, sessionEnv: 1,
  hostVerification: HOST_VERIFICATION_API_VERSION,
  slots: 1,
  rulesInventory: 1, rulesInventoryProvider: 1,
})

/** Machine operations are mirrored in integration-contract.json; help is presentation-only. */
export const RUNTIME_CLI_OPERATIONS = ['api', 'host', 'verify', 'help'] as const

/** Operations an earlier Core had; each now fails with this sentence. */
const REMOVED_OPERATIONS = new Set(['validate', 'run', 'status', 'resume', 'prompts', 'capabilities', 'evidence', 'recovery', 'evaluate', 'workflows', 'fork', 'signal', 'cancel', 'pause'])

/**
 * Long-lived agent session host (docs/agent-sessions/protocol.md). Loaded lazily
 * so other operations never initialize session drivers or the journal.
 */
async function runSessionHost(flags: Record<string, string | boolean>): Promise<number> {
  if (flags.stdio !== true) throw new Error('runtime host requires --stdio')
  if (flags.scope !== undefined && typeof flags.scope !== 'string') throw new Error('--scope requires a value')
  const [{ createSessionRuntime, GLOBAL_SESSION_SCOPE }, { SessionHost }, { CliExecutor }] = await Promise.all([
    import('./session/index.js'),
    import('./session/host/server.js'),
    import('./cli-executor.js'),
  ])
  const scope = (flags.scope as string | undefined) ?? GLOBAL_SESSION_SCOPE
  let host: InstanceType<typeof SessionHost> | null = null
  const runtime = await createSessionRuntime({
    scope,
    drivers: {
      executors: [
        { id: 'gemini', displayName: 'Gemini CLI', executor: new CliExecutor('gemini') },
        { id: 'kimi', displayName: 'Kimi Code', executor: new CliExecutor('kimi') },
      ],
    },
    onLeaseLost: () => host?.leaseLost(),
  })
  host = new SessionHost(
    { service: runtime.service, scope, identity: { packageVersion: CORE_PACKAGE_VERSION, coreVersion: CORE_PACKAGE_VERSION, apiVersion: RUNTIME_API_VERSION }, close: () => runtime.close() },
    { input: process.stdin, output: process.stdout },
  )
  const stop = (): void => { void host?.stop() }
  process.on('SIGINT', stop); process.on('SIGTERM', stop)
  try {
    await host.start()
    return 0
  } finally {
    process.off('SIGINT', stop); process.off('SIGTERM', stop)
    // A stopped host must not be kept alive by its still-open stdin pipe.
    process.stdin.destroy()
  }
}

/** Both runtime entry points emit the same machine-readable fatal result. */
export function runtimeFailure(error: unknown) {
  return { type: 'runtime-result', status: 'failed', error:
    // Session errors keep their code so hosts can react (e.g. `journal_locked` must not be retried).
    error instanceof Error && error.name === 'SessionError' && typeof (error as unknown as { code?: unknown }).code === 'string'
      ? { code: (error as unknown as { code: string }).code, message: error.message }
      : error instanceof Error ? error.message : String(error) }
}

async function readStdin(): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of process.stdin) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
    size += bytes.length
    if (size > 2 * 1024 * 1024) throw new Error('Runtime stdin exceeds 2 MiB')
    chunks.push(bytes)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

export async function runRuntimeCommand(flags: Record<string, string | boolean>, positionals: string[], emit: (value: unknown) => void = value => process.stdout.write(JSON.stringify(value) + '\n')): Promise<number> {
  const command = flags.help === true ? 'help' : positionals[0] ?? 'help'
  if (REMOVED_OPERATIONS.has(command)) throw new Error(`runtime ${command} was removed: Core no longer runs, configures or inspects workflow runs`)
  if (!RUNTIME_CLI_OPERATIONS.some(operation => operation === command)) throw new Error('Unknown runtime operation: ' + command)
  if (command === 'help') {
    emit({ usage: [
      'specrails-core runtime api',
      'specrails-core runtime host --stdio [--scope <projectKey|global>]',
      'specrails-core runtime verify --stdin [--baseline | --identify]',
    ] })
    return 0
  }
  if (command === 'api') {
    emit({ type: 'runtime-api', apiVersion: RUNTIME_API_VERSION, coreVersion: CORE_PACKAGE_VERSION, capabilities: { ...RUNTIME_CAPABILITIES } })
    return 0
  }
  if (command === 'host') return runSessionHost(flags)
  return runVerifyCommand(flags, readStdin, emit)
}

/**
 * A direct run (`node dist/agent-runtime/cli.js …`, the entry Desktop spawns) takes the runtime
 * operations (`api`, `host`, `verify`) and, like the package bin, `rules inventory …` and `slot …`.
 */
if (process.argv[1] && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const argv = process.argv.slice(2)
  const { subcommand, flags, positionals } = parseArgs(argv)
  if (argv[0] === 'slot') process.exitCode = await (await import('./slot-cli.js')).runSlotCli(argv.slice(1))
  else if (subcommand === 'rules') {
    try { process.exitCode = await (await import('./project-rules.js')).runRulesCommand(flags, positionals) }
    catch (error) { process.stderr.write(`specrails-core: ${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1 }
  } else try { process.exitCode = await runRuntimeCommand(flags, [subcommand ?? 'help', ...positionals]) }
  catch (error) {
    process.stdout.write(JSON.stringify(runtimeFailure(error)) + '\n')
    process.exitCode = 1
  }
}

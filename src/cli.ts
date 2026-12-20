/**
 * specrails-core CLI: the entry points Desktop drives. `bin/specrails-core.mjs`
 * and a direct `node dist/cli.js` run both land in {@link main}.
 */

import { readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { parseArgs } from './shared/args.js'

/** Commands an earlier Core had; each now fails with this sentence instead of "unknown". */
export const REMOVED_COMMANDS: Readonly<Record<string, string>> = {
  init: 'Core no longer installs a workflow into a repository',
  'install-framework': 'Core no longer materializes a framework',
  'swap-current': 'Core no longer materializes a framework',
  assemble: 'Core no longer links a framework into a workspace',
  pipeline: 'Core no longer runs or inspects implementation pipelines',
}

function usageText(): string {
  return [
    '',
    'specrails-core: agent sessions, host verification, execution slots and the project rules inventory for specrails-desktop',
    '',
    'Usage:',
    '  specrails-core <command> [options]',
    '',
    'Commands:',
    '  runtime             Agent session host, host verification and the runtime API (runtime help)',
    '  rules               Inventory project gates and written rules (rules inventory → .specrails/rules.json)',
    '  slot                Run a command within machine-wide execution slots (slot run | status | release)',
    '  help                Show this help message',
    '  version             Print the installed version',
    '',
  ].join('\n')
}

function readVersion(): string {
  // package.json `version` is the single source of truth (bumped by release tooling).
  // In src: src/cli.ts → ../package.json; in dist: dist/cli.js → ../package.json.
  const here = path.dirname(fileURLToPath(import.meta.url))
  try {
    const pkg = JSON.parse(readFileSync(path.resolve(here, '..', 'package.json'), 'utf8')) as { version?: string }
    return pkg.version?.trim() || 'unknown'
  } catch {
    return 'unknown'
  }
}

async function dispatch(subcommand: string, flags: Record<string, string | boolean>, positionals: string[]): Promise<number> {
  switch (subcommand) {
    case 'runtime':
      return (await import('./agent-runtime/cli.js')).runRuntimeCommand(flags, positionals)
    case 'rules':
      return (await import('./agent-runtime/project-rules.js')).runRulesCommand(flags, positionals)
    case 'help':
      process.stdout.write(usageText())
      return 0
    case 'version':
      process.stdout.write(`${readVersion()}\n`)
      return 0
    default: {
      const removed = REMOVED_COMMANDS[subcommand]
      process.stderr.write(removed ? `The ${subcommand} command was removed: ${removed}.\n` : `Unknown command: ${subcommand}\n`)
      if (!removed) process.stdout.write(usageText())
      return 1
    }
  }
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  // `slot run … -- <command> [args…]` passes the command's own arguments through untouched.
  if (argv[0] === 'slot') return (await import('./agent-runtime/slot-cli.js')).runSlotCli(argv.slice(1))
  const { subcommand, flags, positionals } = parseArgs(argv)
  if (subcommand === null) {
    if (flags.version === true || flags.V === true) {
      process.stdout.write(`${readVersion()}\n`)
      return 0
    }
    process.stdout.write(usageText())
    return 0
  }
  if (flags.help === true && subcommand !== 'runtime') {
    process.stdout.write(usageText())
    return 0
  }
  try {
    return await dispatch(subcommand, flags, positionals)
  } catch (err) {
    if (subcommand === 'runtime') {
      const { runtimeFailure } = await import('./agent-runtime/cli.js')
      process.stdout.write(JSON.stringify(runtimeFailure(err)) + '\n')
      return 1
    }
    process.stderr.write(`specrails-core: ${err instanceof Error ? err.message : String(err)}\n`)
    return 1
  }
}

/**
 * Direct run (`node dist/cli.js <command>`): run main() and propagate its exit
 * code. Inert on import, so tests that `import { main }` never exit. Node
 * realpaths the entry module, so a package behind a symlinked path (macOS
 * `os.tmpdir()`) is compared against the realpathed argv[1] too.
 */
const isDirectRun = (() => {
  try {
    const entry = process.argv[1]
    if (!entry) return false
    if (import.meta.url === pathToFileURL(entry).href) return true
    return import.meta.url === pathToFileURL(realpathSync(entry)).href
  } catch {
    return false
  }
})()

if (isDirectRun) {
  void main().then((code) => {
    process.exitCode = code
  })
}

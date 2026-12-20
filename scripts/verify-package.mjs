import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, symlinkSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { integrity, isMain, npm, run, validatePackFiles } from './release-utils.mjs'
import { spawnSync } from 'node:child_process'

export function isolatedEnvironment(home) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(SPECRAILS_|NODE_OPTIONS$|NODE_PATH$|NODE_AUTH_TOKEN$|NPM_TOKEN$|GIT_)/i.test(key)))
  return { ...env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, 'config'), XDG_DATA_HOME: path.join(home, 'data'), APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), SPECRAILS_REGISTRY_HOME: path.join(home, 'registry'), npm_config_userconfig: path.join(home, '.npmrc'), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' }
}
export function verifyPackage(root, outputDir) {
  mkdirSync(outputDir, { recursive: true })
  const temp = mkdtempSync(path.join(os.tmpdir(), 'specrails package smoke '))
  try {
    const home = path.join(temp, 'home')
    mkdirSync(home, { recursive: true })
    writeFileSync(path.join(home, '.npmrc'), '')
    const env = isolatedEnvironment(home)
    // Reuse the dependency cache populated by npm ci/setup-node. Moving HOME
    // and APPDATA for isolation otherwise forces a cold download on Windows.
    // Consumer files, user configuration and credentials remain isolated.
    env.npm_config_cache = npm(['config', 'get', 'cache'], { cwd: root })
    const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
    const sha = run('git', ['-C', root, 'rev-parse', 'HEAD'])
    const [pack] = JSON.parse(npm(['pack', '--json', '--ignore-scripts', '--pack-destination', outputDir], { cwd: root, env }))
    validatePackFiles(pack.files)
    assert.equal(pack.name, pkg.name)
    assert.equal(pack.version, pkg.version)
    const tarball = path.join(outputDir, pack.filename)
    const bytes = readFileSync(tarball)
    assert.equal(pack.integrity, integrity(bytes))
    // This is the npm consumer path. Scripts are disabled and HOME/registry are
    // isolated; no provider CLI or model runs.
    const prefix = path.join(temp, 'consumer')
    // A cold consumer install on hosted Windows runners can exceed the shared
    // three-minute command budget (observed after the full suite passed).
    // Keep other smoke commands bounded by the default; only installation gets
    // additional time for registry access and filesystem extraction on Windows.
    npm(['install', '--prefix', prefix, '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline', '--package-lock=false', tarball], { cwd: temp, env, timeout: process.platform === 'win32' ? 600_000 : 180_000 })
    const installed = path.join(prefix, 'node_modules', 'specrails-core')
    const bin = path.join(installed, 'bin', 'specrails-core.mjs')
    const entries = [bin, path.join(installed, 'dist', 'cli.js')]
    for (const entry of entries) {
      assert.match(run(process.execPath, [entry, '--version'], { cwd: temp, env }), new RegExp(`(^|\\s)v?${pkg.version.replaceAll('.', '\\.')}($|\\s)`))
    }
    const contract = JSON.parse(readFileSync(path.join(installed, 'integration-contract.json'), 'utf8'))
    const runtimeCli = path.join(installed, contract.agentRuntime.cliPath)
    assert.ok(existsSync(path.join(installed, contract.agentRuntime.modulePath)), 'Programmatic runtime must ship in the package')
    assert.ok(existsSync(path.join(installed, contract.agentRuntime.typesPath)), 'Programmatic types must ship')
    // The runtime entry Desktop spawns answers api, also through a directory alias.
    const alias = path.join(temp, 'core-alias')
    symlinkSync(installed, alias, process.platform === 'win32' ? 'junction' : 'dir')
    const api = JSON.parse(run(process.execPath, [path.join(alias, contract.agentRuntime.cliPath), 'api'], { cwd: temp, env }))
    assert.equal(api.type, 'runtime-api', 'CLI entry must work through a directory alias')
    assert.deepEqual(api.capabilities, contract.agentRuntime.capabilities)
    assert.equal(JSON.parse(run(process.execPath, [bin, 'runtime', 'api'], { cwd: temp, env })).apiVersion, contract.agentRuntime.apiVersion)
    // Rules inventory and slots through the runtime entry; host verification names content without running it.
    const code = path.join(temp, 'source repo')
    mkdirSync(code, { recursive: true })
    writeFileSync(path.join(code, 'package.json'), JSON.stringify({ scripts: { lint: 'eslint .' } }))
    writeFileSync(path.join(code, 'AGENTS.md'), '- Never commit generated files.\n')
    const rules = JSON.parse(run(process.execPath, [runtimeCli, 'rules', 'inventory', '--root', code, '--json'], { cwd: temp, env }))
    assert.equal(rules.type, 'rules-inventory')
    assert.equal(rules.classification.status, 'unavailable', 'Without --provider nothing is classified')
    assert.equal(JSON.parse(run(process.execPath, [runtimeCli, 'slot', 'status', '--json'], { cwd: temp, env: { ...env, SPECRAILS_SLOTS_ROOT: path.join(temp, 'slots') } })).type, 'slot-status')
    run('git', ['init', code], { env })
    const identify = JSON.parse(run(process.execPath, [runtimeCli, 'verify', '--stdin', '--identify'], { cwd: temp, env, input: JSON.stringify({ workspace: { id: 'package-smoke', stateRoot: path.join(temp, 'state'), repositories: [{ id: 'app', name: 'App', path: code }] } }) }))
    assert.equal(identify.type, 'verification-candidate')
    // Agent session runtime: public module + test kit ship and the composition root boots against a private home.
    run(process.execPath, ['--input-type=module', '-e',
      'import {pathToFileURL} from "node:url"; const sessions=await import(pathToFileURL(process.argv[1]).href); const kit=await import(pathToFileURL(process.argv[2]).href); if(!kit.DRIVER_CONFORMANCE?.length)throw Error("Missing conformance kit"); const runtime=await sessions.createSessionRuntime({scope:"package-smoke",home:process.argv[3]}); try{ const ids=runtime.service.drivers().map(d=>d.id).join(","); if(ids!=="claude,codex")throw Error("Unexpected drivers "+ids) } finally { await runtime.close() }',
      path.join(installed, 'dist', 'agent-runtime', 'session', 'index.js'), path.join(installed, 'dist', 'agent-runtime', 'session', 'testing', 'index.js'), path.join(temp, 'session-home')], { cwd: temp, env })
    assert.equal(contract.agentRuntime?.sessions?.cliOperation, 'host')
    // Removed commands fail with a clear message.
    for (const command of contract.removed.commands) {
      const removed = spawnSync(process.execPath, [bin, command], { cwd: temp, env, encoding: 'utf8' })
      assert.equal(removed.status, 1)
      assert.match(removed.stderr, new RegExp(`The ${command} command was removed`))
    }
    const manifest = { schemaVersion: 1, name: pkg.name, version: pkg.version, sha, filename: pack.filename, integrity: pack.integrity }
    writeFileSync(path.join(outputDir, 'release-manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
    console.log(`Verified ${pack.filename}: package bin, runtime entry (api, rules inventory, slot, verify), session runtime and removed-command messages`)
    return manifest
  } finally { rmSync(temp, { recursive: true, force: true }) }
}
if (isMain(import.meta.url)) {
  try {
    const output = process.argv[2] || mkdtempSync(path.join(os.tmpdir(), 'specrails-core-package-check-'))
    verifyPackage(process.cwd(), path.resolve(output))
    console.log(`Verified artifact retained at ${path.resolve(output)}`)
  } catch (error) { console.error(error.stack ?? error.message); process.exitCode = 1 }
}

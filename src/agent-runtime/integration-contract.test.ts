import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { RUNTIME_API_VERSION, RUNTIME_CAPABILITIES, RUNTIME_CLI_OPERATIONS, runRuntimeCommand } from './cli.js'
import { GATE_KINDS, RULES_FILE, RULE_STATUSES } from './project-rules.js'
import { REMOVED_COMMANDS } from '../cli.js'
import { SESSION_EVENT_TYPES, SESSION_UPDATE_OUTCOMES } from './session/domain/events.js'
import { SESSION_ENV_KEYS } from './session/domain/env.js'
import { SUBAGENT_DESCRIPTION_CAP, TOOL_INPUT_CAP } from './session/domain/payload-caps.js'
import { DEFAULT_LIMITS } from './session/domain/policy.js'
import { SESSION_DELIVERIES, SESSION_HOST_CAPABILITIES, SESSION_PROTOCOL_VERSIONS, SESSION_PROVIDER_SESSION_REQUESTS, validatorFor } from './session/host/protocol.js'
import { MACHINE_SLOT_SCOPE, MAX_SLOT_CAPACITY, SLOTS_ROOT_ENV, SLOT_CLASS_FILE, SLOT_HELD_ENV, SLOT_LABEL_ENV, SLOT_SCOPE_ENV } from './execution-slots.js'
import { SLOT_EXIT_CODES } from './slot-cli.js'

const contract = JSON.parse(readFileSync(new URL('../../integration-contract.json', import.meta.url), 'utf8'))
async function api(): Promise<{ type: string; apiVersion: number; capabilities: Record<string, unknown> }> {
  const messages: unknown[] = []
  expect(await runRuntimeCommand({}, ['api'], value => messages.push(value))).toBe(0)
  return messages[0] as { type: string; apiVersion: number; capabilities: Record<string, unknown> }
}

describe('Desktop integration contract', () => {
  it('states the runtime api and its capabilities exactly as the runtime answers them', async () => {
    const answer = await api()
    expect(answer).toMatchObject({ type: 'runtime-api', apiVersion: RUNTIME_API_VERSION })
    expect(Object.keys(answer)).toEqual(['type', 'apiVersion', 'coreVersion', 'capabilities'])
    expect(answer.capabilities).toEqual(contract.agentRuntime.capabilities)
    expect(answer.capabilities).toEqual({ ...RUNTIME_CAPABILITIES })
    expect(contract.agentRuntime.apiVersion).toBe(RUNTIME_API_VERSION)
    for (const value of Object.values(answer.capabilities)) expect(Number.isSafeInteger(value) && (value as number) >= 1).toBe(true)
  })

  it('names what was removed, and the runtime refuses it with a clear message', async () => {
    expect(contract.removed.commands).toEqual(Object.keys(REMOVED_COMMANDS))
    for (const operation of contract.removed.runtimeOperations) await expect(runRuntimeCommand({}, [operation], () => {})).rejects.toThrow(`runtime ${operation} was removed`)
  })

  it('points at entry points the package really has', () => {
    const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { bin: Record<string, string>; exports: Record<string, { import: string; types: string }> }
    expect(manifest.bin).toEqual(contract.agentRuntime.packageBin)
    expect(manifest.exports['./agent-runtime']).toMatchObject({ import: './' + contract.agentRuntime.modulePath, types: './' + contract.agentRuntime.typesPath })
    expect(contract.agentRuntime.cliPath).toBe('dist/agent-runtime/cli.js')
    expect(existsSync(new URL('../../' + contract.agentRuntime.documentation, import.meta.url))).toBe(true)
  })

  it('documents the session env exactly as the host accepts it', () => {
    const sessions = contract.agentRuntime.sessions
    expect(SESSION_HOST_CAPABILITIES.sessionEnv).toBe(1)
    expect(sessions.envKeys).toEqual([...SESSION_ENV_KEYS])
    for (const key of SESSION_ENV_KEYS) expect(sessions.sessionEnv).toContain(key)
    const open = validatorFor('session.open')!
    expect(open({ driver: 'claude', model: 'm', cwd: '/r', policy: { subagents: 'enabled' }, env: { PORT: '4100' } })).toBe(true)
    expect(open({ driver: 'claude', model: 'm', cwd: '/r', policy: { subagents: 'enabled' }, env: { PORT: 4100 } })).toBe(false)
  })

  it('documents execution slots as an additive capability the runtime advertises (contract 5.23)', async () => {
    const slots = contract.agentRuntime.slots
    expect(slots).toMatchObject({ version: 1, capability: 'slots', documentation: 'docs/execution-slots.md' })
    expect(slots.classDeclaration).toContain(`capacity: integer 1..${MAX_SLOT_CAPACITY}`)
    expect(slots.layout).toContain(`<root>/<scope>/<class>/{${SLOT_CLASS_FILE}`)
    expect(slots.layout).toContain(`'${MACHINE_SLOT_SCOPE}'`)
    expect(slots.exitCodes).toMatchObject({ maxWait: SLOT_EXIT_CODES.maxWait, usage: SLOT_EXIT_CODES.usage, internal: SLOT_EXIT_CODES.internal, notExecutable: SLOT_EXIT_CODES.notExecutable, notFound: SLOT_EXIT_CODES.notFound })
    expect(Object.keys(slots.env).sort()).toEqual([SLOTS_ROOT_ENV, SLOT_HELD_ENV, SLOT_LABEL_ENV, SLOT_SCOPE_ENV].sort())
    expect(slots.cli[0]).toContain('slot run <class[,class...]>')
    expect(existsSync(new URL(`../../${slots.documentation}`, import.meta.url))).toBe(true)
    const messages: unknown[] = []
    expect(await runRuntimeCommand({}, ['api'], value => messages.push(value))).toBe(0)
    expect((messages[0] as { capabilities: Record<string, unknown> }).capabilities.slots).toBe(1)
  })

  it('documents consumption by agent with one token meaning for every provider (contract 5.26)', () => {
    const consumption = contract.agentRuntime.sessions.consumption
    for (const fragment of ['usage.allAgents', 'subagent.usage consumed', 'subagent.usage context', 'fresh input only', 'never estimated', 'subagents[].consumed']) expect(consumption).toContain(fragment)
    expect(contract.agentRuntime.sessions.eventTypes).toContain('subagent.usage')
  })

  it('documents text as it is written and the calls that are being written (contract 6.1)', () => {
    const sessions = contract.agentRuntime.sessions
    expect(sessions.eventTypes).toContain('turn.tool-input')
    for (const fragment of ['messageId', 'only what is new', 'blank line', 'never taken back', 'turn.tool-input {turnId, toolUseId, name}', 'may never come']) expect(sessions.streamedText).toContain(fragment)
    expect(readFileSync(new URL('../../docs/agent-sessions/protocol.md', import.meta.url), 'utf8')).toContain('### Text as it is written')
  })

  it('documents fresh provider sessions and their seed as an additive capability the host and the runtime advertise (contract 5.24)', async () => {
    const sessions = contract.agentRuntime.sessions
    expect(SESSION_HOST_CAPABILITIES.sessionFreshProvider).toBe(1)
    expect(sessions.capabilities).toContain('sessionFreshProvider')
    expect(sessions.providerSessionRequests).toEqual([...SESSION_PROVIDER_SESSION_REQUESTS])
    for (const fragment of ["providerSession: 'fresh'", 'freshSeed?', 'reason: fresh_session', 'outcome: deferred', 'outcome: applied', 'snapshot.pendingUpdate', 'session.provider-ref', 'subagents.settled']) expect(sessions.freshProviderSession).toContain(fragment)
    for (const fragment of ['notice.seed {inputId, chars}', 'snapshot.pendingUpdate.freshSeed', 'snapshot.freshSeed', 'latest seed']) expect(sessions.freshSeed).toContain(fragment)
    expect(sessions.eventTypes).toContain('notice.seed')
    const update = validatorFor('session.update')!
    expect(update({ sessionId: 's', providerSession: 'fresh' })).toBe(true)
    expect(update({ sessionId: 's', providerSession: 'fresh', freshSeed: 'handoff', systemPrompt: 'v2', model: 'm' })).toBe(true)
    expect(update({ sessionId: 's', providerSession: 'resume' })).toBe(false)
    expect(update({ sessionId: 's', freshSeed: 'handoff', model: 'm' })).toBe(false)
    expect(update({ sessionId: 's', providerSession: 'fresh', freshSeed: '' })).toBe(false)
    const messages: unknown[] = []
    expect(await runRuntimeCommand({}, ['api'], value => messages.push(value))).toBe(0)
    expect((messages[0] as { capabilities: Record<string, unknown> }).capabilities.sessionFreshProvider).toBe(1)
    expect(readFileSync(new URL('../../docs/agent-sessions/protocol.md', import.meta.url), 'utf8')).toContain('### Fresh provider session')
  })

  it('covers every machine operation exactly once and classifies presentation separately', () => {
    expect(contract.agentRuntime.cliPresentationOperations).toEqual(['help'])
    expect(contract.agentRuntime.cliOperations).toEqual(RUNTIME_CLI_OPERATIONS.filter(operation => operation !== 'help'))
    expect(new Set(RUNTIME_CLI_OPERATIONS).size).toBe(RUNTIME_CLI_OPERATIONS.length)
  })

  it('describes host verification exactly as the code exports it', async () => {
    const surface = contract.agentRuntime.hostVerification
    const module = await import('./verification/index.js')
    expect(surface).toMatchObject({ version: module.HOST_VERIFICATION_API_VERSION, capability: 'hostVerification', moduleExport: './agent-runtime/verification' })
    for (const name of surface.functions) expect(typeof (module as Record<string, unknown>)[name]).toBe('function')
    const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { exports: Record<string, { import: string; types: string }> }
    expect(manifest.exports[surface.moduleExport]).toMatchObject({ import: './' + surface.modulePath, types: './' + surface.typesPath })
  })

  it('describes the agent session host exactly as the code implements it', () => {
    const sessions = contract.agentRuntime.sessions
    expect(sessions).toMatchObject({ version: 1, capability: 'sessions', cliOperation: 'host', moduleExport: './agent-runtime/session' })
    expect(sessions.protocolVersions).toEqual([...SESSION_PROTOCOL_VERSIONS])
    expect(sessions.eventTypes).toEqual([...SESSION_EVENT_TYPES])
    expect(sessions.capabilities).toEqual(Object.keys(SESSION_HOST_CAPABILITIES))
    expect(sessions.deliveries).toEqual([...SESSION_DELIVERIES])
    expect(sessions.deferredMcpTools).toMatch(/drivers\[\]\.capabilities\.deferredMcpTools/)
    expect(sessions.rateLimits).toMatch(/provider\.rate-limit/)
    expect(sessions.rateLimits).toMatch(/capabilities\.reportsRateLimits/)
    for (const outcome of SESSION_UPDATE_OUTCOMES) expect(sessions.updateOutcomes).toContain(outcome)
    expect(sessions.backgroundLimits).toContain(`limitGraceMs (default ${DEFAULT_LIMITS.limitGraceMs})`)
    expect(sessions.backgroundLimits).toMatch(/initialize advertises sessionBackgroundLimits/)
    expect(sessions.sizeBounds).toContain(`subagentHistory (default ${DEFAULT_LIMITS.subagentHistory}`)
    expect(sessions.sizeBounds).toContain(`at ${TOOL_INPUT_CAP} JSON characters`)
    expect(sessions.sizeBounds).toContain(`at ${SUBAGENT_DESCRIPTION_CAP} characters`)
    const open = validatorFor('session.open')!
    const policyWith = (limits: Record<string, unknown>) => ({ driver: 'claude', model: 'm', cwd: '/r', policy: { subagents: 'enabled', limits } })
    expect(open(policyWith({ limitGraceMs: 0, backgroundBudgetUsd: 2.5, subagentHistory: 50 }))).toBe(true)
    expect(open(policyWith({ limitGraceMs: 1.5 }))).toBe(false)
    expect(open(policyWith({ backgroundBudgetUsd: 0 }))).toBe(false)
    const send = validatorFor('session.send')!
    for (const delivery of sessions.deliveries) expect(send({ sessionId: 's', input: { inputId: 'i', text: 't', delivery } })).toBe(true)
    expect(send({ sessionId: 's', input: { inputId: 'i', text: 't', delivery: 'later' } })).toBe(false)
    expect(RUNTIME_CLI_OPERATIONS).toContain(sessions.cliOperation)
    expect(existsSync(new URL('../../' + sessions.documentation, import.meta.url))).toBe(true)
  })

  it('announces the project rules inventory, its file, statuses and gate kinds', async () => {
    const rules = contract.agentRuntime.rulesInventory
    expect(rules).toMatchObject({ version: 1, capability: 'rulesInventory' })
    expect(rules.path).toContain('<artifactRoot>/' + RULES_FILE)
    for (const flag of ['--provider', '--model', '--effort']) expect(rules.cli).toContain(flag)
    for (const status of RULE_STATUSES) expect(rules.schema).toContain(status)
    for (const kind of GATE_KINDS) expect(rules.schema).toContain(kind)
    const messages: unknown[] = []
    expect(await runRuntimeCommand({}, ['api'], value => messages.push(value))).toBe(0)
    expect((messages[0] as { capabilities: Record<string, unknown> }).capabilities).toMatchObject({ rulesInventory: rules.version, rulesInventoryProvider: 1 })
    expect(readFileSync(new URL('../../docs/agent-runtime.md', import.meta.url), 'utf8')).toContain('## Project rules inventory')
  })

  it('rejects operations outside the catalog', async () => {
    await expect(runRuntimeCommand({}, ['unsupported-operation'])).rejects.toThrow('Unknown runtime operation: unsupported-operation')
  })
})

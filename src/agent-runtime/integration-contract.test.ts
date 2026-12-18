import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { RUNTIME_CLI_OPERATIONS, runRuntimeCommand } from './cli.js'
import { CORE_WORKFLOW_VERSION, RUNTIME_API_VERSION, coreRuntimeIdentity } from './core-host.js'
import { NODE_KINDS_VERSION } from './engine/piece-registry.js'
import { validationPieceRegistry } from './engine/pieces/index.js'
import { CORE_NODE_ORDER } from './graph/state.js'
import { ROLE_INSTRUCTIONS_VERSION } from './prompts.js'
import { CLARIFICATION_POLICIES } from './graph/clarifications.js'
import { SPEC_TRACE_FILE } from '../pipeline/spec-trace.js'
import { BASELINE_BLOCKER, BASELINE_FILE } from './graph/baseline.js'
import { CAPABILITY_MAP_PATH } from './graph/capability-map.js'
import { GATE_KINDS, RULES_FILE, RULE_STATUSES } from './project-rules.js'
import { FAILURE_KINDS, STOP_ACTORS, STOP_CODES } from './failure-classification.js'
import { LIMIT_REASONS } from './limit-stop.js'
import { END_STOP_CODES } from './engine/pieces/control.js'
import { REQUESTED_REVERIFY_LIMIT } from './engine/pieces/verify.js'
import { validateRuntimeConfig } from './config.js'
import { WRITE_CONTINUE_CODES } from './engine/write-turn.js'
import { workflowDefinitionSchema } from './engine/definition-schema.js'
import { PAUSE_OUTCOMES } from './engine/runs.js'
import { PAUSE_REASON } from './engine/steering/inbox.js'
import { SESSION_EVENT_TYPES, SESSION_UPDATE_OUTCOMES } from './session/domain/events.js'
import { SUBAGENT_DESCRIPTION_CAP, TOOL_INPUT_CAP } from './session/domain/payload-caps.js'
import { DEFAULT_LIMITS } from './session/domain/policy.js'
import { SESSION_DELIVERIES, SESSION_HOST_CAPABILITIES, SESSION_PROTOCOL_VERSIONS, SESSION_PROVIDER_SESSION_REQUESTS, validatorFor } from './session/host/protocol.js'
import { MACHINE_SLOT_SCOPE, MAX_SLOT_CAPACITY, SLOTS_ROOT_ENV, SLOT_CLASS_FILE, SLOT_HELD_ENV, SLOT_LABEL_ENV, SLOT_SCOPE_ENV } from './execution-slots.js'
import { SLOT_EXIT_CODES } from './slot-cli.js'

const ENGINE_V2_CAPABILITIES = ['workflowAgentSteps', 'implementationSteps', 'engineV2', 'workflowDefinitions', 'openRoles', 'fanOut', 'fork', 'steeringInbox', 'sessions', 'flowSessions', 'deriveChange', 'pauseRuns'] as const

const contract = JSON.parse(readFileSync(new URL('../../integration-contract.json', import.meta.url), 'utf8'))

describe('Desktop integration contract', () => {
  it('matches the runtime identity and ordered implementation phases', () => {
    expect(contract.schemaVersion).toBe('5.28')
    expect(contract.agentRuntime.apiVersion).toBe(RUNTIME_API_VERSION)
    expect(contract.agentRuntime.workflowVersion).toBe(CORE_WORKFLOW_VERSION)
    expect(contract.agentRuntime.instructionsVersion).toBe(String(ROLE_INSTRUCTIONS_VERSION))
    expect(contract.agentRuntime.phases).toEqual(CORE_NODE_ORDER)
    expect(coreRuntimeIdentity()).toMatchObject({
      apiVersion: contract.agentRuntime.apiVersion,
      workflowVersion: contract.agentRuntime.workflowVersion,
      instructionsVersion: contract.agentRuntime.instructionsVersion,
    })
  })

  it('carries no role identifiers: roles are runtime-defined, never installed', () => {
    expect(Object.keys(contract.checkpoints)).toEqual(['base_install', 'command_generation'])
    expect(contract.tiers.standard.checkpoints).toEqual(['base_install', 'command_generation'])
    expect(contract.configSchema.fields.agents).toMatch(/deprecated/i)
    for (const preset of ['balanced', 'budget', 'max']) expect(contract.modelPresets[preset].overrides).toEqual({})
    expect(readFileSync(new URL('../../integration-contract.json', import.meta.url), 'utf8')).not.toMatch(/\bsr-/)
    expect(contract.agentRuntime.instructionsVersion).toBe('19')
  })

  it('documents cooperative pause with the outcomes and reason grammar Core enforces', () => {
    expect(contract.agentRuntime.pauseRuns).toMatchObject({ version: 1, capability: 'pauseRuns', outcomes: [...PAUSE_OUTCOMES] })
    expect(contract.agentRuntime.pauseRuns.reason).toContain(PAUSE_REASON.source)
    expect(contract.agentRuntime.cliOperations).toContain('pause')
  })

  it('documents role decisions as an additive capability the runtime advertises (contract 5.17)', async () => {
    expect(contract.agentRuntime.roleDecisions).toMatchObject({ version: 1, capability: 'roleDecisions' })
    expect(contract.agentRuntime.roleDecisions.param).toContain("decisions: 'ask'")
    expect(contract.agentRuntime.roleDecisions.freeze).toContain('tasks_contradict_non_goals')
    const messages: unknown[] = []
    expect(await runRuntimeCommand({}, ['api'], value => messages.push(value))).toBe(0)
    expect((messages[0] as { capabilities: Record<string, unknown> }).capabilities.roleDecisions).toBe(1)
    expect((messages[0] as { capabilities: Record<string, unknown> }).capabilities.reviewTriage).toBe(2)
    expect(contract.agentRuntime.reviewTriage).toMatchObject({ version: 2, capability: 'reviewTriage' })
    expect(contract.agentRuntime.reviewTriage.semantics).toContain('[out-of-scope]')
    expect((messages[0] as { capabilities: Record<string, unknown> }).capabilities.environmentRepairSignal).toBe(1)
    expect(contract.agentRuntime.environmentRepairSignal).toMatchObject({ version: 1, capability: 'environmentRepairSignal' })
    expect((messages[0] as { capabilities: Record<string, unknown> }).capabilities.machineInstalls).toBe(1)
    expect(contract.agentRuntime.machineInstalls).toMatchObject({ version: 1, capability: 'machineInstalls' })
  })

  it('documents structured question options as an additive capability the runtime advertises (contract 5.17)', async () => {
    expect(contract.schemaVersion).toBe('5.28')
    expect(contract.agentRuntime.questionOptions).toMatchObject({ version: 1, capability: 'questionOptions' })
    expect(contract.agentRuntime.questionOptions.answer).toContain('--option')
    expect(contract.agentRuntime.questionOptions.reject).toContain('--reject')
    const messages: unknown[] = []
    expect(await runRuntimeCommand({}, ['api'], value => messages.push(value))).toBe(0)
    expect((messages[0] as { capabilities: Record<string, unknown> }).capabilities.questionOptions).toBe(1)
  })

  it('documents inline host tasks as an additive capability the runtime advertises (contract 5.18)', async () => {
    expect(contract.agentRuntime.hostTaskInline).toMatchObject({ version: 1, capability: 'hostTaskInline' })
    expect(contract.agentRuntime.hostTaskInline.cli).toContain('--host-tasks inline')
    expect(contract.agentRuntime.hostTaskInline.event).toContain('runtime-host-task')
    expect(contract.agentRuntime.hostTaskInline.reply).toContain('release')
    const messages: unknown[] = []
    expect(await runRuntimeCommand({}, ['api'], value => messages.push(value))).toBe(0)
    expect((messages[0] as { capabilities: Record<string, unknown> }).capabilities.hostTaskInline).toBe(1)
  })

  it('documents fork route overrides as an additive capability the runtime advertises (contract 5.17)', async () => {
    expect(contract.schemaVersion).toBe('5.28')
    expect(contract.agentRuntime.forkRouteOverrides).toMatchObject({ version: 1, capability: 'forkRouteOverrides' })
    expect(contract.agentRuntime.forkRouteOverrides.cli).toContain('runtime fork')
    expect(contract.agentRuntime.forkRouteOverrides.cli).toContain('--route-overrides')
    const messages: unknown[] = []
    expect(await runRuntimeCommand({}, ['api'], value => messages.push(value))).toBe(0)
    const capabilities = (messages[0] as { capabilities: Record<string, unknown> }).capabilities
    expect(capabilities.forkRouteOverrides).toBe(1)
    expect(capabilities.routeOverrides).toBe(1)
  })

  it('documents effort mode as an additive capability the runtime advertises (contract 5.20)', async () => {
    expect(contract.schemaVersion).toBe('5.28')
    expect(contract.agentRuntime.effortPreference).toMatchObject({ version: 1, capability: 'effortPreference' })
    expect(contract.agentRuntime.effortPreference.field).toContain("'preference' | 'required'")
    expect(contract.agentRuntime.effortPreference.evidence).toContain('appliedEffort')
    expect(contract.agentRuntime.routeOverrides.request).toContain('effortMode?')
    const messages: unknown[] = []
    expect(await runRuntimeCommand({}, ['api'], value => messages.push(value))).toBe(0)
    expect((messages[0] as { capabilities: Record<string, unknown> }).capabilities.effortPreference).toBe(1)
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

  it('documents a provider outage as a typed turn failure and a provider_unavailable run (contract 5.25)', () => {
    const sessions = contract.agentRuntime.sessions
    for (const fragment of ["turn.completed failure", "{kind: 'provider_unavailable', network: boolean}", 'every driver', 'provider.retrying']) expect(sessions.turnFailure).toContain(fragment)
    const failures = JSON.stringify(contract)
    expect(failures).toContain("Since 5.25 a provider CLI that cannot reach its API is provider_unavailable too")
    expect(failures).toContain('never are')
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

  it('advertises the real engine v2 catalog: contract, runtime api and workflows list agree with the validation registry', async () => {
    const registry = validationPieceRegistry(), kinds = registry.kinds()
    expect(kinds).toHaveLength(22)
    expect(kinds).toEqual(registry.catalog().map(piece => piece.kind))
    expect(kinds.some(kind => /test|fixture|fake/.test(kind))).toBe(false)
    expect(contract.agentRuntime.engine).toEqual({ version: 2, definitionSchema: 'schemas/workflow-definition.schema.json', nodeKindsVersion: NODE_KINDS_VERSION })
    expect(existsSync(new URL('../../' + contract.agentRuntime.engine.definitionSchema, import.meta.url))).toBe(true)
    expect(contract.agentRuntime.nodeKinds).toEqual(kinds)
    expect(contract.agentRuntime.builtins).toEqual([{ id: 'specrails-implementation', version: CORE_WORKFLOW_VERSION, deprecated: true }])

    const messages: unknown[] = []
    expect(await runRuntimeCommand({}, ['api'], value => messages.push(value))).toBe(0)
    expect(messages).toHaveLength(1)
    const api = messages[0] as { apiVersion: number; workflowVersions: string[]; engineVersion: number; nodeKindsVersion: number; nodeKinds: string[]; capabilities: Record<string, unknown> }
    expect(api).toMatchObject({ apiVersion: RUNTIME_API_VERSION, workflowVersions: [CORE_WORKFLOW_VERSION], engineVersion: contract.agentRuntime.engine.version, nodeKindsVersion: NODE_KINDS_VERSION })
    expect(api.nodeKinds).toEqual(contract.agentRuntime.nodeKinds)
    // Hosts refuse legacy launches when engine 1 is absent; Core 6 still runs both.
    expect((api as unknown as { engines: number[] }).engines).toEqual(contract.agentRuntime.engines)
    expect(contract.agentRuntime.engines).toEqual([1, 2])
    for (const name of ENGINE_V2_CAPABILITIES) expect(api.capabilities[name]).toBe(1)
    // Desktop's loader accepts only safe integers >= 1 for every capability value.
    expect(Object.values(api.capabilities).every(value => Number.isSafeInteger(value) && (value as number) >= 1)).toBe(true)

    const workflows: unknown[] = []
    expect(await runRuntimeCommand({}, ['workflows', 'list'], value => workflows.push(value))).toBe(0)
    const listed = workflows[0] as { nodeKindsVersion: number; nodeKinds: { kind: string }[]; builtins: unknown }
    expect(listed.nodeKindsVersion).toBe(NODE_KINDS_VERSION)
    expect(listed.nodeKinds.map(piece => piece.kind)).toEqual(contract.agentRuntime.nodeKinds)
    expect(listed.builtins).toEqual(contract.agentRuntime.builtins)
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
    expect(contract.agentRuntime.failureClassification.record).toContain('resetsAt?')
    const send = validatorFor('session.send')!
    for (const delivery of sessions.deliveries) expect(send({ sessionId: 's', input: { inputId: 'i', text: 't', delivery } })).toBe(true)
    expect(send({ sessionId: 's', input: { inputId: 'i', text: 't', delivery: 'later' } })).toBe(false)
    expect(RUNTIME_CLI_OPERATIONS).toContain(sessions.cliOperation)
    expect(existsSync(new URL('../../' + sessions.documentation, import.meta.url))).toBe(true)
  })

  it('announces the reviewer risk brief in the contract and the runtime api', async () => {
    expect(contract.agentRuntime.reviewBrief).toMatchObject({ version: 1, capability: 'reviewBrief', recordPath: '<backlogRoot>/.specrails/pipeline/<runId>/review-brief.json' })
    const messages: unknown[] = []
    expect(await runRuntimeCommand({}, ['api'], value => messages.push(value))).toBe(0)
    expect((messages[0] as { capabilities: Record<string, unknown> }).capabilities.reviewBrief).toBe(contract.agentRuntime.reviewBrief.version)
    expect(readFileSync(new URL('../../docs/agent-runtime.md', import.meta.url), 'utf8')).toContain('## Reviewer risk brief')
  })

  it('describes the derive-change operation exactly as the catalog registers it', () => {
    const derive = contract.agentRuntime.deriveChange
    const descriptor = validationPieceRegistry().catalog().find(piece => piece.kind === derive.nodeKind)!
    expect(derive).toMatchObject({ version: 1, capability: 'deriveChange', role: 'deriver' })
    expect(descriptor.outcomes).toEqual(derive.outcomes)
    expect(Object.keys(descriptor.paramsSchema.properties as object).sort()).toEqual(Object.keys(derive.params).sort())
    expect(existsSync(new URL('../../' + derive.referenceDefinition, import.meta.url))).toBe(true)
  })

  it('announces architect clarifications, their policy key and the host record', async () => {
    const clarifications = contract.agentRuntime.architectClarifications
    expect(clarifications).toMatchObject({ version: 1, capability: 'architectClarifications', recordPath: '<backlogRoot>/.specrails/pipeline/<runId>/clarifications.json' })
    const messages: unknown[] = []
    expect(await runRuntimeCommand({}, ['api'], value => messages.push(value))).toBe(0)
    expect((messages[0] as { capabilities: Record<string, unknown> }).capabilities.architectClarifications).toBe(clarifications.version)
    const schema = JSON.parse(readFileSync(new URL('../../schemas/agent-runtime.schema.json', import.meta.url), 'utf8'))
    expect(schema.properties.architect.properties.clarifications.enum).toEqual([...CLARIFICATION_POLICIES])
    expect(readFileSync(new URL('../../docs/agent-runtime.md', import.meta.url), 'utf8')).toContain('## Architect clarifications')
  })

  it('announces the requirement trace, its report and the drift sweep reference definition', async () => {
    const trace = contract.agentRuntime.specTrace
    expect(trace).toMatchObject({ version: 1, capability: 'specTrace' })
    expect(trace.reportPath).toContain('<backlogRoot>/.specrails/pipeline/<runId>/' + SPEC_TRACE_FILE)
    const messages: unknown[] = []
    expect(await runRuntimeCommand({}, ['api'], value => messages.push(value))).toBe(0)
    expect((messages[0] as { capabilities: Record<string, unknown> }).capabilities.specTrace).toBe(trace.version)
    expect(existsSync(new URL('../../' + trace.driftSweepDefinition.split(' ')[0], import.meta.url))).toBe(true)
    expect(readFileSync(new URL('../../docs/agent-runtime.md', import.meta.url), 'utf8')).toContain('## Requirement traceability')
  })

  it('announces baseline on touch, its config key, records and cost attribution', async () => {
    const baseline = contract.agentRuntime.baselineOnTouch
    expect(baseline).toMatchObject({ version: 1, capability: 'baselineOnTouch' })
    expect(baseline.capabilityMap).toContain(CAPABILITY_MAP_PATH)
    expect(baseline.hardRule).toContain(BASELINE_BLOCKER)
    expect(baseline.recordPath).toContain('<backlogRoot>/.specrails/pipeline/<runId>/' + BASELINE_FILE)
    const messages: unknown[] = []
    expect(await runRuntimeCommand({}, ['api'], value => messages.push(value))).toBe(0)
    expect((messages[0] as { capabilities: Record<string, unknown> }).capabilities.baselineOnTouch).toBe(baseline.version)
    const schema = JSON.parse(readFileSync(new URL('../../schemas/agent-runtime.schema.json', import.meta.url), 'utf8'))
    expect(schema.properties.baselineOnTouch.type).toBe('boolean')
    expect(readFileSync(new URL('../../docs/agent-runtime.md', import.meta.url), 'utf8')).toContain('## Baseline on touch')
  })

  it('announces the failure classification with exactly the kinds the classifier emits', async () => {
    const failure = contract.agentRuntime.failureClassification
    expect(failure).toMatchObject({ version: 5, capability: 'failureClassification' })
    expect(failure.kinds).toEqual([...FAILURE_KINDS])
    expect(Object.keys(failure.kindMeaning)).toEqual([...FAILURE_KINDS])
    const messages: unknown[] = []
    expect(await runRuntimeCommand({}, ['api'], value => messages.push(value))).toBe(0)
    expect((messages[0] as { capabilities: Record<string, unknown> }).capabilities.failureClassification).toBe(failure.version)
    expect(readFileSync(new URL('../../docs/agent-runtime.md', import.meta.url), 'utf8')).toContain('## Failure classification')
  })

  it('announces every loops phase 1 behaviour (contract 5.21) with a capability the runtime reports', async () => {
    const messages: unknown[] = []
    expect(await runRuntimeCommand({}, ['api'], value => messages.push(value))).toBe(0)
    const capabilities = (messages[0] as { capabilities: Record<string, unknown> }).capabilities
    const runtime = contract.agentRuntime
    const schema = JSON.parse(readFileSync(new URL('../../schemas/agent-runtime.schema.json', import.meta.url), 'utf8'))
    const minimalConfig = { schemaVersion: 1, providers: [{ id: 'claude', kind: 'cli', cli: 'claude' }], agents: { architect: { provider: 'claude' }, developer: { provider: 'claude' }, reviewer: { provider: 'claude' } }, verification: [] }
    for (const name of ['stopRecord', 'endStopCode', 'nodeRetryCodes', 'schemaOnResume', 'awakeTimeLimits', 'limitReasons', 'verificationFlakyConfirm', 'verificationBaseline',
      'verificationFailureSet', 'receiptCarry', 'archiveBinding', 'archiveAlreadyDoneFirst', 'requirementTrace', 'verificationReverify', 'requirementTraceUntestable', 'verificationBaselineCached'] as const) {
      expect(runtime[name], name).toMatchObject({ version: 1, capability: name })
      expect(capabilities[name], name).toBe(runtime[name].version)
      expect(typeof runtime[name].compatibility, name).toBe('string')
    }
    // The three opt-in switches share one configuration object; each has its own capability.
    for (const name of ['launchRetry', 'structuredReemit', 'toolIdleWindow'] as const) {
      expect(runtime.resilience[name], name).toMatchObject({ version: 1, capability: name })
      expect(capabilities[name], name).toBe(1)
      expect(() => validateRuntimeConfig({ ...minimalConfig, resilience: { [name]: true } })).not.toThrow()
      expect(schema.properties.resilience.properties[name].type).toBe('boolean')
    }
    expect(() => validateRuntimeConfig({ ...minimalConfig, resilience: { launchRetry: 'yes' } })).toThrow(/resilience\.launchRetry/)
    expect(() => validateRuntimeConfig({ ...minimalConfig, resilience: { other: true } })).toThrow(/resilience/)
    expect(validateRuntimeConfig(minimalConfig).resilience).toBeUndefined()
    expect(runtime.stopRecord.codes).toEqual([...STOP_CODES])
    expect(runtime.stopRecord.actors).toEqual([...STOP_ACTORS])
    expect(runtime.limitReasons.reasons).toEqual([...LIMIT_REASONS])
    for (const code of END_STOP_CODES) expect(STOP_CODES).toContain(code)
    for (const code of END_STOP_CODES) expect(runtime.endStopCode.param).toContain(code)
    for (const code of ['provider_unavailable', 'provider_execution_error', 'incomplete_response']) {
      expect(workflowDefinitionSchema.$defs.retry.properties.retryOn.items.enum).toContain(code)
      expect(runtime.nodeRetryCodes.field).toContain(code)
    }
    expect(workflowDefinitionSchema.$defs.retry.properties.retryOn.items.enum).not.toContain('launch_failed')
    expect(runtime.requirementTrace.nodeKind).toBe('requirement-trace')
    // A param added after its piece's flag has a flag of its own, named by the entry that documents the param.
    const registry = validationPieceRegistry()
    for (const [name, kind, param] of [['verificationReverify', 'verify', 'reverifyVars'], ['requirementTraceUntestable', 'requirement-trace', 'untestableFrom']] as const) {
      expect(runtime[name].param, name).toContain(`${kind} ${param}`)
      expect(runtime[name].compatibility, name).toContain(name)
      expect(Object.keys((registry.get(kind).descriptor.paramsSchema as { properties: Record<string, unknown> }).properties), name).toContain(param)
    }
    expect(runtime.verificationFlakyConfirm.param).not.toContain('reverifyVars')
    // The same flag announces the person's own list: a Core that accepts one accepts the other, and only that list lifts the owned-test rule.
    expect(runtime.verificationReverify.param).toContain('verify personReverifyVars')
    expect(Object.keys((registry.get('verify').descriptor.paramsSchema as { properties: Record<string, unknown> }).properties)).toContain('personReverifyVars')
    expect(runtime.verificationReverify.semantics).toContain("requestedBy 'person' | 'recipe'")
    expect(runtime.verificationReverify.semantics).toContain('does not lift the owned-test rule')
    expect(runtime.receiptCarry.semantics).toContain('configuredPlanHash')
    expect(runtime.verificationReverify.limit).toBe(REQUESTED_REVERIFY_LIMIT)
    expect(runtime.receiptCarry.semantics).toContain('receiptCarry.carried {receiptId, carriedFrom, fromCandidateHash, candidateHash, planHash, changeCount}')
    expect(runtime.nodeKinds).toContain('requirement-trace')
    expect(runtime.specTrace.report).toContain('truncated')
    const docs = readFileSync(new URL('../../docs/agent-runtime.md', import.meta.url), 'utf8'), pieces = readFileSync(new URL('../../docs/engine-v2/pieces.md', import.meta.url), 'utf8')
    for (const heading of ['### Typed stop record', '### Node retry', '### Structured replies', '### Resilience switches', '### Time and output limits of a role turn']) expect(docs, heading).toContain(heading)
    for (const word of ['flakyConfirm', 'baselineFrom', 'failureSet', 'carryReceipt', 'archiveFrom', 'stopCode', '### `requirement-trace`']) expect(pieces, word).toContain(word)
  })

  it('announces write-turn recovery with the codes the engine continues after', async () => {
    const recovery = contract.agentRuntime.writeTurnRecovery
    expect(recovery).toMatchObject({ version: 1, capability: 'writeTurnRecovery' })
    expect(recovery.codes).toEqual([...WRITE_CONTINUE_CODES])
    expect(recovery.field).toContain(`retry.writes: '${workflowDefinitionSchema.$defs.retry.properties.writes.enum[0]}'`)
    const messages: unknown[] = []
    expect(await runRuntimeCommand({}, ['api'], value => messages.push(value))).toBe(0)
    expect((messages[0] as { capabilities: Record<string, unknown> }).capabilities.writeTurnRecovery).toBe(recovery.version)
    expect(readFileSync(new URL('../../docs/agent-runtime.md', import.meta.url), 'utf8')).toContain('### Write-turn recovery')
  })

  it('announces finding locations and the runtime reports the capability', async () => {
    expect(contract.agentRuntime.findingLocations).toMatchObject({ version: 1, capability: 'findingLocations' })
    const messages: unknown[] = []
    expect(await runRuntimeCommand({}, ['api'], value => messages.push(value))).toBe(0)
    expect((messages[0] as { capabilities: Record<string, unknown> }).capabilities.findingLocations).toBe(1)
    expect(readFileSync(new URL('../../docs/agent-runtime.md', import.meta.url), 'utf8')).toContain('## Finding locations')
  })

  it('announces the project rules inventory, its file, statuses and gate kinds', async () => {
    const rules = contract.agentRuntime.rulesInventory
    expect(rules).toMatchObject({ version: 1, capability: 'rulesInventory' })
    expect(rules.path).toContain('<artifactRoot>/' + RULES_FILE)
    for (const status of RULE_STATUSES) expect(rules.schema).toContain(status)
    for (const kind of GATE_KINDS) expect(rules.schema).toContain(kind)
    const messages: unknown[] = []
    expect(await runRuntimeCommand({}, ['api'], value => messages.push(value))).toBe(0)
    expect((messages[0] as { capabilities: Record<string, unknown> }).capabilities.rulesInventory).toBe(rules.version)
    expect(readFileSync(new URL('../../docs/agent-runtime.md', import.meta.url), 'utf8')).toContain('## Project rules inventory')
  })

  it('rejects operations outside the catalog before reading a context', async () => {
    await expect(runRuntimeCommand({}, ['unsupported-operation'])).rejects.toThrow('Unknown runtime operation: unsupported-operation')
  })
})

import { isDeepStrictEqual } from 'node:util'
import { validateGuardrailSettings } from './guardrails.js'
import { readFileSync } from 'node:fs'
import { BUILTIN_ROLES, BUILTIN_ROLE_POLICY, EFFORT_MODES, ENGINE_ROLE_POLICY, ROLE_ID, isBuiltinRole, isEngineRole, type RuntimeRoleConfig, type RoleDescriptor, type RuntimeAgentConfig, type RuntimeConfig, type RuntimeProviderConfig } from './executor-types.js'
import { DEFAULT_REVIEW_POLICY, REVIEW_ASPECTS, type ReviewAspect } from './graph/review-policy.js'

const ROLES = [...BUILTIN_ROLES]
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
function fail(field: string, why: string): never { throw new Error(`Invalid runtime config ${field}: ${why}`) }
function object(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(field, 'expected an object')
  return value as Record<string, unknown>
}
function keys(value: Record<string, unknown>, allowed: string[], field: string): void {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) fail(`${field}.${key}`, 'unknown field')
}
function string(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) fail(field, 'expected a nonempty string')
  return value
}
function identifier(value: unknown, field: string): string {
  const result = string(value, field)
  if (!ID.test(result)) fail(field, 'expected a safe provider identifier')
  return result
}
function model(value: unknown, field: string): string {
  const result = string(value, field)
  if (result.length > 256 || /[\r\n]/.test(result) || result.startsWith('-')) fail(field, 'invalid model identifier')
  return result
}
function effort(value: unknown, field: string): string {
  const result = string(value, field)
  if (!/^[a-z][a-z0-9_-]{0,31}$/.test(result)) fail(field, 'invalid effort identifier')
  return result
}
function boolean(value: unknown, field: string): void {
  if (typeof value !== 'boolean') fail(field, 'expected boolean')
}
function choices(value: unknown, allowed: string[], field: string): void {
  if (!allowed.includes(String(value)) || typeof value !== 'string') fail(field, `expected ${allowed.join(' or ')}`)
}
function positive(value: unknown, field: string, integer = true): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || (integer && !Number.isSafeInteger(value))) fail(field, 'expected a positive finite number' + (integer ? ' (integer)' : ''))
  return value
}
/** Review thresholds may only tighten Core's own gate; the pipeline journal enforces the floor regardless of configuration. */
function score(value: unknown, field: string, floor: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) fail(field, 'expected a number from 0 to 100')
  if (value < floor) fail(field, `must be at least ${floor}, Core's own review gate`)
  return value
}
/** `verification` and `setup` share one command shape and one set of rules, including the credential refusal. */
function validateCommandList(value: unknown, list: string): RuntimeConfig['verification'] {
  if (!Array.isArray(value)) fail(list, 'expected an array of verification commands')
  return value.map((item, i) => {
    const field = `${list}[${i}]`, command = object(item, field)
    keys(command, ['repositoryId', 'command', 'args', 'cwd', 'env', 'timeoutMs', 'key', 'label', 'policy'], field)
    if (command.key !== undefined) identifier(command.key, `${field}.key`)
    if (command.label !== undefined && string(command.label, `${field}.label`).length > 256) fail(`${field}.label`, 'maximum 256 characters')
    if (command.policy !== undefined) {
      const policy = object(command.policy, `${field}.policy`)
      keys(policy, ['reuse', 'inputs', 'deterministic', 'readOnly', 'toolchainInputs', 'independentGroup', 'resources'], `${field}.policy`)
      if (policy.reuse !== undefined) choices(policy.reuse, ['never', 'snapshot-local'], `${field}.policy.reuse`)
      for (const key of ['deterministic', 'readOnly']) if (policy[key] !== undefined) boolean(policy[key], `${field}.policy.${key}`)
      if (policy.independentGroup !== undefined) identifier(policy.independentGroup, `${field}.policy.independentGroup`)
      for (const key of ['inputs', 'toolchainInputs', 'resources']) {
        const values = policy[key]
        if (values === undefined) continue
        if (!Array.isArray(values) || values.length > 256) fail(`${field}.policy.${key}`, 'expected at most 256 entries')
        for (const value of values) if (string(value, `${field}.policy.${key}`).length > 4096) fail(`${field}.policy.${key}`, 'entry exceeds 4096 characters')
      }
    }
    identifier(command.repositoryId, `${field}.repositoryId`)
    string(command.command, `${field}.command`)
    if (!Array.isArray(command.args) || !command.args.every(arg => typeof arg === 'string' && !arg.includes('\0'))) fail(`${field}.args`, 'expected a string array')
    if (command.cwd !== undefined) string(command.cwd, `${field}.cwd`)
    if (command.timeoutMs !== undefined) positive(command.timeoutMs, `${field}.timeoutMs`)
    if (command.env !== undefined) {
      const env = object(command.env, `${field}.env`)
      for (const [key, value] of Object.entries(env)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== 'string' || value.includes('\0')) fail(`${field}.env`, 'expected environment names and string values')
        if (/(?:token|secret|password|api_?key|credential)/i.test(key)) fail(`${field}.env.${key}`, 'credentials must be inherited from the process environment, never saved')
      }
    }
    return structuredClone(command)
  }) as unknown as RuntimeConfig['verification']
}
function uniqueKeys(commands: RuntimeConfig['verification'], list: string): void {
  const checkKeys = commands.flatMap(check => check.key ? [check.key] : [])
  if (new Set(checkKeys).size !== checkKeys.length) fail(list, 'duplicate check key')
}
export function validateRuntimeConfig(input: unknown, options: { registeredProviderIds?: string[] } = {}): RuntimeConfig {
  const config = object(input, '$')
  keys(config, ['schemaVersion', 'enabled', 'providers', 'agents', 'roles', 'fixer', 'limits', 'verification', 'setup', 'approvalBeforeArchive', 'baselineOnTouch', 'review', 'architect', 'rolePrompts', 'efficiency', 'guardrails', 'resilience'], '$')
  if (config.schemaVersion !== 1) fail('schemaVersion', 'expected 1')
  if (config.enabled !== undefined && typeof config.enabled !== 'boolean') fail('enabled', 'expected boolean')
  if (!Array.isArray(config.providers)) fail('providers', 'expected an array')
  const providers = config.providers.map((item, i): RuntimeProviderConfig => {
    const field = `providers[${i}]`, provider = object(item, field)
    const id = identifier(provider.id, `${field}.id`)
    if (provider.kind === 'cli') {
      keys(provider, ['id', 'kind', 'cli'], field)
      if (!['claude', 'codex', 'gemini', 'kimi'].includes(String(provider.cli))) fail(`${field}.cli`, 'unsupported CLI')
      return { id, kind: 'cli', cli: provider.cli as 'claude' | 'codex' | 'gemini' | 'kimi' }
    }
    if (provider.kind !== 'openai-compatible') fail(`${field}.kind`, 'unsupported executor kind')
    keys(provider, ['id', 'kind', 'baseUrl', 'apiKeyEnv', 'agentLoop', 'contextWindowTokens', 'maxOutputTokens', 'supportsReasoningEffort'], field)
    const baseUrl = string(provider.baseUrl, `${field}.baseUrl`)
    let url: URL
    try { url = new URL(baseUrl) } catch { fail(`${field}.baseUrl`, 'expected an absolute HTTP(S) URL') }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) fail(`${field}.baseUrl`, 'use HTTP(S) without credentials, query or fragment')
    if (provider.apiKeyEnv !== undefined && (typeof provider.apiKeyEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(provider.apiKeyEnv))) fail(`${field}.apiKeyEnv`, 'expected an environment variable name, never a credential value')
    if (provider.agentLoop !== undefined) choices(provider.agentLoop, ['compact', 'free'], `${field}.agentLoop`)
    if (provider.contextWindowTokens !== undefined && positive(provider.contextWindowTokens, `${field}.contextWindowTokens`) < 4096) fail(`${field}.contextWindowTokens`, 'expected an integer of at least 4096')
    if (provider.maxOutputTokens !== undefined && positive(provider.maxOutputTokens, `${field}.maxOutputTokens`) < 1024) fail(`${field}.maxOutputTokens`, 'expected an integer of at least 1024')
    if (provider.supportsReasoningEffort !== undefined && typeof provider.supportsReasoningEffort !== 'boolean') fail(`${field}.supportsReasoningEffort`, 'expected a boolean')
    return { id, kind: 'openai-compatible', baseUrl, ...(provider.apiKeyEnv === undefined ? {} : { apiKeyEnv: provider.apiKeyEnv as string }),
      ...(provider.agentLoop === undefined ? {} : { agentLoop: provider.agentLoop as 'compact' | 'free' }),
      ...(provider.contextWindowTokens === undefined ? {} : { contextWindowTokens: provider.contextWindowTokens as number }),
      ...(provider.maxOutputTokens === undefined ? {} : { maxOutputTokens: provider.maxOutputTokens as number }),
      ...(provider.supportsReasoningEffort === undefined ? {} : { supportsReasoningEffort: provider.supportsReasoningEffort as boolean }) }
  })
  if (new Set(providers.map(p => p.id)).size !== providers.length) fail('providers', 'duplicate provider id')
  const known = new Set([...providers.map(p => p.id), ...options.registeredProviderIds ?? []])
  const rawAgents = object(config.agents, 'agents')
  keys(rawAgents, ROLES, 'agents')
  const validateAgent = (raw: unknown, field: string): RuntimeAgentConfig => {
    const agent = object(raw, field)
    keys(agent, ['provider', 'model', 'maxTurns', 'effort', 'effortMode', 'thinking', 'escalation'], field)
    const provider = identifier(agent.provider, `${field}.provider`)
    if (!known.has(provider)) fail(`${field}.provider`, `provider '${provider}' is not configured or registered`)
    if (agent.model !== undefined) {
      model(agent.model, `${field}.model`)
    }
    if (providers.find(p => p.id === provider)?.kind === 'openai-compatible' && agent.model === undefined) fail(`${field}.model`, 'required for an OpenAI-compatible provider')
    if (agent.maxTurns !== undefined) positive(agent.maxTurns, `${field}.maxTurns`)
    if (agent.effort !== undefined) effort(agent.effort, `${field}.effort`)
    if (agent.thinking !== undefined) choices(agent.thinking, ['on', 'off'], `${field}.thinking`)
    // effortPreference: how an unconfirmed effort is treated. It qualifies a level, so it needs one.
    if (agent.effortMode !== undefined) {
      choices(agent.effortMode, [...EFFORT_MODES], `${field}.effortMode`)
      if (agent.effort === undefined && (agent.escalation as { effort?: unknown } | undefined)?.effort === undefined) fail(`${field}.effortMode`, 'requires an effort on the role or its escalation')
    }
    if (agent.escalation !== undefined) {
      const escalation = object(agent.escalation, `${field}.escalation`)
      keys(escalation, ['model', 'effort'], `${field}.escalation`)
      if (agent.model === undefined) fail(`${field}.model`, 'an explicit base model is required for escalation')
      model(escalation.model, `${field}.escalation.model`)
      if (escalation.effort !== undefined) effort(escalation.effort, `${field}.escalation.effort`)
      if (escalation.model === agent.model && escalation.effort === agent.effort) fail(`${field}.escalation`, 'must select a different model or effort')
    }
    return structuredClone(agent) as unknown as RuntimeAgentConfig
  }
  const agents = Object.fromEntries(ROLES.map(role => [role, validateAgent(rawAgents[role], `agents.${role}`)])) as RuntimeConfig['agents']
  let roles: RuntimeConfig['roles']
  if (config.roles !== undefined) {
    const raw = object(config.roles, 'roles')
    roles = {}
    for (const [id, value] of Object.entries(raw)) {
      if (!ROLE_ID.test(id) || id === 'fixer' || isEngineRole(id)) fail(`roles.${id}`, 'expected a role id; fixer and Core engine roles (deriver) are reserved')
      const descriptor = object(value, `roles.${id}`)
      const { access, artifacts, prompt, openspecSkill, ...assignment } = descriptor
      const selected = validateAgent(assignment, `roles.${id}`)
      choices(access, ['read', 'write'], `roles.${id}.access`)
      choices(artifacts, ['none', 'tasks-checkboxes', 'all'], `roles.${id}.artifacts`)
      if (prompt !== undefined && string(prompt, `roles.${id}.prompt`).length > 20000) fail(`roles.${id}.prompt`, 'maximum 20000 characters')
      if (openspecSkill !== undefined) choices(openspecSkill, ['openspec-ff-change', 'openspec-apply-change', 'openspec-verify-change'], `roles.${id}.openspecSkill`)
      if (isBuiltinRole(id)) {
        const policy = BUILTIN_ROLE_POLICY[id]
        if (access !== policy.access || artifacts !== policy.artifacts || openspecSkill !== policy.openspecSkill || prompt !== undefined || !isDeepStrictEqual(selected, agents[id])) fail(`roles.${id}`, 'built-in descriptors must match their implicit assignment and policy')
      }
      roles[id] = { ...selected, access, artifacts, ...(prompt === undefined ? {} : { prompt }), ...(openspecSkill === undefined ? {} : { openspecSkill }) } as RuntimeRoleConfig
    }
  }
  // The optional fixer: the engine correction rounds run on (verify failure or
  // review rejection); absent ⇒ the developer corrects its own work.
  const fixer = config.fixer === undefined ? undefined : validateAgent(config.fixer, 'fixer')
  if (config.limits !== undefined) {
    const limits = object(config.limits, 'limits')
    keys(limits, ['maxAttempts', 'maxTokens', 'maxCostUsd', 'timeoutMs'], 'limits')
    for (const [key, value] of Object.entries(limits)) positive(value, `limits.${key}`, key !== 'maxCostUsd')
  }
  const verification = validateCommandList(config.verification, 'verification')
  const setup = config.setup === undefined ? undefined : validateCommandList(config.setup, 'setup')
  uniqueKeys(verification, 'verification')
  if (setup) {
    uniqueKeys(setup, 'setup')
    // A key names one check in receipts and host UIs: it cannot be both a setup command and a verification check.
    if (setup.some(command => command.key && verification.some(check => check.key === command.key))) fail('setup', 'duplicate check key shared with verification')
  }
  if (config.efficiency !== undefined) {
    const policy = object(config.efficiency, 'efficiency')
    keys(policy, ['schemaVersion', 'contextMode', 'reviewMode', 'planning', 'acceptDeveloperChecks', 'verification'], 'efficiency')
    if (policy.schemaVersion !== 1) fail('efficiency.schemaVersion', 'expected 1')
    for (const key of ['contextMode', 'reviewMode']) if (policy[key] !== undefined) choices(policy[key], ['full', 'incremental'], `efficiency.${key}`)
    if (policy.planning !== undefined) choices(policy.planning, ['full', 'proportional'], 'efficiency.planning')
    if (policy.acceptDeveloperChecks !== undefined) boolean(policy.acceptDeveloperChecks, 'efficiency.acceptDeveloperChecks')
    if (policy.verification !== undefined) {
      const verification = object(policy.verification, 'efficiency.verification')
      keys(verification, ['maxConcurrency'], 'efficiency.verification')
      if (verification.maxConcurrency !== undefined && positive(verification.maxConcurrency, 'efficiency.verification.maxConcurrency') > 4) fail('efficiency.verification.maxConcurrency', 'maximum 4')
    }
  }
  let resilience: RuntimeConfig['resilience']
  if (config.resilience !== undefined) {
    const policy = object(config.resilience, 'resilience')
    keys(policy, ['launchRetry', 'structuredReemit', 'toolIdleWindow'], 'resilience')
    for (const key of ['launchRetry', 'structuredReemit', 'toolIdleWindow']) if (policy[key] !== undefined) boolean(policy[key], `resilience.${key}`)
    resilience = { ...policy } as RuntimeConfig['resilience']
  }
  let guardrails: RuntimeConfig['guardrails']
  if (config.guardrails !== undefined) {
    try { guardrails = validateGuardrailSettings(config.guardrails) }
    catch (error) { fail('guardrails', error instanceof Error ? error.message.replace(/^guardrails\.?/, '').trim() || 'invalid' : 'invalid') }
  }
  if (config.approvalBeforeArchive !== undefined && typeof config.approvalBeforeArchive !== 'boolean') fail('approvalBeforeArchive', 'expected boolean')
  if (config.baselineOnTouch !== undefined && typeof config.baselineOnTouch !== 'boolean') fail('baselineOnTouch', 'expected boolean')
  let review: RuntimeConfig['review']
  if (config.review !== undefined) {
    const raw = object(config.review, 'review')
    keys(raw, ['minScore', 'aspects'], 'review')
    review = {}
    if (raw.minScore !== undefined) review.minScore = score(raw.minScore, 'review.minScore', DEFAULT_REVIEW_POLICY.minScore)
    if (raw.aspects !== undefined) {
      const aspects = object(raw.aspects, 'review.aspects')
      keys(aspects, [...REVIEW_ASPECTS], 'review.aspects')
      review.aspects = Object.fromEntries(Object.entries(aspects).map(([name, value]) => [name, score(value, `review.aspects.${name}`, DEFAULT_REVIEW_POLICY.aspects[name as ReviewAspect])])) as RuntimeConfig['review'] extends { aspects?: infer A } ? A : never
    }
  }
  let architect: RuntimeConfig['architect']
  if (config.architect !== undefined) {
    const raw = object(config.architect, 'architect')
    keys(raw, ['onLowConfidence', 'clarifications'], 'architect')
    architect = {}
    if (raw.onLowConfidence !== undefined) {
      if (raw.onLowConfidence !== 'ask' && raw.onLowConfidence !== 'proceed') fail('architect.onLowConfidence', 'expected "ask" or "proceed"')
      architect.onLowConfidence = raw.onLowConfidence
    }
    if (raw.clarifications !== undefined) {
      if (raw.clarifications !== 'ask-on-high' && raw.clarifications !== 'always-proceed') fail('architect.clarifications', 'expected "ask-on-high" or "always-proceed"')
      architect.clarifications = raw.clarifications
    }
  }
  let rolePrompts: RuntimeConfig['rolePrompts']
  if (config.rolePrompts !== undefined) {
    const raw = object(config.rolePrompts, 'rolePrompts')
    keys(raw, [...ROLES, 'fixer', ...Object.keys(roles ?? {})], 'rolePrompts')
    rolePrompts = {}
    for (const [role, value] of Object.entries(raw)) {
      const text = string(value, `rolePrompts.${role}`)
      if (text.length > 20000) fail(`rolePrompts.${role}`, 'maximum 20000 characters')
      rolePrompts[role] = text
    }
  }
  return { schemaVersion: 1, enabled: true, providers, agents, verification,
    ...(setup === undefined ? {} : { setup }),
    ...(roles === undefined ? {} : { roles }),
    ...(config.efficiency === undefined ? {} : { efficiency: structuredClone(config.efficiency) as RuntimeConfig['efficiency'] }),
    ...(rolePrompts === undefined ? {} : { rolePrompts }),
    ...(config.limits === undefined ? {} : { limits: { ...config.limits as RuntimeConfig['limits'] } }),
    ...(config.approvalBeforeArchive === undefined ? {} : { approvalBeforeArchive: config.approvalBeforeArchive }),
    ...(config.baselineOnTouch === undefined ? {} : { baselineOnTouch: config.baselineOnTouch }),
    ...(review === undefined ? {} : { review }),
    ...(architect === undefined ? {} : { architect }),
    ...(guardrails === undefined ? {} : { guardrails }),
    ...(resilience === undefined ? {} : { resilience }),
    ...(fixer === undefined ? {} : { fixer }),
  }
}
export function loadRuntimeConfig(file: string, options?: { registeredProviderIds?: string[] }): RuntimeConfig {
  return validateRuntimeConfig(JSON.parse(readFileSync(file, 'utf8')), options)
}

/** New admissions normalize once; validation of a saved document is lossless. */
export function normalizeRuntimeConfig(input: unknown, options?: { registeredProviderIds?: string[] }): RuntimeConfig {
  const config = JSON.parse(JSON.stringify(validateRuntimeConfig(input, options))) as RuntimeConfig
  config.roles = Object.fromEntries(roleIds(config).map(id => { const { id: _id, ...descriptor } = resolveRoleDescriptor(config, id); return [id, descriptor] }))
  config.efficiency = {
    schemaVersion: 1, contextMode: 'incremental', reviewMode: 'incremental', planning: 'proportional', acceptDeveloperChecks: true,
    ...config.efficiency, verification: { maxConcurrency: 1, ...config.efficiency?.verification },
  }
  return config
}

/** Built-ins stay ordered and custom roles are declared data, never inferred from a prompt. */
export function roleIds(config: RuntimeConfig): string[] { return [...new Set([...BUILTIN_ROLES, ...Object.keys(config.roles ?? {})])] }
export function resolveRoleDescriptor(config: RuntimeConfig, id: string): RoleDescriptor {
  if (isBuiltinRole(id)) return { ...config.agents[id], ...BUILTIN_ROLE_POLICY[id], id }
  // Engine roles reuse the architect's assignment; their instructions are Core's (prompts.ts), never configuration.
  if (isEngineRole(id)) return { ...config.agents.architect, ...ENGINE_ROLE_POLICY[id], id }
  const role = Object.hasOwn(config.roles ?? {}, id) ? config.roles![id] : undefined
  if (!role) throw new Error(`Unknown runtime role '${id}'`)
  return { ...role, ...(config.rolePrompts?.[id] === undefined ? {} : { prompt: config.rolePrompts[id] }), id }
}

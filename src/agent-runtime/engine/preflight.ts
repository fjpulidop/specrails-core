import { validatePipelineContext, validateVerificationRequest, type PipelineContext } from '../../pipeline/pipeline-state.js'
import { normalizeRuntimeConfig, resolveRoleDescriptor, roleIds } from '../config.js'
import { assertEffortSupported } from '../capabilities.js'
import { createExecutorRegistry, type ExecutorRegistry } from '../executors.js'
import { ENGINE_ROLES, type RuntimeAgentConfig, type RuntimeConfig } from '../executor-types.js'
import { EngineError } from './contracts.js'
import { intersectBudgets } from './budget.js'
import type { RoleCatalog, WorkflowDefinition } from './definition-types.js'
import { validateWorkflowDefinition } from './definition-validator.js'
import { validationPieceRegistry } from './pieces/index.js'

export interface DefinitionRunRequest {
  context: PipelineContext
  config: RuntimeConfig
  change?: string
}
export interface DefinitionRunInput { context: unknown; config: unknown; definition: unknown; change?: string; registry?: ExecutorRegistry
  /**
   * Set when the run was already admitted (a resume): its `required` efforts were confirmed
   * then and are not judged again, because a probe that fails now would fail a run that has
   * already spent; each invocation settles its own effort instead (`settleEffort`). Roles a
   * new route override moves (`exceptRoles`) are a fresh choice and are still confirmed here.
   */
  admittedEfforts?: { exceptRoles?: readonly string[] }
}
/** What admission reads of an engine: where it runs and the effort it would be sent. */
type AdmittedEngine = { provider: string; model?: string; effort?: string; effortMode?: string }

/** Configured roles plus Core's engine roles (deriver), which definitions may declare without configuring them. */
export function configuredRoles(config: RuntimeConfig): RoleCatalog {
  return Object.fromEntries([...roleIds(config), ...ENGINE_ROLES].map(id => [id, { access: resolveRoleDescriptor(config, id).access }]))
}

/** Complete admission is read-only; no run, journal, provider turn or skill is created. */
export async function preflightDefinition(input: DefinitionRunInput) {
  const context = validatePipelineContext(input.context)
  const config = normalizeRuntimeConfig(input.config, { registeredProviderIds: input.registry?.ids() })
  if (config.enabled === false) throw new EngineError('runtime_disabled', 'The project runtime is disabled')
  if (context.ownership.git !== 'host') throw new EngineError('invalid_ownership', 'Definition delivery must be owned by the host')
  const roles = configuredRoles(config), validation = validateWorkflowDefinition(input.definition, validationPieceRegistry(), roles, { published: true })
  if (!validation.ok) throw new EngineError('invalid_definition', 'Definition failed admission', validation.errors.map(error => ({ ...error })))
  const definition: WorkflowDefinition = validation.definition
  if (definition.roles.some(id => resolveRoleDescriptor(config, id).openspecSkill) && !input.change) throw new EngineError('invalid_arguments', 'OpenSpec roles require a frozen change name')
  if (definition.change !== 'none' && (!input.change || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(input.change) || input.change.length > 64)) throw new EngineError('invalid_arguments', 'This definition requires a change name of at most 64 characters')
  if (definition.journal === 'implementation' && !context.specs.length) throw new EngineError('invalid_scope', 'Implementation requires frozen specs or a goal')
  if (config.verification.length) validateVerificationRequest(context, { kind: 'scoped', commands: config.verification })
  const budget = intersectBudgets(definition.budget, config.limits)
  const registry = input.registry ?? createExecutorRegistry(config)
  // Effort is refused only here, at admission, and only when it is `required` (the default):
  // a `preference` is settled per invocation and never refuses anything.
  const confirmEffort = async (engine: AdmittedEngine, role?: string): Promise<void> => {
    if (!engine.effort || engine.effortMode === 'preference') return
    if (input.admittedEfforts && !(role !== undefined && input.admittedEfforts.exceptRoles?.includes(role))) return
    assertEffortSupported(engine, await registry.capabilities(engine.provider, engine.model))
  }
  // The base tier and, when configured, the escalation tier exactly as `selectRoleRoute` sends it:
  // the escalation model with `escalation.effort` only. The base effort is never sent with the
  // escalation model, so it is not confirmed against it.
  const tiers = (id: string, selected: RuntimeAgentConfig): Array<{ id: string; engine: AdmittedEngine }> => [
    { id, engine: selected },
    ...(selected.escalation ? [{ id, engine: { provider: selected.provider, model: selected.escalation.model,
      ...(selected.escalation.effort === undefined ? {} : { effort: selected.escalation.effort, ...(selected.effortMode === undefined ? {} : { effortMode: selected.effortMode }) }) } }] : []),
  ]
  const engines = definition.roles.flatMap(id => tiers(id, resolveRoleDescriptor(config, id)))
  // Correction rounds run on the fixer engine when one is configured: confirm it with the developer it stands in for.
  if (config.fixer && definition.roles.includes('developer')) engines.push(...tiers('fixer', config.fixer))
  for (const body of [definition, ...Object.values(definition.components ?? {})]) for (const node of Object.values(body.nodes)) {
    if (node.kind !== 'prompt') continue
    const engine = node.params.engine as AdmittedEngine
    registry.validateLimits(engine.provider, budget)
    await confirmEffort(engine)
  }
  for (const { id, engine } of engines) {
    registry.validateLimits(engine.provider, budget)
    await confirmEffort(engine, id)
  }
  const request: DefinitionRunRequest = { context, config, ...(input.change ? { change: input.change } : {}) }
  return { request, definition, registry, budget, roles }
}

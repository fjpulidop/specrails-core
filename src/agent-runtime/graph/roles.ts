import { resolveRoleDescriptor } from '../config.js'
import { isProviderLimitError } from '../failure-classification.js'
import { isBuiltinRole } from '../executor-types.js'
import { repositoryContextSnapshot, renderRepositoryContext } from '../repository-context.js'
import { readRoleState, writeRoleState, type RoleStatePort } from '../role-state.js'
import { fingerprint } from '../durable-store.js'
import { selectRoleRoute, type InvocationKind } from '../role-routing.js'
import { hostLoadedWorkflowHeading, openSpecSkill, OPENSPEC_VERSION, OpenSpecTools, OpenSpecParticipationError, openSpecRepairPrompt } from '../openspec.js'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { DEFAULT_VERIFICATION_TIMEOUT_MS, frozenAcceptanceCriteria, pipelineStateDirectory, type PipelineContext } from '../../pipeline/pipeline-state.js'
import { toolIdleWindowMs } from '../cli-process.js'
import type { ExecutorRegistry } from '../executors.js'
import { effortInvocationFacts, effortSettlementNote, type EffortSettlement } from '../capabilities.js'
import { AgentExecutionError, unknownUsage, type AgentEvent, type AgentEventRole, type AgentResult, type AgentRole, type AgentUsage, type RuntimeConfig, type RuntimeAgentConfig } from '../executor-types.js'
import { ROLE_INSTRUCTIONS_VERSION, repairInstructions } from '../prompts.js'
import { asksBeforePlanning } from './clarifications.js'
import type { WorkflowStepContext } from '../workflow-types.js'
import { parseAgentObject } from './artifacts.js'
import { reemitStructuredReply } from './reemit.js'
import { limitStopOf, type LimitStop } from '../limit-stop.js'

/** The CLI executors' idle limit when neither the turn nor the run configuration sets one. */
const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60_000
/** Executor failures that mean "this session cannot be continued", not "the role failed". */
const SESSION_FALLBACK_CODES = new Set(['session_not_found', 'session_expired', 'session_unsupported'])

export interface InvokeOptions {
  kind?: InvocationKind
  prompt: string
  /** Parse the reply as one JSON object and hand it to `accept`. */
  structured?: boolean
  /** Structured, but an unparseable reply is accepted as prose instead of repaired (`accept` gets `undefined`). */
  lenient?: boolean
  outputSchema?: Record<string, unknown>
  resumeSessionId?: string
  /** Full prompt for a fresh session when the resumed session is unavailable. */
  fallbackPrompt?: string
  /** Run this invocation on another configured engine (the fixer) with the matching stance; sessions never carry across engines. */
  agentOverride?: RuntimeAgentConfig
  stance?: 'fixer'
  /** Artifact access for this turn instead of the role's (a role-turn node's `artifacts`). */
  artifacts?: 'test-evidence'
  /** Per-piece invocation bounds; explicit zero disables only that timer. */
  timeoutMs?: number
  idleTimeoutMs?: number
}
export type InvokeOutcome<T> =
  /** `reemitted`: the accepted value is the role's reply re-emitted in its schema by the fresh read-only turn (evidence, capability `structuredReemit`). */
  | { ok: true; value: T; text: string; result: AgentResult; reemitted?: true }
  /** `limit`: the typed time or output limit that ended the turn, when one did (capability `limitReasons`). */
  | { ok: false; error: string; code?: string; failure?: typeof OPENSPEC_WORKFLOW_OMITTED; limit?: LimitStop }
/** The role ended its turn, and then its corrective turn, without the required OpenSpec workflow steps. */
export const OPENSPEC_WORKFLOW_OMITTED = 'openspec_workflow_omitted'
/** Validates and converts a role's reply. Throwing `Invalid|Expected|requires|Duplicate|malformed` requests one repair turn. */
export type Accept<T> = (output: Record<string, unknown> | undefined, text: string, result: AgentResult) => T
export type RoleInvoker = <T>(role: AgentRole, step: WorkflowStepContext, options: InvokeOptions, accept: Accept<T>) => Promise<InvokeOutcome<T>>

export interface RoleInvokerDeps {
  context: PipelineContext
  config: RuntimeConfig
  registry: ExecutorRegistry
  openspec?: Record<AgentRole, import('../openspec.js').OpenSpecRoleContext>
  /** Engine hosts isolate sessions/routes by scope and node instead of a role-global file. */
  roleState?: RoleStatePort
  /** Durable independent operations must recover uncertain effects explicitly. */
  propagateInterruptions?: boolean
  /** `fixer` labels the developer step's events during a correction round on the fixer stance, so a log reader sees who is acting. */
  onAgentEvent?: (role: AgentEventRole, event: AgentEvent) => void
}

const REPAIRABLE = /Invalid|Expected|requires|Duplicate|malformed/i

/**
 * One role turn against the configured executor: budget-aware request, live
 * event forwarding with repository-relative paths, structured parsing with a
 * single in-session repair turn, and session fallback for corrections. Usage
 * is reported to the step as soon as each provider call returns, so a later
 * interrupt or failure never loses spend.
 */
export function createRoleInvoker(deps: RoleInvokerDeps): RoleInvoker {
  const { context, config, registry } = deps
  // Capability `toolIdleWindow` (opt-in, `resilience.toolIdleWindow`): a role that runs the project's
  // own checks inside its turn may stay silent as long as the longest configured check, plus a margin.
  const longestCheckMs = Math.max(DEFAULT_VERIFICATION_TIMEOUT_MS, ...[...config.verification, ...(config.setup ?? [])].map(command => command.timeoutMs ?? 0))
  const toolIdleTimeoutMs = (idleTimeoutMs: number | undefined): { toolIdleTimeoutMs?: number } => {
    if (config.resilience?.toolIdleWindow !== true) return {}
    const window = toolIdleWindowMs(idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS, longestCheckMs)
    return window > 0 ? { toolIdleTimeoutMs: window } : {}
  }
  const roots = [...context.repositories.map(repo => repo.path)].sort((a, b) => b.length - a.length)
  const relativize = (detail: string): string => {
    // Host logs read better with repository-relative paths; the tool call itself is unchanged.
    for (const root of roots) {
      if (detail === root) return context.repositories.length > 1 ? path.basename(root) : '.'
      if (detail.startsWith(root + path.sep)) return (context.repositories.length > 1 ? path.basename(root) + path.sep : '') + detail.slice(root.length + 1)
    }
    return detail
  }
  const forward = (role: AgentEventRole, structured: boolean) => (event: AgentEvent): void => {
    // The final JSON of a structured role is an artifact, not narration; the host
    // reports what it did with it instead of echoing it into the log.
    if (structured && event.kind === 'text' && /^\s*(\{|```)/.test(event.text ?? '')) return
    const shaped = event.kind === 'tool-start' && event.detail ? { ...event, detail: relativize(event.detail) } : event
    try { deps.onAgentEvent?.(role, shaped) } catch { /* Observer cannot replay agent effects. */ }
  }
  /** The provider/model each returned result ran on, for a diagnosis that names it. */
  const routed = new WeakMap<AgentResult, RuntimeAgentConfig>()
  const note = (role: AgentEventRole, text: string): void => { try { deps.onAgentEvent?.(role, { kind: 'text', text }) } catch { /* Observer cannot replay agent effects. */ } }
  const execute = async (role: AgentRole, step: WorkflowStepContext, prompt: string, structured: boolean, extra: Omit<InvokeOptions, 'prompt'> & { hostLoaded?: boolean }): Promise<AgentResult> => {
    const directory = deps.openspec?.[role]?.stateDirectory ?? path.join(pipelineStateDirectory(context), 'agent-workflow')
    const saved = deps.roleState?.read() ?? readRoleState(directory)
    const persist = (): void => deps.roleState ? deps.roleState.write(saved) : writeRoleState(directory, saved)
    const budget = step.remainingBudget()
    if (budget.maxTokens === 0 || budget.maxCostUsd === 0 || step.signal.aborted) throw new AgentExecutionError('No budget remains for another role invocation', step.signal.aborted ? 'aborted' : 'budget_exhausted', { inputTokens: 0, outputTokens: 0, costUsd: 0 })
    const kind = extra.kind ?? (extra.resumeSessionId ? 'correction' : 'initial')
    const descriptor = resolveRoleDescriptor(config, role)
    const route = selectRoleRoute(role, extra.agentOverride ?? (isBuiltinRole(role) ? config.agents[role] : descriptor), kind, step.checkpoint, extra.agentOverride ? undefined : saved.routes[role])
    const selected = route.selection
    const capabilities = await registry.capabilities(selected.provider, selected.model)
    const artifacts = extra.artifacts ?? descriptor.artifacts
    const openspec = deps.openspec?.[role] ? { ...deps.openspec[role], ...(extra.artifacts ? { artifacts: extra.artifacts } : {}) } : undefined
    const identity = fingerprint({ role, selected, transport: capabilities.transport, instructionsVersion: ROLE_INSTRUCTIONS_VERSION, provider: config.providers.find(provider => provider.id === selected.provider) ?? selected.provider, definition: (extra.agentOverride ? config.rolePrompts?.fixer : config.rolePrompts?.[role] ?? descriptor.prompt) ?? null, ...(isBuiltinRole(role) ? {} : { policy: descriptor }), openspec: openspec ?? null, context })
    const previous = saved.sessions[role]
    const resumeSessionId = capabilities.continuation === 'supported' && previous?.identity === identity && previous.sessionId === extra.resumeSessionId ? extra.resumeSessionId : undefined
    const snapshot = repositoryContextSnapshot(context)
    const incremental = Boolean(resumeSessionId && capabilities.resumeRequiresFullContext !== true && config.efficiency?.contextMode !== 'full')
    const packet = renderRepositoryContext(snapshot, incremental ? previous?.context : undefined)
    const rolePrompt = (!resumeSessionId || capabilities.resumeRequiresFullContext) && extra.fallbackPrompt ? extra.fallbackPrompt : prompt
    const obligations = '\nCurrent frozen acceptance obligations (all remain required):\n' + JSON.stringify(frozenAcceptanceCriteria(context))
    const fullPrompt = rolePrompt + (step.operatorSteering ?? '') + obligations + '\n\n' + packet
    if (extra.agentOverride) note(role, `Fixer route: ${selected.provider}/${selected.model ?? 'provider default'} — correction round on the fixer engine`)
    else if (saved.routes[role]?.tier !== route.tier) note(role, `Role route: ${selected.provider}/${selected.model ?? 'provider default'} — ${route.reason}`)
    if (!extra.agentOverride) { saved.routes[role] = { tier: route.tier, reason: route.reason, attemptId: step.attemptId }; persist() }
    const measurement = { provider: selected.provider, ...(selected.model ? { model: selected.model } : {}),
      contextMode: incremental ? 'incremental' as const : 'full' as const, promptBytes: Buffer.byteLength(fullPrompt), contextBytes: Buffer.byteLength(packet), handoffBytes: Buffer.byteLength(rolePrompt), requestedEffort: selected.effort ?? null,
      kind, tier: route.tier, routeReason: route.reason }
    // What the provider is really asked for (the registry's one decision per invocation), recorded with the call.
    let effort: EffortSettlement | undefined
    const invocationIdentity = await step.reportInvocationStarted?.(measurement)
    const started = performance.now()
    let toolCalls = 0, succeeded = false, usageReported = false, usage = unknownUsage()
    // A resumed session of a provider that reports its cost cumulatively: this invocation cost the difference
    // from what the session had cost before. Counting the total again made every resumed turn pay for all the
    // earlier ones (a 13 s resend of a result was billed like the 20 min turn before it). An unknown earlier
    // total gives an unknown cost, never a guessed one; a total below the earlier one is a new count.
    const cumulative = capabilities.costOnResume === 'session-cumulative'
    const sessionCostBefore = cumulative && resumeSessionId ? (typeof previous?.costUsd === 'number' ? previous.costUsd : null) : undefined
    const ownUsage = (reported: AgentUsage): AgentUsage => {
      if (sessionCostBefore === undefined || typeof reported.costUsd !== 'number') return reported
      if (sessionCostBefore === null) return { ...reported, costUsd: null }
      return { ...reported, costUsd: reported.costUsd >= sessionCostBefore ? reported.costUsd - sessionCostBefore : reported.costUsd }
    }
    // Tool calls and notes of a correction round are attributed to the FIXER so
    // the log reads `[fixer] read_file …`, not as another developer pass.
    const onEvent = forward(extra.stance === 'fixer' ? 'fixer' : role, structured)
    try {
      if (deps.openspec?.[role]) note(role, `OpenSpec ${OPENSPEC_VERSION}: ${openSpecSkill(deps.openspec![role]!)} (official skill document through scoped tools).`)
      const result = await registry.execute(selected.provider, {
        role, access: descriptor.access, artifacts, instructions: 'role', prompt: fullPrompt, openspec: openspec ? { ...openspec, ...(extra.hostLoaded ? { hostLoaded: true } : {}), ...(role === 'architect' ? {} : { evidenceScope: { backlogRoot: context.backlogRoot, runId: context.runId } }) } : undefined, cwd: context.artifactRoot, allowedRoots: context.repositories.map(repo => repo.path),
        model: selected.model, effort: selected.effort, ...(selected.thinking ? { thinking: selected.thinking } : {}), maxTurns: selected.maxTurns, signal: step.signal,
        // A role turn runs after its run's admission: a preference never fails it, and neither does a level the admission confirmed.
        ...(selected.effort === undefined ? {} : { ...(selected.effortMode ? { effortMode: selected.effortMode } : {}), effortAdmitted: true, onEffortSettled: (settlement: EffortSettlement) => {
          effort = settlement
          const text = effortSettlementNote(settlement)
          if (text) note(extra.stance === 'fixer' ? 'fixer' : role, text)
        } }),
        timeoutMs: extra.timeoutMs ?? config.limits?.timeoutMs,
        idleTimeoutMs: extra.idleTimeoutMs ?? config.limits?.idleTimeoutMs,
        ...(toolIdleTimeoutMs(extra.idleTimeoutMs ?? config.limits?.idleTimeoutMs)),
        maxTokens: budget.maxTokens, maxCostUsd: budget.maxCostUsd,
        ...(config.guardrails ? { guardrails: config.guardrails } : {}),
        ...(extra.stance ? { stance: extra.stance } : {}),
        resumeSessionId, outputSchema: extra.outputSchema, onEvent: event => { if (event.kind === 'tool-start') toolCalls++; onEvent(event) },
      })
      const sessionCost = cumulative && typeof result.usage.costUsd === 'number' ? result.usage.costUsd : undefined
      result.usage = ownUsage(result.usage)
      usage = result.usage
      step.reportUsage(result.usage)
      usageReported = true
      if (result.sessionId && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(result.sessionId)) saved.sessions[role] = { identity, sessionId: result.sessionId, context: snapshot, ...(sessionCost === undefined ? {} : { costUsd: sessionCost }) }
      else delete saved.sessions[role]
      persist()
      succeeded = true
      routed.set(result, selected)
      return result
    } catch (error) {
      if (!usageReported) {
        usage = error instanceof AgentExecutionError ? ownUsage(error.usage) : unknownUsage()
        // The session went on costing while it failed: the next resume starts from that total.
        if (cumulative && error instanceof AgentExecutionError && typeof error.usage.costUsd === 'number' && saved.sessions[role] && (resumeSessionId ? saved.sessions[role]!.sessionId === resumeSessionId : false)) { saved.sessions[role] = { ...saved.sessions[role]!, costUsd: error.usage.costUsd }; persist() }
        step.reportUsage(usage)
      }
      throw error
    } finally {
      await step.reportInvocation?.({ ...measurement, ...(effort ? { role, ...effortInvocationFacts(effort) } : {}), ...invocationIdentity, status: succeeded ? 'succeeded' : 'failed', durationMs: Math.max(0, performance.now() - started), toolCalls, usage })
    }
  }

  return async <T>(role: AgentRole, step: WorkflowStepContext, options: InvokeOptions, accept: Accept<T>): Promise<InvokeOutcome<T>> => {
    const timers = { timeoutMs: options.timeoutMs, idleTimeoutMs: options.idleTimeoutMs }
    const structured = options.structured === true
    const workflow = deps.openspec?.[role] ? new OpenSpecTools(deps.openspec[role], step.signal) : undefined
    const cursor = workflow?.participationCursor() ?? 0
    const evaluate = (result: AgentResult): InvokeOutcome<T> => {
      let output: Record<string, unknown> | undefined, parseError: unknown
      if (structured) {
        try { output = result.structured ?? parseAgentObject(result.text) } catch (error) { parseError = error }
        // Several different structured results in one turn: whichever the provider kept may be a stub
        // (a "placeholder" review with score 0 once failed a run). Ask the same session for exactly one.
        if (output && (result.structuredResults ?? 0) > 1) { parseError = new Error(`Duplicate structured results: the turn submitted ${result.structuredResults} different results; submit exactly one, the complete final result`); output = undefined }
      }
      // A genuine planner question (low confidence, or a high-impact
      // clarification without a safe default) can precede artifact creation,
      // whatever the planning role is called (a definition's `plan` role binds
      // the same fast-forward skill as the built-in architect).
      // Completed role results must prove this invocation used the workflow, not an old visit.
      const planner = role === 'architect' || (workflow !== undefined && openSpecSkill(workflow.context) === 'openspec-ff-change')
      // A planner that declines the ticket (the person said "not in this repository") plans nothing either.
      if (!(planner && (output?.confidence === 'low' || output?.confidence === 'declined' || asksBeforePlanning(output?.clarifications)))) workflow?.assertParticipation(cursor)
      if (structured && !output && !options.lenient) throw new Error('Invalid structured role response: ' + (parseError instanceof Error ? parseError.message : 'missing object'))
      return { ok: true, value: accept(output, result.text, result), text: result.text, result }
    }
    // Every provider request of this turn (first, session fallback, repair) carries the flag, so the
    // binding and the scoped tool agree with the section below that the skill is already loaded.
    let hostLoaded = false
    try {
      const skill = workflow ? openSpecSkill(workflow.context) : undefined
      if (workflow && (skill === 'openspec-apply-change' || skill === 'openspec-verify-change')) {
        // Apply/verify read-only prerequisites are host-owned, not a probabilistic
        // provider action. Deliver the actual pinned skill and CLI outputs; all
        // artifact, task, verification and review gates still run normally.
        const loaded = await workflow.execute({ action: 'load_skill' }, 'host') as Record<string, unknown>
        const procedure = skill === 'openspec-verify-change' ? 'verify' : 'apply'
        hostLoaded = true
        // The skill's next step reads every contextFile: hand over their current text, so the role does
        // not spend model round trips opening artifacts it must read anyway (code is still read normally).
        const planning = loaded.planning as { apply?: unknown } | undefined
        const artifacts = workflow.contextFileTexts(planning?.apply)
        const context = `\n## ${hostLoadedWorkflowHeading(skill)}\nCore executed load_skill, status and instructions apply for this turn: do not call load_skill again. Follow the exact skill and planning context below and carry out the remaining procedure. ${Object.keys(artifacts).length ? 'artifactTexts holds the current text of its contextFiles (change-relative path → text, read when this turn started): read them there instead of opening those files again; read code, tests and evidence as usual.' : 'Read its contextFiles.'} You may refresh status and instructions apply through the scoped tool after an artifact changed. A blocker listed under savedProgress as previouslyReportedBlockers is an earlier session's claim: reproduce it in this turn before you report it. A pre-existing unrelated test failure remains a verification failure; report its evidence instead of claiming success.\n` + JSON.stringify(Object.keys(artifacts).length ? { ...loaded, artifactTexts: artifacts } : loaded)
        options = { ...options, prompt: options.prompt + context, ...(options.fallbackPrompt ? { fallbackPrompt: options.fallbackPrompt + context } : {}) }
        note(role, `Core loaded the pinned OpenSpec ${procedure} skill and current planning context for this turn.`)
      }
      let result: AgentResult
      if (options.resumeSessionId && options.fallbackPrompt) {
        // A correction pass continues the role's own session: the work it did and
        // the reasons behind it are already in context.
        try { result = await execute(role, step, options.prompt, structured, { ...timers, kind: options.kind, resumeSessionId: options.resumeSessionId, outputSchema: options.outputSchema, fallbackPrompt: options.fallbackPrompt, agentOverride: options.agentOverride, stance: options.stance, artifacts: options.artifacts, hostLoaded }) }
        catch (error) {
          if (!(error instanceof AgentExecutionError) || !SESSION_FALLBACK_CODES.has(error.code)) throw error
          note(role, `Previous ${role} session is unavailable; starting a fresh ${role} turn with the same instructions.`)
          result = await execute(role, step, options.fallbackPrompt, structured, { ...timers, kind: 'session-fallback', outputSchema: options.outputSchema, agentOverride: options.agentOverride, stance: options.stance, artifacts: options.artifacts, hostLoaded })
        }
      } else {
        result = await execute(role, step, options.prompt, structured, { ...timers, kind: options.kind, resumeSessionId: options.resumeSessionId, outputSchema: options.outputSchema, fallbackPrompt: options.fallbackPrompt, agentOverride: options.agentOverride, stance: options.stance, artifacts: options.artifacts, hostLoaded })
      }
      // At most one corrective turn per problem class: a skipped workflow step and a
      // malformed reply each get one, so a format repair never spends the
      // workflow reminder (and the reverse). Two extra turns at most.
      // Use the same provider session when possible; sessionless APIs receive the
      // complete original role prompt and existing artifacts, never another role.
      // A reply that is still malformed after its repair turn gets one fresh read-only
      // re-emit turn (reemit.ts) before the turn is declared invalid: it only re-emits
      // that reply in the schema, and a verdict the reply does not state stays missing.
      const repaired = { workflow: false, format: false, reemit: false }
      let current = result, reemitted = false
      for (;;) {
        let problem: string, omitted: OpenSpecParticipationError | undefined
        try { const outcome = evaluate(current); return reemitted && outcome.ok ? { ...outcome, reemitted: true } : outcome }
        catch (error) {
          problem = error instanceof Error ? error.message : String(error)
          omitted = error instanceof OpenSpecParticipationError ? error : undefined
          if (!omitted && !REPAIRABLE.test(problem)) return { ok: false, error: problem }
        }
        if (omitted && repaired.workflow) return omittedWorkflowFailure(role, problem, routed.get(current))
        if (!omitted && repaired.format) {
          const selected = routed.get(current)
          // Several different results in one turn are ambiguous, not malformed: re-emitting the one
          // the provider kept could accept a stub. Without a schema there is nothing to re-emit into.
          if (config.resilience?.structuredReemit !== true || repaired.reemit || !structured || !options.outputSchema || !selected || /\bDuplicate structured results\b/.test(problem)) return { ok: false, error: problem }
          repaired.reemit = true
          note(role, `The ${role} reply was still not a valid result after its repair turn (${problem}); asking a fresh read-only session to re-emit that reply in the schema, with no new work.`)
          const emitted = await reemitStructuredReply({ registry, role, step, selected, schema: options.outputSchema, reply: current.text, problem,
            cwd: context.artifactRoot, allowedRoots: context.repositories.map(repo => repo.path), sessionId: current.sessionId,
            timeoutMs: options.timeoutMs ?? config.limits?.timeoutMs, idleTimeoutMs: options.idleTimeoutMs ?? config.limits?.idleTimeoutMs,
            onEvent: forward(options.stance === 'fixer' ? 'fixer' : role, true) })
          if (!emitted.ok) {
            note(role, `The re-emit turn could not produce a valid result (${emitted.reason}); the ${role} reply is invalid.`)
            return { ok: false, error: problem }
          }
          routed.set(emitted.result, selected)
          current = emitted.result; reemitted = true
          continue
        }
        repaired[omitted ? 'workflow' : 'format'] = true
        const repair = omitted
          ? openSpecRepairPrompt(workflow!.context, { missing: omitted.missing, steps: await workflow!.remainingSteps(omitted.missing) })
          : repairInstructions(role, problem)
        note(role, omitted
          ? `The ${role} ended its turn without required OpenSpec steps (missing ${omitted.missing.join(', ')}); giving it one corrective turn that names each missing step before accepting the result.`
          : `The ${role} reply was not a valid result (${problem}); asking the same session to resend it.`)
        reemitted = false
        current = await execute(role, step,
          current.sessionId ? repair : (options.fallbackPrompt ?? options.prompt) + '\n' + repair,
          structured, { ...timers, kind: 'repair', resumeSessionId: current.sessionId, outputSchema: options.outputSchema,
            fallbackPrompt: (options.fallbackPrompt ?? options.prompt) + '\nPrevious response (bounded):\n' + current.text.slice(-32_000) + '\n' + repair,
            // The repair turn keeps the turn's artifact access: it may need to finish the same writes.
            artifacts: options.artifacts, hostLoaded,
          })
      }

    } catch (error) {
      if (deps.propagateInterruptions && error instanceof AgentExecutionError && ['aborted', 'timeout', 'idle_timeout', 'lease_lost'].includes(error.code)) throw error
      // A usage-limit refusal stops an independent step without a completion, so the host can
      // wait for the reset (or move the role to another provider) and resume this same step.
      if (deps.propagateInterruptions && error instanceof AgentExecutionError && isProviderLimitError(error.code, error.message)) throw error
      const limit = limitStopOf(error)
      return { ok: false, error: error instanceof Error ? error.message : String(error), ...(error instanceof AgentExecutionError ? { code: error.code } : {}), ...(limit ? { limit } : {}) }
    }
  }
}

/**
 * The run error of a role that skipped its required OpenSpec steps twice. It keeps the
 * participation sentence and names the model that skipped them, so the failure
 * classification (`workflow_protocol`) can say which role to rerun and on what.
 */
function omittedWorkflowFailure(role: AgentRole, problem: string, selected: RuntimeAgentConfig | undefined): InvokeOutcome<never> {
  const model = selected ? `${selected.provider}${selected.model ? '/' + selected.model : ''}` : undefined
  return { ok: false, failure: OPENSPEC_WORKFLOW_OMITTED,
    error: `${problem}; the ${role} model${model ? ` (${model})` : ''} skipped the required OpenSpec steps again after one corrective reminder` }
}

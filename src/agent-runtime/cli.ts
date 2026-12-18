import { runVerifyCommand } from './verification/cli.js'
import { classifyFailure, stopField, type FailureClassification, type StopRecord } from './failure-classification.js'
import { isDefinitionCommand, NODE_KINDS_VERSION, runDefinitionCommand } from './engine/cli.js'
import { validationPieceRegistry } from './engine/pieces/index.js'
import type { FrozenWorkflowIdentity } from './engine/runs.js'
import { GUARDRAIL_CATALOG } from './guardrails.js'
import { runEvaluation } from './evaluation.js'
import { efficiencySummary } from './efficiency-summary.js'
import type { RuntimeConfig } from './executor-types.js'
import { rolePromptDefaults } from './prompts.js'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from '../shared/args.js'
import { readVerificationEvidence, type PipelineContext, type VerificationEvidenceQuery, inspectPipeline, pipelineStateDirectory, validatePipelineContext } from '../pipeline/pipeline-state.js'
import { normalizeRuntimeConfig, validateRuntimeConfig } from './config.js'
import { CORE_PACKAGE_VERSION, CORE_WORKFLOW_VERSION, RUNTIME_API_VERSION, coreRuntimeIdentity, preflightCoreWorkflow, runCoreWorkflow } from './core-host.js'
import { sameRuntimeIdentity, type RuntimeIdentity } from './runtime-identity.js'
import { readWorkflowState } from './workflow.js'
import type { WorkflowState } from './workflow-types.js'
import { runtimeEfficiency } from './efficiency.js'
import { readReviewBriefRecord } from './graph/review-brief-record.js'
import { readClarificationsRecord } from './graph/clarifications.js'
import { readSpecTraceReport } from './graph/spec-trace-record.js'
import { readBaselineRecord } from './graph/baseline.js'
import { configuredCapabilities } from './capabilities.js'
import { createExecutorRegistry } from './executors.js'
import { runRecovery } from './recovery.js'
import { EngineError } from './engine/contracts.js'

/**
 * Long-lived agent session host (docs/agent-sessions/protocol.md). Loaded lazily
 * so batch operations never initialize session drivers or the journal.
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
    { service: runtime.service, scope, identity: { ...coreRuntimeIdentity(), coreVersion: CORE_PACKAGE_VERSION }, close: () => runtime.close() },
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
  return { type: 'runtime-result', status: 'failed', error: error instanceof EngineError
    ? { code: error.code, message: error.message, ...(error.details === undefined ? {} : { details: error.details }) }
    // Session errors keep their code so hosts can react (e.g. `journal_locked` must not be retried).
    : error instanceof Error && error.name === 'SessionError' && typeof (error as unknown as { code?: unknown }).code === 'string'
      ? { code: (error as unknown as { code: string }).code, message: error.message }
      : error instanceof Error ? error.message : String(error) }
}

/** Machine operations are mirrored in integration-contract.json; help is presentation-only. */
export const RUNTIME_CLI_OPERATIONS = ['api', 'validate', 'run', 'status', 'resume', 'prompts', 'capabilities', 'evidence', 'recovery', 'evaluate', 'workflows', 'fork', 'signal', 'cancel', 'pause', 'host', 'verify', 'help'] as const

function read(file: string): unknown { return JSON.parse(readFileSync(file, 'utf8')) }
async function readStdin(): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of process.stdin) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
    size += bytes.length
    if (size > 2 * 1024 * 1024) throw new Error('Runtime configuration stdin exceeds 2 MiB')
    chunks.push(bytes)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}
/** `failure` (contract 5.8): the structured classification of a failed or blocked engine 1 run; absent otherwise. */
export function failureField(state: WorkflowState | null): { failure?: FailureClassification } {
  const failure = state ? classifyFailure({ status: state.status, error: state.error, steps: state.steps, nextStep: state.nextStep }) : undefined
  return failure ? { failure } : {}
}
/** `stop` (capability `stopRecord`): the typed record of why an engine 1 run that is not running stopped. */
export function stopRecordField(state: WorkflowState | null): { stop?: StopRecord } {
  return state ? stopField({ status: state.status, error: state.error, steps: state.steps, nextStep: state.nextStep, pendingQuestion: state.pendingQuestion, pendingApproval: state.pendingApproval }) : {}
}
/** The host-facing summary: phase status, pending interrupts and usage without accumulated outputs. */
export function compactState(state: WorkflowState | null) {
  if (!state) return null
  return {
    runId: state.runId, traceId: state.traceId, status: state.status, nextStep: state.nextStep, updatedAt: state.updatedAt,
    error: state.error, pendingApproval: state.pendingApproval, pendingQuestion: state.pendingQuestion, usage: state.usage,
    steps: Object.fromEntries(Object.entries(state.steps).map(([id, step]) => [id, { status: step.status, visits: step.visits }])),
    // Bounded failure history helps hosts distinguish repeated blockers from a
    // resumable checkpoint without shipping transcripts or invoking a provider.
    recentFailures: state.history.filter(attempt => attempt.status === 'failed' || attempt.status === 'interrupted').slice(-8).map(attempt => ({
      stepId: attempt.stepId, status: attempt.status, attempt: attempt.attempt, visit: attempt.visit,
      at: attempt.completedAt ?? attempt.startedAt, error: attempt.error?.slice(-6000),
    })),
    metrics: runtimeEfficiency(state),
  }
}
function compactPipeline(pipeline: ReturnType<typeof inspectPipeline> | null) {
  if (!pipeline) return null
  const receipt = pipeline.verification.receipt
  return {
    schemaVersion: pipeline.schemaVersion, runId: pipeline.runId, change: pipeline.change,
    stateDir: pipeline.stateDir, resumePhase: pipeline.resumePhase, phases: pipeline.phases,
    completion: pipeline.completion, acceptance: { valid: pipeline.acceptance.valid, status: pipeline.acceptance.status, reasons: pipeline.acceptance.reasons },
    verification: {
      ...pipeline.verification,
      receipt: receipt ? { ...receipt, commands: receipt.commands.map(command => ({ evidenceId: command.evidenceId, key: command.key, repositoryId: command.repositoryId, label: command.label, exitCode: command.exitCode, durationMs: command.durationMs, disposition: command.disposition, reuseReason: command.reuseReason })) } : undefined,
    },
  }
}
function stringFlag(flags: Record<string, string | boolean>, key: string): string {
  const value = flags[key]
  if (typeof value !== 'string' || !value) throw new Error('Missing --' + key)
  return value
}
function optionalString(flags: Record<string, string | boolean>, key: string): string | undefined {
  const value = flags[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !value.trim()) throw new Error('--' + key + ' needs a nonempty value')
  return value
}
function list(flags: Record<string, string | boolean>, key: string): string[] | undefined {
  const value = flags[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !value.trim()) throw new Error('--' + key + ' needs comma-separated step IDs')
  return value.split(',').map(item => item.trim())
}
function invocationUsage(state: WorkflowState, priorCount: number) {
  const attempts = state.history.slice(priorCount)
  const sum = (key: 'costUsd' | 'inputTokens' | 'outputTokens') => attempts.some(a => a.usage?.[key] == null)
    ? null : attempts.reduce((total, a) => total + (a.usage?.[key] ?? 0), 0)
  return { costUsd: sum('costUsd'), inputTokens: sum('inputTokens'), outputTokens: sum('outputTokens') }
}

/** Engines this package can launch: the legacy built-in pipeline (1) and workflow definitions (2).
 * Core 7 advertises [2] so hosts refuse unconverted legacy loops before admission. */
export const RUNTIME_ENGINES: readonly number[] = [1, 2]

export async function runRuntimeCommand(flags: Record<string, string | boolean>, positionals: string[], emit: (value: unknown) => void = value => process.stdout.write(JSON.stringify(value) + '\n')): Promise<number> {
  const command = flags.help === true ? 'help' : positionals[0] ?? 'help'
  if (isDefinitionCommand(flags, command)) return runDefinitionCommand(flags, positionals, emit)
  if (!RUNTIME_CLI_OPERATIONS.some(operation => operation === command)) throw new Error('Unknown runtime operation: ' + command)
  if (command === 'prompts') { emit({ type: 'runtime-role-prompts', defaults: rolePromptDefaults() }); return 0 }
  if (command === 'capabilities') {
    if (flags.stdin !== undefined && flags.stdin !== true) throw new Error('--stdin is a boolean flag')
    if (flags.stdin && flags.config !== undefined) throw new Error('Use --stdin or --config, not both')
    const config = validateRuntimeConfig(flags.stdin ? await readStdin() : read(stringFlag(flags, 'config')))
    emit({ type: 'runtime-capabilities', runtimeIdentity: coreRuntimeIdentity(), ...await configuredCapabilities(config, createExecutorRegistry(config)) })
    return 0
  }
  if (command === 'evaluate') {
    if (flags.real !== undefined && flags.real !== true) throw new Error('--real is a boolean flag')
    const report = await runEvaluation({ output: stringFlag(flags, 'output'), real: flags.real === true,
      ...(flags.definition === undefined ? {} : { definition: readFileSync(stringFlag(flags, 'definition')) }),
      ...(flags.config === undefined ? {} : { config: validateRuntimeConfig(read(stringFlag(flags, 'config'))) }), ...(flags['max-cost-usd'] === undefined ? {} : { maxCostUsd: Number(stringFlag(flags, 'max-cost-usd')) }), ...(flags.repetitions === undefined ? {} : { repetitions: Number(stringFlag(flags, 'repetitions')) }) })
    emit({ type: 'runtime-evaluation', mode: report.mode, observations: report.observations.length, output: stringFlag(flags, 'output'),
      isDefinitionEvaluation: report.isDefinitionEvaluation, allCasesAccepted: report.allCasesAccepted, acceptedCases: report.acceptedCases,
      monetaryConclusion: report.monetaryConclusion, correctionPromptTargetMet: report.correctionPromptTargetMet, noObservedQualityDrop: report.noObservedQualityDrop, noExtraInvocations: report.noExtraInvocations, stopReason: report.stopReason })
    return report.stopReason || !report.allCasesAccepted || (!flags.real && (!report.noObservedQualityDrop || !report.noExtraInvocations || !report.correctionPromptTargetMet)) ? 1 : 0
  }
  if (command === 'help') {
    emit({ usage: [
      'specrails-core runtime api',
      'specrails-core runtime evaluate --output <directory> [--definition <json>] [--repetitions <1..20>] [--real --config <json> --max-cost-usd <limit>]',
      'specrails-core runtime capabilities --config <json>',
      'specrails-core runtime evidence --context <json> [--id <opaqueId>] [--section summary|stdout|stderr|source] [--source-id <opaqueId>] [--cursor <cursor>] [--limit <1..100>]',
      'specrails-core runtime prompts',
      'specrails-core runtime validate --config <json>',
      'specrails-core runtime validate --stdin',
      'specrails-core runtime verify --stdin [--baseline | --identify]',
      'specrails-core runtime run --context <json> --config <json> --change <kebab-case>',
      'specrails-core runtime run --context <json> --config <json> --definition <json> [--change <kebab-case>]',
      'specrails-core runtime workflows list',
      'specrails-core runtime workflows validate --stdin [--config <json> | --structural]',
      'specrails-core runtime status --context <json> [--compact]',
      'specrails-core runtime resume --context <json> [--approve archive] [--answer <text>] [--recover developer] [--invalidate verify]',
      'specrails-core runtime resume --context <json> --interrupt-id <id> --host-result <json>',
      'specrails-core runtime resume --context <json> --route-overrides <json> [--recover <attemptId>]',
      'specrails-core runtime recovery --context <json> --stdin',
      'specrails-core runtime fork --context <json> --from <nodePath> --run-id <newRunId> [--scope-id <scope>] [--visit <number>] [--state <json>] [--route-overrides <json>]',
      'specrails-core runtime signal --context <json> --stdin [--request-id <id>]',
      'specrails-core runtime cancel --context <json> [--request-id <id>]',
      'specrails-core runtime pause --context <json> [--request-id <id>] [--reason requested|budget|<token>]',
      'specrails-core runtime host --stdio [--scope <projectKey|global>]',
    ] })
    return 0
  }
  if (command === 'api') {
    // Engine v2 fields come from the same validation registry that admits definitions; test-only pieces are never registered there.
    emit({ type: 'runtime-api', apiVersion: RUNTIME_API_VERSION, coreVersion: CORE_PACKAGE_VERSION, runtimeIdentity: coreRuntimeIdentity(), workflowVersions: [CORE_WORKFLOW_VERSION],
      engineVersion: 2, engines: RUNTIME_ENGINES, nodeKindsVersion: NODE_KINDS_VERSION, nodeKinds: validationPieceRegistry().kinds(),
      capabilities: { openRoles: 1, scopedRecovery: 1, efficientRoleExecution: 1, reproducibleVerification: 1, implementationEfficiencyMetrics: 1, compactAgentLoop: 1, configurableGuardrails: 1, compactOutputBudget: 1, roleThinkingControl: 1, repositoryScope: 1,
        engineV2: 1, workflowAgentSteps: 1, implementationSteps: 1, workflowDefinitions: 1, fanOut: 1, fork: 1, forkIdempotency: 1, steeringInbox: 1, hostBlockers: 1, setupCommands: 1, environmentFacts: 1, verificationSummary: 1, sessions: 1, flowSessions: 1, sessionBackgroundLimits: 1, reviewBrief: 1, deriveChange: 1, deriveAdopt: 1, architectClarifications: 1, specTrace: 1, baselineOnTouch: 1, rulesInventory: 1, pauseRuns: 1, failureClassification: 5, findingLocations: 1, hostTasks: 1, hostTaskInline: 1, unlimitedTurns: 1, humanTasks: 1, roleDecisions: 1, reviewTriage: 2, environmentRepairSignal: 1, machineInstalls: 1, questionOptions: 1, routeOverrides: 1, forkRouteOverrides: 1, effortPreference: 1,
        // Contract 5.21 (loops phase 1). Everything a definition or configuration must ask for is opt-in behind its flag.
        stopRecord: 1, endStopCode: 1, nodeRetryCodes: 1, launchRetry: 1, structuredReemit: 1, toolIdleWindow: 1, schemaOnResume: 1, awakeTimeLimits: 1, limitReasons: 1,
        verificationFlakyConfirm: 1, verificationBaseline: 1, verificationBaselineCached: 1, verificationFailureSet: 1, receiptCarry: 1, archiveBinding: 1, archiveAlreadyDoneFirst: 1, requirementTrace: 1,
        // Params added after their piece's flag: each has its own, so a host never sends one to a Core that only has the earlier flag.
        verificationReverify: 1, requirementTraceUntestable: 1, writeTurnRecovery: 1,
        // Contract 5.23: `specrails-core slot` and the execution-slot store (see agentRuntime.slots).
        slots: 1,
        // Contract 5.24: session.update `providerSession: 'fresh'` (see agentRuntime.sessions.freshProviderSession).
        sessionFreshProvider: 1 }, guardrails: GUARDRAIL_CATALOG })
    return 0
  }
  if (command === 'host') return runSessionHost(flags)
  if (command === 'verify') return runVerifyCommand(flags, readStdin, emit)
  if (command === 'validate') {
    if (flags.stdin !== undefined && flags.stdin !== true) throw new Error('--stdin is a boolean flag')
    if (flags.stdin && flags.config !== undefined) throw new Error('Use --stdin or --config, not both')
    validateRuntimeConfig(flags.stdin ? await readStdin() : read(stringFlag(flags, 'config')))
    emit({ type: 'runtime-config-valid', schemaVersion: 1 })
    return 0
  }
  if (command === 'evidence') {
    const context = read(stringFlag(flags, 'context')) as PipelineContext
    const query = { ...(flags.id === undefined ? {} : { id: stringFlag(flags, 'id') }), ...(flags.section === undefined ? {} : { section: stringFlag(flags, 'section') }), ...(flags['source-id'] === undefined ? {} : { sourceId: stringFlag(flags, 'source-id') }), ...(flags.cursor === undefined ? {} : { cursor: stringFlag(flags, 'cursor') }), ...(flags.limit === undefined ? {} : { limit: Number(stringFlag(flags, 'limit')) }) }
    emit(readVerificationEvidence(context, query as VerificationEvidenceQuery))
    return 0
  }
  if (command === 'recovery') {
    if (flags.stdin !== true || Object.keys(flags).some(key => !['context', 'stdin'].includes(key))) throw new Error('Recovery requires --context and --stdin only')
    const context = validatePipelineContext(read(stringFlag(flags, 'context')))
    const request = read(path.join(pipelineStateDirectory(context), 'agent-runtime-request.json')) as { runtimeIdentity?: RuntimeIdentity }
    if (!request.runtimeIdentity || !sameRuntimeIdentity(request.runtimeIdentity, coreRuntimeIdentity())) throw new Error('Recovery requires the retained original runtime identity; do not replace or migrate the saved run')
    const controller = new AbortController(), abort = () => controller.abort()
    process.on('SIGINT', abort); process.on('SIGTERM', abort)
    try {
      emit({ type: 'runtime-recovery', schemaVersion: 1, runId: context.runId, result: await runRecovery(context, await readStdin(), controller.signal) })
      return 0
    } finally { process.off('SIGINT', abort); process.off('SIGTERM', abort) }
  }
  const context = validatePipelineContext(read(stringFlag(flags, 'context')))
  const directory = path.join(pipelineStateDirectory(context), 'agent-workflow')
  const previous = await readWorkflowState(directory, context.runId)
  if (command === 'status') {
    const pipeline = previous ? inspectPipeline(context) : null
    const requestPath = path.join(pipelineStateDirectory(context), 'agent-runtime-request.json')
    const config = existsSync(requestPath) ? (read(requestPath) as { config?: RuntimeConfig }).config : undefined
    emit({ type: 'runtime-status', ...failureField(previous), ...stopRecordField(previous), state: flags.compact ? compactState(previous) : previous, pipeline: flags.compact ? compactPipeline(pipeline) : pipeline, ...(previous ? { metrics: runtimeEfficiency(previous), efficiencySummary: efficiencySummary(previous, context, config, pipeline?.completion, pipeline ?? undefined) } : {}) })
    return 0
  }
  const requestFile = path.join(pipelineStateDirectory(context), 'agent-runtime-request.json')
  let request: { change: string; config: unknown; runtimeIdentity?: RuntimeIdentity; workflow?: FrozenWorkflowIdentity }
  if (command === 'resume') {
    if (flags.definition !== undefined) throw new EngineError('invalid_arguments', 'Resume uses the frozen definition; start a new run to change it')
    if (!previous) throw new Error('No programmatic run exists for this context')
    request = read(requestFile) as typeof request
    if (request.runtimeIdentity && !sameRuntimeIdentity(request.runtimeIdentity, coreRuntimeIdentity())) throw new Error('The original runtime package identity differs. Restore the retained original runtime; the saved request has not been changed.')
    if (flags.config || flags.change) throw new Error('Resume uses the frozen configuration and change; start a new run to change them')
    if (flags['route-overrides'] !== undefined) throw new EngineError('engine_unsupported', 'Route overrides apply to workflow-definition (engine 2) runs only')
  } else {
    if (flags.answer !== undefined || flags.approve !== undefined) throw new Error('Answers and approvals apply to runtime resume')
    // The built-in workflow has no published definition hash; its resume identity is the checkpoint's workflowFingerprint.
    request = { change: stringFlag(flags, 'change'), config: normalizeRuntimeConfig(read(stringFlag(flags, 'config'))), runtimeIdentity: coreRuntimeIdentity(),
      workflow: { id: 'specrails-implementation', version: CORE_WORKFLOW_VERSION, source: 'builtin', definitionHash: null, engine: 1 } }
    await preflightCoreWorkflow({ context, change: request.change, config: request.config })
    const serialized = JSON.stringify(request, null, 2) + '\n'
    mkdirSync(path.dirname(requestFile), { recursive: true, mode: 0o700 })
    try { writeFileSync(requestFile, serialized, { flag: 'wx', mode: 0o600 }) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if (readFileSync(requestFile, 'utf8') !== serialized) throw new Error('Run configuration changed; use a new run ID')
      if (previous) throw new Error('Run already exists; use runtime resume explicitly')
    }
  }
  const controller = new AbortController()
  const abort = (): void => controller.abort()
  process.on('SIGINT', abort); process.on('SIGTERM', abort)
  try {
    const state = await runCoreWorkflow({
      context, change: request.change, config: request.config, resume: command === 'resume', signal: controller.signal,
      approve: list(flags, 'approve'), answer: optionalString(flags, 'answer'), recoverInterrupted: list(flags, 'recover'), invalidate: list(flags, 'invalidate'),
      onEvent: event => emit(event.type === 'efficiency_updated' ? { type: 'runtime-efficiency-event', schemaVersion: 1, eventId: event.id, runId: event.runId, attemptId: event.attemptId, kind: event.efficiencyActivity?.kind ?? 'role-context', payload: event.efficiencyActivity?.payload ?? event.efficiency } : { type: 'workflow-event', event }),
      onSpan: span => emit({ type: 'span', span }),
      onAgentEvent: (role, event) => emit({ type: 'agent-event', role, event }),
      onVerificationOutput: text => emit({ type: 'verification-output', text }),
    })
    let inspection: ReturnType<typeof inspectPipeline> | undefined
    try { inspection = inspectPipeline(context) } catch { /* A failed scope inspection must not erase recorded spend. */ }
    emit({ type: 'runtime-result', runId: state.runId, traceId: state.traceId, status: state.status, nextStep: state.nextStep, error: state.error, pendingApproval: state.pendingApproval, pendingQuestion: state.pendingQuestion, usage: state.usage, invocationUsage: invocationUsage(state, previous?.history.length ?? 0), metrics: runtimeEfficiency(state), efficiencySummary: efficiencySummary(state, context, request.config as RuntimeConfig, inspection?.completion, inspection), reviewBrief: readReviewBriefRecord(context), clarifications: readClarificationsRecord(context), specTrace: readSpecTraceReport(context), baseline: readBaselineRecord(context), ...failureField(state), ...stopRecordField(state) })
    return state.status === 'succeeded' ? 0 : state.status === 'paused' ? 2 : 1
  } finally { process.off('SIGINT', abort); process.off('SIGTERM', abort) }
}

if (process.argv[1] && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const { subcommand, flags, positionals } = parseArgs(process.argv.slice(2))
  try { process.exitCode = await runRuntimeCommand(flags, [subcommand ?? 'help', ...positionals]) }
  catch (error) {
    process.stdout.write(JSON.stringify(runtimeFailure(error)) + '\n')
    process.exitCode = 1
  }
}

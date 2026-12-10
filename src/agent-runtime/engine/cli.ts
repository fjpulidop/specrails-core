import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { validatePipelineContext } from '../../pipeline/pipeline-state.js'
import { validateRuntimeConfig } from '../config.js'
import { CORE_WORKFLOW_VERSION } from '../core-host.js'
import { EngineError, type JsonValue } from './contracts.js'
import { workflowDefinitionSchema } from './definition-schema.js'
import { MAX_STEERING_BYTES } from './steering/inbox.js'
import { MAX_DEFINITION_BYTES } from './canonical-json.js'
import { validateWorkflowDefinition } from './definition-validator.js'
import { configuredRoles } from './preflight.js'
import { validationPieceRegistry } from './pieces/index.js'
import { NODE_KINDS_VERSION } from './piece-registry.js'
import { cancelRun, createRun, stopOfRun, pauseRun, definitionRunDirectory, freezeRunRequest, frozenRequestEngine, frozenRequestFile, resumeRun, signalRun } from './runs.js'
import { statusRun } from './run-status.js'
import { classifyFailure } from '../failure-classification.js'
import { forkRun, type ForkRunOptions } from './fork.js'
import { HOST_TASK_OUTPUT_LIMIT_BYTES } from './pieces/host-task.js'
import { readRouteOverrideFile } from './route-overrides.js'

export { NODE_KINDS_VERSION }
type Flags = Record<string, string | boolean>
const required = (flags: Flags, key: string): string => {
  const value = flags[key]
  if (typeof value !== 'string' || !value.trim()) throw new EngineError('invalid_arguments', `--${key} requires a value`)
  return value
}
const optional = (flags: Flags, key: string) => flags[key] === undefined ? undefined : required(flags, key)
const read = (filename: string): unknown => JSON.parse(readFileSync(filename, 'utf8'))

/** Keep definition bytes intact so duplicate keys and malformed UTF-8 are rejected. */
async function stdinBytes(maximum = MAX_DEFINITION_BYTES): Promise<Buffer> {
  const chunks: Buffer[] = []; let size = 0
  for await (const value of process.stdin) {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(String(value))
    size += chunk.length
    if (size > maximum) throw new EngineError('invalid_arguments', `Standard input exceeds ${maximum} bytes`)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

function directory(flags: Flags): string {
  if (flags['run-dir'] !== undefined && flags.context !== undefined) throw new EngineError('invalid_arguments', 'Use --run-dir or --context, not both')
  return flags['run-dir'] !== undefined ? path.resolve(required(flags, 'run-dir')) : definitionRunDirectory(validatePipelineContext(read(required(flags, 'context'))))
}

/**
 * Resume and status select the engine from the frozen request (`workflow.engine`). A request
 * without the block is a legacy run. A definition database without a request (a fork destination
 * created before its request was materialized) still resolves to this engine.
 */
export function isDefinitionCommand(flags: Flags, command: string): boolean {
  if (['workflows', 'fork', 'signal', 'cancel', 'pause'].includes(command) || flags.definition !== undefined && command === 'run') return true
  if (!['resume', 'status'].includes(command)) return false
  if (flags['run-dir'] !== undefined) return true
  if (flags.context === undefined) return false
  const context = validatePipelineContext(read(required(flags, 'context'))), requestFile = frozenRequestFile(context)
  if (existsSync(requestFile)) return frozenRequestEngine(read(requestFile)) === 2
  return existsSync(path.join(definitionRunDirectory(context), 'run.sqlite'))
}

/** Public workflow identity carried by status and results, matching the frozen request block. */
const workflowIdentity = (workflow: { id: string; version: string; source: string }) => ({ ...workflow, definitionHash: workflow.version, engine: 2 as const })

/** `failure` (contract 5.8): the structured classification of a failed or blocked definition run; absent otherwise. */
export function definitionFailure(state: { status: string; steps?: unknown; recentFailures?: unknown; nextStep?: unknown; error?: unknown }, completion?: unknown) {
  const failure = classifyFailure({ status: state.status, error: state.error, steps: state.steps as never, recentFailures: state.recentFailures as never, nextStep: state.nextStep,
    ...(completion && typeof completion === 'object' ? { completion: completion as { reasons?: unknown; blocker?: unknown } } : {}) })
  return failure ? { failure } : {}
}

/** A host result's bytes (a `--host-result` file or an inline reply): bounded, then JSON; Core validates the shape on resume. */
function hostResultValue(bytes: Buffer | string): JsonValue {
  if (Buffer.byteLength(bytes) > HOST_TASK_OUTPUT_LIMIT_BYTES + 4096) throw new EngineError('invalid_resume', `Host result exceeds ${HOST_TASK_OUTPUT_LIMIT_BYTES} bytes`)
  try { return JSON.parse(String(bytes)) as JsonValue } catch { throw new EngineError('invalid_resume', 'Host result is not valid JSON') }
}

/** The host's inline replies (`--host-tasks inline`): one JSON line each on standard input; null once it closes or the run is stopped. */
function inlineReplies(signal: AbortSignal): () => Promise<string | null> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })[Symbol.asyncIterator]()
  return async () => {
    if (signal.aborted) return null
    let onAbort: (() => void) | undefined
    const aborted = new Promise<null>(resolve => { onAbort = () => resolve(null); signal.addEventListener('abort', onAbort, { once: true }) })
    try {
      const next = await Promise.race([lines.next(), aborted])
      return next && !next.done ? next.value : null
    } finally { signal.removeEventListener('abort', onAbort!) }
  }
}

export async function runDefinitionCommand(flags: Flags, positionals: string[], emit: (value: unknown) => void): Promise<number> {
  const command = positionals[0]
  if (command === 'workflows') {
    if (!positionals[1] || positionals[1] === 'list') {
      emit({ type: 'runtime-workflows', nodeKindsVersion: NODE_KINDS_VERSION, nodeKinds: validationPieceRegistry().catalog(), definitionSchema: workflowDefinitionSchema,
        builtins: [{ id: 'specrails-implementation', version: CORE_WORKFLOW_VERSION, deprecated: true }] })
      return 0
    }
    if (positionals[1] !== 'validate' || flags.stdin !== true) throw new EngineError('invalid_arguments', 'Use workflows validate --stdin [--config file | --structural]')
    if (flags.structural !== undefined && flags.structural !== true) throw new EngineError('invalid_arguments', '--structural is a boolean flag')
    const roles = flags.config === undefined ? {} : configuredRoles(validateRuntimeConfig(read(required(flags, 'config'))))
    const validation = validateWorkflowDefinition(await stdinBytes(), validationPieceRegistry(), roles, { structural: flags.structural === true })
    emit({ ...validation, ...(flags.structural ? { roleResolution: 'deferred' } : {}) })
    return validation.ok ? 0 : 1
  }
  if (command === 'status') {
    const status = await statusRun(directory(flags), flags.compact === true)
    // Capability `stopRecord`: why a run that is not running stopped, as the stopping process recorded it.
    const stop = await stopOfRun(directory(flags))
    emit({ ...status, ...definitionFailure(status.state, status.completion), ...(stop ? { stop } : {}), workflow: workflowIdentity(status.workflow) }); return 0
  }
  if (command === 'signal') {
    if (flags.stdin !== true) throw new EngineError('invalid_arguments', 'Signal requires --stdin')
    const text = new TextDecoder('utf-8', { fatal: true }).decode(await stdinBytes(MAX_STEERING_BYTES))
    const message = await signalRun(directory(flags), text, optional(flags, 'request-id'))
    emit({ type: 'runtime-signal-accepted', id: message.id, acceptedAt: message.createdAt }); return 0
  }
  if (command === 'pause') {
    // Exit 0 for every outcome: a terminal or already stopped run is a reported no-op.
    emit({ type: 'runtime-pause-result', ...await pauseRun(directory(flags), { requestId: optional(flags, 'request-id'), reason: optional(flags, 'reason') }) }); return 0
  }
  if (command === 'cancel') { emit({ type: 'runtime-cancellation-accepted', ...await cancelRun(directory(flags), optional(flags, 'request-id')) }); return 0 }
  const cutOptions = () => ({ ...(flags['scope-id'] === undefined ? {} : { scopeId: required(flags, 'scope-id') }),
    ...(flags.visit === undefined ? {} : { visit: Number(required(flags, 'visit')) }) })
  if (command === 'fork') {
    // forkRouteOverrides: the new run starts with roles moved to another provider (a continuation after a usage limit).
    const routeOverride = flags['route-overrides'] === undefined ? undefined : readRouteOverrideFile(required(flags, 'route-overrides'))
    if (routeOverride && ['answer', 'approve', 'reject', 'option', 'host-result', 'invalidate', 'interrupt-id', 'recover'].some(key => flags[key] !== undefined)) {
      throw new EngineError('invalid_arguments', '--route-overrides on a fork only moves roles; answers, approvals, host results, recovery and invalidation belong to runtime resume')
    }
    const fork = await forkRun(directory(flags), { fromNodePath: required(flags, 'from'), runId: required(flags, 'run-id'), ...cutOptions(),
      ...(flags['request-id'] === undefined ? {} : { requestId: required(flags, 'request-id') }), ...(routeOverride ? { routeOverride } : {}),
      ...(flags.state === undefined ? {} : { state: read(required(flags, 'state')) as ForkRunOptions['state'] }) })
    await freezeRunRequest(fork.directory)
    emit(fork)
    return 0
  }
  // The record names the signal: a host's own stop and a signal from elsewhere read differently.
  const controller = new AbortController(), abort = (signal: NodeJS.Signals) => controller.abort(new EngineError('aborted', `Process termination requested (${signal})`))
  // hostTaskInline: the host resolves host tasks without this process exiting (no respawn and reopen per task).
  const inline = flags['host-tasks'] === undefined ? false : required(flags, 'host-tasks') === 'inline'
  if (flags['host-tasks'] !== undefined && !inline) throw new EngineError('invalid_arguments', '--host-tasks accepts only inline')
  process.on('SIGINT', abort); process.on('SIGTERM', abort)
  let closeReplies: (() => void) | undefined
  try {
    let previous: Awaited<ReturnType<typeof statusRun>> | undefined
    let result: Awaited<ReturnType<typeof resumeRun>>
    let runDirectory: string
    if (command === 'run') {
      if (flags.workflow !== undefined) throw new EngineError('invalid_arguments', '--definition and --workflow are mutually exclusive')
      runDirectory = directory(flags)
      result = await createRun({ context: read(required(flags, 'context')), config: read(required(flags, 'config')),
        definition: readFileSync(required(flags, 'definition')), change: optional(flags, 'change'), signal: controller.signal, onEvent: emit })
    } else if (command === 'resume') {
      if (flags.definition !== undefined || flags.config !== undefined) throw new EngineError('invalid_arguments', 'Resume uses the frozen definition and config')
      if ((flags.answer !== undefined || flags.approve !== undefined) && (flags.recover !== undefined || flags.invalidate !== undefined)) throw new EngineError('invalid_arguments', 'Human answers and recovery cannot be combined')
      // routeOverrides: roles move to another provider for the rest of THIS run; a plain resume otherwise.
      const routeOverride = flags['route-overrides'] === undefined ? undefined : readRouteOverrideFile(required(flags, 'route-overrides'))
      if (routeOverride && ['answer', 'approve', 'reject', 'option', 'host-result', 'invalidate', 'interrupt-id'].some(key => flags[key] !== undefined)) {
        throw new EngineError('invalid_arguments', '--route-overrides resumes a stopped run as is; it cannot be combined with an answer, approval, host result or invalidation')
      }
      let target = directory(flags)
      previous = await statusRun(target)
      if (flags.invalidate !== undefined) {
        if (flags.recover !== undefined) throw new EngineError('invalid_arguments', 'Invalidate selects a new historical run; use recovery separately on that run')
        const fork = await forkRun(target, { fromNodePath: required(flags, 'invalidate'),
          runId: optional(flags, 'run-id') ?? previous.state.runId.slice(0, 96) + '-invalidate-' + randomUUID().slice(0, 8), ...cutOptions() })
        await freezeRunRequest(fork.directory)
        emit(fork); target = fork.directory
        previous = await statusRun(target)
      }
      const answers: Record<string, JsonValue> = {}, pending = previous.state.pendingInterrupts
      const selected = flags['interrupt-id'] === undefined ? undefined : pending.find(item => item.id === required(flags, 'interrupt-id'))
      // A host-task interrupt is a machine interrupt: only --host-result answers it, and --host-result answers nothing else.
      if ((flags.answer !== undefined || flags.approve !== undefined) && (selected?.kind === 'host-task' || (flags['interrupt-id'] === undefined && pending.length > 0 && pending.every(item => item.kind === 'host-task')))) {
        throw new EngineError('invalid_resume', 'A host-task interrupt is resumed with --host-result, not --answer or --approve')
      }
      if (flags['host-result'] !== undefined) {
        if (flags.answer !== undefined || flags.approve !== undefined || flags.recover !== undefined || flags.invalidate !== undefined) throw new EngineError('invalid_arguments', '--host-result cannot be combined with --answer, --approve, --recover or --invalidate')
        if (flags['interrupt-id'] === undefined) throw new EngineError('invalid_arguments', '--host-result requires --interrupt-id')
        if (!selected) throw new EngineError('interrupt_not_found', 'The selected interrupt is not pending')
        if (selected.kind !== 'host-task') throw new EngineError('invalid_resume', 'Only a host-task interrupt accepts --host-result')
        answers[selected.id] = hostResultValue(readFileSync(required(flags, 'host-result')))
      }
      if (flags.answer !== undefined) {
        const matches = pending.filter(item => item.kind === 'question' && (flags['interrupt-id'] === undefined || item.id === required(flags, 'interrupt-id')))
        if (matches.length !== 1) throw new EngineError('interrupt_ambiguous', 'Select one pending question with --interrupt-id')
        answers[matches[0].id] = { answer: required(flags, 'answer'), ...(flags.option !== undefined ? { optionId: required(flags, 'option') } : {}) }
      } else if (flags.option !== undefined) throw new EngineError('invalid_arguments', '--option requires --answer (the choice label or the person\'s words)')
      if (flags.reject !== undefined) {
        const node = required(flags, 'reject'), reason = flags.reason === undefined ? '' : required(flags, 'reason').trim()
        if (!reason) throw new EngineError('invalid_arguments', '--reject requires a nonempty --reason')
        const matches = pending.filter(item => item.kind === 'approval' && (item.nodePath === node || item.id === node))
        if (matches.length !== 1) throw new EngineError('interrupt_ambiguous', 'Rejection must identify exactly one pending approval')
        answers[matches[0].id] = { approved: false, reason }
      }
      if (flags.approve !== undefined) for (const node of required(flags, 'approve').split(',')) {
        const matches = pending.filter(item => ['approval', 'gate'].includes(item.kind) && (item.nodePath === node || item.id === node))
        if (matches.length !== 1) throw new EngineError('interrupt_ambiguous', 'Approval must identify exactly one pending node or interrupt')
        answers[matches[0].id] = { approved: true }
      }
      runDirectory = target
      result = await resumeRun(target, { signal: controller.signal, onEvent: emit, answers, ...(routeOverride ? { routeOverride } : {}),
        recover: optional(flags, 'recover')?.split(','),
        ...(flags.context && flags.invalidate === undefined ? { context: validatePipelineContext(read(required(flags, 'context'))) } : {}) })
    } else throw new EngineError('invalid_arguments', `Unsupported definition command ${command}`)
    // Inline host tasks: announce each pause on a host task, wait for its result on stdin and resume here. A host
    // that closes stdin, replies {"release":true} or stops the process leaves the run paused exactly as without
    // the flag (exit 2), and resumes it later with --host-result.
    if (inline) {
      const reply = inlineReplies(controller.signal)
      closeReplies = () => { process.stdin.destroy() }
      for (;;) {
        const hostTasks = result.state.status === 'paused' ? result.state.pendingInterrupts.filter(item => item.kind === 'host-task') : []
        if (!hostTasks.length) break
        emit({ type: 'runtime-host-task', engineVersion: 2, runId: result.state.runId, interrupts: hostTasks, revision: result.revision, eventCursor: result.eventCursor })
        const line = await reply()
        if (line === null) break
        let message: { interruptId?: unknown; result?: unknown; release?: unknown }
        try { message = JSON.parse(line) as typeof message } catch { throw new EngineError('invalid_resume', 'An inline host reply is one JSON line') }
        if (message.release === true) break
        const selected = hostTasks.find(item => item.id === message.interruptId)
        if (!selected) throw new EngineError('interrupt_not_found', 'The inline host reply names no pending host-task interrupt')
        result = await resumeRun(runDirectory, { signal: controller.signal, onEvent: emit, answers: { [selected.id]: hostResultValue(JSON.stringify(message.result ?? null)) } })
      }
    }
    const delta = (key: 'costUsd' | 'inputTokens' | 'outputTokens') => {
      const current = result.state.usage[key], prior = previous ? previous.state.usage[key] : 0
      return current === null || prior === null ? null : Math.max(0, current - prior)
    }
    emit({ type: 'runtime-result', engineVersion: 2, ...result.state, ...definitionFailure({ ...result.state, ...('error' in result ? { error: result.error } : {}) }, result.completion), revision: result.revision, eventCursor: result.eventCursor, workflow: workflowIdentity(result.workflow), completion: result.completion,
      ...('forkOf' in result ? { forkOf: result.forkOf } : {}), ...('error' in result ? { error: result.error } : {}),
      usage: result.state.usage, invocationUsage: { costUsd: delta('costUsd'), inputTokens: delta('inputTokens'), outputTokens: delta('outputTokens') }, metrics: result.metrics, efficiencySummary: result.efficiencySummary })
    return result.state.status === 'succeeded' ? 0 : result.state.status === 'paused' ? 2 : 1
  } finally { closeReplies?.(); process.off('SIGINT', abort); process.off('SIGTERM', abort) }
}

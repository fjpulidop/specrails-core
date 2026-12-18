import { resolveRoleDescriptor, roleIds } from './config.js'
import { readFileSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { runCliProcess, type CliProcessRunner } from './cli-process.js'
import { AgentExecutionError, type AgentRequest, type CliProvider, type EffortMode, type ExecutorCapabilities, type RuntimeAgentConfig, type RuntimeConfig } from './executor-types.js'
import type { ExecutorRegistry } from './executors.js'

/** @deprecated `schemaOnResume` is part of `ExecutorCapabilities`. */
export type StructuredResumeEvidence = ExecutorCapabilities

export function unknownCapabilities(transport: string): ExecutorCapabilities {
  return { transport, continuation: 'unknown', effortSupport: 'unknown', supportedEfforts: null, observedModel: false, observedEffort: false }
}

/** Introspection never calls an inference endpoint. Two resume contracts are
 * recognized: Codex `exec resume`, whose possible cold fallback needs full
 * context, and Claude `-p --resume <id>`, which either continues the stored
 * conversation of that ID or fails with "No conversation found" (mapped to
 * `session_not_found`, so the role falls back to a fresh full turn). */
export async function cliCapabilities(provider: CliProvider, model: string | undefined, options: { runProcess?: CliProcessRunner; env?: NodeJS.ProcessEnv } = {}): Promise<ExecutorCapabilities> {
  const result = unknownCapabilities(provider === 'kimi' ? 'kimi-acp' : `${provider}-cli`)
  if (provider === 'kimi') return { ...result, continuation: 'unsupported', effortSupport: 'unsupported', supportedEfforts: [] }
  if (provider === 'gemini') return result
  const env = options.env ?? process.env
  try {
    const runner = options.runProcess ?? runCliProcess
    const help = await runner({ command: provider, args: ['--help'] }, { cwd: tmpdir(), env, timeoutMs: 10_000 })
    if (help.exitCode !== 0) return result
    if (provider === 'codex' && help.stdout.includes('--config')) {
      const resume = await runner({ command: provider, args: ['exec', 'resume', '--help'] }, { cwd: tmpdir(), env, timeoutMs: 10_000 })
      if (resume.exitCode === 0 && /Usage:\s+codex exec resume\b/.test(resume.stdout)
        && ['[SESSION_ID]', '[PROMPT]', '--json', '--config', '--model', '--skip-git-repo-check'].every(flag => resume.stdout.includes(flag))) {
        result.continuation = 'supported'
        result.resumeRequiresFullContext = true
        // Capability `schemaOnResume`: this CLI constrains a resumed turn's final reply with the role's schema.
        if (resume.stdout.includes('--output-schema')) result.schemaOnResume = true
      }
    }
    if (provider === 'claude') {
      // Claude Code 2.1.309 (recorded): an unknown ID fails before inference with "No conversation found"; it never starts cold.
      // `total_cost_usd` of a resumed print-mode run is the session's total, not the turn's (verified against the real CLI).
      if (/^\s*(?:-r, )?--resume\b/m.test(help.stdout)) { result.continuation = 'supported'; result.costOnResume = 'session-cumulative' }
      const section = /--effort\s+<[^>]+>([\s\S]*?)(?=\n\s+--|$)/.exec(help.stdout)?.[1]
      const levels = section?.match(/\(([^)]+)\)/)?.[1].split(',').map(value => value.trim())
      if (levels?.length && levels.every(value => /^[a-z][a-z0-9_-]{0,31}$/.test(value))) return { ...result, effortSupport: 'supported', supportedEfforts: levels }
    } else if (model && help.stdout.includes('--config')) {
      // Ask the installed client for its own model catalog. Other Codex clients
      // (the desktop app's app-server daemon, IDE extensions) share
      // models_cache.json and rewrite it with their own version, so the cache
      // is only a fallback for clients without `codex debug models`.
      const catalog = await runner({ command: provider, args: ['debug', 'models'] }, { cwd: tmpdir(), env, timeoutMs: 10_000 }).catch(() => null)
      if (catalog?.exitCode === 0 && catalog.stdout.length <= 2 * 1024 * 1024) {
        const levels = codexModelEfforts(JSON.parse(catalog.stdout), model)
        if (levels) return { ...result, effortSupport: 'supported', supportedEfforts: levels }
      }
      // Use the installed client's own bounded, fresh model catalog. Do not
      // infer reasoning support from a model prefix or another provider.
      const file = path.join(env.CODEX_HOME ?? path.join(env.HOME ?? homedir(), '.codex'), 'models_cache.json')
      if (statSync(file).size > 2 * 1024 * 1024) return result
      const cache = JSON.parse(readFileSync(file, 'utf8'))
      const age = Date.now() - Date.parse(cache.fetched_at)
      if (!Number.isFinite(age) || age < -60_000 || age > 24 * 60 * 60_000) return result
      const version = await runner({ command: provider, args: ['--version'] }, { cwd: tmpdir(), env, timeoutMs: 10_000 })
      if (version.exitCode !== 0 || version.stdout.trim() !== `codex-cli ${cache.client_version}`) return result
      const levels = codexModelEfforts(cache, model)
      if (levels) return { ...result, effortSupport: 'supported', supportedEfforts: levels }
    }
  } catch { /* Missing/stale metadata is unknown, never optimistic support. */ }
  return result
}

/** How long one process trusts a probe. Confirmed effort evidence is stable for an
 * installed CLI version; an unconfirmed result is retried soon, because it is also
 * what a busy machine or a slow model catalog looks like. */
const CONFIRMED_PROBE_TTL_MS = 10 * 60_000
const UNCONFIRMED_PROBE_TTL_MS = 30_000
/** Consecutive probes that may fail to confirm before confirmed effort evidence is
 * given up. One or two are a busy machine; a third, each a short interval apart,
 * is a CLI that changed (uninstalled, downgraded, a level withdrawn from the catalog). */
const KEPT_EVIDENCE_PROBES = 2
interface ProbeEntry { value?: ExecutorCapabilities; at: number; pending?: Promise<ExecutorCapabilities>; /** Consecutive probes since the last one that confirmed effort. */ unconfirmed?: number }
const processProbes = new Map<string, ProbeEntry>()
const injectedRunnerProbes = new WeakMap<CliProcessRunner, Map<string, ProbeEntry>>()

/** Process-wide memo of `cliCapabilities`. Every role turn asks for its transport's
 * capabilities (continuation, effort), and each uncached answer spawns the CLI
 * (`--help`, and for Codex its resume help and model catalog). Entries are keyed by
 * provider, model (Codex only: its effort levels are per model) and the environment
 * that selects the binary and its catalog; concurrent callers share one probe.
 * A probe that cannot confirm does not at once replace effort evidence this process
 * already confirmed: a transient probe failure must not fail a run mid-way. Only the
 * effort answer is carried over (everything else is the new probe's), it is probed
 * again on the short interval, and after `KEPT_EVIDENCE_PROBES` consecutive
 * unconfirmed probes the new answer stands, so a lasting loss of support is reported. */
export async function memoizedCliCapabilities(provider: CliProvider, model: string | undefined, options: { runProcess?: CliProcessRunner; env?: NodeJS.ProcessEnv } = {}, now: () => number = Date.now): Promise<ExecutorCapabilities> {
  const env = options.env ?? process.env
  let store = processProbes
  if (options.runProcess) {
    store = injectedRunnerProbes.get(options.runProcess) ?? new Map()
    injectedRunnerProbes.set(options.runProcess, store)
  }
  const key = JSON.stringify([provider, provider === 'codex' ? model ?? null : null, env.PATH ?? null, env.HOME ?? null, env.CODEX_HOME ?? null])
  const entry = store.get(key)
  // An entry living on kept evidence is due again after the short interval.
  if (entry?.value && now() - entry.at < (entry.value.effortSupport === 'supported' && !entry.unconfirmed ? CONFIRMED_PROBE_TTL_MS : UNCONFIRMED_PROBE_TTL_MS)) return structuredClone(entry.value)
  if (entry?.pending) return structuredClone(await entry.pending)
  const previous = entry?.value
  const pending = cliCapabilities(provider, model, options).then(fresh => {
    const unconfirmed = fresh.effortSupport === 'supported' ? 0 : (entry?.unconfirmed ?? 0) + 1
    const keep = unconfirmed > 0 && unconfirmed <= KEPT_EVIDENCE_PROBES && previous?.effortSupport === 'supported'
    const value = keep ? { ...fresh, effortSupport: previous.effortSupport, supportedEfforts: previous.supportedEfforts } : fresh
    store.set(key, { value, at: now(), ...(keep ? { unconfirmed } : {}) })
    return value
  }, error => {
    if (previous) store.set(key, { ...entry, value: previous, at: entry!.at, pending: undefined }); else store.delete(key)
    throw error
  })
  store.set(key, { ...entry, at: entry?.at ?? 0, pending })
  return structuredClone(await pending)
}

/** Drops this process's memoised probes (tests; a host that just installed or upgraded a CLI). */
export function resetCliCapabilityMemo(options: { runProcess?: CliProcessRunner } = {}): void {
  if (options.runProcess) injectedRunnerProbes.delete(options.runProcess); else processProbes.clear()
}

/** Reasoning levels a Codex catalog (`{ models: [...] }`) declares for one model; null when unknown or malformed. */
function codexModelEfforts(catalog: unknown, model: string): string[] | null {
  const models = (catalog as { models?: unknown } | null)?.models
  const entry = Array.isArray(models) ? models.find((item: { slug?: unknown }) => item?.slug === model) : undefined
  const levels: unknown = entry?.supported_reasoning_levels?.map?.((item: { effort?: unknown }) => item?.effort)
  if (!Array.isArray(levels) || !levels.length || !levels.every(value => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(value))) return null
  return [...new Set(levels as string[])]
}

/** How a requested effort matched the transport's evidence. `applied` is what the
 * provider is asked for: the requested level when confirmed, otherwise nothing
 * (the provider's own default). */
export type EffortResolution =
  | { outcome: 'not-requested'; requested: null; applied: null }
  | { outcome: 'confirmed'; requested: string; applied: string }
  | { outcome: 'unconfirmed'; requested: string; applied: null; reason: 'unsupported' | 'unknown' | 'not-listed'; transport: string; supportedEfforts: string[] | null }

/** Typed, non-throwing form of the effort check: a host that treats the effort as
 * a preference (a settings default rather than a launch choice) reads the outcome
 * and runs at the provider default; `assertEffortSupported` keeps the strict contract. */
export function resolveEffortSupport(selection: Pick<RuntimeAgentConfig, 'effort'>, capability: ExecutorCapabilities): EffortResolution {
  const requested = selection.effort
  if (requested === undefined) return { outcome: 'not-requested', requested: null, applied: null }
  if (capability.effortSupport === 'supported' && capability.supportedEfforts?.includes(requested)) return { outcome: 'confirmed', requested, applied: requested }
  const reason = capability.effortSupport === 'supported' ? 'not-listed' : capability.effortSupport
  return { outcome: 'unconfirmed', requested, applied: null, reason, transport: capability.transport, supportedEfforts: capability.supportedEfforts }
}

export function assertEffortSupported(selection: Pick<RuntimeAgentConfig, 'effort'>, capability: ExecutorCapabilities): void {
  const resolution = resolveEffortSupport(selection, capability)
  if (resolution.outcome === 'unconfirmed') {
    throw new AgentExecutionError(`Requested effort '${resolution.requested}' is not confirmed for ${capability.transport}. Select a supported effort or provider default.`, 'provider_capability_unsupported')
  }
}

/**
 * What one invocation really asks its provider for (capability `effortPreference`).
 * - `confirmed`: the transport lists the level; it is sent.
 * - `unverified`: a `required` level the run's admission confirmed, and this probe could not
 *   answer either way (a busy machine, an unreadable model catalog). The admission's evidence
 *   stands and the level is still sent: nothing says the provider stopped accepting it.
 * - `provider-default`: the level is not sent. Either it was only a `preference` and is not
 *   confirmed, or it was `required`, admitted, and the transport now positively lacks it.
 */
export type EffortSettlement =
  | { outcome: 'not-requested'; requested: null; applied: null; mode: null }
  | { outcome: 'confirmed'; requested: string; applied: string; mode: EffortMode }
  | { outcome: 'unverified'; requested: string; applied: string; mode: 'required'; reason: 'unknown'; transport: string }
  | { outcome: 'provider-default'; requested: string; applied: null; mode: EffortMode; reason: 'unsupported' | 'unknown' | 'not-listed'; transport: string; supportedEfforts: string[] | null }

/**
 * The one decision about a requested effort. It refuses only where refusing costs nothing:
 * a `required` effort that no admission has confirmed yet (launch validation, a new route
 * override, a direct executor call). A `preference` never refuses, and neither does a
 * `required` effort after its run was admitted: from then on a failed probe would fail a
 * run that already spent, so the invocation continues and records what it applied.
 */
export function settleEffort(selection: { effort?: string; effortMode?: EffortMode; effortAdmitted?: boolean }, capability: ExecutorCapabilities): EffortSettlement {
  const resolution = resolveEffortSupport(selection, capability)
  if (resolution.outcome === 'not-requested') return { ...resolution, mode: null }
  const mode: EffortMode = selection.effortMode ?? 'required'
  if (resolution.outcome === 'confirmed') return { ...resolution, mode }
  if (mode === 'required') {
    if (!selection.effortAdmitted) assertEffortSupported(selection, capability)
    if (resolution.reason === 'unknown') return { outcome: 'unverified', requested: resolution.requested, applied: resolution.requested, mode, reason: 'unknown', transport: resolution.transport }
  }
  return { outcome: 'provider-default', requested: resolution.requested, applied: null, mode, reason: resolution.reason, transport: resolution.transport, supportedEfforts: resolution.supportedEfforts }
}

/**
 * Settles a request's effort against its transport and returns the request the executor
 * really runs: without the level when the provider default applies, and without the effort
 * controls (they are consumed here, so a wrapped executor does not settle a second time).
 */
export function settleRequestEffort<T extends Pick<AgentRequest, 'effort' | 'effortMode' | 'effortAdmitted' | 'onEffortSettled' | 'effortSettled'>>(request: T, capability: ExecutorCapabilities | (() => ExecutorCapabilities | Promise<ExecutorCapabilities>)): Promise<{ request: T; settlement?: EffortSettlement }> | { request: T; settlement?: EffortSettlement } {
  // One decision per invocation: a request the registry settled is not probed or judged again.
  if (request.effort === undefined || request.effortSettled) return { request }
  const settle = (evidence: ExecutorCapabilities): { request: T; settlement: EffortSettlement } => {
    const settlement = settleEffort(request, evidence)
    try { request.onEffortSettled?.(settlement) } catch { /* An observer cannot change what the provider is asked for. */ }
    const { effort: _effort, effortMode: _mode, effortAdmitted: _admitted, onEffortSettled: _observer, ...rest } = request
    return { request: { ...rest, ...(settlement.applied === null ? {} : { effort: settlement.applied }), effortSettled: true } as unknown as T, settlement }
  }
  const evidence = typeof capability === 'function' ? capability() : capability
  return evidence instanceof Promise ? evidence.then(settle) : settle(evidence)
}

/** One run-log sentence for a settlement that did not simply apply the requested level; null otherwise. */
export function effortSettlementNote(settlement: EffortSettlement): string | null {
  if (settlement.outcome === 'provider-default') {
    const why = settlement.reason === 'not-listed' ? `${settlement.transport} lists ${settlement.supportedEfforts?.join(', ') || 'no levels'}`
      : settlement.reason === 'unsupported' ? `${settlement.transport} has no effort setting` : `${settlement.transport} did not report its effort levels`
    return `Reasoning effort: requested '${settlement.requested}'${settlement.mode === 'preference' ? ' (preference)' : ''}, applied provider default (support not confirmed: ${why}).`
  }
  if (settlement.outcome === 'unverified') return `Reasoning effort: '${settlement.requested}' applied as confirmed when the run was admitted (${settlement.transport} did not report its effort levels now).`
  return null
}

/** The flat fields an invocation measurement records about its effort (see `ProviderInvocation`). */
export function effortInvocationFacts(settlement: EffortSettlement | undefined): { appliedEffort?: string | null; effortMode?: EffortMode; effortOutcome?: EffortSettlement['outcome']; effortReason?: 'unsupported' | 'unknown' | 'not-listed' } {
  if (!settlement || settlement.outcome === 'not-requested') return {}
  return { appliedEffort: settlement.applied, effortMode: settlement.mode, effortOutcome: settlement.outcome, ...('reason' in settlement ? { effortReason: settlement.reason } : {}) }
}

export async function configuredCapabilities(config: RuntimeConfig, registry: ExecutorRegistry) {
  const probes = new Map<string, ReturnType<ExecutorRegistry['capabilities']>>()
  const probe = (provider: string, model?: string) => {
    const key = JSON.stringify([provider, model ?? null])
    if (!probes.has(key)) probes.set(key, registry.capabilities(provider, model))
    return probes.get(key)!
  }
  const roles = []
  for (const role of roleIds(config)) {
    const selected = resolveRoleDescriptor(config, role)
    for (const [tier, choice] of [['base', selected], ...(selected.escalation ? [['escalation', selected.escalation]] : [])] as Array<[string, { model?: string; effort?: string }]>) {
      roles.push({ role, tier, provider: selected.provider, model: choice.model ?? null, requestedEffort: choice.effort ?? null, ...await probe(selected.provider, choice.model) })
    }
  }
  return { schemaVersion: 1 as const, roles }
}

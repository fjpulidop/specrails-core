import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { assertEffortSupported, cliCapabilities, configuredCapabilities, effortInvocationFacts, effortSettlementNote, memoizedCliCapabilities, resetCliCapabilityMemo, resolveEffortSupport, settleEffort, settleRequestEffort, unknownCapabilities, type EffortSettlement } from './capabilities.js'
import { ExecutorRegistry } from './executors.js'
import { unknownUsage, type AgentRequest, type ExecutorCapabilities, type RuntimeConfig } from './executor-types.js'
import { buildCliInvocation, CliExecutor } from './cli-executor.js'
import { OpenAICompatibleExecutor } from './openai-executor.js'

const scratch: string[] = []
afterEach(() => { for (const file of scratch.splice(0)) rmSync(file, { recursive: true, force: true }) })
describe('installed transport capability introspection', () => {
  it('reads Claude effort values and its explicit resume contract', async () => {
    const runProcess = vi.fn(async () => ({ stdout: '  --effort <level> Effort for this session (low, medium, high)\n  -r, --resume [value] Resume a conversation by session ID', stderr: '', exitCode: 0 }))
    const result = await cliCapabilities('claude', 'sonnet', { runProcess })
    // A missing transcript fails explicitly (session_not_found), so no full-context resend is needed.
    expect(result).toMatchObject({ continuation: 'supported', effortSupport: 'supported', supportedEfforts: ['low', 'medium', 'high'] })
    expect(result.resumeRequiresFullContext).toBeUndefined()
    // A client without the flag, or one that only mentions it in prose, is not assumed to resume.
    expect(await cliCapabilities('claude', 'sonnet', { runProcess: async () => ({ stdout: '  --effort <level> Effort (low, high)\n  --bg   With --resume <session-id>, continues', stderr: '', exitCode: 0 }) })).toMatchObject({ continuation: 'unknown' })
    expect(runProcess.mock.calls).toHaveLength(1)
    expect(() => assertEffortSupported({ effort: 'max' }, result)).toThrow('not confirmed')
  })
  it('requires the exact fresh Codex client/model catalog and maps explicit effort into argv', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'effort-')); scratch.push(root)
    const cache = { fetched_at: new Date().toISOString(), client_version: '0.153.4', models: [{ slug: 'test-model', supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'high' }] }] }
    const save = () => writeFileSync(path.join(root, 'models_cache.json'), JSON.stringify(cache))
    save()
    // A client without `codex debug models` falls back to the shared cache.
    const runProcess = vi.fn(async (invocation: { args: string[] }) => invocation.args[0] === 'debug'
      ? { stdout: '', stderr: "error: unrecognized subcommand 'debug'", exitCode: 2 }
      : { stdout: invocation.args[0] === '--version' ? 'codex-cli 0.153.4\n' : '--config <key=value>', stderr: '', exitCode: 0 })
    const options = { runProcess, env: { CODEX_HOME: root } }
    expect(await cliCapabilities('codex', 'test-model', options)).toMatchObject({ supportedEfforts: ['medium', 'high'] })
    expect(await cliCapabilities('codex', 'other-model', options)).toMatchObject({ effortSupport: 'unknown' })
    cache.client_version = '0.1'; save()
    expect(await cliCapabilities('codex', 'test-model', options)).toMatchObject({ effortSupport: 'unknown' })
    cache.client_version = '0.153.4'; cache.fetched_at = '2020-01-01'; save()
    expect(await cliCapabilities('codex', 'test-model', options)).toMatchObject({ effortSupport: 'unknown' })
    const invocation = buildCliInvocation('codex', { role: 'developer', prompt: 'task', model: 'test-model', effort: 'medium', cwd: root, allowedRoots: [root] })
    expect(invocation.args).toContain('model_reasoning_effort="medium"')
  })
  it("prefers the installed Codex client's own catalog over a cache another client rewrote", async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'effort-')); scratch.push(root)
    // The desktop app's newer app-server daemon wrote the shared cache.
    writeFileSync(path.join(root, 'models_cache.json'), JSON.stringify({ fetched_at: new Date().toISOString(), client_version: '0.161.0', models: [] }))
    const catalog = { models: [{ slug: 'gpt-6.1-sol', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'low' }] }] }
    const runProcess = vi.fn(async (invocation: { args: string[] }) => {
      if (invocation.args[0] === 'debug') return { stdout: JSON.stringify(catalog), stderr: '', exitCode: 0 }
      if (invocation.args[0] === '--version') return { stdout: 'codex-cli 0.160.1\n', stderr: '', exitCode: 0 }
      return { stdout: '--config <key=value>', stderr: '', exitCode: 0 }
    })
    const options = { runProcess, env: { CODEX_HOME: root } }
    const result = await cliCapabilities('codex', 'gpt-6.1-sol', options)
    expect(result).toMatchObject({ effortSupport: 'supported', supportedEfforts: ['low', 'medium'] })
    expect(() => assertEffortSupported({ effort: 'low' }, result)).not.toThrow()
    // A model the client does not list stays unknown (the stale cache is not trusted either).
    expect(await cliCapabilities('codex', 'gpt-unknown', options)).toMatchObject({ effortSupport: 'unknown' })
  })
  it('does not infer Kimi ACP support from legacy print mode', async () => {
    const runProcess = vi.fn()
    expect(await cliCapabilities('kimi', 'k3', { runProcess })).toMatchObject({ transport: 'kimi-acp', continuation: 'unsupported', supportedEfforts: [] })
    expect(runProcess).not.toHaveBeenCalled()
  })
  it('queries base and escalation models separately', async () => {
    const capabilities = vi.fn(async (model?: string) => ({ transport: 'fixture', continuation: 'supported' as const, effortSupport: 'supported' as const, supportedEfforts: model === 'base' ? ['low'] : ['high'], observedEffort: false, observedModel: false }))
    const registry = new ExecutorRegistry().register('fixture', { execute: async () => ({ text: 'ok', usage: unknownUsage() }), capabilities })
    const config: RuntimeConfig = { schemaVersion: 1, enabled: true, providers: [], agents: { architect: { provider: 'fixture', model: 'base', escalation: { model: 'higher' } }, developer: { provider: 'fixture', model: 'base' }, reviewer: { provider: 'fixture', model: 'base' } }, verification: [] }
    const result = await configuredCapabilities(config, registry)
    expect(result.roles[1]).toMatchObject({ role: 'architect', tier: 'escalation', model: 'higher', supportedEfforts: ['high'] })
  })
  it('rejects an unsupported API effort before any HTTP request', async () => {
    const fetch = vi.fn()
    const executor = new OpenAICompatibleExecutor({ id: 'api', kind: 'openai-compatible', baseUrl: 'http://localhost:1' }, { fetch })
    await expect(executor.execute({ role: 'developer', model: 'model', effort: 'medium', prompt: 'task', cwd: '/', allowedRoots: ['/'] })).rejects.toMatchObject({ code: 'provider_capability_unsupported' })
    expect(fetch).not.toHaveBeenCalled()
  })
  it('reports an unconfirmed effort as a typed outcome without throwing', () => {
    const supported = { ...unknownCapabilities('claude-cli'), effortSupport: 'supported' as const, supportedEfforts: ['low', 'high'] }
    expect(resolveEffortSupport({}, supported)).toEqual({ outcome: 'not-requested', requested: null, applied: null })
    expect(resolveEffortSupport({ effort: 'high' }, supported)).toEqual({ outcome: 'confirmed', requested: 'high', applied: 'high' })
    expect(resolveEffortSupport({ effort: 'max' }, supported)).toEqual({ outcome: 'unconfirmed', requested: 'max', applied: null, reason: 'not-listed', transport: 'claude-cli', supportedEfforts: ['low', 'high'] })
    expect(resolveEffortSupport({ effort: 'high' }, unknownCapabilities('codex-cli'))).toMatchObject({ outcome: 'unconfirmed', applied: null, reason: 'unknown', supportedEfforts: null })
    expect(resolveEffortSupport({ effort: 'high' }, { ...unknownCapabilities('kimi-acp'), effortSupport: 'unsupported', supportedEfforts: [] })).toMatchObject({ outcome: 'unconfirmed', reason: 'unsupported' })
    // The strict contract is unchanged: same error code and wording for every unconfirmed outcome.
    expect(() => assertEffortSupported({ effort: 'high' }, unknownCapabilities('codex-cli'))).toThrow("Requested effort 'high' is not confirmed for codex-cli. Select a supported effort or provider default.")
    expect(() => assertEffortSupported({}, unknownCapabilities('codex-cli'))).not.toThrow()
  })
})

describe('memoised transport probes', () => {
  const claudeHelp = { stdout: '  --effort <level> Effort (low, medium, high)\n  -r, --resume [value] Resume', stderr: '', exitCode: 0 }
  it('spawns the CLI once per process for repeated and concurrent role turns', async () => {
    const runProcess = vi.fn(async () => claudeHelp)
    const executor = new CliExecutor('claude', { runProcess })
    const [first, second] = await Promise.all([executor.capabilities('sonnet'), executor.capabilities('opus')])
    // Another executor of the same provider (a second registry in this process) shares the probe.
    const third = await new CliExecutor('claude', { runProcess }).capabilities('sonnet')
    expect(runProcess).toHaveBeenCalledTimes(1)
    expect(first).toMatchObject({ effortSupport: 'supported', supportedEfforts: ['low', 'medium', 'high'], continuation: 'supported' })
    expect(second).toEqual(first)
    expect(third).toEqual(first)
    // Callers get their own copy: mutating one answer never corrupts the memo.
    first.supportedEfforts!.push('made-up')
    expect((await executor.capabilities('sonnet')).supportedEfforts).toEqual(['low', 'medium', 'high'])
    resetCliCapabilityMemo({ runProcess })
    await executor.capabilities('sonnet')
    expect(runProcess).toHaveBeenCalledTimes(2)
  })
  it('keys Codex probes by model and by the environment that selects the catalog', async () => {
    const catalog = { models: [{ slug: 'a', supported_reasoning_levels: [{ effort: 'low' }] }, { slug: 'b', supported_reasoning_levels: [{ effort: 'high' }] }] }
    const runProcess = vi.fn(async (invocation: { args: string[] }) => invocation.args[0] === 'debug'
      ? { stdout: JSON.stringify(catalog), stderr: '', exitCode: 0 }
      : { stdout: invocation.args[0] === 'exec' ? 'not a resume usage' : '--config <key=value>', stderr: '', exitCode: 0 })
    const env = { PATH: '/bin', HOME: '/home/a' }
    expect(await memoizedCliCapabilities('codex', 'a', { runProcess, env })).toMatchObject({ supportedEfforts: ['low'] })
    expect(await memoizedCliCapabilities('codex', 'b', { runProcess, env })).toMatchObject({ supportedEfforts: ['high'] })
    const probes = runProcess.mock.calls.length
    expect(await memoizedCliCapabilities('codex', 'a', { runProcess, env })).toMatchObject({ supportedEfforts: ['low'] })
    expect(runProcess).toHaveBeenCalledTimes(probes)
    await memoizedCliCapabilities('codex', 'a', { runProcess, env: { ...env, CODEX_HOME: '/other' } })
    expect(runProcess.mock.calls.length).toBeGreaterThan(probes)
  })
  it('retries an unconfirmed probe soon and re-reads confirmed evidence after its lifetime', async () => {
    let help = { stdout: 'no effort flag here', stderr: '', exitCode: 0 }
    const runProcess = vi.fn(async () => help)
    let clock = 1_000_000
    const probe = () => memoizedCliCapabilities('claude', undefined, { runProcess }, () => clock)
    expect(await probe()).toMatchObject({ effortSupport: 'unknown' })
    clock += 29_000
    expect(await probe()).toMatchObject({ effortSupport: 'unknown' })
    expect(runProcess).toHaveBeenCalledTimes(1)
    help = claudeHelp
    clock += 2_000
    expect(await probe()).toMatchObject({ effortSupport: 'supported' })
    expect(runProcess).toHaveBeenCalledTimes(2)
    clock += 9 * 60_000
    await probe()
    expect(runProcess).toHaveBeenCalledTimes(2)
    // A newer CLI lists another level: seen once the confirmed entry expires.
    help = { ...claudeHelp, stdout: claudeHelp.stdout.replace('high)', 'high, max)') }
    clock += 2 * 60_000
    expect((await probe()).supportedEfforts).toEqual(['low', 'medium', 'high', 'max'])
    expect(runProcess).toHaveBeenCalledTimes(3)
  })
  it('keeps confirmed effort evidence through a failed probe, so a running workflow is not failed by a busy machine', async () => {
    let help = claudeHelp
    const runProcess = vi.fn(async () => help)
    let clock = 5_000_000
    const probe = () => memoizedCliCapabilities('claude', undefined, { runProcess }, () => clock)
    const confirmed = await probe()
    help = { stdout: '', stderr: 'spawn timed out', exitCode: 1 }
    clock += 11 * 60_000
    const kept = await probe()
    expect(runProcess).toHaveBeenCalledTimes(2)
    expect(kept).toMatchObject({ effortSupport: 'supported', supportedEfforts: confirmed.supportedEfforts })
    expect(() => assertEffortSupported({ effort: 'high' }, kept)).not.toThrow()
    // Only the effort answer is carried over: what the failed probe could not confirm (resume) is not claimed.
    expect(confirmed.continuation).toBe('supported')
    expect(kept.continuation).toBe('unknown')
    // The kept answer is re-probed on the short interval, not trusted for another full lifetime.
    clock += 29_000
    await probe()
    expect(runProcess).toHaveBeenCalledTimes(2)
    clock += 2_000
    await probe()
    expect(runProcess).toHaveBeenCalledTimes(3)
    // The machine recovered: the evidence is confirmed again for a full lifetime, and the failure count starts over.
    help = claudeHelp
    clock += 31_000
    expect(await probe()).toEqual(confirmed)
    expect(runProcess).toHaveBeenCalledTimes(4)
    clock += 9 * 60_000
    await probe()
    expect(runProcess).toHaveBeenCalledTimes(4)
    help = { stdout: '', stderr: 'spawn timed out', exitCode: 1 }
    clock += 2 * 60_000
    expect(await probe()).toMatchObject({ effortSupport: 'supported' })
    // A process that never confirmed stays unconfirmed: failure is never read as support.
    const never = vi.fn(async () => help)
    expect(await memoizedCliCapabilities('claude', undefined, { runProcess: never }, () => clock)).toMatchObject({ effortSupport: 'unknown', supportedEfforts: null })
  })
  it('gives up confirmed evidence when the loss of support lasts', async () => {
    let help = claudeHelp
    const runProcess = vi.fn(async () => help)
    let clock = 9_000_000
    const probe = () => memoizedCliCapabilities('claude', undefined, { runProcess }, () => clock)
    expect(await probe()).toMatchObject({ effortSupport: 'supported' })
    // The CLI is uninstalled or replaced by one without the levels: every probe from now on fails to confirm.
    help = { stdout: 'usage: claude [options]', stderr: '', exitCode: 0 }
    clock += 11 * 60_000
    expect(await probe()).toMatchObject({ effortSupport: 'supported' })
    clock += 31_000
    expect(await probe()).toMatchObject({ effortSupport: 'supported' })
    clock += 31_000
    const lost = await probe()
    expect(runProcess).toHaveBeenCalledTimes(4)
    expect(lost).toMatchObject({ effortSupport: 'unknown', supportedEfforts: null })
    expect(() => assertEffortSupported({ effort: 'high' }, lost)).toThrow(/not confirmed for claude-cli/)
    // It stays lost (retried on the short interval) until a probe confirms again.
    clock += 31_000
    expect(await probe()).toMatchObject({ effortSupport: 'unknown' })
    help = claudeHelp
    clock += 31_000
    expect(await probe()).toMatchObject({ effortSupport: 'supported', supportedEfforts: ['low', 'medium', 'high'] })
  })
})

describe('effort mode: a preference never refuses, a required level refuses only before admission', () => {
  const supported: ExecutorCapabilities = { ...unknownCapabilities('claude-cli'), effortSupport: 'supported', supportedEfforts: ['low', 'high'] }
  const unknown = unknownCapabilities('codex-cli')
  const unsupported: ExecutorCapabilities = { ...unknownCapabilities('kimi-acp'), effortSupport: 'unsupported', supportedEfforts: [] }

  it('settles every combination of mode, admission and evidence', () => {
    expect(settleEffort({}, unknown)).toEqual({ outcome: 'not-requested', requested: null, applied: null, mode: null })
    expect(settleEffort({ effort: 'high' }, supported)).toEqual({ outcome: 'confirmed', requested: 'high', applied: 'high', mode: 'required' })
    expect(settleEffort({ effort: 'high', effortMode: 'preference' }, supported)).toEqual({ outcome: 'confirmed', requested: 'high', applied: 'high', mode: 'preference' })
    // Required and not yet admitted: today's strict contract, same error.
    for (const evidence of [unknown, unsupported, supported]) {
      expect(() => settleEffort({ effort: 'max' }, evidence)).toThrow(/Requested effort 'max' is not confirmed/)
      expect(() => settleEffort({ effort: 'max', effortMode: 'required' }, evidence)).toThrow(/not confirmed/)
    }
    // A preference never throws, whatever the transport answers.
    expect(settleEffort({ effort: 'max', effortMode: 'preference' }, unknown)).toEqual({ outcome: 'provider-default', requested: 'max', applied: null, mode: 'preference', reason: 'unknown', transport: 'codex-cli', supportedEfforts: null })
    expect(settleEffort({ effort: 'max', effortMode: 'preference' }, unsupported)).toMatchObject({ outcome: 'provider-default', applied: null, reason: 'unsupported' })
    expect(settleEffort({ effort: 'max', effortMode: 'preference' }, supported)).toMatchObject({ outcome: 'provider-default', applied: null, reason: 'not-listed', supportedEfforts: ['low', 'high'] })
    // Required and admitted: a probe that cannot answer keeps the admitted level; a definite "no" runs at the provider default. Neither throws.
    expect(settleEffort({ effort: 'high', effortAdmitted: true }, unknown)).toEqual({ outcome: 'unverified', requested: 'high', applied: 'high', mode: 'required', reason: 'unknown', transport: 'codex-cli' })
    expect(settleEffort({ effort: 'high', effortAdmitted: true }, unsupported)).toMatchObject({ outcome: 'provider-default', applied: null, mode: 'required', reason: 'unsupported' })
    expect(settleEffort({ effort: 'max', effortAdmitted: true }, supported)).toMatchObject({ outcome: 'provider-default', applied: null, mode: 'required', reason: 'not-listed' })
    // An admitted preference is still only a preference: it is never sent unconfirmed.
    expect(settleEffort({ effort: 'high', effortMode: 'preference', effortAdmitted: true }, unknown)).toMatchObject({ outcome: 'provider-default', applied: null })
  })

  it('says what was applied and records it as flat invocation facts', () => {
    const fallback = settleEffort({ effort: 'max', effortMode: 'preference' }, supported)
    expect(effortSettlementNote(fallback)).toBe("Reasoning effort: requested 'max' (preference), applied provider default (support not confirmed: claude-cli lists low, high).")
    expect(effortInvocationFacts(fallback)).toEqual({ appliedEffort: null, effortMode: 'preference', effortOutcome: 'provider-default', effortReason: 'not-listed' })
    expect(effortSettlementNote(settleEffort({ effort: 'high', effortMode: 'preference' }, unknown))).toContain('codex-cli did not report its effort levels')
    expect(effortSettlementNote(settleEffort({ effort: 'high', effortMode: 'preference' }, unsupported))).toContain('kimi-acp has no effort setting')
    const kept = settleEffort({ effort: 'high', effortAdmitted: true }, unknown)
    expect(effortSettlementNote(kept)).toContain("'high' applied as confirmed when the run was admitted")
    expect(effortInvocationFacts(kept)).toEqual({ appliedEffort: 'high', effortMode: 'required', effortOutcome: 'unverified', effortReason: 'unknown' })
    const confirmed = settleEffort({ effort: 'high' }, supported)
    expect(effortSettlementNote(confirmed)).toBeNull()
    expect(effortInvocationFacts(confirmed)).toEqual({ appliedEffort: 'high', effortMode: 'required', effortOutcome: 'confirmed' })
    expect(effortInvocationFacts(settleEffort({}, supported))).toEqual({})
    expect(effortInvocationFacts(undefined)).toEqual({})
  })

  it('settles a request once: the executor receives the applied level and no effort controls', async () => {
    const seen: EffortSettlement[] = []
    const request = { effort: 'max', effortMode: 'preference' as const, onEffortSettled: (settlement: EffortSettlement) => { seen.push(settlement) }, prompt: 'task' }
    const settled = await settleRequestEffort(request, () => supported)
    expect(settled.request).toEqual({ prompt: 'task', effortSettled: true })
    expect(seen).toHaveLength(1)
    // A wrapped executor does not probe or judge it again, even with evidence that would now refuse.
    const probe = vi.fn(() => unsupported)
    expect((await settleRequestEffort({ ...settled.request, effort: 'max' }, probe)).request).toMatchObject({ effort: 'max', effortSettled: true })
    expect(probe).not.toHaveBeenCalled()
    // No effort: no probe at all.
    const plain: { prompt: string; effort?: string } = { prompt: 'task' }
    expect(await settleRequestEffort(plain, probe)).toEqual({ request: { prompt: 'task' } })
    expect(probe).not.toHaveBeenCalled()
    // An observer that throws cannot change the decision.
    expect((await settleRequestEffort({ effort: 'high', onEffortSettled: () => { throw new Error('observer') } }, supported)).request).toEqual({ effort: 'high', effortSettled: true })
  })

  function registryWith(evidence: () => ExecutorCapabilities) {
    const received: AgentRequest[] = []
    const registry = new ExecutorRegistry().register('fixture', { capabilities: evidence, execute: async request => { received.push(request); return { text: 'ok', usage: unknownUsage() } } })
    return { registry, received }
  }
  const turn = (extra: Partial<AgentRequest>): AgentRequest => ({ role: 'developer', prompt: 'task', cwd: '/', allowedRoots: ['/'], ...extra })

  it('the registry runs a preference at the provider default and keeps the strict refusal for a required level', async () => {
    const { registry, received } = registryWith(() => unknown)
    const settlements: EffortSettlement[] = []
    await expect(registry.execute('fixture', turn({ effort: 'high', effortMode: 'preference', onEffortSettled: settlement => { settlements.push(settlement) } }))).resolves.toMatchObject({ text: 'ok' })
    expect(received[0].effort).toBeUndefined()
    expect(received[0]).not.toHaveProperty('effortMode')
    expect(settlements).toEqual([expect.objectContaining({ outcome: 'provider-default', requested: 'high', applied: null, mode: 'preference', reason: 'unknown' })])
    await expect(registry.execute('fixture', turn({ effort: 'high' }))).rejects.toMatchObject({ code: 'provider_capability_unsupported' })
    await expect(registry.execute('fixture', turn({ effort: 'high', effortMode: 'required' }))).rejects.toMatchObject({ code: 'provider_capability_unsupported' })
    expect(received).toHaveLength(1)
    // After its run was admitted, the same level no longer fails the invocation.
    await expect(registry.execute('fixture', turn({ effort: 'high', effortAdmitted: true }))).resolves.toMatchObject({ text: 'ok' })
    expect(received[1].effort).toBe('high')
  })

  it('a Codex probe that fails after it once confirmed never fails a preference, and not an admitted level either', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'effort-')); scratch.push(root)
    let catalog = { stdout: JSON.stringify({ models: [{ slug: 'test-model', supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'high' }] }] }), stderr: '', exitCode: 0 }
    // No models_cache.json in CODEX_HOME: once `codex debug models` fails there is no evidence left.
    const runProcess = vi.fn(async (invocation: { args: string[] }) => invocation.args[0] === 'debug' ? catalog : { stdout: '--config <key=value>', stderr: '', exitCode: 0 })
    let clock = 20_000_000
    const probe = () => memoizedCliCapabilities('codex', 'test-model', { runProcess, env: { CODEX_HOME: root } }, () => clock)
    const { registry, received } = (() => {
      const calls: AgentRequest[] = []
      return { received: calls, registry: new ExecutorRegistry().register('codex', { capabilities: probe, execute: async request => { calls.push(request); return { text: 'ok', usage: unknownUsage() } } }) }
    })()
    const outcomes: string[] = []
    const run = (extra: Partial<AgentRequest>) => registry.execute('codex', turn({ model: 'test-model', effort: 'high', onEffortSettled: settlement => { outcomes.push(settlement.outcome) }, ...extra }))
    await run({ effortMode: 'preference' })
    expect(received.at(-1)!.effort).toBe('high')
    // The catalog command starts failing (a busy machine, a client that changed).
    catalog = { stdout: '', stderr: 'timed out', exitCode: 1 }
    for (const minutes of [11, 1, 1, 1]) {
      clock += minutes * 60_000
      await expect(run({ effortMode: 'preference' })).resolves.toMatchObject({ text: 'ok' })
      await expect(run({ effortAdmitted: true })).resolves.toMatchObject({ text: 'ok' })
    }
    // The evidence was given up (three consecutive unconfirmed probes): the preference now runs at the provider
    // default, the admitted level is still sent, and a level nobody admitted keeps being refused.
    expect((await probe()).effortSupport).toBe('unknown')
    expect(outcomes.slice(-2)).toEqual(['provider-default', 'unverified'])
    expect(received.at(-2)!.effort).toBeUndefined()
    expect(received.at(-1)!.effort).toBe('high')
    await expect(run({})).rejects.toMatchObject({ code: 'provider_capability_unsupported' })
    resetCliCapabilityMemo({ runProcess })
  })

  it('executors used directly honour the mode too', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status: 200, headers: { 'content-type': 'application/json' } }))
    const executor = new OpenAICompatibleExecutor({ id: 'api', kind: 'openai-compatible', baseUrl: 'http://localhost:1', agentLoop: 'free' }, { fetch: fetch as unknown as typeof globalThis.fetch })
    const settlements: EffortSettlement[] = []
    const root = mkdtempSync(path.join(tmpdir(), 'effort-')); scratch.push(root)
    await executor.execute({ role: 'reviewer', model: 'model', effort: 'medium', effortMode: 'preference', onEffortSettled: settlement => { settlements.push(settlement) }, prompt: 'task', cwd: root, allowedRoots: [root] }).catch(() => undefined)
    // The request was not refused for its effort: it reached the endpoint, without reasoning_effort.
    expect(settlements).toEqual([expect.objectContaining({ outcome: 'provider-default', reason: 'unsupported' })])
    expect(fetch).toHaveBeenCalled()
    expect(JSON.stringify(fetch.mock.calls)).not.toContain('reasoning_effort')
    const help = { stdout: 'usage: claude [options]', stderr: '', exitCode: 0 }
    const runProcess = vi.fn(async () => help)
    const cli = new CliExecutor('claude', { runProcess })
    // Required stays strict on a direct call; the refusal happens before the provider is invoked.
    await expect(cli.execute({ role: 'developer', prompt: 'task', effort: 'high', cwd: root, allowedRoots: [root] })).rejects.toMatchObject({ code: 'provider_capability_unsupported' })
    expect(runProcess.mock.calls.every(call => (call as unknown as [{ args: string[] }])[0].args.includes('--help'))).toBe(true)
    resetCliCapabilityMemo({ runProcess })
  })
})

describe('Codex resume transport: structured output (capability schemaOnResume)', () => {
  const RESUME = 'Usage: codex exec resume [OPTIONS] [SESSION_ID] [PROMPT]\n  --json --config --model --skip-git-repo-check'
  const probe = (resumeHelp: { stdout: string; exitCode: number }) => async (invocation: { args: string[] }) =>
    invocation.args.join(' ') === 'exec resume --help' ? { ...resumeHelp, stderr: '' } : { stdout: '--config <key=value>', stderr: '', exitCode: invocation.args[0] === '--help' ? 0 : 2 }
  it('reports the flag only when the installed resume command lists it', async () => {
    expect(await cliCapabilities('codex', undefined, { runProcess: probe({ stdout: RESUME + '\n  --output-schema <FILE>', exitCode: 0 }) })).toMatchObject({ continuation: 'supported', resumeRequiresFullContext: true, schemaOnResume: true })
    const older = await cliCapabilities('codex', undefined, { runProcess: probe({ stdout: RESUME, exitCode: 0 }) })
    expect(older).toMatchObject({ continuation: 'supported' })
    expect(older).not.toHaveProperty('schemaOnResume')
  })
  it('never assumes it when the resume command cannot be probed, or for another provider', async () => {
    // A resume command that fails, or lists the flag without being the resume contract, proves nothing.
    expect(await cliCapabilities('codex', undefined, { runProcess: probe({ stdout: '--output-schema <FILE>', exitCode: 1 }) })).not.toHaveProperty('schemaOnResume')
    expect(await cliCapabilities('codex', undefined, { runProcess: probe({ stdout: 'Usage: codex exec [OPTIONS]\n  --output-schema <FILE>', exitCode: 0 }) })).not.toHaveProperty('schemaOnResume')
    expect(await cliCapabilities('claude', undefined, { runProcess: async () => ({ stdout: '-r, --resume [value]\n  --output-schema', stderr: '', exitCode: 0 }) })).not.toHaveProperty('schemaOnResume')
    expect(await cliCapabilities('gemini', undefined)).not.toHaveProperty('schemaOnResume')
  })
  it('survives the process-wide memo', async () => {
    const runProcess = vi.fn(probe({ stdout: RESUME + '\n  --output-schema <FILE>', exitCode: 0 }))
    expect(await memoizedCliCapabilities('codex', undefined, { runProcess, env: { PATH: '/bin' } })).toMatchObject({ schemaOnResume: true })
    expect(await memoizedCliCapabilities('codex', undefined, { runProcess, env: { PATH: '/bin' } })).toMatchObject({ schemaOnResume: true })
    resetCliCapabilityMemo({ runProcess })
  })
})

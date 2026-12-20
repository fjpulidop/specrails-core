import { createServer, type Server } from 'node:http'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { OpenAICompatibleExecutor } from './openai-executor.js'
import { manualLivenessClock } from './liveness-clock.js'
import { AgentLimitError, limitStopOf } from './limit-stop.js'
import type { AgentRequest } from './executor-types.js'

const temporary: string[] = [], servers: Server[] = []
function request(overrides: Partial<AgentRequest> = {}): AgentRequest {
  const root = mkdtempSync(path.join(tmpdir(), 'specrails-api-')); temporary.push(root)
  const role = overrides.role ?? 'developer'
  return { role, access: role === 'architect' || role === 'reviewer' ? 'read' : 'write', cwd: root, allowedRoots: [root], prompt: 'Implement the requested task', model: 'local-model', maxTurns: 4, ...overrides }
}
const provider = { id: 'local', kind: 'openai-compatible' as const, baseUrl: 'http://localhost:11434/v1' }
function response(message: Record<string, unknown>, usage?: Record<string, unknown>, finishReason = 'stop'): Response {
  return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', ...message }, finish_reason: finishReason }], ...(usage ? { usage } : {}) }), { headers: { 'Content-Type': 'application/json' } })
}
afterEach(async () => {
  for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) }
  for (const root of temporary.splice(0)) rmSync(root, { recursive: true, force: true })
})
describe('OpenAI-compatible coding executor', () => {
  it('searches, reads a range and patches through API tools while retaining cache usage', async () => {
    const input = request({ maxTurns: 4 }), sent: Record<string, unknown>[] = []
    writeFileSync(path.join(input.cwd, 'code.ts'), 'export const value = 1\n')
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, options) => {
      const body = JSON.parse(options!.body as string)
      sent.push(body)
      const turn = sent.length
      const name = ['search_text', 'read_lines', 'apply_patch'][turn - 1]
      const args = turn === 1 ? { path: '.', query: 'value' } : turn === 2 ? { path: 'code.ts', startLine: 1, endLine: 1 } : { path: 'code.ts', oldText: 'value = 1', newText: 'value = 2', expectedHash: JSON.parse(body.messages.at(-1).content).hash }
      return response(name ? { tool_calls: [{ id: `tool-${turn}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } : { content: '{"implemented":true}' }, { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 80 } })
    })
    const result = await new OpenAICompatibleExecutor(provider, { fetch }).execute(input)
    expect(readFileSync(path.join(input.cwd, 'code.ts'), 'utf8')).toBe('export const value = 2\n')
    expect(result.usage).toEqual({ inputTokens: 400, outputTokens: 20, costUsd: null, uncachedInputTokens: 80, cacheReadInputTokens: 320, cacheWriteInputTokens: null })
  })
  it('keeps cache totals unknown when a later response omits cache counters', async () => {
    let turn = 0
    const fetch = vi.fn<typeof globalThis.fetch>(async () => ++turn === 1
      ? response({ tool_calls: [{ id: 'list', type: 'function', function: { name: 'list_files', arguments: '{"path":"."}' } }] }, { prompt_tokens: 10, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 8 } })
      : response({ content: 'done' }, { prompt_tokens: 20, completion_tokens: 1 }))
    const result = await new OpenAICompatibleExecutor(provider, { fetch }).execute(request())
    expect(result.usage).toMatchObject({ inputTokens: 30, outputTokens: 2, cacheReadInputTokens: null, uncachedInputTokens: null })
  })
  it('executes a real file tool loop and sums usage without fabricating USD cost', async () => {
    const input = request(), sent: Record<string, unknown>[] = []
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, options) => {
      sent.push(JSON.parse(options!.body as string))
      if (sent.length === 1) return response({ content: null, tool_calls: [{ id: 'write1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'src/index.ts', content: 'export const value = 42\n' }) } }] }, { prompt_tokens: 12, completion_tokens: 5 }, 'tool_calls')
      return response({ content: '{"implemented":true}' }, { prompt_tokens: 25, completion_tokens: 3 })
    })
    const result = await new OpenAICompatibleExecutor(provider, { fetch }).execute(input)
    expect(readFileSync(path.join(input.cwd, 'src/index.ts'), 'utf8')).toBe('export const value = 42\n')
    expect((sent[1].messages as Record<string, unknown>[]).at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'write1' })
    expect(result.usage).toEqual({ inputTokens: 37, outputTokens: 8, costUsd: null })
    expect(result.structured).toEqual({ implemented: true })
  })
  it('keeps reviewer tools read-only and returns denied tool calls to the model', async () => {
    const sent: Record<string, unknown>[] = []
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, options) => {
      sent.push(JSON.parse(options!.body as string))
      return sent.length === 1
        ? response({ tool_calls: [{ id: 'bad', type: 'function', function: { name: 'write_file', arguments: '{"path":"file","content":"bad"}' } }] })
        : response({ content: '{"approved":false}' })
    })
    await new OpenAICompatibleExecutor(provider, { fetch }).execute(request({ role: 'reviewer' }))
    expect(JSON.stringify(sent[0].tools)).not.toContain('write_file')
    expect(JSON.stringify((sent[1].messages as unknown[]).at(-1))).toContain('unavailable')
  })
  it('fails exhausted turns instead of treating a tool result as completion', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => response({ tool_calls: [{ id: 'list', type: 'function', function: { name: 'list_files', arguments: '{"path":"."}' } }] }))
    await expect(new OpenAICompatibleExecutor(provider, { fetch }).execute(request({ maxTurns: 1 }))).rejects.toMatchObject({ code: 'max_turns' })
    expect(fetch).toHaveBeenCalledTimes(1)
  })
  it.each([
    [() => response({ content: 'partial' }, undefined, 'length'), 'incomplete_response'],
    [() => response({ content: null, tool_calls: [{ id: 'bad', type: 'function', function: {} }] }), 'invalid_tool_call'],
    [() => new Response('{"error":{"message":"sensitive-details"}}', { status: 429 }), 'provider_http_error'],
    [() => new Response('not json'), 'provider_request_error'],
  ])('rejects incomplete, malformed and failed responses without echoing bodies', async (output, code) => {
    // A fresh body per call: the loop retries a `length` reply once with a larger budget.
    const fetch = vi.fn<typeof globalThis.fetch>(async () => output())
    await expect(new OpenAICompatibleExecutor(provider, { fetch }).execute(request())).rejects.toMatchObject({ code })
  })
  it('enforces token budgets and fails closed when required usage is absent', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => response({ content: 'done' }, { prompt_tokens: 30, completion_tokens: 2 }))
    await expect(new OpenAICompatibleExecutor(provider, { fetch }).execute(request({ maxTokens: 20 }))).rejects.toMatchObject({ code: 'token_budget', usage: { inputTokens: 30, outputTokens: 2 } })
    const absent = vi.fn<typeof globalThis.fetch>(async () => response({ content: 'done' }))
    await expect(new OpenAICompatibleExecutor(provider, { fetch: absent }).execute(request({ maxTokens: 20 }))).rejects.toMatchObject({ code: 'usage_unavailable' })
  })
  it('rejects an unsupported strict dollar cap or missing key before making a request', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
    await expect(new OpenAICompatibleExecutor(provider, { fetch }).execute(request({ maxCostUsd: 1 }))).rejects.toMatchObject({ code: 'cost_limit_unsupported' })
    await expect(new OpenAICompatibleExecutor({ ...provider, apiKeyEnv: 'LOCAL_AI_KEY' }, { fetch, env: {} }).execute(request())).rejects.toMatchObject({ code: 'missing_credential' })
    expect(fetch).not.toHaveBeenCalled()
  })
  it('passes credentials only through the authorization header and disables redirects', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, options) => {
      expect(options?.headers).toMatchObject({ Authorization: 'Bearer private-key' })
      expect(options?.body).not.toContain('private-key')
      expect(options?.redirect).toBe('error')
      return response({ content: 'done' })
    })
    expect((await new OpenAICompatibleExecutor({ ...provider, apiKeyEnv: 'LOCAL_AI_KEY' }, { fetch, env: { LOCAL_AI_KEY: 'private-key' } }).execute(request())).usage).toEqual({ inputTokens: null, outputTokens: null, costUsd: null })
  })
  it('aborts a hung HTTP request on cancellation or timeout', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, options) => new Promise((_resolve, reject) => {
      const signal = options!.signal!
      if (signal.aborted) reject(new Error('aborted'))
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    }))
    const controller = new AbortController()
    const pending = new OpenAICompatibleExecutor(provider, { fetch }).execute(request({ signal: controller.signal }))
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'aborted' })
    await expect(new OpenAICompatibleExecutor(provider, { fetch }).execute(request({ timeoutMs: 10 }))).rejects.toMatchObject({ code: 'timeout' })
  })
  it('supports explicitly untimed requests while preserving host cancellation', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, options) => {
      await new Promise(resolve => setTimeout(resolve, 30))
      expect(options!.signal!.aborted).toBe(false)
      return response({ content: 'done' })
    })
    const executor = new OpenAICompatibleExecutor(provider, { fetch, defaultTimeoutMs: 1 })
    await expect(executor.execute(request({ timeoutMs: 0, idleTimeoutMs: 0 }))).resolves.toMatchObject({ text: 'done' })
    const hung = vi.fn<typeof globalThis.fetch>(async (_url, options) => new Promise((_resolve, reject) => {
      const signal = options!.signal!
      if (signal.aborted) reject(new Error('cancelled'))
      signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true })
    }))
    const controller = new AbortController()
    const pending = new OpenAICompatibleExecutor(provider, { fetch: hung }).execute(request({ timeoutMs: 0, idleTimeoutMs: 0, signal: controller.signal }))
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'aborted' })
  })
  it('enforces an explicit idle bound independently of an untimed HTTP request', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, options) => new Promise((_resolve, reject) => {
      const signal = options!.signal!
      if (signal.aborted) reject(new Error('idle'))
      signal.addEventListener('abort', () => reject(new Error('idle')), { once: true })
    }))
    await expect(new OpenAICompatibleExecutor(provider, { fetch }).execute(request({ timeoutMs: 0, idleTimeoutMs: 10 }))).rejects.toMatchObject({ code: 'timeout', message: expect.stringContaining('idle timeout') })
  })
  it('does not count machine sleep against the idle or the total bound, and still enforces both in awake time', async () => {
    const hung = () => vi.fn<typeof globalThis.fetch>(async (_url, options) => new Promise((_resolve, reject) => {
      const signal = options!.signal!
      if (signal.aborted) reject(new Error('stopped'))
      signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true })
    }))
    const MIN = 60_000
    const settle = () => new Promise(resolve => setTimeout(resolve, 20))
    // Idle bound: twenty silent minutes, with an eight-hour sleep in the middle.
    const idleClock = manualLivenessClock({ start: 1_000 }), idleFetch = hung(), notes: string[] = []
    let idleState = 'pending'
    const idle = new OpenAICompatibleExecutor(provider, { fetch: idleFetch, clock: idleClock }).execute(request({ timeoutMs: 0, idleTimeoutMs: 20 * MIN, onEvent: event => { if (event.kind === 'text') notes.push(event.text ?? '') } })).then(() => undefined, (error: unknown) => { idleState = 'rejected'; return error })
    await vi.waitFor(() => expect(idleFetch).toHaveBeenCalled())
    idleClock.advance(15 * MIN)
    idleClock.suspend(8 * 60 * MIN)
    idleClock.advance(20 * MIN - 1)
    await settle()
    expect(idleState).toBe('pending')
    expect(notes.join('')).toContain('The machine was suspended for about 28800 s; that time is not counted against this invocation\'s limits.')
    idleClock.advance(1)
    const idled = await idle
    expect(idled).toBeInstanceOf(AgentLimitError)
    expect(idled).toMatchObject({ code: 'timeout', message: 'Agent idle timeout: no tool call, reply or usage for 20 minutes The machine was suspended once (480 min in total) while this ran; that time was not counted against the limit.' })
    expect(limitStopOf(idled)).toMatchObject({ reason: 'idle_timeout', limitMs: 20 * MIN, suspendedMs: 8 * 60 * MIN, suspensions: 1 })
    // Total bound: sixty awake minutes, whatever the machine slept.
    const totalClock = manualLivenessClock({ start: 1_000 }), totalFetch = hung()
    let totalState = 'pending'
    const total = new OpenAICompatibleExecutor(provider, { fetch: totalFetch, clock: totalClock }).execute(request({ timeoutMs: 60 * MIN, idleTimeoutMs: 0 })).then(() => undefined, (error: unknown) => { totalState = 'rejected'; return error })
    await vi.waitFor(() => expect(totalFetch).toHaveBeenCalled())
    totalClock.advance(30 * MIN)
    for (let wake = 0; wake < 6; wake++) { totalClock.suspend(15 * MIN); totalClock.advance(0) }
    totalClock.advance(30 * MIN - 1)
    await settle()
    expect(totalState).toBe('pending')
    totalClock.advance(1)
    const timed = await total
    expect(timed).toMatchObject({ code: 'timeout', message: expect.stringMatching(/^Agent timed out after 60 minutes The machine was suspended 6 times/) })
    expect(limitStopOf(timed)).toMatchObject({ reason: 'total_timeout', limitMs: 60 * MIN, awakeMs: 60 * MIN, suspensions: 6 })
    // No sleep: the typed reason is there and nothing mentions a suspend.
    const plain = await new OpenAICompatibleExecutor(provider, { fetch: hung() }).execute(request({ timeoutMs: 0, idleTimeoutMs: 10 })).then(() => undefined, (error: unknown) => error)
    expect(limitStopOf(plain)).toMatchObject({ reason: 'idle_timeout', limitMs: 10, suspendedMs: 0, suspensions: 0 })
    expect((plain as Error).message).not.toMatch(/suspended/)
  })
  it('works against a real offline local HTTP endpoint with no key or proprietary SDK', async () => {
    const server = createServer((incoming, outgoing) => {
      expect(incoming.url).toBe('/v1/chat/completions')
      expect(incoming.headers.authorization).toBeUndefined()
      incoming.resume()
      incoming.on('end', () => outgoing.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '{"ok":true}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 3 } })))
    })
    servers.push(server)
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
    const address = server.address() as { port: number }
    const result = await new OpenAICompatibleExecutor({ ...provider, baseUrl: `http://127.0.0.1:${address.port}/v1/` }).execute(request())
    expect(result.structured).toEqual({ ok: true })
  })
})

import { ARCHITECT_OUTPUT_SCHEMA } from './prompts.js'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildCliInvocation, CliExecutor, cliToolEvents, diedAtLaunch, failedBeforeWork, parseCliOutput, retainedStreamLine, TOOL_PAYLOAD_STRING_CHARS, TRANSIENT_RETRY_DELAYS_MS } from './cli-executor.js'
import { AgentLimitError, limitStopOf } from './limit-stop.js'
import { classifyStop, isProviderLimitError } from './failure-classification.js'
import { agentProcessEnvironment, cliProcessEnvironment, runCliProcess, windowsKimiInvocation, type CliProcessRunner } from './cli-process.js'
import { AgentExecutionError, type AgentRequest, type CliProvider } from './executor-types.js'
import { classifyFailure, outageRetriesSpent } from './failure-classification.js'
import { createExecutorRegistry } from './executors.js'
import { GEMINI_READONLY_POLICY } from './gemini-policy.js'

const temporary: string[] = []
function request(overrides: Partial<AgentRequest> = {}): AgentRequest {
  const root = mkdtempSync(path.join(tmpdir(), 'specrails-cli-')); temporary.push(root)
  return { role: 'developer', cwd: root, allowedRoots: [root], prompt: 'Fix "quotes"\nand $() & %PATH% | paths', model: 'custom-model', ...overrides }
}
afterEach(() => { for (const root of temporary.splice(0)) rmSync(root, { recursive: true, force: true }) })
function jsonl(...events: unknown[]): string { return events.map(event => JSON.stringify(event)).join('\n') + '\n' }
const fixtures: Record<CliProvider, string> = {
  claude: jsonl({ type: 'assistant', message: { id: 'one', content: [{ type: 'text', text: 'done' }], usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 5 } } }, { type: 'result', subtype: 'success', result: 'done', usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 5 }, total_cost_usd: 0.1 }),
  codex: jsonl({ type: 'thread.started', thread_id: 'thread-1' }, { type: 'item.completed', item: { type: 'agent_message', text: 'done' } }, { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 2 } }),
  gemini: jsonl({ type: 'message', role: 'assistant', content: 'done', delta: true }, { type: 'result', status: 'success', stats: { input_tokens: 10, output_tokens: 2 } }),
  kimi: jsonl({ role: 'assistant', content: 'done' }, { role: 'meta', type: 'session.resume_hint', session_id: 'session-1' }),
}
describe('four CLI execution contracts', () => {
  it('adapts the architect schema before launching Codex and restores optional nulls', async () => {
    const runProcess: CliProcessRunner = async invocation => {
      const index = invocation.args.indexOf('--output-schema')
      const schema = JSON.parse(readFileSync(invocation.args[index + 1], 'utf8'))
      expect(schema.required).toContain('question')
      const verification = schema.properties.verification.anyOf[0]
      expect(verification.items.required).toContain('cwd')
      return { stdout: jsonl({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify({ confidence: 'high', question: null, verification: [{ repositoryId: 'front', command: 'npm', args: ['test'], cwd: null }] }) } }, { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }), stderr: '', exitCode: 0 }
    }
    const result = await new CliExecutor('codex', { runProcess }).execute(request({ role: 'architect', outputSchema: ARCHITECT_OUTPUT_SCHEMA }))
    expect(result.structured).toEqual({ confidence: 'high', verification: [{ repositoryId: 'front', command: 'npm', args: ['test'] }] })
  })
  it('propagates the real Codex schema error instead of suggesting authentication', async () => {
    const runProcess: CliProcessRunner = async () => ({ stdout: jsonl({ type: 'turn.failed', error: { message: "Invalid schema: Missing 'cwd'." } }), stderr: '', exitCode: 1 })
    await expect(new CliExecutor('codex', { runProcess }).execute(request())).rejects.toThrow("Invalid schema: Missing 'cwd'.")
  })

  it('re-runs a Codex turn its service refused before any work, then succeeds', async () => {
    const outage = { stdout: jsonl({ type: 'error', message: 'workspace routing discovery failed' }, { type: 'turn.failed', error: { message: 'workspace routing discovery failed' } }), stderr: '', exitCode: 1 }
    const runProcess = vi.fn<CliProcessRunner>().mockResolvedValueOnce(outage).mockResolvedValueOnce({ stdout: fixtures.codex, stderr: '', exitCode: 0 })
    const events: unknown[] = []
    const result = await new CliExecutor('codex', { runProcess, transientRetryDelaysMs: [1, 1] }).execute(request({ onEvent: event => events.push(event) }))
    expect(result.text).toBe('done')
    expect(runProcess).toHaveBeenCalledTimes(2)
    expect(events).toContainEqual(expect.objectContaining({ kind: 'text', text: expect.stringContaining('codex service unavailable (workspace routing discovery failed); retrying') }))
  })
  it('types a provider outage that outlasts the retries as provider_unavailable, never a crash', async () => {
    const outage = { stdout: jsonl({ type: 'turn.failed', error: { message: 'workspace routing discovery failed' } }), stderr: '', exitCode: 1 }
    const runProcess = vi.fn<CliProcessRunner>(async () => outage)
    const error = await new CliExecutor('codex', { runProcess, transientRetryDelaysMs: [1, 1] }).execute(request()).catch((caught: unknown) => caught)
    expect(runProcess).toHaveBeenCalledTimes(3)
    expect(error).toBeInstanceOf(AgentExecutionError)
    // The message says this layer already waited, so the engine's node retry does not wait for the same outage again.
    expect(error).toMatchObject({ code: 'provider_unavailable', message: 'codex execution failed (exit 1). workspace routing discovery failed The provider stayed unavailable through 2 retries.' })
    expect(outageRetriesSpent('provider_unavailable', (error as Error).message)).toBe(true)
    expect(classifyFailure({ status: 'failed', recentFailures: [{ nodePath: 'architect', status: 'failed', error: { code: 'provider_execution_error', message: (error as Error).message } }] }))
      .toMatchObject({ kind: 'provider_unavailable', phase: 'architect', resumablePhase: 'architect', confidence: 'high', detail: expect.stringContaining('codex: workspace routing discovery failed') })
  })
  it('never re-runs a turn that already did work, nor an ordinary failure', async () => {
    const worked = vi.fn<CliProcessRunner>(async (_invocation, options) => {
      options.onLine?.(JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'npm test' } }))
      return { stdout: jsonl({ type: 'turn.failed', error: { message: 'stream disconnected before completion: error sending request for url' } }), stderr: '', exitCode: 1 }
    })
    await expect(new CliExecutor('codex', { runProcess: worked, transientRetryDelaysMs: [1, 1] }).execute(request())).rejects.toMatchObject({ code: 'provider_unavailable' })
    expect(worked).toHaveBeenCalledTimes(1)
    const ordinary = vi.fn<CliProcessRunner>(async () => ({ stdout: jsonl({ type: 'turn.failed', error: { message: "Invalid schema: Missing 'cwd'." } }), stderr: '', exitCode: 1 }))
    await expect(new CliExecutor('codex', { runProcess: ordinary, transientRetryDelaysMs: [1, 1] }).execute(request())).rejects.toMatchObject({ code: 'provider_execution_error' })
    expect(ordinary).toHaveBeenCalledTimes(1)
  })
  it('stops waiting for a provider outage when the run is cancelled', async () => {
    const controller = new AbortController()
    const runProcess = vi.fn<CliProcessRunner>(async () => { setTimeout(() => controller.abort(), 5); return { stdout: jsonl({ type: 'turn.failed', error: { message: 'workspace routing discovery timed out' } }), stderr: '', exitCode: 1 } })
    await expect(new CliExecutor('codex', { runProcess, transientRetryDelaysMs: [60_000] }).execute(request({ signal: controller.signal }))).rejects.toMatchObject({ code: 'aborted' })
    expect(runProcess).toHaveBeenCalledTimes(1)
  })

  it.each(['claude', 'codex', 'gemini', 'kimi'] as const)('retains %s prompt identity without using platform skills', provider => {
    const input = request(), invocation = buildCliInvocation(provider, input)
    expect(invocation.command).toBe(provider)
    expect(provider === 'kimi' ? invocation.args[invocation.args.indexOf('-p') + 1] : invocation.stdin).toBe(input.prompt)
    expect(invocation.args.join(' ')).not.toContain('implement')
  })
  it('gives the developer the legacy Implement autonomy inside each CLI sandbox, never a read-only role', () => {
    const developer = buildCliInvocation('claude', request()).args
    expect(developer).toContain('--dangerously-skip-permissions')
    expect(developer.slice(developer.indexOf('--tools'), developer.indexOf('--tools') + 2)).toEqual(['--tools', 'default'])
    expect(developer.slice(developer.indexOf('--disallowedTools'), developer.indexOf('--disallowedTools') + 2)).toEqual(['--disallowedTools', 'Agent,Task,Skill'])
    expect(developer).not.toContain('--safe-mode')
    expect(developer.slice(developer.indexOf('--setting-sources'), developer.indexOf('--setting-sources') + 2)).toEqual(['--setting-sources', 'project,local'])
    expect(buildCliInvocation('gemini', request()).args).toContain('--yolo')
    // Writers run unsandboxed like the Claude developer (servers, browsers, caches); readers stay read-only.
    expect(buildCliInvocation('codex', request()).args).toEqual(expect.arrayContaining(['--sandbox', 'danger-full-access']))
    expect(buildCliInvocation('codex', request({ resumeSessionId: 'thread-1' })).args).toContain('sandbox_mode="danger-full-access"')
    expect(buildCliInvocation('codex', request({ role: 'reviewer' })).args).toEqual(expect.arrayContaining(['--sandbox', 'read-only']))
    for (const role of ['architect', 'reviewer'] as const) {
      const readOnly = buildCliInvocation('claude', request({ role })).args
      expect(readOnly).not.toContain('--dangerously-skip-permissions')
      expect(readOnly).toContain('plan')
      expect(readOnly).toContain('--strict-mcp-config')
      expect(buildCliInvocation('gemini', request({ role }), { geminiPolicyFile: '/tmp/p.toml' }).args).not.toContain('--yolo')
    }
  })
  it('resumes a prior session per CLI and passes native output schemas', () => {
    const schema = { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } }
    const claude = buildCliInvocation('claude', request({ role: 'reviewer', resumeSessionId: 'sess-1', outputSchema: schema })).args
    expect(claude.slice(claude.indexOf('--resume'), claude.indexOf('--resume') + 2)).toEqual(['--resume', 'sess-1'])
    expect(claude[claude.indexOf('--json-schema') + 1]).toBe(JSON.stringify(schema))
    const codex = buildCliInvocation('codex', request({ resumeSessionId: 'thread-1' }))
    expect(codex.args.slice(0, 2)).toEqual(['exec', 'resume'])
    expect(codex.args).toContain('sandbox_mode="danger-full-access"')
    expect(codex.args).not.toContain('--sandbox')
    const roots = ['/repo/front', '/repo/back with spaces']
    expect(buildCliInvocation('codex', request({ allowedRoots: roots, resumeSessionId: 'thread-1' })).args.some(arg => arg.startsWith('sandbox_workspace_write.'))).toBe(false)
    expect(buildCliInvocation('codex', request({ role: 'reviewer', allowedRoots: roots, resumeSessionId: 'thread-1' })).args).toEqual(expect.arrayContaining(['sandbox_mode="read-only"', 'sandbox_workspace_write.writable_roots=[]']))
    expect(codex.args.slice(-2)).toEqual(['thread-1', '-'])
    expect(codex.stdin).toBe(codex.stdin)
    expect(buildCliInvocation('codex', request({ role: 'reviewer' }), { codexSchemaFile: '/tmp/schema.json' }).args).toContain('--output-schema')
    expect(buildCliInvocation('gemini', request({ resumeSessionId: 'g-1' })).args).toContain('g-1')
    expect(buildCliInvocation('kimi', request({ resumeSessionId: 'k-1' })).args).toContain('--session=k-1')
    expect(() => buildCliInvocation('claude', request({ resumeSessionId: '../etc' }))).not.toThrow()
  })
  it.each(['claude', 'codex', 'gemini'] as const)('wires the confined OpenSpec MCP server for %s without changing native source permissions', async provider => {
    const input = request({ role: 'architect' })
    input.openspec = { root: input.cwd, change: 'feature', stateDirectory: input.cwd, cli: '/pinned/openspec.js', skillPath: '/official/SKILL.md', skillHash: 'frozen', role: 'architect' }
    let inspected = false
    const runProcess: CliProcessRunner = async (invocation, options) => {
      if (invocation.args[0] === '--help') return { stdout: '--admin-policy', stderr: '', exitCode: 0 }
      inspected = true
      expect(invocation.stdin).toContain('explicit skill-document adaptation')
      expect(invocation.stdin).toContain('the workflow tool of MCP server specrails_openspec')
      expect(invocation.stdin!.indexOf('Official OpenSpec workflow binding')).toBeLessThan(invocation.stdin!.indexOf(input.prompt))
      if (provider === 'codex') {
        expect(invocation.args).toContain('read-only')
        expect(invocation.args).toContain('mcp_servers.specrails_openspec.default_tools_approval_mode="approve"')
        expect(invocation.args).toContain('mcp_servers.specrails_openspec.required=true')
      } else {
        const file = provider === 'claude' ? invocation.args[invocation.args.indexOf('--mcp-config') + 1]! : options.env!.GEMINI_CLI_SYSTEM_SETTINGS_PATH!
        const configured = JSON.parse(readFileSync(file, 'utf8')).mcpServers.specrails_openspec
        expect(configured.command).toBe(process.execPath)
        expect(JSON.parse(readFileSync(configured.args[1], 'utf8'))).toEqual(input.openspec)
        if (provider === 'claude') {
          expect(invocation.args).toContain('Read,Grep,Glob,ToolSearch,mcp__specrails_openspec__workflow,mcp__specrails_openspec__read_verification_evidence')
          expect(invocation.args).toContain('Read,Grep,Glob,ToolSearch')
          expect(invocation.args).not.toContain('--dangerously-skip-permissions')
        } else {
          const policy = readFileSync(invocation.args[invocation.args.indexOf('--admin-policy') + 1]!, 'utf8')
          expect(policy).toContain('mcpName = "specrails_openspec"')
          expect(policy).toContain('decision = "deny"')
        }
      }
      return { stdout: fixtures[provider], stderr: '', exitCode: 0 }
    }
    await new CliExecutor(provider, { runProcess }).execute(input)
    expect(inspected).toBe(true)
  })

  it('counts the distinct structured results a Claude turn submitted, ignoring refused submissions', async () => {
    const submit = (id: string, input: unknown) => ({ type: 'assistant', message: { id: 'm-' + id, content: [{ type: 'tool_use', id, name: 'StructuredOutput', input }] } })
    const refused = (id: string) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content: 'schema' }] } })
    const result = { type: 'result', subtype: 'success', result: '', structured_output: { approved: true }, usage: { input_tokens: 1, output_tokens: 1 } }
    // A placeholder next to the real result (one message, parallel calls): ambiguous.
    expect(parseCliOutput('claude', jsonl({ type: 'assistant', message: { id: 'm', content: [{ type: 'tool_use', id: 'a', name: 'StructuredOutput', input: { summary: 'placeholder', score: 0 } }, { type: 'tool_use', id: 'b', name: 'StructuredOutput', input: { summary: 'real', score: 90 } }] } }, result)).structuredResults).toBe(2)
    // A refused submission corrected by a second one: one result.
    expect(parseCliOutput('claude', jsonl(submit('a', { score: 'x' }), refused('a'), submit('b', { score: 90 }), result)).structuredResults).toBe(1)
    // The same result twice is not ambiguous.
    expect(parseCliOutput('claude', jsonl(submit('a', { score: 90 }), submit('b', { score: 90 }), result)).structuredResults).toBe(1)
    expect(parseCliOutput('claude', jsonl(result)).structuredResults).toBeUndefined()
  })
  it('returns Claude structured output and streams tool activity with short details', async () => {
    const stdout = jsonl(
      { type: 'assistant', session_id: 's1', message: { id: 'one', content: [{ type: 'text', text: 'Reading.' }, { type: 'tool_use', id: 't', name: 'Read', input: { file_path: '/repo/src/very/long/path/'.padEnd(200, 'x') + '/file.ts' } }] } },
      { type: 'result', subtype: 'success', session_id: 's1', result: '{"approved":true}', structured_output: { approved: true, summary: 'ok' }, usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: 0.01 },
    )
    const onEvent = vi.fn()
    const runProcess: CliProcessRunner = async (_invocation, options) => { for (const line of stdout.trim().split('\n')) options.onLine?.(line); return { stdout, stderr: '', exitCode: 0 } }
    const result = await new CliExecutor('claude', { runProcess }).execute(request({ role: 'reviewer', onEvent }))
    expect(result.structured).toEqual({ approved: true, summary: 'ok' })
    expect(result.sessionId).toBe('s1')
    const tool = onEvent.mock.calls.map(call => call[0]).find(event => event.kind === 'tool-start')
    expect(tool.tool).toBe('Read')
    expect(tool.detail.length).toBeLessThanOrEqual(160)
    expect(tool.targetPaths).toEqual(['/repo/src/very/long/path/'.padEnd(200, 'x') + '/file.ts'])
    expect(onEvent.mock.calls.filter(call => call[0].kind === 'text' && call[0].text === '{"approved":true}')).toHaveLength(0)
    expect(cliToolEvents('codex', { type: 'item.started', item: { type: 'command_execution', command: 'npm test' } })).toEqual([{ kind: 'tool-start', tool: 'shell', detail: 'npm test' }])
    expect(cliToolEvents('gemini', { type: 'tool_use', tool_name: 'read_file', parameters: { path: 'a.ts' } })).toEqual([{ kind: 'tool-start', tool: 'read_file', detail: 'a.ts', targetPaths: ['a.ts'] }])
  })
  it('preserves read-only native permissions and Kimi model aliases', () => {
    const input = request({ role: 'reviewer' })
    expect(buildCliInvocation('claude', input).args).toContain('Read,Grep,Glob')
    expect(buildCliInvocation('codex', input).args).toContain('read-only')
    expect(() => buildCliInvocation('gemini', input)).toThrow('--admin-policy')
    expect(buildCliInvocation('gemini', input, { geminiPolicyFile: '/tmp/reviewer.toml' }).args).toContain('plan')
    expect(() => buildCliInvocation('kimi', input)).toThrow('--agent-file')
    const args = buildCliInvocation('kimi', { ...input, model: 'k3' }, { kimiAgentFile: '/tmp/reviewer.md' }).args
    expect(args).toContain('kimi-code/k3')
    expect(args).toContain('--agent-file')
    expect(args).not.toContain('--plan')
  })
  it.each(['claude', 'codex', 'gemini', 'kimi'] as const)('accepts only a valid final %s event and keeps unknown cost unknown', async provider => {
    const runProcess = vi.fn<CliProcessRunner>(async () => ({ stdout: fixtures[provider], stderr: '', exitCode: 0 }))
    const result = await new CliExecutor(provider, { runProcess }).execute(request())
    expect(result.text).toBe('done')
    expect(result.usage.costUsd).toBe(provider === 'claude' ? 0.1 : null)
    if (provider === 'kimi') expect(result.usage.inputTokens).toBeNull()
  })
  it.each(['claude', 'codex', 'gemini', 'kimi'] as const)('runs %s with no total time limit unless the request sets one, keeping the idle timeout', async provider => {
    const runProcess = vi.fn<CliProcessRunner>(async () => ({ stdout: fixtures[provider], stderr: '', exitCode: 0 }))
    await new CliExecutor(provider, { runProcess }).execute(request())
    expect(runProcess.mock.calls[0][1]).toMatchObject({ timeoutMs: 0, idleTimeoutMs: 15 * 60_000 })
    await new CliExecutor(provider, { runProcess }).execute(request({ timeoutMs: 90_000, idleTimeoutMs: 30_000 }))
    expect(runProcess.mock.calls[1][1]).toMatchObject({ timeoutMs: 90_000, idleTimeoutMs: 30_000 })
  })
  it('deduplicates Claude assistant usage and includes cache input without treating internal notifications as completion', () => {
    const assistant = { type: 'assistant', message: { id: 'one', content: [{ type: 'text', text: 'working' }], usage: { input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 8, cache_creation_input_tokens: 2 } } }
    const partial = parseCliOutput('claude', jsonl(assistant, assistant, { type: 'result', origin: { kind: 'task-notification' }, result: '', usage: { input_tokens: 0, output_tokens: 0 } }))
    expect(partial.terminal).toBe(false)
    expect(partial.usage).toEqual({ inputTokens: 20, outputTokens: 3, costUsd: null, uncachedInputTokens: 10, cacheReadInputTokens: 8, cacheWriteInputTokens: 2 })
  })
  it('keeps Gemini progress in events and returns only the chunked final assistant turn after tools', async () => {
    const stdout = readFileSync(new URL('./__fixtures__/gemini-review.jsonl', import.meta.url), 'utf8')
    const onEvent = vi.fn()
    const runProcess: CliProcessRunner = async (invocation, options) => {
      if (invocation.args[0] === '--help') return { stdout: '--admin-policy <path>', stderr: '', exitCode: 0 }
      for (const line of stdout.trim().split('\n')) options.onLine?.(line)
      return { stdout, stderr: '', exitCode: 0 }
    }
    const result = await new CliExecutor('gemini', { runProcess }).execute(request({ role: 'reviewer', onEvent }))
    expect(result.structured).toEqual({ approved: true, summary: 'Verified source' })
    expect(result.text).toBe('{"approved":true,"summary":"Verified source"}')
    expect(onEvent).toHaveBeenCalledWith({ kind: 'text', text: 'I will inspect ' })
    expect(onEvent).toHaveBeenCalledWith({ kind: 'text', text: 'the source first.' })
  })
  it.each(['claude', 'codex', 'kimi'] as const)('keeps the final %s response separate from earlier assistant/tool turns', provider => {
    const final = '{"approved":true}'
    const streams = {
      claude: jsonl({ type: 'assistant', message: { id: 'one', content: [{ type: 'text', text: 'Inspecting source.' }, { type: 'tool_use', id: 'read', name: 'Read', input: { file_path: 'source.ts' } }] } }, { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'read', content: 'source' }] } }, { type: 'assistant', message: { id: 'two', content: [{ type: 'text', text: final }] } }, { type: 'result', subtype: 'success', result: final }),
      codex: jsonl({ type: 'item.completed', item: { id: 'one', type: 'agent_message', text: 'Inspecting source.' } }, { type: 'item.completed', item: { id: 'two', type: 'command_execution', command: 'read source', exit_code: 0 } }, { type: 'item.completed', item: { id: 'three', type: 'agent_message', text: final } }, { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }),
      kimi: jsonl({ role: 'assistant', content: 'Inspecting source.', tool_calls: [{ id: 'read', type: 'function', function: { name: 'Read', arguments: '{"path":"source.ts"}' } }] }, { role: 'tool', tool_call_id: 'read', content: 'source' }, { role: 'assistant', content: [{ type: 'text', text: final }] }, { role: 'meta', type: 'session.resume_hint', session_id: 'kimi-review' }),
    }
    expect(parseCliOutput(provider, streams[provider])).toMatchObject({ text: final, structured: { approved: true }, terminal: true, failed: false })
  })
  it.each(['claude', 'codex', 'gemini', 'kimi'] as const)('does not convert missing terminal output or provider failure into %s success', async provider => {
    const runProcess = vi.fn<CliProcessRunner>(async () => ({ stdout: '{}\n', stderr: 'secret-provider-details', exitCode: 0 }))
    await expect(new CliExecutor(provider, { runProcess }).execute(request())).rejects.toMatchObject({ code: 'incomplete_response' })
    runProcess.mockResolvedValue({ stdout: fixtures[provider], stderr: 'secret-provider-details', exitCode: 1 })
    await expect(new CliExecutor(provider, { runProcess }).execute(request())).rejects.toMatchObject({ code: 'provider_execution_error' })
  })
  it.each([
    ['error_max_turns', 'max_turns', 'its own turn limit'],
    ['error_max_budget_usd', 'cost_budget', 'cost budget'],
    ['error_max_structured_output_retries', 'structured_output_retries', 'structured output retries'],
  ])('preserves Claude termination reason %s and billed usage', async (subtype, code, message) => {
    const runProcess = vi.fn<CliProcessRunner>(async () => ({ stdout: jsonl({ type: 'result', subtype, is_error: true, total_cost_usd: 2.422, usage: { input_tokens: 100, output_tokens: 20 } }), stderr: 'secret-provider-details', exitCode: 1 }))
    await expect(new CliExecutor('claude', { runProcess }).execute(request())).rejects.toMatchObject({ code, message: expect.stringContaining(message), usage: { costUsd: 2.422 } })
  })
  it("keeps Claude's own error sentence from its final result frame (a session limit is then classifiable)", async () => {
    const stdout = jsonl({ type: 'system', subtype: 'init', session_id: 's1' }, { type: 'result', subtype: 'success', is_error: true, num_turns: 1, result: "You've hit your session limit · resets 3am (Europe/Madrid)", total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 } })
    const runProcess = vi.fn<CliProcessRunner>(async () => ({ stdout, stderr: '', exitCode: 1 }))
    const failure = await new CliExecutor('claude', { runProcess }).execute(request()).then(() => { throw new Error('expected a provider failure') }, (error: unknown) => error as AgentExecutionError)
    expect(failure).toMatchObject({ code: 'provider_execution_error', message: expect.stringContaining("You've hit your session limit · resets 3am (Europe/Madrid)") })
    expect(failure.message).not.toContain('did not report a diagnostic')
    expect(classifyFailure({ status: 'failed', error: { code: failure.code, message: failure.message } })).toMatchObject({ kind: 'provider_limit', resetAt: '3am (Europe/Madrid)' })
  })
  it('reports a resumed Claude session without a stored transcript as session_not_found, and only on resume', async () => {
    // Recorded from Claude Code 2.1.309 (`claude -p --resume <unknown id>`).
    const stdout = jsonl({ type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0, session_id: 'gone', total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 }, errors: ['No conversation found with session ID: gone'] })
    const runProcess = vi.fn<CliProcessRunner>(async () => ({ stdout, stderr: 'No conversation found with session ID: gone\n', exitCode: 1 }))
    await expect(new CliExecutor('claude', { runProcess }).execute(request({ role: 'developer', resumeSessionId: 'gone' }))).rejects.toMatchObject({ code: 'session_not_found', usage: { costUsd: 0 } })
    expect(runProcess.mock.calls[0]![0].args.slice(-2)).toEqual(['--resume', 'gone'])
    await expect(new CliExecutor('claude', { runProcess }).execute(request({ role: 'developer' }))).rejects.toMatchObject({ code: 'provider_execution_error' })
  })
  it('names the role, its effective turn ceiling and the fix in a max-turns failure', async () => {
    const runProcess = vi.fn<CliProcessRunner>(async () => ({ stdout: jsonl({ type: 'result', subtype: 'error_max_turns', is_error: true, usage: { input_tokens: 1, output_tokens: 1 } }), stderr: '', exitCode: 1 }))
    await expect(new CliExecutor('claude', { runProcess }).execute(request({ role: 'developer' }))).rejects.toMatchObject({ message: expect.stringMatching(/reached its own turn limit for developer\. Core sets no limit for role developer; check the provider's own configuration and start a new run/) })
    await expect(new CliExecutor('claude', { runProcess }).execute(request({ role: 'developer', maxTurns: 300 }))).rejects.toMatchObject({ message: expect.stringMatching(/limit of 300 turns for developer\. Raise or remove maxTurns for role developer and start a new run/) })
  })
  it('probes Kimi capability without billing and uses a disposable enforced read-only agent when available', async () => {
    const runProcess = vi.fn<CliProcessRunner>(async invocation => {
      if (invocation.args[0] === '--help') return { stdout: '--agent-file <path>', stderr: '', exitCode: 0 }
      const file = invocation.args[invocation.args.indexOf('--agent-file') + 1]
      expect(readFileSync(file, 'utf8')).toContain('tools:\n  - Read\n  - Grep\n  - Glob\nsubagents: []')
      return { stdout: fixtures.kimi, stderr: '', exitCode: 0 }
    })
    expect((await new CliExecutor('kimi', { runProcess }).execute(request({ role: 'reviewer' }))).text).toBe('done')
    expect(runProcess).toHaveBeenCalledTimes(2)
    runProcess.mockResolvedValue({ stdout: '--prompt <prompt>', stderr: '', exitCode: 0 })
    await expect(new CliExecutor('kimi', { runProcess }).execute(request({ role: 'architect' }))).rejects.toMatchObject({ code: 'incomplete_response' })
    expect(runProcess.mock.calls.at(-1)?.[0]).toEqual({ command: 'kimi', args: ['acp'] })
  })
  it('requires Gemini admin policy support before a read-only model invocation', async () => {
    const runProcess = vi.fn<CliProcessRunner>(async () => ({ stdout: '--approval-mode plan', stderr: '', exitCode: 0 }))
    await expect(new CliExecutor('gemini', { runProcess }).execute(request({ role: 'architect' }))).rejects.toMatchObject({ code: 'provider_capability_unsupported' })
    expect(runProcess).toHaveBeenCalledTimes(1)
    expect(runProcess.mock.calls[0][0]).toEqual({ command: 'gemini', args: ['--help'] })
  })
  it.each([false, true])('retains the Gemini policy until the child settles, then cleans it (cancelled=%s)', async cancelled => {
    const input = request({ role: 'reviewer' }), controller = new AbortController()
    let policyFile = '', markStarted!: () => void
    const started = new Promise<void>(resolve => { markStarted = resolve })
    const runProcess: CliProcessRunner = async invocation => {
      if (invocation.args[0] === '--help') return { stdout: '--admin-policy <path>', stderr: '', exitCode: 0 }
      policyFile = invocation.args[invocation.args.indexOf('--admin-policy') + 1]
      expect(readFileSync(policyFile, 'utf8')).toBe(GEMINI_READONLY_POLICY)
      markStarted()
      await new Promise<void>(resolve => controller.signal.addEventListener('abort', () => {
        expect(existsSync(policyFile)).toBe(true)
        resolve()
      }, { once: true }))
      if (cancelled) throw new Error('fixture child terminated')
      return { stdout: fixtures.gemini, stderr: '', exitCode: 0 }
    }
    const running = new CliExecutor('gemini', { runProcess }).execute({ ...input, signal: controller.signal })
    await started
    controller.abort()
    if (cancelled) await expect(running).rejects.toThrow('fixture child terminated')
    else await running
    expect(existsSync(policyFile)).toBe(false)
  })
  it('rejects unsupported strict USD caps before invoking providers and passes the Claude native cap', async () => {
    const runProcess = vi.fn<CliProcessRunner>()
    for (const provider of ['codex', 'gemini', 'kimi'] as const) await expect(new CliExecutor(provider, { runProcess }).execute(request({ maxCostUsd: 1 }))).rejects.toMatchObject({ code: 'cost_limit_unsupported' })
    expect(runProcess).not.toHaveBeenCalled()
    expect(buildCliInvocation('claude', request({ maxCostUsd: 1 })).args).toContain('--max-budget-usd')
  })
  it('stops a provider that exceeds its observable tool/turn limit', async () => {
    const runProcess = vi.fn<CliProcessRunner>(async (_invocation, options) => {
      options.onLine?.('{"role":"assistant","content":"first"}')
      options.onLine?.('{"role":"assistant","content":"second"}')
      return { stdout: fixtures.kimi, stderr: '', exitCode: 0 }
    })
    await expect(new CliExecutor('kimi', { runProcess }).execute(request({ maxTurns: 1 }))).rejects.toMatchObject({ code: 'max_turns' })
  })
})
describe('portable child process transport', () => {
  it('transports Kimi Windows npm prompts over stdin without cmd.exe or escaping changes', () => {
    const input = request(), invocation = buildCliInvocation('kimi', input)
    const launched = windowsKimiInvocation(invocation, {
      env: { Path: 'C:\\Program Files\\nodejs' }, node: 'C:\\Program Files\\nodejs\\node.exe',
      exists: file => file.endsWith('kimi.cmd'), read: () => '"%dp0%\\node_modules\\kimi-code\\cli.js" %*',
    })
    expect(launched.command).toBe('C:\\Program Files\\nodejs\\node.exe')
    expect(launched.args).toContain('C:\\Program Files\\nodejs\\node_modules\\kimi-code\\cli.js')
    expect(launched.args).not.toContain(input.prompt)
    expect(launched.stdin).toBe(input.prompt)
  })
  it('rejects non-standard Windows shell wrappers', () => {
    expect(() => windowsKimiInvocation(buildCliInvocation('kimi', request()), { env: { PATH: 'C:\\bin' }, exists: file => file.endsWith('kimi.cmd'), read: () => '@echo off\nkimi %*' })).toThrow('Unsupported Kimi Windows shim')
  })
  it('starts every agent process headless and transport-clean', () => {
    const env = agentProcessEnvironment({ PATH: '/bin', CLAUDECODE: '1' }, 'darwin', () => null)
    expect(env).toMatchObject({ PATH: '/bin', SPECRAILS_HEADLESS: '1', BROWSER: 'none' })
    expect(env.CLAUDECODE).toBeUndefined()
    expect(agentProcessEnvironment({ SPECRAILS_HEADLESS: '0' }, 'darwin', () => null)).toEqual({ SPECRAILS_HEADLESS: '0' })
  })
  it('gives agents the login-shell PATH verification uses, so both find the same Node', () => {
    const env = agentProcessEnvironment({ PATH: '/bundle/node/bin:/usr/bin', SHELL: '/bin/zsh' }, 'darwin', () => '/opt/homebrew/bin:/usr/bin')
    expect(env.PATH).toBe('/opt/homebrew/bin:/usr/bin:/bundle/node/bin')
    expect(agentProcessEnvironment({ PATH: '/bundle/node/bin', SPECRAILS_PROJECT_LOGIN_PATH: '0' }, 'darwin', () => '/opt/homebrew/bin').PATH).toBe('/bundle/node/bin')
  })
  it('normalizes Windows env keys and preserves the actual system directory', () => {
    expect(cliProcessEnvironment({ SYSTEMROOT: 'D:\\Win', ComSpec: 'D:\\Win\\System32\\cmd.exe', CLAUDECODE: '1' }, 'win32')).toEqual({ SystemRoot: 'D:\\Win', windir: 'D:\\Win', ComSpec: 'D:\\Win\\System32\\cmd.exe' })
  })
  it.each([
    { Path: 'C:\\old', PATH: 'C:\\new' },
    { PATH: 'C:\\old', Path: 'C:\\new' },
  ])('uses the last Windows PATH overlay consistently for Kimi and child spawning', original => {
    const env = cliProcessEnvironment(original, 'win32')
    expect(Object.keys(env).filter(key => key.toLowerCase() === 'path')).toEqual(['PATH'])
    expect(env.PATH).toBe('C:\\new')
    const launched = windowsKimiInvocation(buildCliInvocation('kimi', request()), {
      env, exists: file => file === 'C:\\new\\kimi.exe',
    })
    expect(launched.command).toBe('C:\\new\\kimi.exe')
  })
  it('preserves UTF-8 stdin and multiline arguments for real native children in a path with spaces', async () => {
    const input = request()
    const output = await runCliProcess({ command: process.execPath, args: ['-e', 'process.stdin.pipe(process.stdout)'], stdin: input.prompt + '\n¡hola! 日本語' }, { cwd: input.cwd, timeoutMs: 5000 })
    expect(output).toMatchObject({ exitCode: 0, stdout: input.prompt + '\n¡hola! 日本語' })
  })
  it('keeps explicitly untimed children alive until completion or cancellation', async () => {
    const input = request()
    const completed = await runCliProcess({ command: process.execPath, args: ['-e', "setTimeout(() => process.stdout.write('done'), 40)"] }, { cwd: input.cwd, timeoutMs: 0, idleTimeoutMs: 0 })
    expect(completed).toMatchObject({ exitCode: 0, stdout: 'done' })
    const controller = new AbortController()
    const pending = runCliProcess({ command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'] }, { cwd: input.cwd, timeoutMs: 0, idleTimeoutMs: 0, signal: controller.signal })
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'aborted' })
  })
  it.each([-1, 0.5, NaN, Infinity, 2_147_483_648])('rejects invalid timer %s before launching a child', async timeoutMs => {
    await expect(runCliProcess({ command: 'must-not-launch', args: [] }, { cwd: request().cwd, timeoutMs })).rejects.toMatchObject({ code: 'invalid_limit' })
  })
  it('waits for a hung owned child to terminate on timeout and cancellation', async () => {
    const input = request(), invocation = { command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'] }
    await expect(runCliProcess(invocation, { cwd: input.cwd, timeoutMs: 30 })).rejects.toMatchObject({ code: 'timeout' })
    const controller = new AbortController()
    const pending = runCliProcess(invocation, { cwd: input.cwd, timeoutMs: 5000, signal: controller.signal })
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'aborted' })
  })
})

describe('Claude Opus generation', () => {
  it.each(['architect', 'developer', 'reviewer'] as const)('pins the alias for %s, including resumed invocations', role => {
    for (const resumeSessionId of [undefined, 'existing-session']) {
      const args = buildCliInvocation('claude', request({ role, model: 'opus', resumeSessionId })).args
      expect(args[args.indexOf('--model') + 1]).toBe('claude-opus-5-5')
    }
  })
  it.each(['claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5', 'claude-sonnet-5', 'custom-model'])('preserves explicit choice %s', model => {
    const args = buildCliInvocation('claude', request({ model })).args
    expect(args[args.indexOf('--model') + 1]).toBe(model)
  })
  it('does not interpret another provider model as a Claude alias', () => {
    const args = buildCliInvocation('codex', request({ model: 'opus' })).args
    expect(args[args.indexOf('--model') + 1]).toBe('opus')
  })
})


it('preserves every built-in argv byte against the C0 baseline', () => {
  const baseline = JSON.parse(readFileSync(new URL('./__fixtures__/builtin-cli-invocations.json', import.meta.url), 'utf8')) as { sourceCommit: string; fixtures: Array<{ provider: CliProvider; request: AgentRequest; options: { geminiPolicyFile?: string; kimiAgentFile?: string }; invocation: unknown }> }
  expect(baseline.sourceCommit).toBe('6ab6b3ce')
  expect(baseline.fixtures).toHaveLength(12)
  for (const fixture of baseline.fixtures) expect(buildCliInvocation(fixture.provider, fixture.request, fixture.options), `${fixture.provider}/${fixture.request.role}`).toEqual(fixture.invocation)
})

describe('turn limits', () => {
  it('passes no --max-turns when the role sets no maxTurns, and the configured value when it does', () => {
    expect(buildCliInvocation('claude', request({ role: 'developer' })).args).not.toContain('--max-turns')
    const args = buildCliInvocation('claude', request({ role: 'developer', maxTurns: 450 })).args
    expect(args[args.indexOf('--max-turns') + 1]).toBe('450')
  })
  it('does not stop an unlimited Codex run however many tool events it streams', async () => {
    const events = Array.from({ length: 150 }, (_, index) => ({ type: 'item.completed', item: { id: `cmd-${index}`, type: 'command_execution', command: 'true', exit_code: 0 } }))
    const stdout = jsonl(...events, { type: 'item.completed', item: { id: 'final', type: 'agent_message', text: 'done' } }, { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } })
    const runProcess = vi.fn<CliProcessRunner>(async (_invocation, options) => { for (const line of stdout.trim().split('\n')) options.onLine?.(line); return { stdout, stderr: '', exitCode: 0 } })
    await expect(new CliExecutor('codex', { runProcess }).execute(request({ role: 'developer' }))).resolves.toMatchObject({ text: 'done' })
    await expect(new CliExecutor('codex', { runProcess }).execute(request({ role: 'developer', maxTurns: 100 }))).rejects.toMatchObject({ code: 'max_turns' })
  })
})

describe('Claude Sonnet generation', () => {
  it.each(['architect', 'developer', 'reviewer'] as const)('pins Sonnet 5.5 for %s, including resumed invocations', role => {
    for (const resumeSessionId of [undefined, 'existing-session']) {
      const args = buildCliInvocation('claude', request({ role, model: 'sonnet', resumeSessionId })).args
      expect(args[args.indexOf('--model') + 1]).toBe('claude-sonnet-5-5')
    }
  })
  it('pins Haiku 5.5 for the haiku alias', () => {
    const args = buildCliInvocation('claude', request({ model: 'haiku' })).args
    expect(args[args.indexOf('--model') + 1]).toBe('claude-haiku-5-5')
  })
  it('pins Fable 5.1 for the fable alias and keeps an explicit Fable 5 id', () => {
    const pinned = buildCliInvocation('claude', request({ model: 'fable' })).args
    expect(pinned[pinned.indexOf('--model') + 1]).toBe('claude-fable-5-1')
    const explicit = buildCliInvocation('claude', request({ model: 'claude-fable-5' })).args
    expect(explicit[explicit.indexOf('--model') + 1]).toBe('claude-fable-5')
  })
})

describe('Claude usage limits in CLI runs', () => {
  const limitEvent = (status: string) => ({ type: 'rate_limit_event', rate_limit_info: { status, resetsAt: 1791368400, rateLimitType: 'five_hour', unifiedWindows: { five_hour: { utilization: status === 'rejected' ? 1 : 0.82, resetsAt: 1791368400 } } } })
  const streaming = (stdout: string, exitCode: number): CliProcessRunner => async (_invocation, options) => {
    for (const line of stdout.split('\n').filter(Boolean)) options.onLine?.(line)
    return { stdout, stderr: '', exitCode }
  }

  it('reports each usage-limit state as a rate-limit agent event', async () => {
    const events: unknown[] = []
    const stdout = jsonl(limitEvent('allowed_warning'), ...fixtures.claude.trim().split('\n').map(line => JSON.parse(line)))
    await new CliExecutor('claude', { runProcess: streaming(stdout, 0) }).execute(request({ onEvent: event => events.push(event) }))
    expect(events).toContainEqual({ kind: 'rate-limit', provider: 'claude', rateLimit: expect.objectContaining({ status: 'allowed_warning', utilization: 0.82, resetsAt: new Date(1791368400_000).toISOString() }) })
  })

  it('fails a refused invocation with the typed provider_limit code and the ISO reset', async () => {
    const stdout = jsonl(limitEvent('rejected'), { type: 'result', subtype: 'success', is_error: true, result: "You've hit your session limit · resets 3am (Europe/Madrid)" })
    const failure = new CliExecutor('claude', { runProcess: streaming(stdout, 1) }).execute(request())
    await expect(failure).rejects.toMatchObject({ code: 'provider_limit', message: expect.stringContaining(`usage limit reached (five_hour window, resets ${new Date(1791368400_000).toISOString()})`) })
  })
})

describe('launch retry (capability launchRetry): one policy, owned by the executor', () => {
  const died = (stderr = '', exitCode = 1, stdout = '') => ({ stdout, stderr, exitCode })
  const fast = { transientRetryDelaysMs: [1, 1] as const, launchRetry: true }

  it('reads "no work" from the invocation record, not from the error text', () => {
    const nothing = { exitCode: 1, turns: 0, toolCalls: 0, replyChunks: 0, outputTokens: null, reportedFailure: false, terminal: false }
    expect(failedBeforeWork(nothing)).toBe(true)
    expect(diedAtLaunch(nothing)).toBe(true)
    // Any sign of work, or a clean exit, is not a launch failure.
    for (const work of [{ turns: 1 }, { toolCalls: 1 }, { replyChunks: 1 }, { outputTokens: 12 }, { exitCode: 0 }]) expect(failedBeforeWork({ ...nothing, ...work })).toBe(false)
    expect(failedBeforeWork({ ...nothing, outputTokens: 0 })).toBe(true)
    // The provider said why in its own protocol: that is its answer, not a process that died.
    expect(diedAtLaunch({ ...nothing, reportedFailure: true })).toBe(false)
    expect(diedAtLaunch({ ...nothing, terminal: true })).toBe(false)
    expect(TRANSIENT_RETRY_DELAYS_MS).toEqual([15_000, 45_000])
  })

  it.each(['claude', 'codex', 'gemini', 'kimi'] as const)('re-runs a %s process that died before any work, for a write role too, then succeeds', async provider => {
    const runProcess = vi.fn<CliProcessRunner>(async (invocation) => {
      // Capability probes of the read-only transports are not role invocations.
      if (invocation.args.includes('--help')) return { stdout: '--admin-policy --agent-file', stderr: '', exitCode: 0 }
      return died()
    })
    let launches = 0
    const runner: CliProcessRunner = async (invocation, options) => {
      if (invocation.args.includes('--help')) return runProcess(invocation, options)
      return ++launches === 1 ? runProcess(invocation, options) : { stdout: fixtures[provider], stderr: '', exitCode: 0 }
    }
    const events: Array<{ kind: string; text?: string }> = []
    const result = await new CliExecutor(provider, { runProcess: runner, ...fast }).execute(request({ role: 'developer', onEvent: event => events.push(event) }))
    expect(result.text).toBe('done')
    expect(launches).toBe(2)
    expect(events).toContainEqual(expect.objectContaining({ kind: 'text', text: expect.stringContaining(`${provider} stopped before doing any work (exit 1, no diagnostic); launch retry 1 of 2`) }))
  })

  it('types a launch that keeps failing as launch_failed after exactly two retries, with the message older readers know', async () => {
    const runProcess = vi.fn<CliProcessRunner>(async () => died())
    const error = await new CliExecutor('claude', { runProcess, ...fast }).execute(request()).catch((caught: unknown) => caught)
    expect(runProcess).toHaveBeenCalledTimes(3)
    expect(error).toBeInstanceOf(AgentExecutionError)
    expect(error).toMatchObject({ code: 'launch_failed', message: 'claude execution failed (exit 1). The provider did not report a diagnostic.' })
    const signals = { status: 'failed', recentFailures: [{ nodePath: 'architect', status: 'failed', attempt: 1, error: { code: 'launch_failed', message: (error as Error).message } }] }
    // An older host still reads the version-4 family; a newer one reads the typed cause.
    expect(classifyFailure(signals)).toMatchObject({ kind: 'crash', resumablePhase: 'architect', code: 'launch_failed', retryable: true, actor: 'provider' })
    expect(classifyStop(signals)).toMatchObject({ code: 'launch_failed', nodeId: 'architect', attempt: 1 })
  })

  it('re-runs a Codex start whose only diagnostic is the project-configuration warning (the bridge handshake failed behind it)', async () => {
    const warning = 'warning: Untrusted project-local configuration is disabled. Run `codex exec --trust` to enable it.\nError: MCP client for `specrails_openspec` failed to start: handshake failed'
    const runProcess = vi.fn<CliProcessRunner>().mockResolvedValueOnce(died(warning)).mockResolvedValueOnce({ stdout: fixtures.codex, stderr: '', exitCode: 0 })
    await expect(new CliExecutor('codex', { runProcess, ...fast }).execute(request())).resolves.toMatchObject({ text: 'done' })
    expect(runProcess).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['a signed-out CLI', 'Not logged in · Please run /login', 'provider_auth'],
    ['an untrusted project configuration', 'Untrusted project-local configuration is disabled. Run `codex exec --trust` to enable it.', 'provider_configuration'],
    ['a missing key', 'Error: MOONSHOT_API_KEY is not set', 'provider_configuration'],
  ] as const)('never waits for %s: it would fail the same way, later', async (_name, stderr, code) => {
    const runProcess = vi.fn<CliProcessRunner>(async () => died(stderr))
    const error = await new CliExecutor('codex', { runProcess, ...fast }).execute(request()).catch((caught: unknown) => caught)
    expect(runProcess).toHaveBeenCalledTimes(1)
    expect(error).toMatchObject({ code })
    expect(classifyStop({ status: 'failed', error: { code, message: (error as Error).message } })).toMatchObject({ code, retryable: false, actor: 'person' })
  })

  it('never waits for a usage limit the provider only words, and keeps the code its readers match', async () => {
    const runProcess = vi.fn<CliProcessRunner>(async () => died("You've hit your usage limit. Try again at 3am."))
    const error = await new CliExecutor('codex', { runProcess, ...fast }).execute(request()).catch((caught: unknown) => caught) as AgentExecutionError
    expect(runProcess).toHaveBeenCalledTimes(1)
    expect(error.code).toBe('provider_execution_error')
    expect(isProviderLimitError(error.code, error.message)).toBe(true)
    expect(classifyStop({ status: 'interrupted', error: { code: error.code, message: error.message } })).toMatchObject({ code: 'provider_limit', retryable: true })
  })

  it('never re-runs an invocation whose tool call had started, whatever it says afterwards', async () => {
    const runProcess = vi.fn<CliProcessRunner>(async (_invocation, options) => {
      options.onLine?.(JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command: 'npm run migrate' } }))
      return died('', 1)
    })
    await expect(new CliExecutor('codex', { runProcess, ...fast }).execute(request())).rejects.toMatchObject({ code: 'provider_execution_error' })
    expect(runProcess).toHaveBeenCalledTimes(1)
    // The same for an outage sentence: a started tool call may have written something.
    const outage = vi.fn<CliProcessRunner>(async (_invocation, options) => {
      options.onLine?.(JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command: 'npm run migrate' } }))
      return { stdout: jsonl({ type: 'turn.failed', error: { message: 'stream disconnected before completion' } }), stderr: '', exitCode: 1 }
    })
    await expect(new CliExecutor('codex', { runProcess: outage, ...fast }).execute(request())).rejects.toMatchObject({ code: 'provider_unavailable' })
    expect(outage).toHaveBeenCalledTimes(1)
  })

  it('does not treat a failure the provider reported in its protocol as a launch failure', async () => {
    const reported = vi.fn<CliProcessRunner>(async () => ({ stdout: jsonl({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Tool permission denied' }), stderr: '', exitCode: 1 }))
    await expect(new CliExecutor('claude', { runProcess: reported, ...fast }).execute(request())).rejects.toMatchObject({ code: 'provider_execution_error' })
    expect(reported).toHaveBeenCalledTimes(1)
  })

  it('is opt-in: an executor that was not asked for it fails a dead launch at once, with the earlier code', async () => {
    const runProcess = vi.fn<CliProcessRunner>(async () => died())
    await expect(new CliExecutor('claude', { runProcess, transientRetryDelaysMs: [1, 1] }).execute(request())).rejects.toMatchObject({ code: 'provider_execution_error' })
    expect(runProcess).toHaveBeenCalledTimes(1)
  })

  it('keeps only the outage retry when the launch retry is switched off', async () => {
    const runProcess = vi.fn<CliProcessRunner>(async () => died())
    await expect(new CliExecutor('claude', { runProcess, ...fast, launchRetry: false }).execute(request())).rejects.toMatchObject({ code: 'provider_execution_error' })
    expect(runProcess).toHaveBeenCalledTimes(1)
    const outage = vi.fn<CliProcessRunner>(async () => ({ stdout: jsonl({ type: 'turn.failed', error: { message: 'workspace routing discovery failed' } }), stderr: '', exitCode: 1 }))
    await expect(new CliExecutor('codex', { runProcess: outage, ...fast, launchRetry: false }).execute(request())).rejects.toMatchObject({ code: 'provider_unavailable' })
    expect(outage).toHaveBeenCalledTimes(3)
  })

  it('stops waiting for a launch retry when the run is cancelled', async () => {
    const controller = new AbortController()
    const runProcess = vi.fn<CliProcessRunner>(async () => { setTimeout(() => controller.abort(), 5); return died() })
    await expect(new CliExecutor('claude', { runProcess, transientRetryDelaysMs: [60_000], launchRetry: true }).execute(request({ signal: controller.signal }))).rejects.toMatchObject({ code: 'aborted' })
    expect(runProcess).toHaveBeenCalledTimes(1)
  })

  it('keeps the typed limit of a turn a time or output limit ended', async () => {
    const limit = { reason: 'tool_idle_timeout' as const, limitMs: 900_000, suspendedMs: 0, suspensions: 0, toolInFlight: true }
    const runProcess: CliProcessRunner = async () => { throw new AgentLimitError('Agent produced no output for 900000 ms (idle timeout)', 'idle_timeout', limit) }
    const error = await new CliExecutor('claude', { runProcess }).execute(request()).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ code: 'idle_timeout' })
    expect(limitStopOf(error)).toEqual(limit)
  })
})

describe('opt-in wiring of the executor (capabilities launchRetry and toolIdleWindow)', () => {
  const config = (resilience?: Record<string, boolean>) => ({ schemaVersion: 1 as const, enabled: true, providers: [{ id: 'claude', kind: 'cli' as const, cli: 'claude' as const }],
    agents: { architect: { provider: 'claude' }, developer: { provider: 'claude' }, reviewer: { provider: 'claude' } }, verification: [], ...(resilience ? { resilience } : {}) })

  it('gives the registry the launch retry only when the run configuration asks for it', async () => {
    for (const [resilience, launches, code] of [[undefined, 1, 'provider_execution_error'], [{ launchRetry: false }, 1, 'provider_execution_error'], [{ structuredReemit: true }, 1, 'provider_execution_error'], [{ launchRetry: true }, 3, 'launch_failed']] as const) {
      const runProcess = vi.fn<CliProcessRunner>(async () => ({ stdout: '', stderr: '', exitCode: 1 }))
      const registry = createExecutorRegistry(config(resilience), { cli: { runProcess, transientRetryDelaysMs: [1, 1] } })
      await expect(registry.get('claude').execute(request())).rejects.toMatchObject({ code })
      expect(runProcess).toHaveBeenCalledTimes(launches)
    }
  })

  it('installs no tool tracking and no tool window unless the request carries one', async () => {
    const seen: Array<Parameters<CliProcessRunner>[1]> = []
    const runProcess: CliProcessRunner = async (_invocation, options) => { seen.push(options); return { stdout: fixtures.claude, stderr: '', exitCode: 0 } }
    await new CliExecutor('claude', { runProcess }).execute(request())
    expect(seen[0]).not.toHaveProperty('liveness')
    expect(seen[0]).not.toHaveProperty('toolIdleTimeoutMs')
    expect(seen[0]!.idleTimeoutMs).toBe(15 * 60_000)
  })

  it('marks each tool call the stream announces when the request carries a tool window', async () => {
    let started = 0
    const tool = { type: 'assistant', message: { id: 'tool', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] } }
    const runProcess: CliProcessRunner = async (_invocation, options) => {
      expect(options.toolIdleTimeoutMs).toBe(17 * 60_000)
      options.liveness!({ toolStarted: () => { started++ }, activity: () => {} })
      for (const line of (jsonl(tool) + fixtures.claude).trim().split('\n')) options.onLine?.(line)
      return { stdout: jsonl(tool) + fixtures.claude, stderr: '', exitCode: 0 }
    }
    await expect(new CliExecutor('claude', { runProcess }).execute(request({ toolIdleTimeoutMs: 17 * 60_000 }))).resolves.toMatchObject({ text: 'done' })
    expect(started).toBe(1)
  })

  it('says a resume after machine sleep in the role log without failing the turn', async () => {
    const texts: string[] = []
    const runProcess: CliProcessRunner = async (_invocation, options) => {
      options.onLimitEvent?.({ type: 'suspended_resume', gapMs: 8 * 60_000, suspendedMs: 8 * 60_000, suspensions: 1 })
      return { stdout: fixtures.claude, stderr: '', exitCode: 0 }
    }
    await expect(new CliExecutor('claude', { runProcess }).execute(request({ onEvent: event => { if (event.kind === 'text') texts.push(event.text ?? '') } }))).resolves.toMatchObject({ text: 'done' })
    expect(texts.join('')).toContain('suspended for about 8 min')
  })

  it('rejects a malformed tool window like any other limit', async () => {
    const runProcess = vi.fn<CliProcessRunner>(async () => ({ stdout: fixtures.claude, stderr: '', exitCode: 0 }))
    const registry = createExecutorRegistry(config(), { cli: { runProcess } })
    await expect(registry.execute('claude', request({ toolIdleTimeoutMs: -1 }))).rejects.toMatchObject({ code: 'invalid_limit' })
    expect(runProcess).not.toHaveBeenCalled()
  })
})

describe('Codex structured output on a resumed turn (capability schemaOnResume)', () => {
  const RESUME_HELP = 'Usage: codex exec resume [OPTIONS] [SESSION_ID] [PROMPT]\n  --json --config --model --skip-git-repo-check'
  function codex(resumeHelp: string) {
    const launches: Array<{ args: string[]; schema?: unknown }> = []
    const runProcess: CliProcessRunner = async invocation => {
      if (invocation.args[0] === '--help') return { stdout: 'Usage: codex [OPTIONS]\n  -c, --config <key=value>', stderr: '', exitCode: 0 }
      if (invocation.args.join(' ') === 'exec resume --help') return { stdout: resumeHelp, stderr: '', exitCode: 0 }
      if (invocation.args[0] === 'debug' || invocation.args[0] === '--version') return { stdout: '', stderr: 'unsupported', exitCode: 2 }
      const index = invocation.args.indexOf('--output-schema')
      launches.push({ args: invocation.args, ...(index >= 0 ? { schema: JSON.parse(readFileSync(invocation.args[index + 1]!, 'utf8')) } : {}) })
      return { stdout: jsonl({ type: 'item.completed', item: { type: 'agent_message', text: '{"approved":true}' } }, { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }), stderr: '', exitCode: 0 }
    }
    const home = mkdtempSync(path.join(tmpdir(), 'codex-home-')); temporary.push(home)
    return { launches, executor: new CliExecutor('codex', { runProcess, env: { PATH: '/nowhere', HOME: home } }) }
  }
  const outputSchema = { type: 'object', required: ['approved'], properties: { approved: { type: 'boolean' }, note: { type: 'string' } } }

  it('passes the schema on resume when the installed CLI lists the flag', async () => {
    const { launches, executor } = codex(RESUME_HELP + ' --output-schema <FILE>')
    const result = await executor.execute(request({ role: 'reviewer', outputSchema, resumeSessionId: 'thread-1' }))
    expect(result.structured).toEqual({ approved: true })
    const args = launches[0]!.args
    expect(args.slice(0, 2)).toEqual(['exec', 'resume'])
    // The flag precedes the positional session id and prompt marker.
    expect(args.indexOf('--output-schema')).toBeLessThan(args.indexOf('thread-1'))
    expect(args.slice(-2)).toEqual(['thread-1', '-'])
    // Codex strict output: every key required, optional ones nullable.
    expect(launches[0]!.schema).toMatchObject({ required: ['approved', 'note'], additionalProperties: false })
  })

  it('resumes unconstrained, as before, when the installed CLI lacks the flag or cannot be probed', async () => {
    for (const help of [RESUME_HELP, 'error: unrecognized subcommand']) {
      const { launches, executor } = codex(help)
      await executor.execute(request({ role: 'reviewer', outputSchema, resumeSessionId: 'thread-1' }))
      expect(launches[0]!.args).not.toContain('--output-schema')
      expect(launches[0]!.args.slice(0, 2)).toEqual(['exec', 'resume'])
    }
  })

  it('still constrains a fresh turn whatever the resume transport supports', async () => {
    const { launches, executor } = codex(RESUME_HELP)
    await executor.execute(request({ role: 'reviewer', outputSchema }))
    expect(launches[0]!.args).toContain('--output-schema')
    expect(launches[0]!.args[1]).not.toBe('resume')
  })

  it('builds the resume argv with and without a schema file', () => {
    const base = { role: 'reviewer', cwd: '/repo', allowedRoots: ['/repo'], prompt: 'Review', resumeSessionId: 'thread-9' } as AgentRequest
    expect(buildCliInvocation('codex', base, { codexSchemaFile: '/tmp/schema.json' }).args.slice(-4)).toEqual(['--output-schema', '/tmp/schema.json', 'thread-9', '-'])
    expect(buildCliInvocation('codex', base).args).not.toContain('--output-schema')
  })
})

describe('what the turn record keeps of a tool result', () => {
  const big = 'A'.repeat(3 * 1024 * 1024)

  it('cuts the bytes of a file the agent opened to their first characters and their size, and keeps what identifies the result', () => {
    const line = JSON.stringify({ type: 'user', session_id: 's1', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', is_error: false, content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: big } }] }] } })
    const kept = retainedStreamLine('claude', line)
    expect(kept.length).toBeLessThan(2_000)
    const event = JSON.parse(kept)
    expect(event.session_id).toBe('s1')
    expect(event.message.content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'toolu_1', is_error: false })
    expect(event.message.content[0].content[0].source.data).toMatch(new RegExp(`^A{256}… \\[${big.length} characters not kept in the turn record\\]$`))
    // The parser reads the shortened record as it read the whole one.
    expect(parseCliOutput('claude', kept).failed).toBe(false)
  })

  it('never touches the model\'s own words, the turn\'s result, a short line or a line it cannot read', () => {
    for (const event of [
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: big }] } },
      { type: 'result', subtype: 'success', result: big, structured_output: { design: big } },
    ]) { const line = JSON.stringify(event); expect(retainedStreamLine('claude', line)).toBe(line) }
    const short = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'x'.repeat(TOOL_PAYLOAD_STRING_CHARS * 2) }] } })
    expect(retainedStreamLine('claude', short)).toBe(short)
    expect(retainedStreamLine('claude', big)).toBe(big)
  })

  it('knows each provider\'s tool results', () => {
    const codexTool = JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', id: 'i1', aggregated_output: big } })
    expect(retainedStreamLine('codex', codexTool).length).toBeLessThan(1_000)
    const codexWords = JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: big } })
    expect(retainedStreamLine('codex', codexWords)).toBe(codexWords)
    expect(retainedStreamLine('gemini', JSON.stringify({ type: 'tool_result', tool_id: 'g1', output: big })).length).toBeLessThan(1_000)
    const geminiWords = JSON.stringify({ type: 'message', role: 'assistant', content: big })
    expect(retainedStreamLine('gemini', geminiWords)).toBe(geminiWords)
    expect(retainedStreamLine('kimi', JSON.stringify({ role: 'tool', content: big })).length).toBeLessThan(1_000)
  })

  it('lets a real turn that opened many large images complete, with its result and usage read as usual', async () => {
    const script = `
      const data = 'A'.repeat(3 * 1024 * 1024)
      const out = event => new Promise(resolve => process.stdout.write(JSON.stringify(event) + '\\n', resolve))
      ;(async () => {
        await out({ type: 'system', subtype: 'init', session_id: 'session-1' })
        for (let index = 0; index < 6; index++) {
          await out({ type: 'assistant', message: { id: 'm' + index, content: [{ type: 'tool_use', id: 't' + index, name: 'Read', input: { file_path: 'art/' + index + '.png' } }], usage: { input_tokens: 10, output_tokens: 2 } } })
          await out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't' + index, content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data } }] }] } })
        }
        await out({ type: 'assistant', message: { id: 'last', content: [{ type: 'text', text: 'derived' }], usage: { input_tokens: 10, output_tokens: 2 } } })
        await out({ type: 'result', subtype: 'success', is_error: false, result: 'derived', session_id: 'session-1', usage: { input_tokens: 70, output_tokens: 14 } })
      })()`
    const runProcess: CliProcessRunner = (_invocation, options) => runCliProcess({ command: process.execPath, args: ['-e', script] }, options)
    const tools: string[] = []
    const result = await new CliExecutor('claude', { runProcess }).execute({ ...request(), onEvent: event => { if (event.kind === 'tool-start') tools.push(String(event.tool)) } })
    expect(result.text).toBe('derived')
    expect(tools).toHaveLength(6)
  }, 60_000)
})

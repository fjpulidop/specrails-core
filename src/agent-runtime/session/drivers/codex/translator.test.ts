import { describe, expect, it } from 'vitest'

import { CodexTranslator } from './translator.js'

// Shape of a codex-cli 0.160.1 `imageGeneration` ThreadItem (app-server v2 schema).
const imageItem = (overrides: Record<string, unknown> = {}) => ({
  type: 'imageGeneration',
  id: 'exec-img-1',
  status: 'completed',
  revisedPrompt: 'Planet Earth seen from space',
  result: 'iVBORw0KGgo'.repeat(10_000),
  savedPath: '/Users/me/.codex/generated_images/thread-1/exec-img-1.png',
  transparentBackground: false,
  failure: null,
  ...overrides,
})

function rootTurn(): CodexTranslator {
  const translator = new CodexTranslator()
  translator.setRoot('thread-1', 'gpt')
  translator.noteTurnRequested('in-1')
  translator.notification('turn/started', { threadId: 'thread-1', turn: { id: 'turn-1' } })
  return translator
}

describe('CodexTranslator imageGeneration items', () => {
  it('reports a generated image by path with a tool activity, never the inline base64', () => {
    const translator = rootTurn()
    const started = translator.notification('item/started', { threadId: 'thread-1', item: imageItem({ status: 'inProgress', result: '', savedPath: null }) })
    const completed = translator.notification('item/completed', { threadId: 'thread-1', item: imageItem() })

    expect(started).toEqual([{ kind: 'turn.tool', toolUseId: 'exec-img-1', name: 'imageGeneration', phase: 'started', input: 'Planet Earth seen from space' }])
    expect(completed).toEqual([
      { kind: 'turn.tool', toolUseId: 'exec-img-1', name: 'imageGeneration', phase: 'completed', output: '/Users/me/.codex/generated_images/thread-1/exec-img-1.png' },
      { kind: 'turn.image', imageId: 'exec-img-1', path: '/Users/me/.codex/generated_images/thread-1/exec-img-1.png', mimeType: 'image/png', prompt: 'Planet Earth seen from space' },
    ])
    expect(JSON.stringify(completed)).not.toContain('iVBORw0KGgo')
    // A repeated completion is ignored.
    expect(translator.notification('item/completed', { threadId: 'thread-1', item: imageItem() })).toEqual([])
  })

  it('reports a failed generation as a failed tool call and no image', () => {
    const translator = rootTurn()
    const events = translator.notification('item/completed', { threadId: 'thread-1', item: imageItem({ status: 'failed', savedPath: null, failure: { message: 'blocked' } }) })
    expect(events).toEqual([
      { kind: 'turn.tool', toolUseId: 'exec-img-1', name: 'imageGeneration', phase: 'started', input: 'Planet Earth seen from space' },
      { kind: 'turn.tool', toolUseId: 'exec-img-1', name: 'imageGeneration', phase: 'completed', output: '{"message":"blocked"}', isError: true },
    ])
  })

  it('infers the MIME type from the saved file extension', () => {
    const translator = rootTurn()
    const events = translator.notification('item/completed', { threadId: 'thread-1', item: imageItem({ savedPath: '/tmp/x/photo.JPG' }) })
    expect(events.find((event) => event.kind === 'turn.image')).toMatchObject({ mimeType: 'image/jpeg' })
  })
})

describe('CodexTranslator text', () => {
  const piece = (translator: CodexTranslator, threadId: string, itemId: string, delta: string) =>
    translator.notification('item/agentMessage/delta', { threadId, turnId: 'turn-1', itemId, delta })
  const whole = (translator: CodexTranslator, threadId: string, itemId: string, text: string) =>
    translator.notification('item/completed', { threadId, item: { type: 'agentMessage', id: itemId, text, phase: 'commentary' } })

  it('gives the pieces of a message with its id, and says when it is complete', () => {
    const translator = rootTurn()
    expect([...piece(translator, 'thread-1', 'msg-1', 'It opens '), ...piece(translator, 'thread-1', 'msg-1', 'at nine.')]).toEqual([
      { kind: 'turn.output', channel: 'text', delta: 'It opens ', messageId: 'msg-1' },
      { kind: 'turn.output', channel: 'text', delta: 'at nine.', messageId: 'msg-1' },
    ])
    expect(whole(translator, 'thread-1', 'msg-1', 'It opens at nine.')).toEqual([{ kind: 'turn.output', channel: 'text', delta: '', messageId: 'msg-1', ended: true }])
    // The turn lists its messages again.
    expect(whole(translator, 'thread-1', 'msg-1', 'It opens at nine.')).toEqual([])
  })

  it('gives what was not streamed of a message when it is complete', () => {
    const translator = rootTurn()
    piece(translator, 'thread-1', 'msg-1', 'It opens ')
    expect(whole(translator, 'thread-1', 'msg-1', 'It opens at nine.')).toEqual([{ kind: 'turn.output', channel: 'text', delta: 'at nine.', messageId: 'msg-1', ended: true }])
    expect(whole(translator, 'thread-1', 'msg-2', 'It closes at six.')).toEqual([{ kind: 'turn.output', channel: 'text', delta: 'It closes at six.', messageId: 'msg-2', ended: true }])
    expect(whole(translator, 'thread-1', 'msg-3', '')).toEqual([])
  })

  it('says when a message of a child thread is complete', () => {
    const translator = rootTurn()
    translator.notification('item/completed', { threadId: 'thread-1', item: { type: 'subAgentActivity', id: 'activity-1', kind: 'started', agentThreadId: 'child-1', agentPath: '/root/reader' } })
    expect(piece(translator, 'child-1', 'msg-1', 'It opens ')).toEqual([{ kind: 'subagent.output', subagentId: 'child-1', channel: 'text', delta: 'It opens ' }])
    expect(whole(translator, 'child-1', 'msg-1', 'It opens at nine.')).toEqual([{ kind: 'subagent.output', subagentId: 'child-1', channel: 'text', delta: 'at nine.', ended: true }])
  })
})

describe('CodexTranslator tool outputs', () => {
  it('shortens a long one, without the beginning of a secret where it is', () => {
    const events = rootTurn().notification('item/completed', { threadId: 'thread-1', item: { type: 'commandExecution', id: 'call-1', status: 'completed', aggregatedOutput: `${'word '.repeat(3_273)}sk-proj-${'a1'.repeat(20)} and more` } })
    expect(events.at(-1)).toMatchObject({ kind: 'turn.tool', phase: 'completed', output: `${'word '.repeat(3_273)}[REDACTED]…` })
  })
})

describe('CodexTranslator context usage', () => {
  // `thread/tokenUsage/updated` as codex-cli 0.160.1 app-server emits it.
  const tokenUsage = (threadId: string, last: number, total: number, window: number | null = 258_400) => ({
    threadId,
    turnId: 'turn-1',
    tokenUsage: {
      total: { totalTokens: total, inputTokens: total - 100, cachedInputTokens: 13_184, cacheWriteInputTokens: 0, outputTokens: 100, reasoningOutputTokens: 0 },
      last: { totalTokens: last, inputTokens: last - 69, cachedInputTokens: 13_184, cacheWriteInputTokens: 0, outputTokens: 69, reasoningOutputTokens: 0 },
      ...(window === null ? {} : { modelContextWindow: window }),
    },
  })
  const complete = (translator: CodexTranslator, turnId = 'turn-1') => translator.notification('turn/completed', { threadId: 'thread-1', turn: { id: turnId, items: [], status: 'completed', error: null } })
    .find((event) => event.kind === 'turn.completed') as Extract<ReturnType<CodexTranslator['notification']>[number], { kind: 'turn.completed' }>

  it('maps the last request total and the model window, not the cumulative total', () => {
    const translator = rootTurn()
    translator.notification('thread/tokenUsage/updated', tokenUsage('thread-1', 16_025, 16_025))
    translator.notification('thread/tokenUsage/updated', tokenUsage('thread-1', 21_300, 37_325))
    const done = complete(translator)
    expect(done.context).toEqual({ usedTokens: 21_300, windowTokens: 258_400, model: 'gpt' })
    expect(done.usage.totalTokens).toBe(37_325)
  })

  it('ignores child threads and omits the context for a turn without token usage', () => {
    const translator = rootTurn()
    translator.notification('item/completed', { threadId: 'thread-1', item: { type: 'subAgentActivity', id: 'sa-1', kind: 'started', agentThreadId: 'child-1', agentPath: '/root/worker' } })
    translator.notification('thread/tokenUsage/updated', tokenUsage('child-1', 90_000, 90_000))
    expect(complete(translator).context).toBeUndefined()

    translator.noteTurnRequested('in-2')
    translator.notification('turn/started', { threadId: 'thread-1', turn: { id: 'turn-2' } })
    translator.notification('thread/tokenUsage/updated', tokenUsage('thread-1', 5_000, 50_000, null))
    expect(complete(translator, 'turn-2').context).toEqual({ usedTokens: 5_000, windowTokens: null, model: 'gpt' })
  })
})

describe('CodexTranslator sub-agent consumption (contract 5.26)', () => {
  it('reports a child thread\'s cumulative tokens with fresh input apart from cache, and its own context', () => {
    const translator = rootTurn()
    translator.notification('item/completed', { threadId: 'thread-1', item: { type: 'subAgentActivity', id: 'sa-1', kind: 'started', agentThreadId: 'child-1', agentPath: '/root/worker' } })
    const events = translator.notification('thread/tokenUsage/updated', {
      threadId: 'child-1',
      turnId: 'turn-c',
      tokenUsage: {
        total: { totalTokens: 32_163, inputTokens: 32_045, cachedInputTokens: 26_368, cacheWriteInputTokens: 0, outputTokens: 118, reasoningOutputTokens: 40 },
        last: { totalTokens: 16_117, inputTokens: 16_068, cachedInputTokens: 13_184, cacheWriteInputTokens: 0, outputTokens: 49, reasoningOutputTokens: 0 },
        modelContextWindow: 258_400,
      },
    })
    const usage = events.find((event) => event.kind === 'subagent.usage')
    expect(usage).toMatchObject({
      subagentId: 'child-1',
      // The provider's raw figures stay as reported (cached input inside inputTokens).
      usage: { inputTokens: 32_045, cacheReadTokens: 26_368, outputTokens: 118, totalTokens: 32_163 },
      consumed: { inputTokens: 5_677, cacheReadTokens: 26_368, cacheWriteTokens: 0, outputTokens: 118 },
      context: { usedTokens: 16_117, windowTokens: 258_400, model: null },
    })
  })

  it('omits consumed and context when the update has neither', () => {
    const translator = rootTurn()
    translator.notification('item/completed', { threadId: 'thread-1', item: { type: 'subAgentActivity', id: 'sa-1', kind: 'started', agentThreadId: 'child-1', agentPath: '/root/worker' } })
    const usage = translator.notification('thread/tokenUsage/updated', { threadId: 'child-1', turnId: 't', tokenUsage: {} }).find((event) => event.kind === 'subagent.usage')
    expect(usage).toBeDefined()
    expect(usage).not.toHaveProperty('consumed')
    expect(usage).not.toHaveProperty('context')
  })
})

describe('CodexTranslator usage limits', () => {
  it('reports account/rateLimits/updated as a typed rate-limit event without a thread', () => {
    const translator = new CodexTranslator()
    const events = translator.notification('account/rateLimits/updated', { rateLimits: { limitId: 'codex', primary: { usedPercent: 85, windowDurationMins: 300, resetsAt: 1791386108 }, rateLimitReachedType: null } })
    expect(events).toEqual([{ kind: 'rate-limit', rateLimit: expect.objectContaining({ status: 'allowed', rateLimitType: 'codex:primary', utilization: 0.85 }) }])
    expect(translator.notification('account/rateLimits/updated', { rateLimits: {} })).toEqual([])
  })
})

describe('CodexTranslator plan updates', () => {
  it('reports turn/plan/updated as an update_plan tool call, one per update', () => {
    const translator = rootTurn()
    const plan = [{ step: 'Read the board', status: 'completed' }, { step: 'Add scoring', status: 'inProgress' }]
    expect(translator.notification('turn/plan/updated', { threadId: 'thread-1', turnId: 'turn-1', explanation: 'Scoring next', plan })).toEqual([
      { kind: 'turn.tool', toolUseId: 'plan:turn-1:1', name: 'update_plan', phase: 'started', input: { plan, explanation: 'Scoring next' } },
      { kind: 'turn.tool', toolUseId: 'plan:turn-1:1', name: 'update_plan', phase: 'completed', output: 'Plan updated' },
    ])
    expect(translator.notification('turn/plan/updated', { threadId: 'thread-1', turnId: 'turn-1', explanation: null, plan })[0]).toMatchObject({ toolUseId: 'plan:turn-1:2', input: { plan } })
    // Malformed, or another thread's: nothing.
    expect(translator.notification('turn/plan/updated', { threadId: 'thread-1', turnId: 'turn-1' })).toEqual([])
    expect(translator.notification('turn/plan/updated', { threadId: 'other', turnId: 'turn-9', plan })).toEqual([])
  })
})

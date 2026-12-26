import { describe, expect, it } from 'vitest'

import type { TurnFailure } from '../../domain/types.js'
import type { DriverEvent } from '../../ports.js'
import { ClaudeTranslator } from './translator.js'

type Frame = Record<string, unknown>

// What Claude Code 2.1.356 prints when the API gives no answer, heard from a service that fails in each way.
const INIT: Frame = { type: 'system', subtype: 'init', session_id: 's', model: 'claude-haiku-5-5' }
const own = (text: string, frame: Frame = {}, message: Frame = {}): Frame => ({
  type: 'assistant', parent_tool_use_id: null, session_id: 's', is_api_error_message: true, ...frame,
  message: { id: 'e1', role: 'assistant', model: '<synthetic>', stop_reason: 'stop_sequence', content: [{ type: 'text', text }], usage: { input_tokens: 0, output_tokens: 0 }, ...message },
})
const said = (text: string, extra: Frame = {}): Frame => ({ type: 'assistant', parent_tool_use_id: null, session_id: 's', message: { id: 'm1', role: 'assistant', model: 'claude-haiku-5-5', content: [{ type: 'text', text }] }, ...extra })
const result = (text: string, extra: Frame = {}): Frame => ({ type: 'result', subtype: 'success', is_error: true, session_id: 's', stop_reason: 'stop_sequence', terminal_reason: 'api_error', result: text, usage: {}, ...extra })

function turn(...frames: Frame[]): { output: Array<[string | undefined, string]>; end: Extract<DriverEvent, { kind: 'turn.completed' }> } {
  const translator = new ClaudeTranslator()
  const events = [INIT, ...frames].flatMap((frame) => translator.translate(frame))
  return {
    output: events.flatMap((event) => event.kind === 'turn.output' ? [[event.messageId, event.delta] as [string | undefined, string]] : []),
    end: events.find((event): event is Extract<DriverEvent, { kind: 'turn.completed' }> => event.kind === 'turn.completed')!,
  }
}

describe('a Claude turn whose request fails', () => {
  it.each<[string, string, Frame, Frame, TurnFailure | undefined]>([
    ['a key that is not valid', 'Invalid API key · Fix external API key', { error: 'authentication_failed' }, { api_error_status: 401, api_error_type: 'authentication_error' }, { kind: 'signed_out' }],
    ['a session that is over', 'Failed to authenticate. API Error: 401 OAuth token has expired. Please obtain a new token or refresh your existing token.', { error: 'authentication_failed' }, { api_error_status: 401, api_error_type: 'authentication_error' }, { kind: 'signed_out' }],
    ['a session that is over, in an older CLI', 'Please sign in again', { error: 'authentication_failed' }, {}, { kind: 'signed_out' }],
    ['no right to the model', 'API Error: 403 Your organization has disabled access to this model.', { error: 'authentication_failed' }, { api_error_status: 403, api_error_type: 'permission_error', api_error: 'request_forbidden' }, undefined],
    ['no credit', 'Credit balance is too low', { error: 'billing_error' }, { api_error_status: 400, api_error_type: 'invalid_request_error' }, { kind: 'limit' }],
    ['the limit of the plan', "You've hit your session limit · resets 3am (Europe/Madrid)", { error: 'rate_limit' }, {}, { kind: 'limit' }],
    ['too many requests', "API Error: Request rejected (429) · This request would exceed your organization's rate limit of 50 requests per minute.", { error: 'rate_limit' }, { api_error_status: 429, api_error_type: 'rate_limit_error' }, { kind: 'limit' }],
    ['an overloaded service', 'API Error: 529 Overloaded. This is a server-side issue, usually temporary — try again in a moment.', { error: 'server_error' }, { api_error_status: 529, api_error_type: 'overloaded_error' }, { kind: 'provider_unavailable', network: false }],
    ['a service that fails', 'API Error: 500 Internal server error. This is a server-side issue, usually temporary — try again in a moment.', { error: 'server_error' }, { api_error_status: 500, api_error_type: 'api_error' }, { kind: 'provider_unavailable', network: false }],
    ['no network', 'API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)', { error: 'server_error' }, { api_error_status: null, api_error: 'connection_failed' }, { kind: 'provider_unavailable', network: true }],
    ['a model that is not there', "There's an issue with the selected model (claude-made-up). It may not exist or you may not have access to it.", { error: 'model_not_found' }, { api_error_status: 404, api_error_type: 'not_found_error' }, undefined],
    ['a conversation that is too long', 'Prompt is too long · the request is ~210000 tokens (limit 200000)', { error: 'invalid_request' }, { api_error_status: 400, api_error_type: 'invalid_request_error', terminal_reason: 'prompt_too_long' }, undefined],
  ])('says why, and never as something that the agent said: %s', (_name, sentence, frame, end, failure) => {
    const { output, end: completed } = turn(own(sentence, { ...frame, ...end }), result(sentence, end))
    expect(output).toEqual([])
    expect(completed).toMatchObject({ status: 'failed', text: '', error: sentence })
    expect(completed.failure).toEqual(failure)
  })

  it('tells a refusal, and keeps what the agent had said before it', () => {
    const sentence = "API Error: Haiku 5.5 can't help with this. Start a new session to continue.\n\nLearn more: https://www.anthropic.com/legal/aup"
    const { output, end } = turn(
      said('I will begin by reading the '),
      { type: 'system', subtype: 'model_refusal_no_fallback', original_model: 'claude-haiku-5-5', session_id: 's' },
      own(sentence, { error: 'invalid_request' }, { stop_reason: 'refusal' }),
      result(sentence, { api_error_status: null, stop_reason: 'refusal' }),
    )
    expect(output).toEqual([['m1', 'I will begin by reading the ']])
    expect(end).toMatchObject({ status: 'failed', text: '', error: sentence, failure: { kind: 'refused' } })
  })

  it('keeps a message that was cut before the CLI gave up', () => {
    const sentence = 'API Error: Connection to the API was lost (ECONNRESET). This is usually temporary — try again.'
    const { output, end } = turn(said('I will begin by ', { aborted: true }), own(sentence, { error: 'server_error', api_error: 'connection_failed' }), result(sentence, { api_error_status: null, api_error: 'connection_failed' }))
    expect(output).toEqual([['m1', 'I will begin by ']])
    expect(end).toMatchObject({ error: sentence, failure: { kind: 'provider_unavailable', network: true } })
  })

  it('knows the message of a CLI that does not mark it by its model, and takes nothing from a turn before', () => {
    const sentence = 'Credit balance is too low'
    const { is_api_error_message: _mark, ...unmarked } = own(sentence, { error: 'billing_error' })
    const translator = new ClaudeTranslator()
    const events = [INIT, unmarked, result(sentence), INIT, result('', { subtype: 'error_during_execution', result: undefined })].flatMap((frame) => translator.translate(frame))
    expect(events.filter((event) => event.kind === 'turn.output')).toEqual([])
    const ends = events.filter((event) => event.kind === 'turn.completed')
    expect(ends).toMatchObject([{ error: sentence, failure: { kind: 'limit' } }, { status: 'failed', text: '', error: 'error_during_execution' }])
    expect(ends[1]).not.toHaveProperty('failure')
  })

  it('leaves the answer of a turn that ends well, and says no reason of one that was stopped', () => {
    expect(turn(said('Good morning.'), result('Good morning.', { is_error: false })).end).toMatchObject({ status: 'completed', text: 'Good morning.' })
    const translator = new ClaudeTranslator()
    translator.translate(INIT)
    translator.noteInterrupt()
    const [end] = translator.translate(result('', { subtype: 'error_during_execution', api_error_status: 401 }))
    expect(end).toMatchObject({ kind: 'turn.completed', status: 'stopped' })
    expect(end).not.toHaveProperty('failure')
    expect(end).not.toHaveProperty('error')
  })
})

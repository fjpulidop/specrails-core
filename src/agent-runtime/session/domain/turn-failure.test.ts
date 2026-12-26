import { describe, expect, it } from 'vitest'

import { failureOf, processFailure, turnFailure } from './turn-failure.js'

describe('why a turn failed, from the sentence of the provider CLI', () => {
  it.each([
    ["You've hit your session limit · resets 3am (Europe/Madrid)", { kind: 'limit' }],
    ['exceeded retry limit, last status: 429 Too Many Requests, request id: req_1', { kind: 'limit' }],
    ['Quota exceeded. Check your plan and billing details.', { kind: 'limit' }],
    ['Failed to authenticate. API Error: 401 OAuth token has expired.', { kind: 'signed_out' }],
    ['Invalid API key · Please run /login', { kind: 'signed_out' }],
    ["API Error: Can't reach the API server (ENOTFOUND)", { kind: 'provider_unavailable', network: true }],
    ['API Error: 529 Overloaded.', { kind: 'provider_unavailable', network: false }],
    ['stream disconnected before completion: Transport error: network error', { kind: 'provider_unavailable', network: true }],
    ['The model does not exist or you do not have access to it.', undefined],
    ['Prompt is too long', undefined],
  ])('%s', (sentence, failure) => {
    expect(failureOf(sentence)).toEqual(failure)
    expect(turnFailure('failed', sentence)).toEqual(failure ? { failure } : {})
  })

  it('is said of a failed turn only, and what the driver types comes first', () => {
    expect(turnFailure('stopped', 'API Error: 529 Overloaded.')).toEqual({})
    expect(turnFailure('completed', 'API Error: 529 Overloaded.', { kind: 'limit' })).toEqual({})
    expect(turnFailure('failed', 'API Error: 529 Overloaded.', { kind: 'refused' })).toEqual({ failure: { kind: 'refused' } })
    expect(turnFailure('failed', undefined)).toEqual({})
  })
})

describe('why the provider CLI is gone', () => {
  it.each<[string, Parameters<typeof processFailure>, ReturnType<typeof processFailure>]>([
    ['there is no such program', [{ missing: true, said: 'spawn error: spawn claude ENOENT' }, false], { kind: 'not_installed' }],
    ['it ended before its first turn', [{}, false], { kind: 'not_started' }],
    ['it says why it did not start', [{ said: "error: unknown option '--made-up'" }, false], { kind: 'not_started', said: "error: unknown option '--made-up'" }],
    ['it ended in the middle', [{}, true], { kind: 'exited' }],
    ['it says why it ended', [{ said: 'out of memory' }, true], { kind: 'exited', said: 'out of memory' }],
    ['it says that nobody is signed in', [{ said: 'Not logged in · Please run /login' }, false], { kind: 'signed_out', said: 'Not logged in · Please run /login' }],
  ])('%s', (_name, args, failure) => {
    expect(processFailure(...args)).toEqual(failure)
  })
})

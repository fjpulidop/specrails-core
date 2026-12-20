import { describe, expect, it } from 'vitest'

import { providerOutage } from './provider-outage.js'

describe('providerOutage', () => {
  it.each([
    // Claude Code's last words after its own retries, 2026-12-13 (the Mac lost its network for 8 minutes).
    "API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)",
    'API Error: Can’t reach the API server — check your internet or DNS (ECONNREFUSED)',
    'API Error: Connection error.',
    'API Error: Request timed out.',
    'API Error: getaddrinfo ENOTFOUND api.anthropic.com',
    'API Error: connect ECONNREFUSED 160.79.104.10:443',
    'API Error: connect EHOSTUNREACH 160.79.104.10:443',
    // Gemini CLI and OpenAI-compatible SDKs (Kimi, local engines) word it their own way.
    '[API Error: exception TypeError: fetch failed sending request]',
    'openai.APIConnectionError: Connection error.',
    'openai.APITimeoutError: Request timed out.',
    // Codex: the stream to its backend dropped or the request could not be sent.
    'stream disconnected before completion: error sending request for url (https://chatgpt.com/backend-api/codex/responses)',
    'read ECONNRESET',
  ])('reads %j as a network outage of the provider', (message) => {
    expect(providerOutage(message)).toEqual({ network: true })
  })

  it.each([
    'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
    'exceeded retry limit, last status: 503 Service Unavailable',
    'workspace routing discovery failed',
  ])('reads %j as the service answering with an error', (message) => {
    expect(providerOutage(message)).toEqual({ network: false })
  })

  it.each([
    // A local dev server the verification starts (verification-flake.ts).
    'Error: connect ECONNREFUSED 127.0.0.1:4173',
    // The package registry from the verification environment (compact/environment.ts).
    'npm error code ENOTFOUND\nnpm error network request to https://registry.npmjs.org/left-pad failed, reason: getaddrinfo ENOTFOUND registry.npmjs.org',
    'Failed to download Chromium 131.0.6778.33 (playwright build v1148), caused by\nError: getaddrinfo ENOTFOUND cdn.playwright.dev',
    // The same words without the CLI's API error sentence.
    'Request timed out',
    'Connection error while seeding the test database',
    'getaddrinfo ENOTFOUND api.example.test',
    // A limit or a sign-out is never an outage.
    'API Error: 429 {"type":"error","error":{"type":"rate_limit_error"}}',
    'API Error: 401 {"type":"error","error":{"type":"authentication_error"}}',
  ])('never reads %j as a provider outage', (message) => {
    expect(providerOutage(message)).toBeNull()
  })
})

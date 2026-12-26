import { describe, expect, it } from 'vitest'

import { LastWords } from './last-words.js'

describe('what a CLI writes last outside its protocol', () => {
  const said = (...chunks: string[]) => { const words = new LastWords(); for (const chunk of chunks) words.add(chunk); return words.text }

  it('is its last lines, without colours, blank lines or places in its code', () => {
    expect(said('\u001b[31mError: ', 'Cannot find module \'made-up\'\u001b[39m\n    at Module._load (node:internal/modules/cjs/loader:1:1)\n    at node:internal/main:2:2\n\nNode.js v22.22.3\n')).toBe("Error: Cannot find module 'made-up'")
    expect(said(Array.from({ length: 20 }, (_, index) => `line ${index}\n`).join(''))).toBe('line 14\nline 15\nline 16\nline 17\nline 18\nline 19')
    expect(said(`${'x'.repeat(2_000)} the end`)).toHaveLength(600)
  })

  it('is nothing when it only warns, or says nothing', () => {
    expect(said('\u26a0 connectors are disabled because an API key is set\n', 'warning: an old setting is ignored\n')).toBeUndefined()
    expect(said()).toBeUndefined()
  })

  it('has no secret, not even one that began before what is kept', () => {
    expect(said(`could not sign in with ANTHROPIC_API_KEY=sk-ant-${'a1b2c3d4'.repeat(100)}`)).toBe('could not sign in with ANTHROPIC_API_KEY=[REDACTED]')
  })

  it('is only what it wrote just before', () => {
    let now = 0
    const words = new LastWords(() => now)
    words.add('a problem that passed\n')
    now = 60_000
    expect(words.text).toBeUndefined()
    words.add('out of memory\n')
    expect(words.text).toBe('out of memory')
  })
})

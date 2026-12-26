import { describe, expect, it } from 'vitest'

import { delegatedResult } from './delegated-result.js'

describe('what an agent reads of a sub-agent it delegated to', () => {
  it.each([
    [{ text: 'It opens at nine.', status: 'completed' }, 'It opens at nine.'],
    [{ text: ' ', status: 'stopped' }, 'It ended without a result (stopped).'],
    [{ text: '', status: 'failed', reason: 'API Error: 529 Overloaded.' }, 'It ended without a result (API Error: 529 Overloaded.).'],
    [{ text: 'I will read the guide.', status: 'failed', reason: 'API Error: 529 Overloaded.' }, 'I will read the guide.\n\nIt failed before it finished: API Error: 529 Overloaded.'],
  ])('%j', (outcome, result) => {
    expect(delegatedResult(outcome)).toBe(result)
  })
})

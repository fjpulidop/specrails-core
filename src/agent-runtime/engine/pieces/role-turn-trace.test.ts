import { describe, expect, it } from 'vitest'
import type { PipelineContext } from '../../../pipeline/pipeline-state.js'
import { roleInstructions } from '../../prompts.js'
import type { JsonValue } from '../contracts.js'
import { committedRequirementTrace, STRUCTURED_REEMIT_FLAG } from './role-turn.js'

const context = { artifactRoot: '/repo', repositories: [{ id: 'app', name: 'App', path: '/repo' }], specs: [{ title: 'A feature', description: 'Implement the requested feature', acceptanceCriteria: ['Works'], repositoryIds: ['app'] }] } as PipelineContext
const trace = (overrides: Record<string, JsonValue> = {}): JsonValue => ({ schemaVersion: 1, change: 'add-thing', mode: 'static', status: 'gaps', clean: false, candidateHash: 'hash-1',
  requirements: { touched: 2, tagged: 1, untested: [{ id: 'cap/one', name: 'One' }], hollow: [], humanOnly: [], testsNotAnalysed: 0 }, receipt: null, incomplete: [], summary: 'TRACE SUMMARY: cap/one has no tagged test.', ...overrides })

describe('the requirement trace a reviewer turn is given (capability requirementTrace)', () => {
  it('takes the committed trace of exactly the candidate under review', () => {
    expect(committedRequirementTrace({ trace: trace() }, 'hash-1')).toEqual({ summary: 'TRACE SUMMARY: cap/one has no tagged test.', status: 'gaps', mode: 'static', receiptId: null })
  })
  it('drops a trace of another candidate, and any trace when there is no candidate', () => {
    expect(committedRequirementTrace({ trace: trace() }, 'hash-2')).toBeUndefined()
    expect(committedRequirementTrace({ trace: trace() }, null)).toBeUndefined()
  })
  it('prefers the receipt-mode trace of the same candidate and names its receipt', () => {
    const outputs = { after: trace({ mode: 'receipt', status: 'clean', receipt: { id: 'receipt-9', kind: 'full' }, summary: 'RECEIPT TRACE' }), before: trace() }
    expect(committedRequirementTrace(outputs, 'hash-1')).toEqual({ summary: 'RECEIPT TRACE', status: 'clean', mode: 'receipt', receiptId: 'receipt-9' })
  })
  it('never mistakes another node output for a trace', () => {
    // A verify output also has a schema-like shape with a summary; it lacks the trace's own fields.
    const outputs: Record<string, JsonValue> = { verify: { schemaVersion: 1, status: 'red', summary: 'npm test failed', candidateHash: 'hash-1' }, text: 'x', list: [1], none: null }
    expect(committedRequirementTrace(outputs, 'hash-1')).toBeUndefined()
  })
  it('bounds the summary it passes on', () => {
    expect(committedRequirementTrace({ trace: trace({ summary: 'x'.repeat(20_000) }) }, 'hash-1')!.summary).toHaveLength(8000)
  })
})

describe('the reviewer prompt section of a host-computed requirement trace', () => {
  const HEADING = '## Requirement trace (host-computed)'
  it('is absent without a trace, so a definition without the node keeps its reviewer prompt', () => {
    expect(roleInstructions('reviewer', context, 'add-thing')).not.toContain(HEADING)
    expect(roleInstructions('reviewer', context, 'add-thing', { requirementTrace: undefined })).toBe(roleInstructions('reviewer', context, 'add-thing'))
  })
  it('renders the summary verbatim and keeps the reviewer in charge of demonstration', () => {
    const text = roleInstructions('reviewer', context, 'add-thing', { requirementTrace: { summary: 'TRACE SUMMARY: cap/one has no tagged test.', status: 'gaps', mode: 'static', receiptId: null } })
    expect(text).toContain(HEADING)
    expect(text).toContain('TRACE SUMMARY: cap/one has no tagged test.')
    expect(text).toContain('A tag proves that a test claims a requirement, not that the test demonstrates it')
    expect(text).toContain('remains a valid blocking issue')
    expect(text).toContain('hollow, deleted, renamed or weakened')
    expect(text).toContain('statically, without running anything. Result: gaps.')
    expect(text).not.toContain('This trace is incomplete')
  })
  it('names the receipt in receipt mode and tells the reviewer what an incomplete trace leaves open', () => {
    const text = roleInstructions('reviewer', context, 'add-thing', { requirementTrace: { summary: 'S', status: 'incomplete', mode: 'receipt', receiptId: 'receipt-9' } })
    expect(text).toContain('(receipt receipt-9). Result: incomplete.')
    expect(text).toContain('This trace is incomplete')
  })
  it('is given to the reviewer only', () => {
    for (const role of ['architect', 'developer'] as const)
      expect(roleInstructions(role, context, 'add-thing', { requirementTrace: { summary: 'S', status: 'gaps', mode: 'static', receiptId: null } })).not.toContain(HEADING)
  })
})

describe('the evidence flag of a re-emitted structured value', () => {
  it('has the name the contract documents', () => { expect(STRUCTURED_REEMIT_FLAG).toBe('structured_reemit') })
})

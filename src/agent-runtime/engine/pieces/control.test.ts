import { describe, expect, it } from 'vitest'
import type { JsonValue, PieceExecutionContext, VerifiedState } from '../contracts.js'
import type { CarriedVerification, CarryComparison } from '../receipt-carry.js'
import { initialDefinitionState } from '../state.js'
import { controlPieces } from './control.js'
import type { PieceDependencies } from './ports.js'

/** The `end` piece alone, against the snapshot and carry answers its engine port would give. */
function fixture(options: { hash?: string | null; verified?: VerifiedState | null; carried?: CarriedVerification | null; comparison?: CarryComparison | null; port?: boolean } = {}) {
  const state = initialDefinitionState(), calls = { carried: 0 }
  const context = { state, frame: { nodePath: 'done', scope: state.$scope } } as unknown as PieceExecutionContext
  const hash = options.hash === undefined ? 'archived' : options.hash
  const deps = { executionSnapshot: () => ({ candidate: hash === null ? null : { hash, atTransition: 1, revision: 1 }, verified: options.verified ?? null }),
    ...(options.port === false ? {} : { carriedVerification: () => { calls.carried++; return options.carried ?? null }, carryComparison: () => options.comparison ?? null }) } as unknown as PieceDependencies
  const end = controlPieces(() => deps).find(piece => piece.descriptor.kind === 'end')!
  return { state, calls, run: async (params: Record<string, JsonValue>) => (await end.execute({ outcome: 'success', requiresVerified: true, ...params }, context)).completion as unknown as Record<string, unknown> }
}
const verified = (candidateHash: string): VerifiedState => ({ receiptId: 'full-1', candidateHash, atTransition: 1, revision: 1 })
const carried: CarriedVerification = { receiptId: 'carried-1', carriedFrom: 'full-1', fromCandidateHash: 'verified', candidateHash: 'archived', planHash: 'plan-1', changeCount: 2 }

describe('end: receipt carry', () => {
  it('accepts a trusted carried receipt for the current candidate and names the shortcut', async () => {
    expect(await fixture({ carried }).run({})).toEqual({ ok: true, verified: true, reasons: [], evidenceFlags: ['carried_receipt'], receiptCarry: { carried } })
    // The plan the certification stands on travels with it: a host binds earned trust to that plan.
    expect(((await fixture({ carried }).run({})).receiptCarry as { carried: CarriedVerification }).carried.planHash).toBe('plan-1')
  })
  it('stays unverified without a carried receipt, without a candidate, and on a host without the carry port', async () => {
    expect(await fixture().run({})).toEqual({ ok: false, verified: false, reasons: ['unverified'] })
    const none = fixture({ hash: null, carried })
    expect(await none.run({})).toEqual({ ok: false, verified: false, reasons: ['unverified'] })
    expect(none.calls.carried).toBe(0)
    expect(await fixture({ port: false }).run({})).toEqual({ ok: false, verified: false, reasons: ['unverified'] })
  })
  it('prefers a real receipt of the current candidate and never consults the carry then', async () => {
    const f = fixture({ verified: verified('archived'), carried })
    expect(await f.run({})).toEqual({ ok: true, verified: true, reasons: [] })
    expect(f.calls.carried).toBe(0)
    // A receipt of another candidate is not current; only the carry check can stand in.
    expect(await fixture({ verified: verified('older') }).run({})).toMatchObject({ ok: false, verified: false, reasons: ['unverified'] })
  })
  it('reports the comparison on success and on failure ends alike', async () => {
    const comparison = (result: CarryComparison['result']): CarryComparison => ({ result, mode: 'compare', carriedReceiptId: 'carried-1', receiptId: 'full-2', candidateHash: 'archived', planHash: 'plan-1', executedCommands: 1, reusedCommands: 0 })
    expect(await fixture({ verified: verified('archived'), comparison: comparison('agreed') }).run({})).toMatchObject({ ok: true, evidenceFlags: ['carry_compare_agreed'], receiptCarry: { comparison: { result: 'agreed' } } })
    expect(await fixture({ comparison: comparison('disagreed') }).run({ outcome: 'failure', requiresVerified: false })).toMatchObject({ ok: false, evidenceFlags: ['carry_compare_disagreed'] })
    expect(await fixture({ verified: verified('archived'), comparison: comparison('inconclusive') }).run({})).toMatchObject({ ok: true, evidenceFlags: ['carry_compare_inconclusive'] })
  })
})

describe('end: archive binding', () => {
  const bound = (archive: JsonValue | undefined, options: Parameters<typeof fixture>[0] = { verified: verified('archived') }) => {
    const f = fixture(options)
    if (archive !== undefined) f.state.$outputs.archive = archive
    return f
  }
  it('accepts the archived candidate and one a later review bound again', async () => {
    expect(await bound({ change: 'c', archived: true, candidateHash: 'archived' }).run({ archiveFrom: 'archive' })).toEqual({ ok: true, verified: true, reasons: [] })
    const corrected = { hash: 'corrected', verified: verified('corrected') }
    expect(await bound({ candidateHash: 'archived' }, corrected).run({ archiveFrom: 'archive' })).toEqual({ ok: false, verified: true, reasons: ['unreviewed_after_archive'] })
    expect(await bound({ candidateHash: 'archived' }, corrected).run({ archiveFrom: 'archive', reviewedCandidate: 'corrected' })).toEqual({ ok: true, verified: true, reasons: [] })
    expect(await bound({ candidateHash: 'archived' }, corrected).run({ archiveFrom: 'archive', reviewedCandidate: 'archived' })).toMatchObject({ ok: false, reasons: ['unreviewed_after_archive'] })
  })
  it('fails closed when the archive published no candidate, and leaves failure ends and unbound ends alone', async () => {
    expect(await bound({ change: 'c', archived: true }).run({ archiveFrom: 'archive' })).toMatchObject({ ok: false, reasons: ['unreviewed_after_archive'] })
    expect(await bound(undefined).run({ archiveFrom: 'archive' })).toMatchObject({ ok: false, reasons: ['unreviewed_after_archive'] })
    expect(await bound({ candidateHash: 'archived' }, { hash: null }).run({ archiveFrom: 'archive', requiresVerified: false })).toMatchObject({ ok: false, reasons: ['unreviewed_after_archive'] })
    expect(await bound(undefined).run({ archiveFrom: 'archive', outcome: 'failure' })).toEqual({ ok: false, verified: true, reasons: [] })
    expect(await bound(undefined, { hash: 'corrected', verified: verified('corrected') }).run({})).toEqual({ ok: true, verified: true, reasons: [] })
  })
  it('both guards hold together: a carried receipt does not excuse an unreviewed candidate', async () => {
    expect(await bound({ candidateHash: 'other' }, { carried }).run({ archiveFrom: 'archive' })).toMatchObject({ ok: false, verified: true, reasons: ['unreviewed_after_archive'], evidenceFlags: ['carried_receipt'] })
  })
})

describe('end: typed stop code (capability endStopCode)', () => {
  it('copies the declared code to the completion and changes nothing else', async () => {
    const plain = await fixture({ verified: verified('archived') }).run({ outcome: 'failure', reason: 'Budget spent' })
    expect(plain).toEqual({ ok: false, verified: true, reasons: ['Budget spent'] })
    expect(await fixture({ verified: verified('archived') }).run({ outcome: 'failure', reason: 'Budget spent', stopCode: 'budget_stop' })).toEqual({ ...plain, stopCode: 'budget_stop' })
  })
  it('admits only the documented codes', () => {
    const end = controlPieces(() => ({}) as unknown as PieceDependencies).find(piece => piece.descriptor.kind === 'end')!
    const codes = (end.descriptor.paramsSchema as { properties: { stopCode: { enum: string[] } } }).properties.stopCode.enum
    expect(codes).toEqual(['budget_stop', 'scope_decision', 'policy_end', 'recipe_end', 'host_blocker', 'verification_failed', 'budget_exhausted'])
  })
})

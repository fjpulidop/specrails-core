import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { validatePipelineContext } from '../../pipeline/pipeline-state.js'
import type { RuntimeConfig } from '../executor-types.js'
import { ExecutorRegistry } from '../executors.js'
import type { RunLedger } from './checkpoint/ledger.js'
import type { AttemptFrame, PieceResult } from './contracts.js'
import type { WorkflowDefinition } from './definition-types.js'
import { RunPieceDependencies } from './piece-dependencies.js'
import { carriedReceipt, type CarriedReceiptEvidence } from './receipt-carry.js'

/*
 * `finalize` is the only place a piece result meets the protected candidate and
 * receipt channels. These cases need a candidate that moves between a piece's
 * own computation and its terminal commit, which no whole-run test can time, so
 * the ledger is reduced to the few reads `finalize` makes.
 */
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function fixture(kind = 'openspec-archive') {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'finalize carry '))); roots.push(root)
  const repository = path.join(root, 'repository'); mkdirSync(repository); execFileSync('git', ['init', '-q', repository])
  writeFileSync(path.join(repository, 'value.cjs'), 'module.exports = 2\n')
  const context = validatePipelineContext({ schemaVersion: 1, runId: 'finalize', backlogRoot: root, artifactRoot: repository, artifactRepositoryId: 'repo', repositories: [{ id: 'repo', name: 'Repo', path: repository }],
    ownership: { git: 'host', backlog: 'host', worktrees: 'host' }, specs: [{ id: 1, title: 'Value', description: 'Return two' }] })
  const ledger = { runId: 'finalize', run: () => ({ candidate_revision: 3, candidate_json: null, fork_of: null }), scopeSnapshot: () => ({ candidate: null, verified: null }),
    db: { get: () => undefined, sqlite: { prepare: () => ({ all: () => [], get: () => undefined }) } } } as unknown as RunLedger
  const definition = { journal: 'ledger-only', roles: [], nodes: { node: { kind, params: {}, ends: {} } } } as unknown as WorkflowDefinition
  const deps = new RunPieceDependencies(context, {} as RuntimeConfig, new ExecutorRegistry(), definition, ledger, path.join(root, 'run'), 'change')
  const frame = { nodePath: 'node', scope: { id: 'root', nodePathPrefix: '' }, transition: 7, visitId: 'visit' } as unknown as AttemptFrame
  const evidence = (candidateHash: string): CarriedReceiptEvidence => ({ kind: 'carried', schemaVersion: 1, mode: 'trusted', carriedFrom: 'full-1', fromCandidateHash: 'before', candidateHash, planHash: 'plan-1', reason: 'artifact_tree_only',
    tree: { repositoryId: 'repo', prefix: 'openspec' }, changes: [], changeCount: 0, completedAt: '2026-12-09T00:00:00.000Z' })
  const result = (candidateHash: string): PieceResult => ({ outcome: 'next', receipt: carriedReceipt('carried-1', evidence(candidateHash)),
    output: { change: 'change', archived: true, carried: true, candidateHash, carry: { mode: 'trusted', eligible: true, reason: 'artifact_tree_only' } } })
  return { repository, deps, frame, result }
}

describe('finalize: carried receipts', () => {
  it('commits a carried receipt of the current candidate without installing $verified', () => {
    const f = fixture(), hash = f.deps.fingerprint()
    const settled = f.deps.finalize(f.frame, f.result(hash), 'write')
    expect(settled).toMatchObject({ outcome: 'next', verified: null, candidate: { hash, atTransition: 7, revision: 4 }, receipt: { id: 'carried-1', valid: true, scope: 'scoped', candidateHash: hash }, output: { carried: true, candidateHash: hash } })
  })
  it('withdraws the carry when the candidate moved before the terminal commit, keeping the archive outcome', () => {
    const f = fixture(), computed = f.deps.fingerprint()
    writeFileSync(path.join(f.repository, 'value.cjs'), 'module.exports = 3\n')
    const settled = f.deps.finalize(f.frame, f.result(computed), 'write'), current = f.deps.fingerprint()
    expect(current).not.toBe(computed)
    // Never re-bound to the moved candidate, never an outcome the archive node does not declare.
    expect(settled).toMatchObject({ outcome: 'next', verified: null, candidate: { hash: current }, receipt: { id: 'carried-1', valid: false, candidateHash: computed, evidence: { valid: false, reason: 'Candidate changed before terminal commit' } } })
    expect(settled.output).toEqual({ change: 'change', archived: true, carried: false, carry: { mode: 'trusted', eligible: false, reason: 'candidate_changed' } })
  })
  it('lets only an archive node commit a carried receipt', () => {
    for (const kind of ['verify', 'shell', 'role-turn']) {
      const f = fixture(kind), hash = f.deps.fingerprint()
      expect(f.deps.finalize(f.frame, f.result(hash), 'write'), kind).toMatchObject({ verified: null, receipt: { valid: false }, output: { carried: false } })
    }
  })
})

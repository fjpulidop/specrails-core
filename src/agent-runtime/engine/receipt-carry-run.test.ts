import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { validatePipelineContext } from '../../pipeline/pipeline-state.js'
import type { RuntimeConfig } from '../executor-types.js'
import { ExecutorRegistry } from '../executors.js'
import { OpenSpecCommandError, resolveOpenSpecCli, runOpenSpec } from '../openspec.js'
import { RunDatabase } from './checkpoint/database.js'
import { EngineError } from './contracts.js'
import { validateWorkflowDefinition } from './definition-validator.js'
import { forkRun } from './fork.js'
import { validationPieceRegistry } from './pieces/index.js'
import { receiptPlanHash } from './receipt-carry.js'
import { createRun, definitionRunDirectory, resumeRun } from './runs.js'

/*
 * Receipt carry through the real engine: real SQLite ledger, the pinned OpenSpec
 * CLI and host verification commands. No provider is involved.
 */
const crash = vi.hoisted(() => ({ afterArchive: false, commandFailure: false }))
vi.mock('../graph/artifacts.js', async original => {
  const actual = await original<typeof import('../graph/artifacts.js')>()
  return { ...actual, archiveOpenSpecChange: async (...args: Parameters<typeof actual.archiveOpenSpecChange>) => {
    await actual.archiveOpenSpecChange(...args)
    // The write is interrupted after the move is published and before the attempt's terminal commit,
    // which is what a killed process leaves behind: an interrupted write that needs explicit recovery.
    if (crash.afterArchive) { crash.afterArchive = false; throw new EngineError('timeout', 'interrupted after the archive was published') }
    // The OpenSpec command reports a failure after it already moved the files: the node ends `failed` and a recipe may enter it again.
    if (crash.commandFailure) { crash.commandFailure = false; throw new OpenSpecCommandError('openspec archive failed after publishing', 1, '') }
  } }
})

const integrationTimeout = process.platform === 'win32' ? 180_000 : 60_000
const roots: string[] = []
afterEach(() => { crash.afterArchive = false; crash.commandFailure = false; for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

type Nodes = Record<string, { kind: string; params: Record<string, unknown>; ends: Record<string, string | null> }>
const change = 'carry-change'
const verify = (pass: string, fail: string | null = null) => ({ kind: 'verify', params: { commands: 'configured' }, ends: { pass, fail, failed: null } })
const archive = (carryReceipt: string | undefined, next: string, extra: Record<string, unknown> = {}) =>
  ({ kind: 'openspec-archive', params: { change, allowArchived: true, requiresVerified: true, ...(carryReceipt ? { carryReceipt } : {}), ...extra }, ends: { next, failed: null } })
const carriedGate = (yes: string, no: string) => ({ kind: 'condition', params: { expr: '$outputs.archive.carried == true' }, ends: { true: yes, false: no } })
const done = (extra: Record<string, unknown> = {}) => ({ kind: 'end', params: { outcome: 'success', requiresVerified: true, ...extra }, ends: {} })
const failed = { kind: 'end', params: { outcome: 'failure' }, ends: {} }
/** The recipe shape a host uses: skip the post-archive verification only for a trusted carry. */
const recipe = (mode: string | undefined, end: string = 'done'): Nodes => ({ verify: verify('archive'), archive: archive(mode, 'carried'), carried: carriedGate(end, 'verify-archive'), 'verify-archive': verify(end, 'failed'), done: done(), failed })

async function fixture(options: { runId?: string; files?: Record<string, string>; command?: string[] } = {}) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'receipt carry run '))); roots.push(root)
  const repository = path.join(root, 'repository'), backlog = path.join(root, 'backlog')
  mkdirSync(repository); mkdirSync(backlog); execFileSync('git', ['init', '-q', repository])
  for (const [file, content] of Object.entries({ 'value.cjs': 'module.exports = 2\n', ...options.files })) writeFileSync(path.join(repository, file), content)
  const context = validatePipelineContext({ schemaVersion: 1, runId: options.runId ?? 'carry', backlogRoot: backlog, artifactRoot: repository, artifactRepositoryId: 'repo', repositories: [{ id: 'repo', name: 'Repo', path: repository }],
    ownership: { git: 'host', backlog: 'host', worktrees: 'host' }, specs: [{ id: 1, title: 'Return two', description: 'value.cjs returns two' }] })
  const role = { provider: 'fixture' }
  const config: RuntimeConfig = { schemaVersion: 1, enabled: true, providers: [], agents: { architect: role, developer: role, reviewer: role },
    verification: [{ repositoryId: 'repo', command: process.execPath, args: options.command ?? ['-e', 'if(require("./value.cjs")!==2)process.exit(1)'] }] }
  await runOpenSpec(resolveOpenSpecCli(), repository, ['new', 'change', change, '--json'])
  const active = path.join(repository, 'openspec/changes', change)
  mkdirSync(path.join(active, 'specs/value'), { recursive: true })
  for (const [file, content] of Object.entries({
    'proposal.md': '## Why\nReturn the required value.\n## What Changes\nUpdate the function.\n## Capabilities\n### New Capabilities\n- value: Return two.\n## Impact\nOne function.\n',
    'design.md': '## Design\nReturn two and verify the function.\n',
    'tasks.md': '- [x] 1. Implement and check the return value\n',
    'specs/value/spec.md': '## ADDED Requirements\n### Requirement: Return two\nThe function SHALL return two.\n#### Scenario: Load the function\n- **WHEN** the function is loaded\n- **THEN** its value is two\n',
  })) writeFileSync(path.join(active, file), content)
  const registry = new ExecutorRegistry().register('fixture', { async execute() { throw new Error('No provider turn belongs to these definitions') } })
  const publish = (nodes: Nodes, entry = Object.keys(nodes)[0]) => {
    const result = validateWorkflowDefinition({ schemaVersion: 1, id: 'receipt-carry', title: 'Receipt carry', journal: 'ledger-only', change: 'none', roles: [], entry, maxTransitions: 30, nodes }, validationPieceRegistry())
    if (!result.ok) throw new Error(JSON.stringify(result.errors))
    return result.definition
  }
  const directory = definitionRunDirectory(context)
  const run = (nodes: Nodes, runId?: string) => createRun({ context: runId ? { ...context, runId } : context, config, registry, change, definition: publish(nodes) })
  const ledger = async <T>(read: (database: RunDatabase) => T, runDirectory = directory): Promise<T> => {
    const database = await RunDatabase.open(path.join(runDirectory, 'run.sqlite'))
    try { return read(database) } finally { database.close() }
  }
  const facts = (runDirectory = directory) => ledger(database => ({
    verifications: Number(database.sqlite.prepare("SELECT count(*) count FROM attempts WHERE node_path IN ('verify','verify-archive','verify-again') AND status='succeeded' AND inherited=0").get()?.count),
    archive: JSON.parse(String(database.sqlite.prepare("SELECT output_json FROM attempts WHERE node_path='archive' AND status='succeeded' ORDER BY started_at DESC").get()?.output_json ?? '{}')).output as Record<string, any> | undefined,
    receipts: database.sqlite.prepare('SELECT receipt_id,valid,receipt_json FROM receipts ORDER BY created_at, rowid').all().map(row => {
      const stored = JSON.parse(String(row.receipt_json)) as { scope: string; evidence: Record<string, any> }
      return { id: String(row.receipt_id), valid: row.valid === 1, scope: stored.scope, kind: stored.evidence.kind as string | undefined, evidence: stored.evidence }
    }),
    verified: database.sqlite.prepare('SELECT verified_json FROM runs').get()?.verified_json ?? null,
  }), runDirectory)
  const archivedCount = () => existsSync(path.join(repository, 'openspec/changes/archive')) ? readdirSync(path.join(repository, 'openspec/changes/archive')).filter(name => name.endsWith('-' + change)).length : 0
  return { root, repository, context, config, registry, directory, publish, run, facts, ledger, archivedCount, active }
}

it('trusted: carries the receipt across the archive and skips the post-archive verification', async () => {
  const f = await fixture()
  const result = await f.run(recipe('trusted'))
  expect(result, JSON.stringify(result)).toMatchObject({ state: { status: 'succeeded' }, completion: { ok: true, verified: true, reasons: [], evidenceFlags: ['carried_receipt'] } })
  const facts = await f.facts(), [full, carried] = facts.receipts
  expect(facts.verifications).toBe(1)
  expect(f.archivedCount()).toBe(1)
  expect(facts.receipts).toHaveLength(2)
  expect(full).toMatchObject({ valid: true, scope: 'full' })
  // A distinct kind, never a full receipt, recording its source, both candidates and the path difference.
  expect(carried).toMatchObject({ valid: true, scope: 'scoped', kind: 'carried', evidence: { mode: 'trusted', carriedFrom: full.id, fromCandidateHash: full.evidence.candidateHash, reason: 'artifact_tree_only', tree: { repositoryId: 'repo', prefix: 'openspec' } } })
  expect(carried.evidence.candidateHash).not.toBe(full.evidence.candidateHash)
  expect(carried.evidence.changes.length).toBeGreaterThan(0)
  expect(carried.evidence.changes.every((entry: { repositoryId: string; path: string }) => entry.repositoryId === 'repo' && entry.path.startsWith('openspec/'))).toBe(true)
  expect(facts.archive).toMatchObject({ change, archived: true, carried: true, candidateHash: carried.evidence.candidateHash, carry: { mode: 'trusted', eligible: true, receiptId: carried.id, carriedFrom: full.id } })
  // `$verified` itself is never carried: the run's protected channel stays empty.
  expect(facts.verified).toBeNull()
  expect((result as { completion: { receiptCarry: unknown } }).completion.receiptCarry).toMatchObject({ carried: { receiptId: carried.id, carriedFrom: full.id, candidateHash: carried.evidence.candidateHash } })
  // The plan the certification stands on is always named, with the same value in the receipt, the archive output and the completion.
  const planHash = receiptPlanHash(f.context, full.evidence as never)
  expect(planHash).toMatch(/^[0-9a-f]{16,}$/)
  expect(carried.evidence.planHash).toBe(planHash)
  expect(facts.archive?.carry.planHash).toBe(planHash)
  expect((result as unknown as { completion: { receiptCarry: { carried: { planHash?: string } } } }).completion.receiptCarry.carried.planHash).toBe(planHash)
  // The project's own plan (without a role's proposals) travels the same way; no role proposed anything here, so it is the whole plan.
  expect((full.evidence as { configuredPlanHash?: string }).configuredPlanHash).toBe(planHash)
  expect(carried.evidence.configuredPlanHash).toBe(planHash)
  expect(facts.archive?.carry.configuredPlanHash).toBe(planHash)
  expect((result as unknown as { completion: { receiptCarry: { carried: { configuredPlanHash?: string } } } }).completion.receiptCarry.carried.configuredPlanHash).toBe(planHash)
}, integrationTimeout)

it('trusted: a carried receipt that names no plan certifies nothing', async () => {
  const f = await fixture()
  const nodes: Nodes = { ...recipe('trusted', 'ask'), ask: { kind: 'question', params: { text: 'Deliver?' }, ends: { next: 'done' } } }
  const paused = await f.run(nodes)
  expect(paused.state.status).toBe('paused')
  // A record written without its plan (not by this Core): no host could bind trust to it, so no end accepts it.
  await f.ledger(database => {
    const row = database.sqlite.prepare("SELECT receipt_id,receipt_json FROM receipts WHERE receipt_id LIKE 'carried-%'").get()!
    const stored = JSON.parse(String(row.receipt_json)) as { evidence: Record<string, unknown> }
    expect(typeof stored.evidence.planHash).toBe('string')
    delete stored.evidence.planHash
    database.sqlite.prepare('UPDATE receipts SET receipt_json=? WHERE receipt_id=?').run(JSON.stringify(stored), row.receipt_id)
  })
  const result = await resumeRun(f.directory, { registry: f.registry, answers: { [paused.state.pendingInterrupts[0].id]: { answer: 'Yes' } } })
  expect(result).toMatchObject({ state: { status: 'failed' }, completion: { ok: false, verified: false, reasons: ['unverified'] } })
  expect((result as { completion: Record<string, unknown> }).completion).not.toHaveProperty('receiptCarry.carried')
}, integrationTimeout)

it('off (default): the archive output and the second verification are exactly as before', async () => {
  const f = await fixture()
  const result = await f.run(recipe(undefined))
  expect(result).toMatchObject({ state: { status: 'succeeded' }, completion: { ok: true, verified: true, reasons: [] } })
  expect(result.completion).not.toHaveProperty('evidenceFlags')
  const facts = await f.facts()
  expect(facts.archive).toEqual({ change, archived: true })
  expect(facts.verifications).toBe(2)
  expect(facts.receipts.map(receipt => receipt.scope)).toEqual(['full', 'full'])
  // With `allowArchived` the node records its baseline (the proof a retry needs to skip a finished archive); it changes no output.
  expect(existsSync(path.join(f.directory, 'receipt-carry'))).toBe(true)
  const plain = await fixture({ runId: 'carry-plain' })
  const strictArchive = { kind: 'openspec-archive', params: { change, requiresVerified: true }, ends: { next: 'verify-archive', failed: null } }
  expect(await plain.run({ verify: verify('archive'), archive: strictArchive, 'verify-archive': verify('done', 'failed'), done: done(), failed })).toMatchObject({ state: { status: 'succeeded' } })
  expect((await plain.facts()).archive).toEqual({ change, archived: true })
  expect(existsSync(path.join(plain.directory, 'receipt-carry'))).toBe(false)
}, integrationTimeout)

it('trusted: a candidate that references the artifact tree is not eligible and is verified again', async () => {
  const f = await fixture({ files: { 'specs.test.cjs': 'require("fs").existsSync("openspec/specs")\n' } })
  const result = await f.run(recipe('trusted'))
  expect(result).toMatchObject({ state: { status: 'succeeded' }, completion: { ok: true, verified: true } })
  expect(result.completion).not.toHaveProperty('evidenceFlags')
  const facts = await f.facts()
  expect(facts.verifications).toBe(2)
  expect(facts.archive).toMatchObject({ carried: false, carry: { mode: 'trusted', eligible: false, reason: 'source_references_artifact_tree', offending: { repositoryId: 'repo', path: 'specs.test.cjs' } } })
  expect(facts.receipts.some(receipt => receipt.kind === 'carried')).toBe(false)
}, integrationTimeout)

it('trusted: a verification command that names the artifact tree is not eligible', async () => {
  const f = await fixture({ command: ['-e', 'require("fs").existsSync("openspec");if(require("./value.cjs")!==2)process.exit(1)'] })
  expect(await f.run(recipe('trusted'))).toMatchObject({ state: { status: 'succeeded' }, completion: { ok: true, verified: true } })
  const facts = await f.facts()
  expect(facts.verifications).toBe(2)
  expect(facts.archive).toMatchObject({ carried: false, carry: { eligible: false, reason: 'command_reads_artifact_tree' } })
}, integrationTimeout)

it('compare: records the carry, still runs the full verification and reports agreement', async () => {
  const f = await fixture()
  const result = await f.run(recipe('compare'))
  expect(result).toMatchObject({ state: { status: 'succeeded' }, completion: { ok: true, verified: true, evidenceFlags: ['carry_compare_agreed'] } })
  const facts = await f.facts(), carried = facts.receipts.find(receipt => receipt.kind === 'carried')!
  // `carried` stays false, so the recipe's gate keeps the blocking verification.
  expect(facts.archive).toMatchObject({ carried: false, carry: { mode: 'compare', eligible: true, receiptId: carried.id } })
  expect(facts.verifications).toBe(2)
  expect(facts.verified).not.toBeNull()
  const completion = (result as { completion: { receiptCarry: { carried?: unknown; comparison: Record<string, unknown> } } }).completion
  expect(completion.receiptCarry.carried).toBeUndefined()
  expect(completion.receiptCarry.comparison).toMatchObject({ result: 'agreed', mode: 'compare', carriedReceiptId: carried.id, executedCommands: 1, reusedCommands: 0, candidateHash: carried.evidence.candidateHash })
  // The comparison names the project's own plan too, the value a host binds its earned trust to.
  expect(completion.receiptCarry.comparison.configuredPlanHash).toMatch(/^[0-9a-f]{16,}$/)
  expect(completion.receiptCarry.comparison.configuredPlanHash).toBe(carried.evidence.configuredPlanHash)
  // The post-archive verification ran its commands: the carried row was not offered as a receipt to reuse from.
  expect(facts.receipts.at(-1)).toMatchObject({ scope: 'full', valid: true })
}, integrationTimeout)

it('compare: a reader the static scan cannot see is caught by the full verification and reported as a disagreement', async () => {
  // The check finds the active change through a computed directory name, so nothing names the tree.
  const hidden = 'const dir=["open","spec"].join("");if(!require("fs").existsSync(dir+"/changes/' + change + '"))process.exit(1)'
  const f = await fixture({ command: ['-e', hidden] })
  const result = await f.run(recipe('compare'))
  expect(result).toMatchObject({ state: { status: 'failed' }, completion: { ok: false, verified: false, evidenceFlags: ['carry_compare_disagreed'] } })
  expect((await f.facts()).archive).toMatchObject({ carried: false, carry: { mode: 'compare', eligible: true } })
  expect((result as { completion: { receiptCarry: { comparison: unknown } } }).completion.receiptCarry.comparison).toMatchObject({ result: 'disagreed', executedCommands: 1 })
}, integrationTimeout)

it('compare never certifies: an end reached without the full verification is unverified', async () => {
  const f = await fixture()
  const result = await f.run({ verify: verify('archive'), archive: archive('compare', 'done'), done: done() })
  expect(result).toMatchObject({ state: { status: 'failed' }, completion: { ok: false, verified: false, reasons: ['unverified'] } })
  expect(result.completion).not.toHaveProperty('evidenceFlags')
}, integrationTimeout)

it('trusted: a carried receipt is refuted by a later failing verification of the same candidate', async () => {
  const hidden = 'const dir=["open","spec"].join("");if(!require("fs").existsSync(dir+"/changes/' + change + '"))process.exit(1)'
  const f = await fixture({ command: ['-e', hidden] })
  // A recipe that verifies anyway after a trusted carry and then ends: the failure must win over the carry.
  const result = await f.run({ verify: verify('archive'), archive: archive('trusted', 'verify-archive'), 'verify-archive': verify('done', 'done'), done: done() })
  expect(result).toMatchObject({ state: { status: 'failed' }, completion: { ok: false, verified: false, reasons: ['unverified'], evidenceFlags: ['carry_compare_disagreed'] } })
}, integrationTimeout)

it('resume after a carried receipt reproduces the same certification from the ledger', async () => {
  const f = await fixture()
  const nodes: Nodes = { ...recipe('trusted', 'ask'), ask: { kind: 'question', params: { text: 'Deliver?' }, ends: { next: 'done' } } }
  const paused = await f.run(nodes)
  expect(paused.state.status).toBe('paused')
  const before = await f.facts()
  expect(before.archive).toMatchObject({ carried: true })
  const result = await resumeRun(f.directory, { registry: f.registry, answers: { [paused.state.pendingInterrupts[0].id]: { answer: 'Yes' } } })
  expect(result).toMatchObject({ state: { status: 'succeeded' }, completion: { ok: true, verified: true, evidenceFlags: ['carried_receipt'] } })
  const after = await f.facts()
  expect(after.receipts).toEqual(before.receipts)
  expect(after.verifications).toBe(1)
  // A candidate that moved while the run waited is no longer the one the carried receipt names.
  const moved = await fixture({ runId: 'moved' })
  const waiting = await moved.run(nodes)
  writeFileSync(path.join(moved.repository, 'value.cjs'), 'module.exports = 2 // edited while waiting\n')
  expect(await resumeRun(moved.directory, { registry: moved.registry, answers: { [waiting.state.pendingInterrupts[0].id]: { answer: 'Yes' } } }))
    .toMatchObject({ state: { status: 'failed' }, completion: { ok: false, verified: false, reasons: ['unverified'] } })
}, integrationTimeout)

it('a fork does not inherit the carried certification: the forked run verifies its own candidate', async () => {
  const f = await fixture()
  const nodes: Nodes = { ...recipe('trusted', 'ask'), ask: { kind: 'question', params: { text: 'Deliver?' }, ends: { next: 'done' } } }
  expect((await f.run(nodes)).state.status).toBe('paused')
  const fork = await forkRun(f.directory, { fromNodePath: 'ask', runId: 'carry-fork', registry: f.registry })
  const paused = await resumeRun(fork.directory, { registry: f.registry })
  expect(paused.state.status).toBe('paused')
  const result = await resumeRun(fork.directory, { registry: f.registry, answers: { [paused.state.pendingInterrupts[0].id]: { answer: 'Yes' } } })
  expect(result).toMatchObject({ state: { status: 'failed' }, completion: { ok: false, verified: false, reasons: ['unverified'] } })
  expect(result.completion).not.toHaveProperty('evidenceFlags.0', 'carried_receipt')
  // Forked before the archive node, the child finds the change archived and has no baseline of its own: nothing
  // proves that only the artifact tree moved since its inherited verification, so the archive keeps its conditions
  // (`unverified`) and the recipe's failure route decides, instead of going on to delivery.
  const earlier = await forkRun(f.directory, { fromNodePath: 'archive', runId: 'carry-fork-archive', registry: f.registry })
  const again = await resumeRun(earlier.directory, { registry: f.registry })
  expect(again.state.status).toBe('failed')
  const facts = await f.facts(earlier.directory)
  expect(facts.archive).toEqual({ reason: 'unverified' })
  expect(facts.verifications).toBe(0)
}, integrationTimeout)

it('an archive that already happened is skipped only while the recorded baseline proves that nothing else moved', async () => {
  // Interrupted after the move (carry off): the resumed node finds the change archived and its own baseline intact.
  const f = await fixture()
  crash.afterArchive = true
  expect((await f.run(recipe(undefined))).state.status).toBe('interrupted')
  expect(f.archivedCount()).toBe(1)
  expect(await resumeRun(f.directory, { registry: f.registry, recover: ['archive'] })).toMatchObject({ state: { status: 'succeeded' }, completion: { ok: true, verified: true } })
  const facts = await f.facts()
  expect(facts.archive).toMatchObject({ change, skipped: true })
  expect(facts.archive).not.toHaveProperty('carry')
  expect(f.archivedCount()).toBe(1)
  // The post-archive verification still ran: the skip certifies nothing.
  expect(facts.verifications).toBe(2)
}, integrationTimeout)

it('a candidate that changed while the archive was interrupted is not skipped past its verified and bound-candidate conditions', async () => {
  const f = await fixture()
  crash.afterArchive = true
  expect((await f.run(recipe(undefined))).state.status).toBe('interrupted')
  // Something outside the artifact tree moves during the pause (a person's edit, a stray write): still passing, never verified or reviewed.
  writeFileSync(path.join(f.repository, 'value.cjs'), 'module.exports = 1 + 1\n')
  const resumed = await resumeRun(f.directory, { registry: f.registry, recover: ['archive'] })
  // Before the skip existed this was `unverified` too: the recipe's failure route re-verifies and re-reviews.
  expect(resumed).toMatchObject({ state: { status: 'failed' } })
  const facts = await f.facts()
  expect(facts.archive).toEqual({ reason: 'unverified' })
  expect(facts.verifications).toBe(1)
  // The same holds for the hashes the review and the approval bound.
  const bound = await fixture({ runId: 'carry-bound' })
  crash.afterArchive = true
  const nodes = (reviewed: string): Nodes => ({ verify: verify('archive'), archive: archive(undefined, 'verify-archive', { reviewedCandidate: reviewed, approvedCandidate: reviewed }), 'verify-archive': verify('done', 'failed'), done: done(), failed })
  const first = await bound.run(nodes('{{outputs.verify.candidateHash}}'))
  expect(first.state.status).toBe('interrupted')
  writeFileSync(path.join(bound.repository, 'extra.cjs'), 'module.exports = 3\n')
  expect(await resumeRun(bound.directory, { registry: bound.registry, recover: ['archive'] })).toMatchObject({ state: { status: 'failed' } })
  expect((await bound.facts()).archive).toEqual({ reason: 'unverified' })
}, integrationTimeout)

it('another run that finds the change archived has no baseline: its conditions are judged on the current candidate', async () => {
  const f = await fixture()
  expect(await f.run(recipe(undefined))).toMatchObject({ state: { status: 'succeeded' } })
  // Unverified, with stale bound hashes: refused, as before the skip existed.
  const stale = await f.run({ archive: archive(undefined, 'verify', { reviewedCandidate: 'stale', approvedCandidate: 'stale' }), verify: verify('done'), done: done() }, 'stale')
  expect(stale).toMatchObject({ state: { status: 'failed' } })
  // Verified first: the conditions hold on the current candidate, so the finished archive is skipped.
  // (An archive is a write node, so the engine still asks for a verification after it.)
  const reverified = await f.run({ verify: verify('archive'), archive: archive(undefined, 'verify-archive'), 'verify-archive': verify('done'), done: done() }, 'reverified')
  expect(reverified).toMatchObject({ state: { status: 'succeeded' }, completion: { ok: true, verified: true } })
  expect(f.archivedCount()).toBe(1)
  // Nothing is certified by the skip itself.
  expect(await f.run({ archive: archive('trusted', 'done', { requiresVerified: false }), done: done() }, 'skipped-only')).toMatchObject({ state: { status: 'failed' }, completion: { ok: false, reasons: ['unverified'] } })
  // Without `allowArchived` an unverified candidate is refused as well.
  const strict = await f.run({ archive: { kind: 'openspec-archive', params: { change, requiresVerified: true }, ends: { next: 'done', failed: 'failed' } }, done: done(), failed }, 'strict')
  expect(strict).toMatchObject({ state: { status: 'failed' } })
}, integrationTimeout)

it('an archive entered again on a new visit still publishes the archived candidate for archiveFrom, and carries no receipt', async () => {
  // The first visit moves the files and then reports a command failure; the recipe's retry edge enters the node again.
  const f = await fixture()
  crash.commandFailure = true
  const nodes: Nodes = { verify: verify('archive'), archive: { ...archive('trusted', 'verify-archive'), ends: { next: 'verify-archive', failed: 'retry' } },
    retry: { kind: 'condition', params: { expr: 'true' }, ends: { true: 'archive', false: 'archive' } }, 'verify-archive': verify('done', 'failed'), done: done({ archiveFrom: 'archive' }), failed }
  const result = await f.run(nodes)
  expect(result, JSON.stringify(result)).toMatchObject({ state: { status: 'succeeded' }, completion: { ok: true, verified: true, reasons: [] } })
  expect(f.archivedCount()).toBe(1)
  const facts = await f.facts()
  // The second visit found the change archived; the baseline of the first proves that only the artifact tree moved.
  expect(facts.archive).toMatchObject({ skipped: true, carried: false, carry: { eligible: false, reason: 'no_verified_candidate' } })
  expect(typeof facts.archive?.candidateHash).toBe('string')
  // No receipt crosses a visit: the post-archive verification ran and is what certifies the delivery.
  expect(facts.receipts.filter(receipt => receipt.kind === 'carried')).toEqual([])
  expect(facts.verifications).toBe(2)
  expect(result.completion).not.toHaveProperty('evidenceFlags')
}, integrationTimeout)

it('a crash between the move and the terminal commit still carries from the recorded baseline on recovery', async () => {
  const f = await fixture()
  crash.afterArchive = true
  const interrupted = await f.run(recipe('trusted'))
  expect(interrupted.state.status).toBe('interrupted')
  expect(interrupted.completion).toBeNull()
  expect(f.archivedCount()).toBe(1)
  const result = await resumeRun(f.directory, { registry: f.registry, recover: ['archive'] })
  expect(result, JSON.stringify(result)).toMatchObject({ state: { status: 'succeeded' }, completion: { ok: true, verified: true, evidenceFlags: ['carried_receipt'] } })
  const facts = await f.facts()
  expect(facts.archive).toMatchObject({ skipped: true, carried: true, carry: { eligible: true, reason: 'artifact_tree_only' } })
  expect(typeof facts.archive?.candidateHash).toBe('string')
  expect(facts.verifications).toBe(1)
}, integrationTimeout)

it('post-archive correction: without the binding a verified changed candidate reaches done; with archiveFrom it needs a new review', async () => {
  // The correction path a recipe may add after a failing post-archive verification: code changes after review and approval.
  const correction = (end: Record<string, unknown>): Nodes => ({ verify: verify('archive'), archive: archive('compare', 'correct'),
    correct: { kind: 'shell', params: { repositoryId: 'repo', argv: [process.execPath, '-e', 'require("fs").writeFileSync("extra.cjs","module.exports = 1\\n")'] }, ends: { ok: 'verify-again', fail: null, failed: null } },
    'verify-again': verify('done'), done: done(end) })
  // Pinned: the engine alone never bound `done` to the reviewed candidate after the archive.
  const unbound = await fixture()
  expect(await unbound.run(correction({}))).toMatchObject({ state: { status: 'succeeded' }, completion: { ok: true, verified: true } })
  const bound = await fixture({ runId: 'bound' })
  const result = await bound.run(correction({ archiveFrom: 'archive' }))
  expect(result).toMatchObject({ state: { status: 'failed' }, completion: { ok: false, verified: true, reasons: ['unreviewed_after_archive'] } })
  // The same binding accepts the untouched archived candidate.
  const clean = await fixture({ runId: 'clean' })
  expect(await clean.run({ verify: verify('archive'), archive: archive('compare', 'verify-archive'), 'verify-archive': verify('done'), done: done({ archiveFrom: 'archive' }) }))
    .toMatchObject({ state: { status: 'succeeded' }, completion: { ok: true, verified: true, reasons: [] } })
}, integrationTimeout)

import { closeSync, lstatSync, openSync, readSync, readlinkSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { candidateManifestHash, diffCandidateManifests, type CandidateFileChange, type CandidateManifest, type PipelineContext, type VerificationReceipt } from '../../pipeline/pipeline-state.js'
import { contentDigest } from './canonical-json.js'
import type { EngineCompletion, JsonValue, PieceExecutionContext, ReceiptEvidence } from './contracts.js'

/**
 * Verification receipt carried across the OpenSpec archive.
 *
 * The archive is a write: it moves the change's OpenSpec files, the candidate
 * hash changes and the receipt of the verified candidate no longer matches. When
 * the archive provably touched nothing but the artifact tree, and nothing the
 * verification plan runs can read that tree, the verified code is byte-identical
 * to the archived code and the receipt may be carried instead of running the
 * whole plan a second time.
 *
 * Every rule here fails closed: anything that cannot be established means "not
 * eligible", and the recipe's post-archive verification runs exactly as before.
 */
export type CarryMode = 'off' | 'compare' | 'trusted'
export const CARRY_MODES: readonly CarryMode[] = ['off', 'compare', 'trusted']
export const CARRIED_RECEIPT_KIND = 'carried'
/** `completion.evidenceFlags` values; every shortcut taken is named for the person. */
export const CARRIED_RECEIPT_FLAG = 'carried_receipt'
export const CARRY_COMPARE_FLAG_PREFIX = 'carry_compare_'

export type CarryReason =
  /** The archive changed no candidate file at all. */
  | 'unchanged'
  /** Every changed path lies in the artifact tree and no reader of that tree was found. */
  | 'artifact_tree_only'
  | 'no_verified_candidate'
  | 'receipt_not_full'
  | 'baseline_mismatch'
  | 'scope_changed'
  | 'artifact_root_outside_repository'
  | 'changed_outside_artifact_tree'
  | 'command_reads_artifact_tree'
  | 'source_references_artifact_tree'
  | 'unscannable_entry'
  | 'scan_limit'
  | 'scan_error'
  | 'candidate_changed'

export interface ArtifactTree { repositoryId: string; /** Repository-relative, forward slashes, no trailing slash. */ prefix: string; absolute: string }
export interface CarryScanLimits { maxFiles: number; maxBytes: number; maxMs: number }
export const DEFAULT_CARRY_SCAN_LIMITS: CarryScanLimits = { maxFiles: 50_000, maxBytes: 256 * 1024 * 1024, maxMs: 10_000 }
export interface CarryScanStats { files: number; bytes: number; skipped: number; durationMs: number }
export interface CarryDecision {
  eligible: boolean
  reason: CarryReason
  tree?: { repositoryId: string; prefix: string }
  /** Bounded; `changeCount` is the real total. */
  changes: CandidateFileChange[]
  changeCount: number
  /** The path or command that refused the carry. */
  offending?: { repositoryId?: string; path?: string; command?: string }
  scan?: CarryScanStats
}

const CHANGE_LIMIT = 200
const NEEDLE = 'openspec'
/** Prose is documentation about the artifact tree, never a program that reads it. */
// `.txt` is not prose here: CMakeLists.txt is a build program, and path lists and fixture manifests are inputs of checks.
const PROSE = new Set(['.md', '.mdx', '.markdown', '.rst', '.adoc'])
/** Agent instruction roots: prompts and skills for a provider, not sources a verification command runs. */
const AGENT_ROOTS = ['.claude', '.codex', '.gemini', '.kimi-code', '.agents']

const unix = (value: string): string => value.split(path.sep).join('/')
const within = (root: string, target: string): boolean => {
  const relative = path.relative(root, target)
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))
}
const mentions = (value: string): boolean => value.toLowerCase().includes(NEEDLE)

/**
 * The directory the archive is allowed to change: `openspec/` under the frozen
 * artifact root, expressed relative to the artifact repository. The artifact root
 * may be a sub-path of that repository, so this is never the literal `openspec/`.
 */
export function artifactTree(context: Pick<PipelineContext, 'artifactRoot' | 'artifactRepositoryId' | 'repositories'>): ArtifactTree | undefined {
  const repository = context.repositories.find(item => item.id === context.artifactRepositoryId)
  if (!repository || !within(repository.path, context.artifactRoot)) return undefined
  const relative = unix(path.relative(repository.path, context.artifactRoot))
  return { repositoryId: repository.id, prefix: relative ? relative + '/' + NEEDLE : NEEDLE, absolute: path.join(context.artifactRoot, NEEDLE) }
}

const inTree = (tree: ArtifactTree, repositoryId: string, file: string): boolean =>
  repositoryId === tree.repositoryId && (file === tree.prefix || file.startsWith(tree.prefix + '/'))

/**
 * A command of the verified plan that names the artifact tree, or declares it
 * (or a directory containing it) among its inputs, reads it. Absolute paths are
 * reduced to their repository-relative form first, so a checkout that merely
 * lives under a directory called `openspec-…` is not mistaken for a reader.
 */
export function commandReadingArtifactTree(context: Pick<PipelineContext, 'repositories'>, tree: ArtifactTree, receipt: Pick<VerificationReceipt, 'commands'>): string | undefined {
  const roots = context.repositories.map(repository => repository.path).sort((left, right) => right.length - left.length)
  const strip = (value: string): string => roots.reduce((text, root) => text.split(root).join(''), value)
  for (const command of receipt.commands) {
    const definition = command.checkDefinition, policy = definition?.policy
    const repository = context.repositories.find(item => item.id === command.repositoryId)
    const label = command.label ?? command.key ?? [command.command, ...command.args].join(' ').slice(0, 256)
    const texts = [command.command, ...command.args, command.cwd, command.key, command.label, definition?.command, ...(definition?.args ?? []), definition?.cwd,
      ...Object.entries(definition?.env ?? {}).flat(), ...(policy?.resources ?? [])]
    if (texts.some(value => typeof value === 'string' && mentions(strip(value)))) return label
    for (const input of [...(policy?.inputs ?? []), ...(policy?.toolchainInputs ?? [])]) {
      if (mentions(strip(input))) return label
      // A declared input that is the tree, lies inside it, or contains it (`.`) is a declared read.
      const absolute = path.resolve(repository?.path ?? tree.absolute, input)
      if (within(absolute, tree.absolute) || within(tree.absolute, absolute)) return label
    }
  }
  return undefined
}

export type CarryScan = { status: 'clean'; stats: CarryScanStats }
  | { status: 'reference' | 'unscannable' | 'limit' | 'error'; stats: CarryScanStats; repositoryId?: string; path?: string }

/**
 * Bounded static scan of the candidate (every repository) for a reference to the
 * artifact tree. Byte-level and case-insensitive on purpose: a source, a script,
 * a configuration file or a lockfile that so much as names the tree counts as a
 * reader. Only prose and agent instruction roots are skipped. A cap, an unreadable
 * entry or a nested repository ends the scan as "cannot tell", which callers
 * treat as "reads the artifact tree".
 */
export function scanForArtifactReferences(manifest: CandidateManifest, tree: ArtifactTree, limits: CarryScanLimits = DEFAULT_CARRY_SCAN_LIMITS, now: () => number = Date.now): CarryScan {
  const started = now(), stats: CarryScanStats = { files: 0, bytes: 0, skipped: 0, durationMs: 0 }
  const done = <T extends CarryScan>(value: T): T => { stats.durationMs = Math.max(0, now() - started); return value }
  const chunk = Buffer.allocUnsafe(1024 * 1024), overlap = NEEDLE.length - 1
  try {
    for (const repository of manifest.repositories) {
      for (const [file] of repository.files) {
        const at = { repositoryId: repository.id, path: file }
        if (inTree(tree, repository.id, file)) continue
        const first = file.split('/')[0]
        if (AGENT_ROOTS.includes(first) || PROSE.has(path.posix.extname(file).toLowerCase())) { stats.skipped++; continue }
        if (mentions(file)) return done({ status: 'reference', stats, ...at })
        if (now() - started > limits.maxMs || ++stats.files > limits.maxFiles) return done({ status: 'limit', stats, ...at })
        const absolute = path.join(repository.path, file), stat = lstatSync(absolute)
        if (stat.isSymbolicLink()) {
          if (mentions(readlinkSync(absolute))) return done({ status: 'reference', stats, ...at })
          let target: string | undefined
          try { target = realpathSync(absolute) } catch { /* a dangling link reads nothing */ }
          if (target !== undefined) {
            let real = tree.absolute
            try { real = realpathSync(tree.absolute) } catch { /* the tree may not exist yet */ }
            if (within(target, real) || within(real, target)) return done({ status: 'reference', stats, ...at })
          }
          continue
        }
        // A nested repository (gitlink) or a special file cannot be bounded here.
        if (!stat.isFile()) return done({ status: 'unscannable', stats, ...at })
        stats.bytes += stat.size
        if (stats.bytes > limits.maxBytes) return done({ status: 'limit', stats, ...at })
        const descriptor = openSync(absolute, 'r')
        try {
          let carry = '', read: number
          while ((read = readSync(descriptor, chunk, 0, chunk.length, null)) > 0) {
            const text = carry + chunk.toString('latin1', 0, read).toLowerCase()
            if (text.includes(NEEDLE)) return done({ status: 'reference', stats, ...at })
            carry = text.slice(-overlap)
            if (now() - started > limits.maxMs) return done({ status: 'limit', stats, ...at })
          }
        } finally { closeSync(descriptor) }
      }
    }
  } catch { return done({ status: 'error', stats }) }
  return done({ status: 'clean', stats })
}

export interface CarryEvaluation {
  context: Pick<PipelineContext, 'artifactRoot' | 'artifactRepositoryId' | 'repositories'>
  /** Manifest of the verified candidate, taken before the archive wrote anything. */
  before: CandidateManifest
  /** Manifest of the candidate after the archive. */
  after: CandidateManifest
  /** The full receipt of `before`, re-read from the ledger by the caller. */
  receipt: Pick<VerificationReceipt, 'kind' | 'valid' | 'candidateHash' | 'commands' | 'unverifiedRepositories'>
  limits?: CarryScanLimits
  now?: () => number
}

/** Pure decision: may the receipt of `before` stand for `after`? */
export function evaluateCarry(input: CarryEvaluation): CarryDecision {
  const all = diffCandidateManifests(input.before, input.after)
  const base = { changes: all.slice(0, CHANGE_LIMIT), changeCount: all.length }
  const refuse = (reason: CarryReason, extra: Partial<CarryDecision> = {}): CarryDecision => ({ eligible: false, reason, ...base, ...extra })
  const receipt = input.receipt
  if (!receipt.valid || receipt.kind !== 'full' || !receipt.commands.length || receipt.unverifiedRepositories?.length) return refuse('receipt_not_full')
  if (receipt.candidateHash !== candidateManifestHash(input.before)) return refuse('baseline_mismatch')
  if (input.before.scopeHash !== input.after.scopeHash) return refuse('scope_changed')
  const tree = artifactTree(input.context)
  if (!tree) return refuse('artifact_root_outside_repository')
  const where = { tree: { repositoryId: tree.repositoryId, prefix: tree.prefix } }
  if (!all.length) return { eligible: true, reason: 'unchanged', ...base, ...where }
  const outside = all.find(change => !inTree(tree, change.repositoryId, change.path))
  if (outside) return refuse('changed_outside_artifact_tree', { ...where, offending: { repositoryId: outside.repositoryId, path: outside.path } })
  const command = commandReadingArtifactTree(input.context, tree, receipt)
  if (command !== undefined) return refuse('command_reads_artifact_tree', { ...where, offending: { command } })
  const scan = scanForArtifactReferences(input.after, tree, input.limits, input.now)
  if (scan.status !== 'clean') {
    const reason: CarryReason = scan.status === 'reference' ? 'source_references_artifact_tree' : scan.status === 'unscannable' ? 'unscannable_entry' : scan.status === 'limit' ? 'scan_limit' : 'scan_error'
    return refuse(reason, { ...where, scan: scan.stats, ...(scan.path !== undefined ? { offending: { repositoryId: scan.repositoryId, path: scan.path } } : {}) })
  }
  return { eligible: true, reason: 'artifact_tree_only', ...base, ...where, scan: scan.stats }
}

/** What a carried receipt records: where it came from, both candidates and the exact path difference. */
export interface CarriedReceiptEvidence {
  kind: typeof CARRIED_RECEIPT_KIND
  schemaVersion: 1
  /** `trusted` certifies the archived candidate; `compare` is recorded only, for comparison with the full verification that still runs. */
  mode: Exclude<CarryMode, 'off'>
  /** The full verification receipt this one stands on. */
  carriedFrom: string
  fromCandidateHash: string
  candidateHash: string
  /** The plan of the full receipt this one stands on (`receiptPlanHash`). Always present: every command that ran, a role's proposals for this change included. */
  planHash: string
  /**
   * The same identity without the commands a role proposed for this change: the project's own plan, equal across
   * changes while the project's checks stay the same. A host binds earned trust to this one. Absent when the full
   * receipt did not record it (a receipt no `verify` node wrote).
   */
  configuredPlanHash?: string
  reason: CarryReason
  tree: { repositoryId: string; prefix: string }
  changes: CandidateFileChange[]
  changeCount: number
  scan?: CarryScanStats
  completedAt: string
}

/**
 * A carried receipt is a distinct kind of evidence. It is stored with scope
 * `scoped`, which no reader treats as a certification, so only the explicit
 * carried-receipt check of an `end` node can accept it.
 */
export function carriedReceipt(id: string, evidence: CarriedReceiptEvidence): ReceiptEvidence {
  return { id, candidateHash: evidence.candidateHash, valid: true, scope: 'scoped', evidence: JSON.parse(JSON.stringify(evidence)) as JsonValue }
}
export function carriedEvidence(receipt: Pick<ReceiptEvidence, 'evidence'> | undefined): CarriedReceiptEvidence | undefined {
  const evidence = receipt?.evidence
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence) || evidence.kind !== CARRIED_RECEIPT_KIND) return undefined
  return evidence as unknown as CarriedReceiptEvidence
}

/** The public, bounded summary a node output or the completion carries. */
export interface CarrySummary {
  mode: Exclude<CarryMode, 'off'>
  eligible: boolean
  reason: CarryReason
  receiptId?: string
  carriedFrom?: string
  fromCandidateHash?: string
  candidateHash?: string
  /** Present whenever a receipt was carried (`receiptId`). */
  planHash?: string
  /** The project's own plan, without a role's proposals (see `CarriedReceiptEvidence.configuredPlanHash`). */
  configuredPlanHash?: string
  tree?: { repositoryId: string; prefix: string }
  changeCount?: number
  /** At most 20 paths; the receipt keeps up to 200. */
  changes?: CandidateFileChange[]
  offending?: { repositoryId?: string; path?: string; command?: string }
  scan?: CarryScanStats
}
export function carrySummary(mode: Exclude<CarryMode, 'off'>, decision: CarryDecision, receipt?: ReceiptEvidence): CarrySummary {
  const evidence = carriedEvidence(receipt)
  return { mode, eligible: decision.eligible, reason: decision.reason, ...(decision.tree ? { tree: decision.tree } : {}), changeCount: decision.changeCount, changes: decision.changes.slice(0, 20),
    ...(decision.offending ? { offending: decision.offending } : {}), ...(decision.scan ? { scan: decision.scan } : {}),
    ...(receipt && evidence ? { receiptId: receipt.id, carriedFrom: evidence.carriedFrom, fromCandidateHash: evidence.fromCandidateHash, candidateHash: evidence.candidateHash, planHash: evidence.planHash, ...(evidence.configuredPlanHash ? { configuredPlanHash: evidence.configuredPlanHash } : {}) } : {}) }
}

/** A trusted carried receipt that certifies the current candidate. `planHash` is the plan of the receipt it stands on: never absent. */
export interface CarriedVerification { receiptId: string; carriedFrom: string; fromCandidateHash: string; candidateHash: string; planHash: string; configuredPlanHash?: string; changeCount: number }
/**
 * How a full verification of the archived candidate compared with the carry
 * decision. `agreed`: at least one command really ran and the plan passed.
 * `disagreed`: a command failed on the tree the carry called identical.
 * `inconclusive`: nothing independent was learnt (every command was reused, or
 * the receipt is invalid for a reason other than a failing command).
 */
export interface CarryComparison {
  result: 'agreed' | 'disagreed' | 'inconclusive'
  mode: Exclude<CarryMode, 'off'>
  carriedReceiptId: string
  receiptId: string
  candidateHash: string
  /** The plan that was compared; falls back to the plan the carry was computed for. */
  planHash: string
  /** The project's own plan of the verification that was compared (without a role's proposals); falls back to the carried receipt's. */
  configuredPlanHash?: string
  executedCommands: number
  reusedCommands: number
}
/**
 * The identity of the plan a receipt ran: its commands in order, with each directory relative to
 * its repository, so the same plan has the same hash in every checkout. Engine receipts carry no
 * plan hash of their own; a host that earns trust per plan reads this one.
 */
export function receiptPlanHash(context: Pick<PipelineContext, 'repositories'>, receipt: { commands: ReadonlyArray<{ repositoryId: string; command: string; args?: readonly string[]; cwd?: string }> }): string {
  const commands = Array.isArray(receipt.commands) ? receipt.commands : []
  return contentDigest(commands.map(command => {
    const root = context.repositories.find(repository => repository.id === command.repositoryId)?.path
    const cwd = root && typeof command.cwd === 'string' && path.isAbsolute(command.cwd) ? unix(path.relative(root, command.cwd)) || '.' : unix(command.cwd ?? '.') || '.'
    return { repositoryId: command.repositoryId, command: command.command, args: [...(command.args ?? [])], cwd }
  }))
}
export function compareWithVerification(carried: { id: string; evidence: CarriedReceiptEvidence }, full: { id: string; valid: boolean; scope: string; evidence: Pick<VerificationReceipt, 'commands' | 'unverifiedRepositories' | 'planHash'> & { configuredPlanHash?: unknown } }, context?: Pick<PipelineContext, 'repositories'>): CarryComparison {
  const commands = Array.isArray(full.evidence.commands) ? full.evidence.commands : []
  const ran = commands.filter(command => command.disposition !== 'reused' && command.disposition !== 'not-run')
  const failed = ran.some(command => command.exitCode !== 0)
  const certifies = full.valid && full.scope === 'full' && commands.length > 0 && !full.evidence.unverifiedRepositories?.length
  // The plan of the verification that was compared: a valid full receipt lists every command of its plan, run or reused.
  // A red receipt stops at its first failure and does not list the whole plan, so it falls back to the plan the carry was computed for.
  const planHash = full.evidence.planHash ?? (context && full.valid && commands.length ? receiptPlanHash(context, full.evidence) : carried.evidence.planHash)
  // A verify node records its own plan without proposals on every receipt, red ones included.
  const configuredPlanHash = typeof full.evidence.configuredPlanHash === 'string' && full.evidence.configuredPlanHash ? full.evidence.configuredPlanHash : carried.evidence.configuredPlanHash
  return { result: failed ? 'disagreed' : certifies && ran.length > 0 ? 'agreed' : 'inconclusive', mode: carried.evidence.mode, carriedReceiptId: carried.id, receiptId: full.id,
    candidateHash: carried.evidence.candidateHash, planHash, ...(configuredPlanHash ? { configuredPlanHash } : {}), executedCommands: ran.length, reusedCommands: commands.length - ran.length }
}

/** True when both manifests share a scope and every path that differs lies in the artifact tree (no difference counts). */
export function confinedToArtifactTree(context: CarryEvaluation['context'], before: CandidateManifest, after: CandidateManifest): boolean {
  const tree = artifactTree(context)
  return tree !== undefined && before.scopeHash === after.scopeHash && diffCandidateManifests(before, after).every(change => inTree(tree, change.repositoryId, change.path))
}

/**
 * The archive's side of the port: what was carried, and the archived candidate
 * hash a later `end` may bind to. `confinedToArtifactTree` is independent of the
 * carry decision: it only says that no code moved since the recorded baseline.
 */
export interface CarryOutcome { decision: CarryDecision; receipt?: ReceiptEvidence; candidateHash: string | null; confinedToArtifactTree: boolean; summary: CarrySummary }

/** A carried receipt that must not be committed: the archive output stops claiming it. */
export function withdrawCarriedOutput(output: JsonValue | undefined): JsonValue | undefined {
  if (!output || typeof output !== 'object' || Array.isArray(output)) return output
  const { candidateHash: _moved, ...rest } = output
  const carry = rest.carry && typeof rest.carry === 'object' && !Array.isArray(rest.carry) ? rest.carry : {}
  return { ...rest, carried: false, carry: { ...carry, eligible: false, reason: 'candidate_changed' satisfies CarryReason } }
}

/** Engine-owned operations behind receipt carry; optional so a host of pieces without them keeps today's behaviour. */
export interface ReceiptCarryPort {
  /** Before the archive writes: durably record the candidate's manifest and, when it is verified, the receipt that covers it. */
  beginReceiptCarry(context: PieceExecutionContext): void
  /**
   * Whether the manifest this archive node recorded before it wrote (in this visit or an earlier one)
   * proves that every difference from the current candidate lies in the artifact tree. Absent or false:
   * an archive found already done proves nothing about the rest of the candidate.
   */
  archiveBaselineHolds?(context: PieceExecutionContext): boolean
  /** After the archive (or on a retry that finds it already done): decide, and build the carried receipt when eligible. */
  completeReceiptCarry(context: PieceExecutionContext, mode: Exclude<CarryMode, 'off'>): CarryOutcome
  /** A trusted carried receipt for the current candidate, re-validated against the ledger; null otherwise. */
  carriedVerification(context: PieceExecutionContext): CarriedVerification | null
  /** The latest comparison between a carried receipt and a full verification of the same candidate. */
  carryComparison(context: PieceExecutionContext): CarryComparison | null
}

/** `completion` additions of an `end` node. Absent unless a carry was used or compared. */
export type CarryCompletion = EngineCompletion

import { spawnSync } from 'node:child_process'
import { lstatSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { changeDirectory, NON_TEST_EXTENSION, scanTags, TEST_FILE, touchedRequirements, traceSpecs, type SpecTraceReport, type TraceTest } from '../../../pipeline/spec-trace.js'
import { pipelineStateDirectory, type PipelineContext, type VerificationReceipt } from '../../../pipeline/pipeline-state.js'
import { changeManifest, repositoryChanges, repositoryHead, type RepositoryChangeSet } from '../../change-scope.js'
import { commandReachesTest, TEST_FILE_PATTERN } from '../../compact/test-reachability.js'
import { artifactPath, DEFAULT_PROJECT_CONFIG } from '../../openspec.js'
import { EngineError, type JsonObject, type JsonValue, type Piece, type PieceExecutionContext, type PieceResult } from '../contracts.js'
import { humanCheckText, taskCheckboxes } from './artifact-contract.js'
import { blastRadiusCoverage, blastRadiusSection, coverageLabel } from './derivation-coverage.js'
import type { PieceDependencies, PieceDependencyProvider } from './ports.js'
import { boundedText, historyEntry, json, paramsSchema, text } from './shared.js'
import { ecosystemOf, lineSimilarity, taggedTestStrength, weakening, type TestStrength, type Weakening } from './test-strength.js'

/**
 * The `requirement-trace` piece: a deterministic, read-only report of what a change's tests
 * claim, computed from the delta specs, the tree and git. It reports; it never approves,
 * never edits and never replaces the reviewer's judgement of whether a test demonstrates a
 * requirement. A tag proves that a test claims a requirement, not that it demonstrates it.
 *
 * Outcomes (the recipe routes, the piece only names what it saw):
 * - `gaps`: a requirement the change adds or modifies has no tagged test, only hollow or
 *   skipped ones, a changed test cites a requirement that does not exist or, with a
 *   receipt, a tagged test did not run or failed. The author can close each one.
 * - `incomplete`: the report is not a complete picture (truncated scan, change set not
 *   measurable, no current receipt in `receipt` mode). Never treat it as clean.
 * - `attention`: no gap, but a reviewer must judge deleted or weakened tests or files outside
 *   the plan's declared scope.
 * - `clean`: none of the above was found. This is not an approval.
 */
export const REQUIREMENT_TRACE_SCHEMA_VERSION = 1
export const REQUIREMENT_TRACE_OUTCOMES = ['clean', 'attention', 'gaps', 'incomplete', 'failed'] as const
/** Entries per list in the output; `counts` always holds the full totals. */
const LIST_LIMIT = 50
/** Changed test files compared with their base before the report is `incomplete`. */
const CHANGED_TESTS_LIMIT = 400
/** Largest test file read or fetched from the base. */
const FILE_BYTES_LIMIT = 1_048_576
/** A deleted test file whose lines live on in an added file at or above this share was renamed. */
const RENAME_SIMILARITY = 0.5

type Mode = 'static' | 'receipt'
type Labelled = { repositoryId: string; path: string }
export type IncompleteReason = 'scan-truncated' | 'change-not-found' | 'changes-unavailable' | 'changes-truncated' | 'changed-tests-limit' | 'no-current-receipt'

interface TracedTest { file: string; line: number; strength: TestStrength }
export interface RequirementTrace {
  schemaVersion: typeof REQUIREMENT_TRACE_SCHEMA_VERSION
  change: string
  mode: Mode
  /** Same value as the node outcome. */
  status: 'clean' | 'attention' | 'gaps' | 'incomplete'
  clean: boolean
  candidateHash: string | null
  requirements: {
    /** Requirements the change adds, modifies or renames. */
    touched: number
    /** Touched requirements at least one test claims with a tag that is not hollow or skipped. */
    tagged: number
    untested: Array<{ id: string; name: string }>
    /** Every tagged test of the requirement is certainly unable to assert, or never runs. */
    hollow: Array<{ id: string; name: string; tests: TracedTest[] }>
    /** Requirements a `[human]` task of the plan names: reported for the person, never a gap. */
    humanOnly: Array<{ id: string; name: string; task: string }>
    /**
     * Requirements without any tagged test that the author declared untestable, with the reason given
     * (`untestableFrom`): for the reviewer and the person to judge, never a gap and never an approval.
     */
    declaredUntestable: Array<{ id: string; name: string; reason: string }>
    /** Tagged tests whose strength could not be decided statically. */
    testsNotAnalysed: number
  }
  /** Tags that cite a requirement that does not exist; `changed` says whether the candidate touched the file (null: unknown). */
  unknownTags: Array<{ tag: string; file: string; line: number; changed: boolean | null }>
  tests: {
    deleted: string[]
    renamed: Array<{ from: string; to: string }>
    weakened: Array<{ file: string; findings: Weakening[] }>
    /** Changed test files this piece cannot compare with their base (language, size, unreadable). */
    notAnalysed: string[]
  }
  /** Changed files design.md's Blast radius does not name, when the plan declares one. */
  scope: { declared: boolean; outside: string[] }
  /** `receipt` mode only. */
  receipt: { id: string; kind: 'full' | 'scoped' } | null
  demonstrated: Array<{ id: string; tests: number }>
  undemonstrated: Array<{ id: string; reason: 'no-test' | 'not-executed' | 'failed' }>
  truncated: boolean
  incomplete: IncompleteReason[]
  counts: { untested: number; hollow: number; unknownTags: number; unknownTagsChanged: number; deleted: number; renamed: number; weakened: number; testsNotAnalysed: number; outsideScope: number; humanOnly: number; declaredUntestable: number; undemonstrated: number }
  /** Bounded text a prompt can interpolate as a host fact. */
  summary: string
}

/** A test file by the tracer's own shapes or the broader directory shapes (`tests/…`, `__tests__/…`). */
export function isTestPath(file: string): boolean {
  if (TEST_FILE.test(file)) return true
  // The broad shapes also match data and documents (`openspec/specs/x/spec.md`, `tests/fixtures/a.json`): those never count.
  // Any other file with an extension does, in whatever language (`tests/suite.lua`): the tracer reads its tags the same way.
  return TEST_FILE_PATTERN.test(file) && /\.[A-Za-z0-9]+$/.test(file) && !NON_TEST_EXTENSION.test(file) && !/^(?:openspec|\.specrails)\//.test(file)
}

function gitEnv(): NodeJS.ProcessEnv {
  // An inherited GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE must not redirect the inspection.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')))
  return { ...env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' }
}
/** A file's content at the base commit, or undefined (absent there, too large, binary, not a git checkout). */
function baseContent(root: string, base: string, file: string): string | undefined {
  // git is a real executable on every platform: no shell, no quoting.
  const result = spawnSync('git', ['-c', 'core.quotePath=false', '-C', root, 'cat-file', 'blob', `${base}:${file}`], { env: gitEnv(), encoding: 'utf8', maxBuffer: FILE_BYTES_LIMIT, windowsHide: true })
  if (result.error || result.status !== 0 || typeof result.stdout !== 'string' || result.stdout.includes('\0')) return undefined
  return result.stdout
}
function currentContent(root: string, file: string): string | undefined {
  try {
    const absolute = path.resolve(root, file)
    const relative = path.relative(root, absolute)
    if (relative.startsWith('..') || path.isAbsolute(relative)) return undefined
    const stat = lstatSync(absolute)
    if (!stat.isFile() || stat.size > FILE_BYTES_LIMIT) return undefined
    const content = readFileSync(absolute, 'utf8')
    return content.includes('\0') ? undefined : content
  } catch { return undefined }
}

/** Files per repository in the measured change set before it is reported truncated. */
const CHANGE_SET_LIMIT = 5000
/**
 * The candidate's change set per repository and the base it is measured against, without
 * writing anything: the host's frozen base, else the base Core already recorded for the run,
 * else HEAD. Untracked files the run's base record lists as present before the run are not
 * part of the change. Throws when a repository is not a git checkout.
 */
function measureChanges(context: PipelineContext, change: string): { sets: RepositoryChangeSet[]; bases: Record<string, string> } {
  let recorded: Record<string, { base?: unknown; preexisting?: unknown }> = {}
  try {
    const value = JSON.parse(readFileSync(path.join(pipelineStateDirectory(context), 'change-base.json'), 'utf8')) as { schemaVersion?: number; repositories?: typeof recorded }
    if (value.schemaVersion === 1 && value.repositories && typeof value.repositories === 'object') recorded = value.repositories
  } catch { /* no base recorded for this run yet */ }
  const bases: Record<string, string> = {}
  const sets = context.repositories.map(repository => {
    const record = recorded[repository.id]
    const known = typeof record?.base === 'string' && /^[a-f0-9]{40,64}$/.test(record.base) ? record.base : undefined
    const base = known ?? repository.baseSha ?? repositoryHead(repository.path)
    if (!base) throw new Error('No base commit for repository ' + repository.id)
    bases[repository.id] = base
    const preexisting = new Set(known && Array.isArray(record?.preexisting) ? record.preexisting.filter((item): item is string => typeof item === 'string') : [])
    const files = repositoryChanges(context, repository, base, change).filter(file => !(file.status === 'added' && preexisting.has(file.path)))
    return { repositoryId: repository.id, ...(repository.scope ? { scope: repository.scope } : {}), files: files.slice(0, CHANGE_SET_LIMIT), truncated: files.length > CHANGE_SET_LIMIT }
  })
  return { sets, bases }
}

/** How many declarations one reply may carry, and how long a reason may be. */
const DECLARED_LIMIT = 50, DECLARED_REASON_LIMIT = 600
/**
 * Touched requirements the author of a committed structured reply declared untestable:
 * `structured.untestable = [{ requirement: "<capability>/<slug>", reason: "<text>" }]`.
 * An entry without a reason, or naming a requirement the change does not touch, is ignored.
 */
export function declaredUntestableRequirements(output: JsonValue | undefined, ids: readonly string[]): Map<string, string> {
  const found = new Map<string, string>()
  const structured = output && typeof output === 'object' && !Array.isArray(output) ? output.structured : undefined
  const list = structured && typeof structured === 'object' && !Array.isArray(structured) ? structured.untestable : undefined
  if (!Array.isArray(list)) return found
  const touched = new Set(ids)
  for (const entry of list.slice(0, DECLARED_LIMIT)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.requirement !== 'string' || typeof entry.reason !== 'string') continue
    const id = entry.requirement.trim().toLowerCase().replace(/^\[?spec:\s*/, '').replace(/\]$/, ''), reason = entry.reason.trim()
    if (reason && touched.has(id) && !found.has(id)) found.set(id, reason.slice(0, DECLARED_REASON_LIMIT))
  }
  return found
}

/** Touched requirements a `[human]` task names by id (`capability/slug`, alone or inside a `[spec:…]` tag). */
export function humanOnlyRequirements(tasks: string, ids: readonly string[]): Map<string, string> {
  const found = new Map<string, string>()
  for (const task of taskCheckboxes(tasks)) {
    if (!task.human) continue
    const lower = task.text.toLowerCase()
    for (const id of ids) {
      if (found.has(id)) continue
      const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      if (new RegExp(`(?<![a-z0-9/-])${escaped}(?![a-z0-9/-])`).test(lower)) found.set(id, humanCheckText(task.text).slice(0, 300))
    }
  }
  return found
}

interface ChangedTests { deleted: Labelled[]; renamed: Array<{ repositoryId: string; from: string; to: string }>; weakened: Array<Labelled & { findings: Weakening[] }>; notAnalysed: Labelled[]; limited: boolean }
/** Deleted, renamed and weakened test files of the candidate, relative to each repository's base. */
function changedTests(deps: PieceDependencies, sets: readonly RepositoryChangeSet[], bases: Record<string, string>, signal: AbortSignal): ChangedTests {
  const result: ChangedTests = { deleted: [], renamed: [], weakened: [], notAnalysed: [], limited: false }
  let budget = CHANGED_TESTS_LIMIT
  const compare = (repositoryId: string, root: string, base: string, before: string, after: string): void => {
    const ecosystem = ecosystemOf(after), previous = ecosystem ? baseContent(root, base, before) : undefined, now = ecosystem ? currentContent(root, after) : undefined
    const findings = ecosystem && previous !== undefined && now !== undefined ? weakening(previous, now, ecosystem) : undefined
    if (!findings) result.notAnalysed.push({ repositoryId, path: after })
    else if (findings.length) result.weakened.push({ repositoryId, path: after, findings })
  }
  for (const set of sets) {
    const repository = deps.context.repositories.find(item => item.id === set.repositoryId), base = bases[set.repositoryId]
    if (!repository || !base) continue
    const added = set.files.filter(file => file.status === 'added' && !file.path.endsWith('/'))
    for (const file of set.files) {
      if (!isTestPath(file.path) || file.status === 'added') continue
      if (signal.aborted) throw new EngineError('aborted', 'Requirement trace cancelled')
      if (budget-- <= 0) { result.limited = true; break }
      if (file.status === 'modified') { compare(set.repositoryId, repository.path, base, file.path, file.path); continue }
      // A deleted test file whose content lives on in an added file was renamed or moved, not deleted.
      const before = baseContent(repository.path, base, file.path)
      let best: { path: string; similarity: number } | undefined
      if (before !== undefined) {
        // Same file name first: the usual move between directories.
        const name = path.posix.basename(file.path)
        for (const candidate of [...added].sort((left, right) => Number(path.posix.basename(right.path) === name) - Number(path.posix.basename(left.path) === name)).slice(0, CHANGED_TESTS_LIMIT)) {
          const content = currentContent(repository.path, candidate.path)
          const similarity = content === undefined ? 0 : lineSimilarity(before, content)
          if (similarity >= RENAME_SIMILARITY && (!best || similarity > best.similarity)) best = { path: candidate.path, similarity }
          if (best?.similarity === 1) break
        }
      }
      if (!best) { result.deleted.push({ repositoryId: set.repositoryId, path: file.path }); continue }
      result.renamed.push({ repositoryId: set.repositoryId, from: file.path, to: best.path })
      compare(set.repositoryId, repository.path, base, file.path, best.path)
    }
  }
  return result
}

/** The current candidate's valid receipt, with working directories relative to each repository (what reachability expects). */
function currentReceipt(deps: PieceDependencies, context: PieceExecutionContext): VerificationReceipt | undefined {
  let receipt: VerificationReceipt | undefined
  try {
    const port = deps.verification(context)
    receipt = port.previous && port.previous.valid && port.previous.candidateHash === port.candidateHash ? port.previous : undefined
  } catch { return undefined }
  return receipt
}

const bounded = <T>(items: readonly T[]): T[] => items.slice(0, LIST_LIMIT)

export function requirementTracePiece(bindings: PieceDependencyProvider): Piece {
  return {
    descriptor: { kind: 'requirement-trace', paramsSchema: paramsSchema({
      change: { type: 'string', minLength: 1, maxLength: 128 },
      mode: { enum: ['static', 'receipt'] },
      maxTestFiles: { type: 'integer', minimum: 1, maximum: 20_000 },
      untestableFrom: { type: 'string', minLength: 1, maxLength: 128 },
    }, ['change']), outcomes: REQUIREMENT_TRACE_OUTCOMES, effect: 'read', requiresAI: false },
    async execute(params, context): Promise<PieceResult> {
      const deps = bindings(), change = text(params.change), mode: Mode = params.mode === 'receipt' ? 'receipt' : 'static'
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(change) || change.length > 64) throw new EngineError('invalid_arguments', 'Invalid change identifier')
      const root = deps.context.artifactRoot, multiple = deps.context.repositories.length > 1
      const label = (item: Labelled): string => coverageLabel(item, multiple)
      const incomplete = new Set<IncompleteReason>()
      if (!changeDirectory(root, change)) incomplete.add('change-not-found')

      // 1. Requirements against tags (and, with a receipt, against what ran).
      const receipt = mode === 'receipt' ? currentReceipt(deps, context) : undefined
      if (mode === 'receipt' && !receipt) incomplete.add('no-current-receipt')
      const report: SpecTraceReport = traceSpecs({
        specsRoot: root, changes: [change], repositories: deps.context.repositories.map(repository => ({ id: repository.id, root: repository.path })),
        ...(typeof params.maxTestFiles === 'number' ? { maxFiles: params.maxTestFiles } : {}),
        ...(receipt ? { reaches: commandReachesTest, receipt: { id: receipt.id, commands: receipt.commands.map(command => {
          const repositoryRoot = deps.context.repositories.find(item => item.id === command.repositoryId)?.path
          const cwd = repositoryRoot && command.cwd ? path.relative(repositoryRoot, path.resolve(repositoryRoot, command.cwd)) : ''
          return { repositoryId: command.repositoryId, command: command.command, args: command.args, ...(cwd && !cwd.startsWith('..') ? { cwd } : {}), exitCode: command.exitCode }
        }) } } : {}),
      })
      if (report.truncated) incomplete.add('scan-truncated')
      const touched = touchedRequirements(root, change)
      const rows = new Map([...report.demonstrated.map(item => [item.id, { name: item.name, tests: item.tests, reason: undefined as undefined | 'no-test' | 'not-executed' | 'failed' }] as const),
        ...report.undemonstrated.map(item => [item.id, { name: item.name, tests: item.tests, reason: item.reason }] as const)])

      // 2. What each tagged test of a touched requirement can prove, statically.
      const sources = new Map<string, { content: string | undefined; forms: Map<number, 'title' | 'comment'> }>()
      const strengthOf = (test: TraceTest): TestStrength => {
        const key = test.repositoryId + '\0' + test.file
        let source = sources.get(key)
        if (!source) {
          const repository = deps.context.repositories.find(item => item.id === test.repositoryId)
          const content = repository ? currentContent(repository.path, test.file) : undefined
          source = { content, forms: new Map(content === undefined ? [] : scanTags(content).map(tag => [tag.line, tag.form] as const)) }
          sources.set(key, source)
        }
        const form = source.forms.get(test.line)
        return source.content === undefined || !form ? 'not-analysed' : taggedTestStrength(source.content, test.line, form, ecosystemOf(test.file))
      }
      let tasks = ''
      try { tasks = readFileSync(path.join(changeDirectory(root, change) ?? root, 'tasks.md'), 'utf8') } catch { /* no plan tasks: no human-only escape */ }
      const human = humanOnlyRequirements(tasks, touched)
      const declarable = typeof params.untestableFrom === 'string'
      const untestable = declarable ? declaredUntestableRequirements(context.state.$outputs[params.untestableFrom as string], touched) : new Map<string, string>()
      const declaredUntestable: RequirementTrace['requirements']['declaredUntestable'] = []
      const untested: RequirementTrace['requirements']['untested'] = [], hollow: RequirementTrace['requirements']['hollow'] = [], humanOnly: RequirementTrace['requirements']['humanOnly'] = []
      const demonstrated: RequirementTrace['demonstrated'] = [], undemonstrated: RequirementTrace['undemonstrated'] = []
      let tagged = 0, testsNotAnalysed = 0
      for (const id of touched) {
        if (context.signal.aborted) throw new EngineError('aborted', 'Requirement trace cancelled')
        const row = rows.get(id) ?? { name: id, tests: [], reason: 'no-test' as const }
        // With a receipt the demonstrated row lists only the tests that passed; the tags are the same either way.
        const tests = row.tests.map(test => ({ file: label({ repositoryId: test.repositoryId, path: test.file }), line: test.line, strength: strengthOf(test) }))
        const weak = tests.length > 0 && tests.every(test => test.strength === 'hollow' || test.strength === 'skipped')
        const escape = human.get(id)
        if (!tests.length || weak) {
          if (escape !== undefined) humanOnly.push({ id, name: row.name, task: escape })
          // Only a requirement nobody tagged: a hollow or skipped test that claims it stays a gap.
          else if (!tests.length && untestable.has(id)) declaredUntestable.push({ id, name: row.name, reason: untestable.get(id)! })
          else if (!tests.length) untested.push({ id, name: row.name })
          else hollow.push({ id, name: row.name, tests: bounded(tests) })
          continue
        }
        tagged++
        testsNotAnalysed += tests.filter(test => test.strength === 'not-analysed').length
        if (mode !== 'receipt' || !receipt) continue
        if (row.reason === undefined) demonstrated.push({ id, tests: tests.length })
        // The escape covers a test nobody can run automatically, never one that ran and failed.
        else if (escape !== undefined && row.reason !== 'failed') humanOnly.push({ id, name: row.name, task: escape })
        else undemonstrated.push({ id, reason: row.reason })
      }

      // 3. What the candidate did to existing tests, and whether it stayed inside the plan's declared scope.
      let sets: RepositoryChangeSet[] | undefined
      let bases: Record<string, string> = {}
      let changes: ChangedTests = { deleted: [], renamed: [], weakened: [], notAnalysed: [], limited: false }
      try {
        // The default OpenSpec project file the workflow tool scaffolds is not part of the change (as in derive-change).
        const scaffold = (file: { path: string; status: string }): boolean => {
          if (file.status !== 'added' || !/^openspec\/config\.ya?ml$/.test(file.path)) return false
          try { return readFileSync(artifactPath(root, file.path), 'utf8') === DEFAULT_PROJECT_CONFIG } catch { return false }
        }
        const measured = measureChanges(deps.context, change)
        bases = measured.bases
        sets = measured.sets.map(set => set.repositoryId === deps.context.artifactRepositoryId ? { ...set, files: set.files.filter(file => !scaffold(file)) } : set)
        changes = changedTests(deps, sets, measured.bases, context.signal)
        if (sets.some(set => set.truncated || set.files.some(file => file.path.endsWith('/')))) incomplete.add('changes-truncated')
        if (changes.limited) incomplete.add('changed-tests-limit')
      } catch (error) {
        if (error instanceof EngineError) throw error
        incomplete.add('changes-unavailable')
      }
      const changedFiles = sets ? new Map(sets.flatMap(set => set.files.filter(file => file.status !== 'deleted').map(file => [set.repositoryId + '\0' + file.path, file.status] as const))) : undefined
      // A tag is the change's own when the change wrote it. In a file the change only modified, a tag the
      // base already carried is older than the change: a project that keeps its tests in one large file
      // would otherwise have every stale tag in it counted against each change that adds a test there.
      const older = new Map<string, Map<string, number>>()
      const writtenByChange = (tag: { repositoryId: string; file: string; tag: string }): boolean | null => {
        if (!changedFiles) return null
        const key = tag.repositoryId + '\0' + tag.file, status = changedFiles.get(key)
        if (status === undefined) return false
        if (status !== 'modified') return true
        let left = older.get(key)
        if (!left) {
          left = new Map()
          const repository = deps.context.repositories.find(item => item.id === tag.repositoryId), base = bases[tag.repositoryId]
          const before = repository && base ? baseContent(repository.path, base, tag.file) : undefined
          // The base cannot be read: the tag is counted as the change's, as before.
          if (before !== undefined) for (const found of scanTags(before)) left.set(found.tag, (left.get(found.tag) ?? 0) + 1)
          older.set(key, left)
        }
        const remaining = left.get(tag.tag) ?? 0
        if (remaining <= 0) return true
        left.set(tag.tag, remaining - 1)
        return false
      }
      const unknownTags = [...report.untagged].sort((left, right) => left.line - right.line)
        .map(tag => ({ tag: tag.tag, file: label({ repositoryId: tag.repositoryId, path: tag.file }), line: tag.line, changed: writtenByChange(tag) }))
        .sort((left, right) => Number(right.changed === true) - Number(left.changed === true))
      const unknownChanged = unknownTags.filter(tag => tag.changed === true).length
      let design: string | undefined
      try { design = readFileSync(path.join(changeDirectory(root, change) ?? root, 'design.md'), 'utf8') } catch { /* no design: no declared scope */ }
      const declared = design !== undefined && blastRadiusSection(design) !== undefined
      // The same manifest the deriver was given: a directory it folded may stand for its files in the design.
      const outside = declared && sets ? blastRadiusCoverage(design!, sets.flatMap(set => set.files.filter(file => !file.path.endsWith('/')).map(file => ({ repositoryId: set.repositoryId, path: file.path }))), multiple, changeManifest(sets).directories).unexplained.map(label) : []

      // 4. One typed status. A truncated scan cannot prove a gap, so it wins over `gaps`.
      const gaps = untested.length + hollow.length + unknownChanged + undemonstrated.length
      const attention = changes.deleted.length + changes.weakened.length + outside.length + declaredUntestable.length
      const status: RequirementTrace['status'] = incomplete.has('scan-truncated') ? 'incomplete' : gaps ? 'gaps' : incomplete.size ? 'incomplete' : attention ? 'attention' : 'clean'
      let candidateHash: string | null = null
      try { candidateHash = deps.executionSnapshot(context).candidate?.hash ?? null } catch { /* a report without a candidate identity */ }
      const counts: RequirementTrace['counts'] = { untested: untested.length, hollow: hollow.length, unknownTags: unknownTags.length, unknownTagsChanged: unknownChanged, deleted: changes.deleted.length, renamed: changes.renamed.length,
        weakened: changes.weakened.length, testsNotAnalysed: changes.notAnalysed.length, outsideScope: outside.length, humanOnly: humanOnly.length, declaredUntestable: declaredUntestable.length, undemonstrated: undemonstrated.length }
      const trace: RequirementTrace = {
        schemaVersion: REQUIREMENT_TRACE_SCHEMA_VERSION, change, mode, status, clean: status === 'clean', candidateHash,
        requirements: { touched: touched.length, tagged, untested: bounded(untested), hollow: bounded(hollow), humanOnly: bounded(humanOnly), declaredUntestable: bounded(declaredUntestable), testsNotAnalysed },
        unknownTags: bounded(unknownTags),
        tests: { deleted: bounded(changes.deleted.map(label)), renamed: bounded(changes.renamed.map(item => ({ from: label({ repositoryId: item.repositoryId, path: item.from }), to: label({ repositoryId: item.repositoryId, path: item.to }) }))),
          weakened: bounded(changes.weakened.map(item => ({ file: label(item), findings: item.findings }))), notAnalysed: bounded(changes.notAnalysed.map(label)) },
        scope: { declared, outside: bounded(outside) },
        receipt: receipt ? { id: receipt.id, kind: receipt.kind } : null, demonstrated: bounded(demonstrated), undemonstrated: bounded(undemonstrated),
        truncated: report.truncated, incomplete: [...incomplete].sort(), counts, summary: '',
      }
      trace.summary = renderRequirementTrace(trace, { declarable })
      return { outcome: status, output: json(trace) as JsonValue, ...(status === 'clean' ? {} : { history: [historyEntry(context, trace.summary)] }) }
    },
  }
}

const INCOMPLETE_TEXT: Record<IncompleteReason, string> = {
  'scan-truncated': 'the test scan was truncated (too many, unreadable or oversized test files), so a requirement listed without a test may be tagged in a file that was not read',
  'change-not-found': 'the change directory was not found, so no requirement could be read',
  'changes-unavailable': 'the change set could not be measured from git, so deleted, weakened and out-of-scope files were not checked',
  'changes-truncated': 'the change set is larger than the bound, so deleted, weakened and out-of-scope files are partial',
  'changed-tests-limit': 'more changed test files than the bound, so deleted and weakened tests are partial',
  'no-current-receipt': 'no valid verification receipt exists for the current candidate, so nothing is known about which tagged tests ran',
}
const WEAKENING_TEXT: Record<Weakening['kind'], (item: Weakening) => string> = {
  'assertions-removed': item => `every recognised assertion removed (${item.before} → 0)`,
  'tests-removed': item => `test cases removed (${item.before} → ${item.after})`,
  'skip-added': item => `skip or todo marker added (${item.before} → ${item.after})`,
  'only-added': item => `only marker added (${item.before} → ${item.after})`,
}

/** The report as bounded text for a prompt or the run history: host facts, with what they do and do not prove. */
export function renderRequirementTrace(trace: RequirementTrace, options: { declarable?: boolean } = {}): string {
  const lines = [`Requirement trace of change ${trace.change} (${trace.mode}, computed by the host, status ${trace.status}): ${trace.requirements.tagged}/${trace.requirements.touched} requirements this change adds or modifies are claimed by a tagged test.`,
    'A tag proves that a test claims a requirement, not that the test demonstrates it; this report approves nothing.']
  const more = (total: number, shown: number): string => total > shown ? ` (and ${total - shown} more)` : ''
  if (trace.counts.untested) lines.push(`Requirements with no tagged test${more(trace.counts.untested, trace.requirements.untested.length)}:`, ...trace.requirements.untested.map(item => `- ${item.id} (${item.name})`),
    'Tag the test that demonstrates each one with `[spec:<id>]` in its title or a `// spec: <id>` comment (`# spec:` in Python and shell) on the line before it; write the test when none exists. A requirement that only governs documentation and no runtime behaviour needs no test: ' + (options.declarable
      ? 'declare it in the `untestable` list of your structured reply as {"requirement": "<id>", "reason": "<why no automated test can demonstrate it>"}; it is then listed for the reviewer, who decides.'
      : 'say so, naming its id, in your summary and the reviewer decides.'))
  if (trace.counts.hollow) lines.push(`Requirements whose only tagged tests cannot assert anything or never run${more(trace.counts.hollow, trace.requirements.hollow.length)}:`,
    ...trace.requirements.hollow.map(item => `- ${item.id}: ${item.tests.map(test => `${test.file}:${test.line} (${test.strength})`).join(', ')}`), 'Give each one a test that runs and asserts on the behaviour.')
  if (trace.counts.undemonstrated) lines.push(`Requirements whose tagged tests did not pass in receipt ${trace.receipt?.id ?? 'unknown'}${more(trace.counts.undemonstrated, trace.undemonstrated.length)}:`,
    ...trace.undemonstrated.map(item => `- ${item.id} (${item.reason === 'failed' ? 'a tagged test failed' : item.reason === 'not-executed' ? 'no verification command runs its tagged test' : 'no tagged test'})`))
  const changedTags = trace.unknownTags.filter(tag => tag.changed === true), otherTags = trace.counts.unknownTags - trace.counts.unknownTagsChanged
  if (trace.counts.unknownTagsChanged) lines.push(`Tags in files this change touched that cite a requirement that does not exist${more(trace.counts.unknownTagsChanged, changedTags.length)}:`,
    ...changedTags.map(tag => `- ${tag.file}:${tag.line} \`${tag.tag}\``), 'Fix each id: the capability directory, then the requirement name as a lowercase slug.')
  if (otherTags) lines.push(`${otherTags} tag${otherTags === 1 ? '' : 's'} elsewhere cite${otherTags === 1 ? 's' : ''} a requirement that does not exist (not caused by this change, or not known to be).`)
  if (trace.counts.humanOnly) lines.push(`Requirements the plan leaves to a person ([human] task), without an automated test${more(trace.counts.humanOnly, trace.requirements.humanOnly.length)}:`, ...trace.requirements.humanOnly.map(item => `- ${item.id}: ${item.task}`))
  if (trace.counts.declaredUntestable) lines.push(`Requirements with no test that the author declared untestable${more(trace.counts.declaredUntestable, trace.requirements.declaredUntestable.length)} (a claim of the author, not checked by the host: each needs a verdict on whether the reason holds):`,
    ...trace.requirements.declaredUntestable.map(item => `- ${item.id} (${item.name}): ${item.reason}`))
  if (trace.counts.deleted) lines.push(`Test files this change deleted${more(trace.counts.deleted, trace.tests.deleted.length)}:`, ...trace.tests.deleted.map(file => `- ${file}`))
  if (trace.counts.weakened) lines.push(`Test files this change weakened${more(trace.counts.weakened, trace.tests.weakened.length)}:`, ...trace.tests.weakened.map(item => `- ${item.file}: ${item.findings.map(finding => WEAKENING_TEXT[finding.kind](finding)).join('; ')}`))
  if (trace.counts.deleted || trace.counts.weakened) lines.push('A deleted or weakened test needs a reason the specs support (a removed requirement, a moved test); otherwise it is a defect.')
  if (trace.counts.renamed) lines.push(`Test files renamed or moved (not deletions): ${trace.tests.renamed.map(item => `${item.from} → ${item.to}`).join(', ')}${more(trace.counts.renamed, trace.tests.renamed.length)}.`)
  if (trace.counts.outsideScope) lines.push(`Changed files design.md's Blast radius does not name${more(trace.counts.outsideScope, trace.scope.outside.length)}:`, ...trace.scope.outside.map(file => `- ${file}`))
  const unknown = trace.requirements.testsNotAnalysed + trace.counts.testsNotAnalysed
  if (unknown) lines.push(`Not analysed statically: ${trace.requirements.testsNotAnalysed} tagged test${trace.requirements.testsNotAnalysed === 1 ? '' : 's'} and ${trace.counts.testsNotAnalysed} changed test file${trace.counts.testsNotAnalysed === 1 ? '' : 's'} (language or shape this check does not decide). Nothing is claimed about them.`)
  for (const reason of trace.incomplete) lines.push(`Incomplete: ${INCOMPLETE_TEXT[reason]}.`)
  return boundedText(lines.join('\n'), 8000)
}

/** Narrows a committed node output back to a report (for hosts and other pieces that read `$outputs`). */
export function isRequirementTrace(value: JsonValue | undefined): value is JsonObject {
  return !!value && typeof value === 'object' && !Array.isArray(value) && value.schemaVersion === REQUIREMENT_TRACE_SCHEMA_VERSION && typeof value.status === 'string' && typeof value.summary === 'string'
}

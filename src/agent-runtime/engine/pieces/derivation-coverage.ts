/**
 * Pure, deterministic coverage rules of the `derive-change` piece. The model
 * writes design.md; only this code decides which changed files it explains.
 */

export interface CoverageFile { repositoryId: string; path: string }
export interface Coverage { explained: CoverageFile[]; unexplained: CoverageFile[]; /** Explained files that no bullet names: a directory the section names holds them. */ byDirectory: CoverageFile[] }

const HEADING = /^ {0,3}(#{1,6})[ \t]+(.*?)[ \t#]*$/
/** A character that can continue a path: a match bordered by one is part of a longer path. */
const PATH_CHAR = /[\p{L}\p{N}_\-./\\@+~$%=]/u

/** The body of the first section whose heading text `title` matches (to the next heading of the same or a higher level), or undefined when absent. Fenced code is skipped. */
function sectionBody(document: string, title: RegExp): string | undefined {
  const lines = document.normalize('NFC').replace(/\r\n?/g, '\n').split('\n')
  let level = 0, start = -1, fenced = false
  for (let index = 0; index < lines.length; index++) {
    if (/^ {0,3}(```|~~~)/.test(lines[index])) fenced = !fenced
    if (fenced) continue
    const heading = HEADING.exec(lines[index])
    if (!heading) continue
    if (start >= 0 && heading[1].length <= level) return lines.slice(start, index).join('\n')
    if (start < 0 && title.test(heading[2])) { level = heading[1].length; start = index + 1 }
  }
  return start >= 0 ? lines.slice(start).join('\n') : undefined
}

/** The body of design.md's `Blast radius` section (to the next heading of the same or a higher level), or undefined when absent. */
export function blastRadiusSection(design: string): string | undefined {
  return sectionBody(design, /^(?:\d+[.)]\s*)?(?:\*\*|__)?blast radius\b/i)
}

/** A decision the session recorded, numbered by Core in the order the summary lists them. */
export interface SummaryDecision { id: string; text: string }
/** Decisions read from one summary; a session with more keeps the first ones and says nothing about the rest. */
export const SUMMARY_DECISIONS_LIMIT = 300
const DECISION_TEXT_LIMIT = 600

/**
 * The decisions under the summary's `## Decisions` heading, one per top-level bullet, as `D-001`, `D-002`, …
 * A bullet that starts with its own id (`- D-012 …`, written by the host) keeps it; the others are numbered
 * in order. A summary without the section has none.
 */
export function summaryDecisions(summary: string): SummaryDecision[] {
  const section = sectionBody(summary.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, ''), /^decisions\s*$/i)
  if (section === undefined) return []
  const items: string[] = []
  for (const line of section.split('\n')) {
    const bullet = /^[-*+][ \t]+(.*\S)\s*$/.exec(line)
    if (bullet) items.push(bullet[1])
    // An indented line continues the bullet above it.
    else if (items.length && /^[ \t]+\S/.test(line)) items[items.length - 1] += ' ' + line.trim()
  }
  // A host that numbers its decisions itself (`- D-012 …`) keeps the same id for a decision in every summary
  // of the session, also when an older summary had to leave its first decisions out to fit its size limit.
  // Bullets without an id are numbered in order, after the highest id the host gave.
  const used = new Set<number>()
  const parsed = items.slice(0, SUMMARY_DECISIONS_LIMIT).map(item => {
    const explicit = /^D-(\d{1,5})[:.]?\s+(\S.*)$/i.exec(item)
    const number = explicit ? Number(explicit[1]) : undefined
    if (number === undefined || number < 1) return { number: undefined as number | undefined, text: item }
    // A repeated id names one decision only: the second bullet gets a number of its own.
    if (used.has(number)) return { number: undefined as number | undefined, text: explicit![2]! }
    used.add(number)
    return { number, text: explicit![2]! }
  })
  let next = Math.max(0, ...used)
  return parsed.map(item => ({ id: 'D-' + String(item.number ?? ++next).padStart(3, '0'), text: item.text.length > DECISION_TEXT_LIMIT ? item.text.slice(0, DECISION_TEXT_LIMIT).trimEnd() + '…' : item.text }))
}

/** The body of design.md's `Decisions` section, or undefined when absent. */
export function decisionsSection(design: string): string | undefined {
  return sectionBody(design, /^(?:\d+[.)]\s*)?(?:\*\*|__)?decisions\b/i)
}

/**
 * Splits the session's decisions into the ones design.md's `## Decisions` section accounts for (it
 * cites their id) and the ones it does not. The citation is what Core checks; whether the place the
 * design names really records the decision is for the reviewer. Without the section none is accounted for.
 */
export function decisionCoverage(design: string, decisions: readonly SummaryDecision[]): { accounted: SummaryDecision[]; unaccounted: SummaryDecision[] } {
  const section = decisionsSection(design)
  const coverage = { accounted: [] as SummaryDecision[], unaccounted: [] as SummaryDecision[] }
  for (const decision of decisions) {
    const number = Number(decision.id.slice(2))
    const cited = section !== undefined && new RegExp(`(?<![\\p{L}\\p{N}-])D-0*${number}(?!\\p{N})`, 'iu').test(section)
    ;(cited ? coverage.accounted : coverage.unaccounted).push(decision)
  }
  return coverage
}

/** Whether `needle` occurs in `text` as a whole path: not preceded or followed by more path characters (a trailing sentence period is allowed). */
function containsPath(text: string, needle: string): boolean {
  if (!needle) return false
  for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + 1)) {
    const before = at > 0 ? text[at - 1] : '', after = text[at + needle.length] ?? '', next = text[at + needle.length + 1] ?? ''
    if (before && PATH_CHAR.test(before)) continue
    if (after && PATH_CHAR.test(after) && !(after === '.' && !(next && PATH_CHAR.test(next)))) continue
    return true
  }
  return false
}

/** Markdown backslash escapes (`my\_file.ts`) do not change the path the author meant. */
function unescapeMarkdown(text: string): string { return text.replace(/\\([\\`*_{}[\]()#+\-.!|~<>])/g, '$1') }

/**
 * Splits the change set into files design.md's Blast radius names and files it
 * does not. A file is named by its repository-relative path; with several
 * repositories `<repositoryId>/<path>` and `<repositoryId>:<path>` also count.
 * `directories` are the ones the change manifest folded (`changeManifest`): each
 * explains the files under it when the section names it with its trailing slash,
 * and those files are also returned apart (`byDirectory`) so a reviewer knows how
 * many no bullet names. Without the section every file is unexplained.
 */
export function blastRadiusCoverage(design: string, files: readonly CoverageFile[], multiple: boolean, directories: readonly CoverageFile[] = []): Coverage {
  const section = blastRadiusSection(design)
  const coverage: Coverage = { explained: [], unexplained: [], byDirectory: [] }
  const texts = section === undefined ? [] : [section, unescapeMarkdown(section)]
  for (const file of files) {
    const path = file.path.normalize('NFC')
    const candidates = [path, './' + path, path.replaceAll('/', '\\'), ...(multiple ? [file.repositoryId + '/' + path, file.repositoryId + ':' + path] : [])]
    const named = texts.some(text => candidates.some(candidate => containsPath(text, candidate)))
    if (named) { coverage.explained.push(file); continue }
    // A directory Core itself gave in place of its files (a change larger than the manifest) explains the files under
    // it when the section names it with its trailing slash. No other directory does: `src/` never stands for `src/a.ts`.
    const held = directories.some(directory => directory.repositoryId === file.repositoryId && path.startsWith(directory.path)
      && texts.some(text => [directory.path, './' + directory.path, ...(multiple ? [file.repositoryId + '/' + directory.path, file.repositoryId + ':' + directory.path] : [])].some(candidate => containsPath(text, candidate))))
    if (held) { coverage.explained.push(file); coverage.byDirectory.push(file) } else coverage.unexplained.push(file)
  }
  return coverage
}

/** How a changed file is reported in derivation.json: its path, prefixed by `<repositoryId>:` when the run spans several repositories. */
export function coverageLabel(file: CoverageFile, multiple: boolean): string { return multiple ? file.repositoryId + ':' + file.path : file.path }

/** Requirements the change's delta specs add and modify (`### Requirement:` under `## ADDED` / `## MODIFIED Requirements`). */
export function countRequirements(specs: readonly string[]): { added: number; modified: number } {
  const counts = { added: 0, modified: 0 }
  for (const spec of specs) {
    let section: 'added' | 'modified' | undefined, fenced = false
    for (const line of spec.replace(/\r\n?/g, '\n').split('\n')) {
      if (/^ {0,3}(```|~~~)/.test(line)) fenced = !fenced
      if (fenced) continue
      const delta = /^##[ \t]+(ADDED|MODIFIED|REMOVED|RENAMED)[ \t]+Requirements\b/i.exec(line)
      if (delta) { section = delta[1].toUpperCase() === 'ADDED' ? 'added' : delta[1].toUpperCase() === 'MODIFIED' ? 'modified' : undefined; continue }
      if (/^##[ \t]/.test(line)) { section = undefined; continue }
      if (section && /^###[ \t]+Requirement:/.test(line)) counts[section]++
    }
  }
  return counts
}

/** `transcriptTurns: <n>` from the summary's leading front matter (written by the host), else 0. */
export function transcriptTurns(summary: string): number {
  const front = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(summary)
  const value = front ? /^transcriptTurns:[ \t]*(\d{1,9})[ \t]*$/m.exec(front[1]) : null
  return value ? Number(value[1]) : 0
}

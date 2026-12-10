/**
 * Pure, static facts about test code for the `requirement-trace` piece: whether a tagged test
 * can assert anything, and whether a candidate weakened a test file relative to its base.
 *
 * The rule of this file is "never guess". Every answer is either certain from the text or
 * `not-analysed`: an unknown language, source the lexer cannot follow, or a test whose body
 * calls code this file does not know (a helper may hold the assertion). Nothing here judges
 * whether a test demonstrates a requirement; that stays with the reviewer and with execution.
 */

export type Ecosystem = 'js' | 'python' | 'rust' | 'go'

/** The ecosystems analysed; any other test file is reported `not-analysed`. */
export function ecosystemOf(file: string): Ecosystem | undefined {
  const extension = /\.([A-Za-z0-9]+)$/.exec(file)?.[1]?.toLowerCase()
  if (!extension) return undefined
  if (['js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'mts', 'cts'].includes(extension)) return 'js'
  if (extension === 'py') return 'python'
  if (extension === 'rs') return 'rust'
  if (extension === 'go') return 'go'
  return undefined
}

// Not `<` or `>`: in JSX a closing tag (`</div>`) would read as a regular expression.
const REGEX_PREFIX = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '~', '^'])
const REGEX_KEYWORD = /(?:^|[^\w$.])(?:return|typeof|case|in|of|delete|void|throw|new|do|else|yield|await)$/

/**
 * The source with every comment and the inside of every string blanked to spaces. Offsets and
 * line breaks are preserved, so a position in the original is the same position in the result.
 * Undefined when a literal or comment never closes: the caller must not analyse that file.
 */
export function stripCode(source: string, ecosystem: Ecosystem): string | undefined {
  const out = source.split('')
  const length = source.length
  const blank = (from: number, to: number): void => { for (let at = from; at < to && at < length; at++) if (out[at] !== '\n' && out[at] !== '\r') out[at] = ' ' }
  /** Open template literals: the brace depth of the `${…}` expression being read, or -1 while in the template's text. */
  const templates: number[] = []
  let significant = ''
  let index = 0
  /** Reads a quoted literal that starts at `start`; returns the index after its closing quote, or -1. */
  const quoted = (start: number, quote: string, multiline: boolean, escapes = true): number => {
    let at = start + quote.length
    while (at < length) {
      if (escapes && source[at] === '\\') { at += 2; continue }
      if (!multiline && source[at] === '\n') return -1
      if (source.startsWith(quote, at)) { blank(start + quote.length, at); return at + quote.length }
      at++
    }
    return -1
  }
  /** Continues a template literal's text from `start` to its closing backtick or the next `${`. */
  const templateText = (start: number): number => {
    let at = start
    while (at < length) {
      if (source[at] === '\\') { at += 2; continue }
      if (source[at] === '`') { blank(start, at); templates.pop(); return at + 1 }
      if (source[at] === '$' && source[at + 1] === '{') { blank(start, at); templates[templates.length - 1] = 0; return at + 2 }
      at++
    }
    return -1
  }
  while (index < length) {
    const char = source[index]!, next = source[index + 1]
    // Comments.
    if (ecosystem === 'python' ? char === '#' : char === '/' && next === '/') {
      let end = source.indexOf('\n', index)
      if (end < 0) end = length
      blank(index, end); index = end; continue
    }
    if (ecosystem !== 'python' && char === '/' && next === '*') {
      let at = index + 2, depth = 1
      while (at < length && depth) {
        if (ecosystem === 'rust' && source[at] === '/' && source[at + 1] === '*') { depth++; at += 2 }
        else if (source[at] === '*' && source[at + 1] === '/') { depth--; at += 2 }
        else at++
      }
      if (depth) return undefined
      blank(index, at); index = at; continue
    }
    // Strings.
    let end: number | undefined
    if (ecosystem === 'python' && (char === '"' || char === "'")) {
      const triple = char.repeat(3)
      // A raw prefix (r, rb, br, R…) turns backslashes into ordinary characters, but a quote after a backslash still does not close.
      end = source.startsWith(triple, index) ? quoted(index, triple, true) : quoted(index, char, false)
    } else if (ecosystem === 'js' && (char === '"' || char === "'")) end = quoted(index, char, false)
    else if (ecosystem === 'js' && char === '`') { templates.push(-1); end = templateText(index + 1) }
    else if (ecosystem === 'go' && char === '"') end = quoted(index, char, false)
    else if (ecosystem === 'go' && char === '`') end = quoted(index, char, true, false)
    else if (ecosystem === 'go' && char === "'") end = quoted(index, char, false)
    else if (ecosystem === 'rust' && char === '"') {
      // A raw string (r"…", r#"…"#, br##"…"##) closes at a quote followed by the same number of hashes.
      const raw = /(?:^|[^\w])b?r(#*)$/.exec(source.slice(Math.max(0, index - 40), index))
      if (raw) {
        const closed = source.indexOf('"' + raw[1], index + 1)
        if (closed < 0) end = -1
        else { blank(index + 1, closed); end = closed + 1 + raw[1]!.length }
      } else end = quoted(index, char, true)
    } else if (ecosystem === 'rust' && char === "'") {
      // A character literal ('a', '\n', '\u{1F600}'); anything else is a lifetime or a label.
      if (next === '\\') end = quoted(index, char, false)
      else if (next !== undefined && next !== "'" && source[index + 2] === "'") { blank(index + 1, index + 2); end = index + 3 }
      else { const code = source.codePointAt(index + 1); if (code !== undefined && code > 0xFFFF && source[index + 3] === "'") { blank(index + 1, index + 3); end = index + 4 } }
    } else if (ecosystem === 'js' && char === '/' && (significant === '' || REGEX_PREFIX.has(significant) || REGEX_KEYWORD.test(source.slice(Math.max(0, index - 12), index).trimEnd()))) {
      // A regular expression literal: to the closing slash on the same line, outside a character class.
      let at = index + 1, inClass = false, closed = -1
      while (at < length && source[at] !== '\n') {
        if (source[at] === '\\') { at += 2; continue }
        if (source[at] === '[') inClass = true
        else if (source[at] === ']') inClass = false
        else if (source[at] === '/' && !inClass) { closed = at; break }
        at++
      }
      if (closed > index) { blank(index + 1, closed); end = closed + 1 }
    }
    if (end !== undefined) {
      if (end < 0) return undefined
      significant = '"'
      index = end
      continue
    }
    if (ecosystem === 'js' && templates.length) {
      const depth = templates[templates.length - 1]!
      if (char === '{') templates[templates.length - 1] = depth + 1
      else if (char === '}') {
        if (depth === 0) {
          templates[templates.length - 1] = -1
          const resumed = templateText(index + 1)
          if (resumed < 0) return undefined
          significant = '"'
          index = resumed
          continue
        }
        templates[templates.length - 1] = depth - 1
      }
    }
    if (!/\s/.test(char)) significant = char
    index++
  }
  return templates.length ? undefined : out.join('')
}

interface Patterns { tests: RegExp; assertions: RegExp; skips: RegExp; onlys?: RegExp }
const JS_HEAD = String.raw`(?<![.\w$])`
const PATTERNS: Record<Ecosystem, Patterns> = {
  js: {
    tests: new RegExp(JS_HEAD + String.raw`(?:it|test|specify|xit|xtest|fit)(?:\s*\.\s*[A-Za-z]+)*\s*[(\x60]`, 'g'),
    assertions: new RegExp([
      JS_HEAD + String.raw`(?:expect|expectTypeOf|assertType|assert)(?:\s*\.\s*[A-Za-z]+)*\s*[(<]`,
      String.raw`\.\s*should\b`,
      JS_HEAD + String.raw`(?:strictEqual|notStrictEqual|deepStrictEqual|notDeepStrictEqual|deepEqual|notDeepEqual|doesNotThrow|doesNotReject)\s*\(`,
      JS_HEAD + String.raw`t\s*\.\s*(?:is|not|ok|notOk|true|false|truthy|falsy|equal|notEqual|deepEqual|notDeepEqual|strictEqual|same|notSame|like|throws|throwsAsync|notThrows|rejects|resolves|match|notMatch|regex|snapshot|matchSnapshot|pass|fail|assert|plan)\s*[(.]`,
      String.raw`\bsinon\s*\.\s*assert\b`,
    ].join('|'), 'g'),
    skips: new RegExp(JS_HEAD + String.raw`(?:(?:it|test|specify|describe|suite|context)\s*\.\s*(?:skip|todo)\b|(?:xit|xtest|xdescribe|xcontext)\s*\()`, 'g'),
    onlys: new RegExp(JS_HEAD + String.raw`(?:(?:it|test|specify|describe|suite|context)\s*\.\s*only\b|(?:fit|fdescribe|fcontext)\s*\()`, 'g'),
  },
  python: {
    tests: /^[ \t]*(?:async[ \t]+)?def[ \t]+test\w*[ \t]*\(/gm,
    assertions: /(?<![.\w])assert(?=[ \t(\\])|\bself\s*\.\s*(?:assert\w+|fail)\s*\(|\bpytest\s*\.\s*(?:raises|warns|fail|approx|deprecated_call)\b|\.\s*assert_\w+\s*\(|(?<![.\w])assert_\w+\s*\(/g,
    skips: /^[ \t]*@[ \t]*(?:pytest\s*\.\s*mark\s*\.\s*skip|unittest\s*\.\s*skip|skip)\b(?![ \t]*\.)/gm,
  },
  rust: {
    tests: /#\s*\[\s*(?:\w+\s*::\s*)*test\b[^\]]*\]/g,
    assertions: /\b(?:debug_)?assert(?:_\w+)?\s*!|\bprop_assert\w*\s*!|\b(?:panic|unreachable)\s*!|\.\s*(?:unwrap|unwrap_err|expect|expect_err)\s*\(|#\s*\[\s*should_panic\b/g,
    skips: /#\s*\[\s*ignore\b/g,
  },
  go: {
    tests: /^func[ \t]+(?:\([^)\n]*\)[ \t]*)?Test\w*[ \t]*\(/gm,
    assertions: /\b\w+\s*\.\s*(?:Error|Errorf|Fatal|Fatalf|Fail|FailNow)\s*\(|\b(?:assert|require)\s*\.\s*\w+\s*\(|\b(?:Expect|Ω)\s*\(/g,
    skips: /\b\w+\s*\.\s*(?:Skip|Skipf|SkipNow)\s*\(/g,
  },
}
const count = (text: string, pattern: RegExp | undefined): number => pattern ? [...text.matchAll(pattern)].length : 0

export interface StrengthCounts { tests: number; assertions: number; skips: number; onlys: number }
/** Recognised test cases, assertions and skip / only markers of a test file; undefined when the file cannot be analysed. */
export function strengthCounts(source: string, ecosystem: Ecosystem): StrengthCounts | undefined {
  const code = stripCode(source, ecosystem)
  if (code === undefined) return undefined
  const patterns = PATTERNS[ecosystem]
  return { tests: count(code, patterns.tests), assertions: count(code, patterns.assertions), skips: count(code, patterns.skips), onlys: count(code, patterns.onlys) }
}

export type WeakeningKind = 'assertions-removed' | 'tests-removed' | 'skip-added' | 'only-added'
export interface Weakening { kind: WeakeningKind; before: number; after: number }
/**
 * How a candidate weakened one test file relative to its base, as countable facts:
 * every recognised assertion is gone, test cases were removed, or a skip / only marker was
 * added. Undefined when either version cannot be analysed (report it `not-analysed`).
 * A list is a finding for a reviewer, never a verdict: a refactor can remove a test legitimately.
 */
export function weakening(before: string, after: string, ecosystem: Ecosystem): Weakening[] | undefined {
  const base = strengthCounts(before, ecosystem), now = strengthCounts(after, ecosystem)
  if (!base || !now) return undefined
  const found: Weakening[] = []
  if (base.assertions > 0 && now.assertions === 0) found.push({ kind: 'assertions-removed', before: base.assertions, after: 0 })
  if (now.tests < base.tests) found.push({ kind: 'tests-removed', before: base.tests, after: now.tests })
  if (now.skips > base.skips) found.push({ kind: 'skip-added', before: base.skips, after: now.skips })
  if (now.onlys > base.onlys) found.push({ kind: 'only-added', before: base.onlys, after: now.onlys })
  return found
}

/**
 * What a tagged test can prove, statically:
 * - `asserting`: its body holds a recognised assertion (presence, not adequacy);
 * - `hollow`: its body cannot assert anything (empty, or no call, throw or await at all);
 * - `skipped`: it is unconditionally skipped, ignored or a todo, so it never runs;
 * - `not-analysed`: anything else. Never treat it as hollow or as asserting.
 */
export type TestStrength = 'asserting' | 'hollow' | 'skipped' | 'not-analysed'

const lineStart = (text: string, line: number): number => {
  let at = 0
  for (let current = 1; current < line; current++) {
    const next = text.indexOf('\n', at)
    if (next < 0) return -1
    at = next + 1
  }
  return at
}
const CLOSERS: Record<string, string> = { '(': ')', '[': ']', '{': '}' }
/** The index of the bracket that closes the one at `open`, or -1. `code` is stripped, so brackets inside strings are gone. */
function closing(code: string, open: number): number {
  const stack: string[] = []
  for (let at = open; at < code.length; at++) {
    const char = code[at]!
    if (CLOSERS[char]) stack.push(CLOSERS[char]!)
    else if (char === ')' || char === ']' || char === '}') {
      if (stack.pop() !== char) return -1
      if (!stack.length) return at
    }
  }
  return -1
}
function classify(body: string, patterns: Patterns, inert: RegExp): TestStrength {
  if (count(body, patterns.assertions)) return 'asserting'
  return inert.test(body) ? 'not-analysed' : 'hollow'
}
/** How far below a tag (comment form) or above it (title form) the test's first line may be. */
const NEAR_LINES = 8

function jsStrength(code: string, tagLine: number, tagOffset: number, form: 'title' | 'comment'): TestStrength {
  const header = new RegExp(JS_HEAD + String.raw`(?:it|test|specify|describe|suite|context|xit|xtest|xdescribe|xcontext|fit|fdescribe|fcontext)(?:\s*\.\s*[A-Za-z]+(?:\s*\([^()]*\))?)*\s*\(`, 'g')
  const headers = [...code.matchAll(header)]
  // A title tag sits inside the first argument of its call; a comment tag precedes the call.
  const earliest = Math.max(0, lineStart(code, Math.max(1, tagLine - 2))), latest = lineStart(code, tagLine + NEAR_LINES + 1)
  const match = form === 'title'
    ? headers.filter(item => item.index <= tagOffset && item.index >= earliest).at(-1)
    : headers.find(item => item.index >= tagOffset && (latest < 0 || item.index < latest))
  if (!match) return 'not-analysed'
  const open = match.index + match[0].length - 1, close = closing(code, open)
  if (close < 0 || (form === 'title' && close < tagOffset)) return 'not-analysed'
  // `xit`, `it.skip`, `describe.skip`, `it.todo`: the test never runs.
  const skipped = /^x|\.\s*(?:skip|todo)\b/
  if (skipped.test(match[0])) return 'skipped'
  // Nor does a test inside a skipped block (`describe.skip`, `xdescribe`, `suite.skip`): every
  // skipped call that opens before the test and closes after it encloses it. A skipped block whose
  // end cannot be followed may enclose it, so the test is not called asserting.
  for (const outer of headers) {
    if (outer.index >= match.index) break
    if (!skipped.test(outer[0])) continue
    const end = closing(code, outer.index + outer[0].length - 1)
    if (end < 0) return 'not-analysed'
    if (end > close) return 'skipped'
  }
  const args = code.slice(open + 1, close)
  // The callback is everything after the title: the first top-level comma.
  let depth = 0, comma = -1
  for (let at = 0; at < args.length && comma < 0; at++) {
    const char = args[at]!
    if (CLOSERS[char]) depth++
    else if (char === ')' || char === ']' || char === '}') depth--
    else if (char === ',' && depth === 0) comma = at
  }
  // `it('title')` declares a test without a body: a todo.
  if (comma < 0) return 'hollow'
  const callback = args.slice(comma + 1)
  if (!callback.trim()) return 'hollow'
  const arrow = callback.indexOf('=>'), brace = callback.indexOf('{', arrow < 0 ? callback.indexOf(')') : arrow)
  let body: string
  if (arrow >= 0 && (brace < 0 || callback.slice(arrow + 2, brace).trim())) body = callback.slice(arrow + 2)
  else if (brace >= 0) { const end = closing(callback, brace); if (end < 0) return 'not-analysed'; body = callback.slice(brace + 1, end) }
  // A named function passed as the test (`it('x', check)`) lives somewhere else.
  else return 'not-analysed'
  return classify(body, PATTERNS.js, /[(\x60]|\b(?:throw|await|yield|new)\b/)
}

function pythonStrength(code: string, tagLine: number, form: 'title' | 'comment'): TestStrength {
  const lines = code.split('\n')
  const isDef = (line: string | undefined): boolean => /^[ \t]*(?:async[ \t]+)?def[ \t]+\w+[ \t]*\(/.test(line ?? '')
  const indentOf = (line: string): number => /^[ \t]*/.exec(line)![0].replace(/\t/g, '        ').length
  let def = -1
  // In stripped code a comment line is blank: a tag written in one (either form) precedes its test.
  const decorated = lines[tagLine - 1]!.trimStart().startsWith('@')
  if (form === 'comment' || decorated || !lines[tagLine - 1]!.trim()) {
    for (let at = tagLine - (decorated ? 1 : 0); at < Math.min(lines.length, tagLine + NEAR_LINES); at++) {
      if (isDef(lines[at])) { def = at; break }
      // Only decorators, blank lines and (blanked) comments may separate a tag from its test.
      if (lines[at]!.trim() && !lines[at]!.trimStart().startsWith('@') && !/^[\s)\],]*$/.test(lines[at]!)) break
    }
  } else {
    // The tag is in the test's docstring or body: the nearest enclosing `def` above it.
    const tagIndent = indentOf(lines[tagLine - 1]!)
    for (let at = tagLine - 1; at >= 0; at--) if (isDef(lines[at]) && (at === tagLine - 1 || indentOf(lines[at]!) < tagIndent)) { def = at; break }
  }
  if (def < 0) return 'not-analysed'
  const indent = indentOf(lines[def]!)
  // Decorators above the test, across blank lines and comments (the tag comment itself is one).
  for (let at = def - 1; at >= Math.max(0, def - NEAR_LINES); at--) {
    if (!lines[at]!.trim()) continue
    if (!lines[at]!.trimStart().startsWith('@') || indentOf(lines[at]!) !== indent) break
    if (new RegExp(PATTERNS.python.skips.source, 'm').test(lines[at]!)) return 'skipped'
  }
  // A method of a class that is skipped as a whole (`@pytest.mark.skip` / `@unittest.skip` on the class) never runs either.
  for (let at = def - 1, inner = indent; at >= 0 && inner > 0; at--) {
    const line = lines[at]!
    if (!line.trim() || indentOf(line) >= inner) continue
    inner = indentOf(line)
    if (!/^[ \t]*class[ \t]+\w+/.test(line)) continue
    for (let above = at - 1; above >= 0; above--) {
      if (!lines[above]!.trim()) continue
      if (!lines[above]!.trimStart().startsWith('@') || indentOf(lines[above]!) !== inner) break
      if (new RegExp(PATTERNS.python.skips.source, 'm').test(lines[above]!)) return 'skipped'
    }
  }
  // The header ends at the colon that follows its closed parameter list.
  const defOffset = lines.slice(0, def).reduce((total, line) => total + line.length + 1, 0)
  const open = code.indexOf('(', defOffset), close = open < 0 ? -1 : closing(code, open)
  const colon = close < 0 ? -1 : code.indexOf(':', close)
  if (colon < 0) return 'not-analysed'
  const rest = code.slice(colon + 1).split('\n')
  const body = [rest[0]!]
  for (let at = 1; at < rest.length; at++) {
    if (rest[at]!.trim() && indentOf(rest[at]!) <= indent) break
    body.push(rest[at]!)
  }
  return classify(body.join('\n'), PATTERNS.python, /\(|\b(?:raise|await|yield|with|assert)\b/)
}

function braceStrength(code: string, tagLine: number, form: 'title' | 'comment', ecosystem: 'rust' | 'go'): TestStrength {
  const lines = code.split('\n')
  const tagged = lines[tagLine - 1] ?? ''
  // These languages have no test titles: a tag belongs to the function that follows its comment or attribute line.
  if (form === 'title' && tagged.trim() && !tagged.trimStart().startsWith('#')) return 'not-analysed'
  const header = ecosystem === 'rust' ? /^[ \t]*(?:pub(?:\([^)]*\))?[ \t]+)?(?:async[ \t]+)?fn[ \t]+\w+/ : /^func[ \t]+(?:\([^)\n]*\)[ \t]*)?\w+[ \t]*(?=\()/
  let found = -1, ignored = false, panics = false
  for (let at = form === 'comment' || !tagged.trim() ? tagLine : tagLine - 1; at < Math.min(lines.length, tagLine + NEAR_LINES); at++) {
    const line = lines[at]!
    if (header.test(line)) { found = at; break }
    if (ecosystem === 'rust' && line.trimStart().startsWith('#')) { ignored ||= /#\s*\[\s*ignore\b/.test(line); panics ||= /#\s*\[\s*should_panic\b/.test(line); continue }
    if (line.trim()) break
  }
  if (found < 0) return 'not-analysed'
  if (ecosystem === 'rust') {
    // Attributes above the tag also belong to the function (`#[test] #[ignore] // spec: … fn`).
    for (let at = tagLine - 2; at >= Math.max(0, tagLine - 2 - NEAR_LINES) && (!lines[at]!.trim() || lines[at]!.trimStart().startsWith('#')); at--) { ignored ||= /#\s*\[\s*ignore\b/.test(lines[at]!); panics ||= /#\s*\[\s*should_panic\b/.test(lines[at]!) }
  }
  if (ignored) return 'skipped'
  const offset = lines.slice(0, found).reduce((total, line) => total + line.length + 1, 0)
  // The parameter list opens after the function's name (never at `pub(crate)` or a Go receiver).
  const params = code.indexOf('(', offset + header.exec(lines[found]!)![0].length), paramsEnd = params < 0 ? -1 : closing(code, params)
  const brace = paramsEnd < 0 ? -1 : code.indexOf('{', paramsEnd), semicolon = paramsEnd < 0 ? -1 : code.indexOf(';', paramsEnd)
  if (brace < 0 || (semicolon >= 0 && semicolon < brace)) return 'not-analysed'
  const end = closing(code, brace)
  if (end < 0) return 'not-analysed'
  const body = code.slice(brace + 1, end)
  if (ecosystem === 'go' && /^\s*\w+\s*\.\s*(?:Skip|Skipf|SkipNow)\s*\(/.test(body)) return 'skipped'
  if (panics) return 'asserting'
  return classify(body, PATTERNS[ecosystem], ecosystem === 'rust' ? /[(!?]/ : /\(/)
}

/**
 * The strength of the test a requirement tag claims. `line` is the tag's 1-based line as
 * `scanTags` reports it; `form` says whether it is a title tag or a comment before the test.
 */
export function taggedTestStrength(source: string, line: number, form: 'title' | 'comment', ecosystem: Ecosystem | undefined): TestStrength {
  if (!ecosystem) return 'not-analysed'
  const normalized = source.replace(/\r\n?/g, '\n')
  const code = stripCode(normalized, ecosystem)
  const start = lineStart(normalized, line)
  if (code === undefined || start < 0) return 'not-analysed'
  try {
    if (ecosystem === 'js') {
      const end = normalized.indexOf('\n', start)
      const within = normalized.slice(start, end < 0 ? undefined : end).search(/\[spec:/i)
      return jsStrength(code, line, form === 'title' ? start + Math.max(0, within) : (end < 0 ? normalized.length : end + 1), form)
    }
    if (ecosystem === 'python') return pythonStrength(code, line, form)
    return braceStrength(code, line, form, ecosystem)
  } catch { return 'not-analysed' }
}

/**
 * The share of `before`'s distinct non-blank lines that `after` still holds, 0 to 1. A deleted
 * test file whose content lives on in an added file (at or above 0.5) was renamed or moved.
 */
export function lineSimilarity(before: string, after: string): number {
  const linesOf = (text: string): Set<string> => new Set(text.split(/\r?\n/).map(line => line.trim()).filter(Boolean))
  const base = linesOf(before), now = linesOf(after)
  if (!base.size) return 0
  let kept = 0
  for (const line of base) if (now.has(line)) kept++
  return kept / base.size
}

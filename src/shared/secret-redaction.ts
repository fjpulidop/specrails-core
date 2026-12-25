/**
 * Deterministic secret redaction for text and structured values that Core
 * persists for display (the agent session journal).
 *
 * Every pattern is bounded: quantifiers have explicit upper limits and no
 * pattern nests unbounded repetition, so the work per input character is
 * constant and a 1 MB string redacts in linear time. PEM blocks are found with
 * `indexOf`, not a regex, for the same reason.
 *
 * The rules favour leaking less over keeping every byte: a value assigned to a
 * secret-like name is replaced even when it is not a credential (for example
 * `token = readToken()` in a file read). Words that merely contain a secret
 * word are not names: `author`, `authority`, `authenticate`, `max_tokens` and
 * `tokenizer` stay readable. Bare `session` / `sessionId` are protocol
 * identifiers and are not redacted; `session_token`, `session_secret`,
 * `session_key` and `session_cookie` are.
 *
 * A secret split across two separately redacted strings can leak the part after
 * the split: text that is redacted while it is still being written is cut where
 * `redactableLength` says.
 *
 * Known limits (documented in docs/agent-sessions/journal.md): short flags such
 * as `mysql -pSECRET` and secrets with no recognisable name or format are not
 * detected.
 *
 * `redactRuntimeText` (`agent-runtime/command-environment.ts`) is a separate,
 * narrower redaction of check output by the values of credential variables.
 */

export const REDACTED = '[REDACTED]'

const MAX_PEM_BODY = 16_384

/**
 * Secret words inside a normalized (lower-case, `_`-separated) name.
 * `auth` must end a word so `author`/`authority`/`authenticate` do not match.
 * `token` must not be followed by `s`/`iz` so token counts and tokenizers stay.
 */
const SECRET_NAME = /(?:passw(?:or)?d|passphrase|secret|token(?!s|iz)|api_?key|access_?key|private_?key|signing_?key|encryption_?key|credentials?|(?:^|_)auth(?:orization)?(?:_|$)|bearer|cookie|session_(?:token|secret|key|cookie))/

/** Lower-case and split camelCase / kebab-case / dotted names into `_` words. */
function normalizeName(name: string): string {
  return name
    .slice(0, 128)
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
}

/** True when a key, variable or flag name looks like it holds a secret. */
export function isSecretName(name: string): boolean {
  return SECRET_NAME.test(normalizeName(name))
}

// ── Inline patterns ─────────────────────────────────────────────────────────

/** Well-known credential formats, replaced wherever they appear. */
const KNOWN_FORMATS: RegExp[] = [
  // OpenAI / Anthropic style keys: sk-..., sk-proj-..., sk-ant-...; must contain a digit.
  /\bsk-(?=[A-Za-z0-9_-]{0,200}\d)[A-Za-z0-9_-]{20,512}/g,
  // GitHub tokens.
  /\bgh[pousr]_[A-Za-z0-9]{36,255}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{22,255}\b/g,
  // GitLab and npm tokens.
  /\bglpat-[A-Za-z0-9_-]{20,255}\b/g,
  /\bnpm_[A-Za-z0-9]{36,255}\b/g,
  // Slack tokens.
  /\bxox[abeoprs]-[A-Za-z0-9-]{10,255}/g,
  /\bxapp-[A-Za-z0-9-]{10,255}/g,
  // AWS access key ids.
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  // Google API keys.
  /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g,
  // JSON Web Tokens.
  /\beyJ[A-Za-z0-9_-]{8,4096}\.eyJ[A-Za-z0-9_-]{8,4096}\.[A-Za-z0-9_-]{8,4096}/g,
]

// Agents write Markdown: in the patterns that follow, the `**` that closes a name in bold and the backticks around
// code are not the value. A backtick between two word characters is.
const TICK_INSIDE = String.raw`(?<=\w)\x60(?=\w)`

/** `Authorization: Bearer x`, `"authorization": "Basic x"`, `Proxy-Authorization=...`; keeps the scheme. */
const AUTHORIZATION_HEADER = new RegExp(String.raw`\b((?:proxy-)?authorization["']?[ \t]{0,8}[:=]\*{0,3}[ \t]{0,8}["'\x60]?)((?:bearer|basic|token|digest|negotiate)[ \t]{1,8})?(?:[^\s"'\x60,;]|${TICK_INSIDE}){1,4096}`, 'gi')

/** A standalone `Bearer <token>` (the token must be long enough not to be prose). */
const BEARER = /\b(bearer[ \t]{1,8})([A-Za-z0-9._~+/-]{16,4096}=*)/gi

/** `scheme://user:password@host` → keeps the user and host. */
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]{0,20}:\/\/[^\s:/@]{1,256}:)([^\s/@]{1,256})(@)/gi

/**
 * A quote opens a value when a word comes after it, or a few marks and a word:
 * in "use `password:` to set it" the backtick closes the name.
 */
const OPENS = String.raw`(?=[!#-&(-/:-@[-^{-~]{0,8}[\w\xc0-\u1fff\u3040-\ud7ff])`

/** A value in quotes or backticks. One that is not closed on its line ends at the next space: it may be an apostrophe. */
const QUOTED = String.raw`"[^"\n]{0,4096}"|'[^'\n]{0,4096}'|(?<ticks>\x60{1,3})${OPENS}(?:(?!\k<ticks>)[^\n]|(?<=\w)(?=\k<ticks>\w)\x60){1,4096}(?<!\s)\k<ticks>(?!\w)|(?:["']|\x60{1,3})${OPENS}\S{1,4096}`

/**
 * `--token v`, `--api-key=v`, `--password "v"`: the flag name must END with the
 * secret word, so `--password-stdin` or `--token-file` are left alone; a value
 * starting with `-` is the next flag, not a secret.
 */
const SECRET_FLAG = new RegExp(String.raw`(^|[\s"'=])(--?(?:[a-z0-9]{1,24}[-_]){0,4}(?:token|api[-_]?key|apikey|password|passwd|passphrase|secret|private[-_]?key|access[-_]?key|auth|credentials?))(=|[ \t]{1,8})(${QUOTED}|[^\s"'\x60-](?:[^\s"'\x60]|${TICK_INSIDE}){0,4095})`, 'gi')

/**
 * `NAME=`, `NAME: `, `"name": `, `export NAME=`. The name starts at a non-name
 * character so matching is attempted only at word starts; `isSecretName` then
 * refines it.
 */
const ASSIGNED_NAME = /(?<![A-Za-z0-9_.-])(["']?)([A-Za-z_][A-Za-z0-9_.-]{0,127})\1[ \t]{0,4}[:=]\*{0,3}[ \t]{0,4}/g

/** The value after a secret name, unless it is a variable (`$TOKEN`). */
const ASSIGNED_VALUE = new RegExp(String.raw`(?!["'\x60]{0,3}\$)(?:${QUOTED}|\[REDACTED\][^\s"'\x60,;&|<>(){}[\]]{1,4096}|(?![ \t]|\/\/)(?:[^\s"'\x60,;&|<>(){}[\]]|${TICK_INSIDE}){1,4096})`, 'y')

/** `Authorization: Bearer [REDACTED]` was already handled: the scheme is not the value. */
const SCHEME = /^(?:bearer|basic|token|digest|negotiate)$/i
const AFTER_SCHEME = /[ \t]{1,8}\[REDACTED\]/y

/** Values that are not secrets even after a secret-like name (types, flags, empty literals). */
const KEPT_VALUES = new Set(['', 'true', 'false', 'null', 'undefined', 'none', 'string', 'number', 'boolean', 'unknown', 'any', 'required', 'optional'])

const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----/g
/** A line of the body of a private key, or what ends it. */
const PEM_BODY = /[A-Za-z0-9+/=]{32}|-----END /
/** The body comes right after the first line of a key: one with this much after it and nothing of a body is only named. */
const PEM_NEAR = 200

function replaceValue(value: string): string {
  const quote = /^(?:["']|`{1,3})/.exec(value)?.[0] ?? ''
  return `${quote}${REDACTED}${value.length > 1 && value.endsWith(quote) ? quote : ''}`
}

/**
 * The mark after a name closes what the one before it opened, so it opens no value: "the `password:`s of the file",
 * `split('token=')`. A shell joins a word to a quote, so `'password='x` has one.
 */
function closesName(text: string, name: number, value: number): boolean {
  const opened = /(?:["']|\x60+)$/.exec(text.slice(Math.max(0, name - 4), name))?.[0]
  const mark = /^(?:["'](?!\w)|\x60+)/.exec(text.slice(value, value + 4))?.[0]
  return mark !== undefined && mark === opened
}

/**
 * Values assigned to secret names. A name that is not secret, and a value that
 * stays, take nothing with them: what follows is read again, so
 * `url: https://h/?access_token=x` and `note="password: x"` do not hide the name
 * inside.
 */
function redactAssignments(text: string): string {
  let out = ''
  let cursor = 0
  ASSIGNED_NAME.lastIndex = 0
  for (let match = ASSIGNED_NAME.exec(text); match; match = ASSIGNED_NAME.exec(text)) {
    if (!isSecretName(match[2]!)) continue
    const start = ASSIGNED_VALUE.lastIndex = ASSIGNED_NAME.lastIndex
    if (closesName(text, match.index, start)) continue
    const value = ASSIGNED_VALUE.exec(text)?.[0]
    if (value === undefined) continue
    const end = AFTER_SCHEME.lastIndex = start + value.length
    const bare = value.replace(/^(?:["']|`{1,3})|(?:["']|`{1,3})$/g, '')
    if (bare === REDACTED || KEPT_VALUES.has(bare.toLowerCase())) continue
    if (SCHEME.test(value) && AFTER_SCHEME.test(text)) continue
    out += text.slice(cursor, start) + replaceValue(value)
    cursor = ASSIGNED_NAME.lastIndex = end
  }
  return out + text.slice(cursor)
}

/** PEM private key blocks: BEGIN..END, or BEGIN plus its base64 body when END is missing (truncated output). */
function redactPem(text: string): string {
  if (!text.includes('PRIVATE KEY-----')) return text
  let out = ''
  let cursor = 0
  // The next END marker is searched once and reused, so a text full of BEGIN
  // markers without END stays linear.
  let nextEnd = -2
  PEM_BEGIN.lastIndex = 0
  for (let match = PEM_BEGIN.exec(text); match; match = PEM_BEGIN.exec(text)) {
    const begin = match.index
    if (begin < cursor) continue
    const bodyStart = begin + match[0].length
    if (nextEnd !== -1 && nextEnd < bodyStart) nextEnd = text.indexOf('-----END ', bodyStart)
    const endMarker = nextEnd
    const near = text.slice(bodyStart, bodyStart + PEM_NEAR)
    let stop: number
    if (near.length === PEM_NEAR && !PEM_BODY.test(near)) {
      stop = bodyStart
    } else if (endMarker >= 0 && endMarker - bodyStart <= MAX_PEM_BODY) {
      const close = text.indexOf('-----', endMarker + 9)
      stop = close >= 0 && close - endMarker <= 60 ? close + 5 : endMarker + 9
    } else {
      stop = bodyStart
      const limit = Math.min(text.length, bodyStart + MAX_PEM_BODY)
      while (stop < limit && /[A-Za-z0-9+/=\s]/.test(text[stop]!)) stop++
    }
    out += text.slice(cursor, begin) + REDACTED
    cursor = stop
    PEM_BEGIN.lastIndex = Math.max(stop, bodyStart)
  }
  return out + text.slice(cursor)
}

/**
 * Replace secrets inside free text. Idempotent: redacting a redacted string
 * returns it unchanged. Non-secret text is returned byte for byte.
 */
export function redactSecrets(text: string): string {
  if (text.length === 0) return text
  let result = redactPem(text)
  for (const pattern of KNOWN_FORMATS) result = result.replace(pattern, REDACTED)
  result = result.replace(AUTHORIZATION_HEADER, (match, prefix: string, scheme: string | undefined, at: number, whole: string) =>
    closesName(whole, at, at + prefix.length - 1) ? match : `${prefix}${scheme ?? ''}${REDACTED}`)
  result = result.replace(BEARER, (_match, prefix: string) => `${prefix}${REDACTED}`)
  result = result.replace(URL_CREDENTIALS, (_match, prefix: string, _password: string, at: string) => `${prefix}${REDACTED}${at}`)
  result = result.replace(SECRET_FLAG, (match, lead: string, flag: string, separator: string, value: string, _ticks, at: number, whole: string) =>
    closesName(whole, at + lead.length, at + match.length - value.length) ? match : `${lead}${flag}${separator}${replaceValue(value)}`)
  return redactAssignments(result)
}

/** A key of a known format without its end. */
const CUT_KEY = /\b(?:sk-|gh[pousr]_|github_pat_|glpat-|npm_|AIza)(?=[A-Za-z0-9_-]{0,512}\d)[A-Za-z0-9_-]{8,512}$/
/** The password of a URL without the `@` after it. A few digits after `localhost` or a name with a dot are a port. */
const CUT_PASSWORD = /\b([a-z][a-z0-9+.-]{0,20}:\/\/(?!(?:localhost|[^\s:/@.]{1,128}\.[^\s:/@]{1,128}):\d{1,5}\W*$)[^\s:/@]{1,256}:)[^\s/@]{1,256}$/i
/** What ends a value in quotes or backticks. */
const CLOSINGS = ['"', "'", '`', '``', '```']
/** Longer than a value and its name: nothing before it is part of a secret that is open at the end. */
const CUT_WINDOW = 4_400

/**
 * `redactSecrets` for a text that was cut, which may end in the middle of a secret: a key without its last characters, a
 * password without what closes it. In a text that is whole those are a branch called `sk-login-2024` and an apostrophe,
 * so only who cuts a text can tell.
 */
export function redactCutText(text: string): string {
  const redacted = redactSecrets(text)
  const from = Math.max(redacted.lastIndexOf('\n') + 1, redacted.length - CUT_WINDOW)
  const end = redacted.slice(from).replace(CUT_KEY, REDACTED).replace(CUT_PASSWORD, `$1${REDACTED}`)
  const open = redactSecrets(end)
  for (const closing of CLOSINGS) {
    const closed = redactSecrets(end + closing)
    if (closed !== open + closing && closed.endsWith(closing)) return redacted.slice(0, from) + closed
  }
  return redacted.slice(0, from) + end
}

/** The start of a key of a known format. */
const KEY_START = /\b(?:sk-|gh[pousr]_|github_pat_|glpat-|npm_|xox[abeoprs]-|xapp-|AKIA|ASIA|AIza|eyJ)/

/** One word, perhaps without its end, that has no part of a secret in it. What follows it can still make one. */
export function isPlainWord(text: string): boolean {
  return !/\s/.test(text) && !KEY_START.test(text) && redactCutText(text) === text
}

/** The first `limit` characters of a text, redacted when there is more: only here is it known that they are cut. */
export function cutText(text: string, limit: number): string {
  return text.length > limit ? redactCutText(text.slice(0, limit)) : text
}

/**
 * What could come next and make a secret of text that is already written: the
 * end of a private key block, the rest of a quoted value, of a token, of a name,
 * of the password in a URL, a key after its scheme.
 */
const CONTINUATIONS = ['-----END PRIVATE KEY-----', 'PRIVATE KEY-----', 'x"', "x'", 'x`', 'x``', 'x```', 'x'.repeat(16), ':x', 'x@x', ':x@x', `AKIA${'X'.repeat(16)}`]
  .map((next) => ({ next, redacted: redactSecrets(next) }))

/** Redacting `head` and what follows it apart gives the same as redacting them together, whatever follows. */
function standsAlone(head: string): boolean {
  const redacted = redactSecrets(head)
  return CONTINUATIONS.every((later) => redactSecrets(head + later.next) === redacted + later.redacted)
}

/** After a space, or between two characters that are not ASCII: no name, key or marker goes across it. */
function isBetweenWords(text: string, at: number): boolean {
  if (/\s/.test(text[at - 1]!)) return true
  const before = text.charCodeAt(at - 1)
  const next = text.charCodeAt(at)
  return before > 0x7f && next > 0x7f && !(before >= 0xd800 && before <= 0xdbff && next >= 0xdc00 && next <= 0xdfff)
}

/** Places tried in one go: a text whose secret is still open (a private key without its end) must not cost its square. */
const PLACES_TRIED = 32

/**
 * How much of a text that is still being written can be redacted and shown now
 * (0 = nothing yet): what is left waits for what follows it. `text` starts where
 * the last cut was, or where the text does; `after` is how much of it there was
 * the last time it was tried.
 */
export function redactableLength(text: string, after = 0): number {
  let left = PLACES_TRIED
  for (let at = text.length; at > 0 && at >= after && left > 0; at--) {
    if (!isBetweenWords(text, at)) continue
    if (standsAlone(text.slice(0, at))) return at
    left--
  }
  return 0
}

/**
 * Redact a JSON-like value: object entries whose key is secret-like have their
 * string leaves replaced; every other string goes through `redactSecrets`.
 * Numbers, booleans and null are kept (a numeric `max_tokens` stays readable).
 * Returns a new value; the input is not mutated. Depth is bounded.
 */
export function redactSecretsDeep<T>(value: T): T {
  return redactValue(value, false, 0) as T
}

const MAX_DEPTH = 32

function redactValue(value: unknown, secret: boolean, depth: number): unknown {
  if (typeof value === 'string') return secret ? (value.length === 0 ? value : REDACTED) : redactSecrets(value)
  if (value === null || typeof value !== 'object') return value
  if (depth >= MAX_DEPTH) return secret ? REDACTED : value
  if (Array.isArray(value)) return value.map((item) => redactValue(item, secret, depth + 1))
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    out[key] = redactValue(item, secret || isSecretName(key), depth + 1)
  }
  return out
}

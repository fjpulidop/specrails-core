import { describe, expect, it } from 'vitest'

import { cutText, isSecretName, REDACTED, redactableLength, redactCutText, redactSecrets, redactSecretsDeep } from './secret-redaction.js'

const GHP = 'ghp_' + 'A1b2C3d4E5'.repeat(4)

describe('isSecretName', () => {
  it.each([
    'token', 'GITHUB_TOKEN', 'accessToken', 'x-auth-token', 'secret', 'CLIENT_SECRET', 'password', 'DB_PASSWD', 'passphrase',
    'api_key', 'apiKey', 'API-KEY', 'OPENAI_API_KEY', 'aws_access_key_id', 'private_key', 'privateKey', 'credentials',
    'auth', 'AUTH', 'basic_auth', 'Authorization', 'proxy-authorization', 'bearer', 'cookie', 'Set-Cookie',
    'session_token', 'sessionSecret', 'SESSION_KEY', 'session_cookie',
  ])('treats %s as secret', (name) => expect(isSecretName(name)).toBe(true))

  it.each([
    'author', 'authority', 'authenticate', 'authored_by', 'max_tokens', 'input_tokens', 'tokens', 'tokenizer',
    'session', 'sessionId', 'session_id', 'providerSessionRef', 'PATH', 'PWD', 'HOME', 'key', 'monkey', 'description',
  ])('keeps %s readable', (name) => expect(isSecretName(name)).toBe(false))
})

describe('redactSecrets', () => {
  it.each([
    ['shell export', `export GITHUB_TOKEN=${GHP}`, 'export GITHUB_TOKEN=[REDACTED]'],
    ['quoted assignment', 'export API_KEY="abc123def"; echo ok', 'export API_KEY="[REDACTED]"; echo ok'],
    ['single-quoted assignment', "DB_PASSWORD='p@ss w0rd' ./run", "DB_PASSWORD='[REDACTED]' ./run"],
    ['.env line', 'STRIPE_SECRET_KEY=whsec_123\nPORT=3000', 'STRIPE_SECRET_KEY=[REDACTED]\nPORT=3000'],
    ['yaml', 'password: hunter2\nuser: admin', 'password: [REDACTED]\nuser: admin'],
    ['json', '{"access_token": "abc", "sessionId": "s1"}', '{"access_token": "[REDACTED]", "sessionId": "s1"}'],
    ['dotted name', 'process.env.NPM_TOKEN=abc', 'process.env.NPM_TOKEN=[REDACTED]'],
    ['authorization bearer', 'curl -H "Authorization: Bearer abc.def.ghi" https://x', 'curl -H "Authorization: Bearer [REDACTED]" https://x'],
    ['authorization basic', 'Authorization: Basic dXNlcjpwYXNz', 'Authorization: Basic [REDACTED]'],
    ['authorization without scheme', 'authorization=abc123', 'authorization=[REDACTED]'],
    ['standalone bearer', 'sent Bearer abcdefghijklmnop1234 upstream', 'sent Bearer [REDACTED] upstream'],
    ['--token value', 'gh auth login --token abc123 --hostname x', 'gh auth login --token [REDACTED] --hostname x'],
    ['--api-key=value', 'cli --api-key=xyz789 --verbose', 'cli --api-key=[REDACTED] --verbose'],
    ['--password "value"', 'tool --password "a b c" next', 'tool --password "[REDACTED]" next'],
    ['--github-token', 'run --github-token t0k3n', 'run --github-token [REDACTED]'],
    ['url credentials', 'postgres://user:pa55@db:5432/x', 'postgres://user:[REDACTED]@db:5432/x'],
    ['openai key', 'key sk-proj-abcdefghij1234567890KLMNOP done', 'key [REDACTED] done'],
    ['anthropic key', 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789', '[REDACTED]'],
    ['github classic', `use ${GHP}`, 'use [REDACTED]'],
    ['github fine-grained', 'github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz', '[REDACTED]'],
    ['slack', 'xoxb-1234567890-abcdefghij and xoxp-0987654321-zyxwvutsrq', '[REDACTED] and [REDACTED]'],
    ['aws', 'id AKIAABCDEFGHIJKLMNOP end', 'id [REDACTED] end'],
    ['google', 'k=AIzaSyA-1234567890abcdefghijklmnopqrstu;', 'k=[REDACTED];'],
    ['jwt', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U', '[REDACTED]'],
    ['pem block', 'a\n-----BEGIN RSA PRIVATE KEY-----\nMIIabc\ndef==\n-----END RSA PRIVATE KEY-----\nafter', 'a\n[REDACTED]\nafter'],
    ['truncated pem', 'x -----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\nAAAA', 'x [REDACTED]'],
    ['value in two backticks', 'password: ``a1`;b2`c d`` and more', 'password: ``[REDACTED]`` and more'],
    ['unclosed quote', 'password: "a1;b2 c\nuser: admin', 'password: "[REDACTED] c\nuser: admin'],
    ['unclosed flag value', "tool --password 'a1;b2 c", "tool --password '[REDACTED] c"],
    ['word that begins with an apostrophe', "Forgot the password: 'tis in the vault. Ask before Friday.", "Forgot the password: '[REDACTED] in the vault. Ask before Friday."],
    ['value glued to the quote that closes its name', "curl -d 'password='a1b2 -v", "curl -d 'password='[REDACTED] -v"],
    ['flag value glued to the quote that closes its name', "tool '--token='a1b2 -v", "tool '--token='[REDACTED] -v"],
    ['name in bold', '**Password:** hunter2, **Authorization:** Bearer abc', '**Password:** [REDACTED], **Authorization:** Bearer [REDACTED]'],
    ['value in backticks', 'password: `a b c`, then run `x --token `abc``', 'password: `[REDACTED]`, then run `x --token `[REDACTED]``'],
    ['assignment in backticks', 'set `API_KEY=abc` and `Authorization: Bearer abc`', 'set `API_KEY=[REDACTED]` and `Authorization: Bearer [REDACTED]`'],
    ['backtick inside a value', 'password=ab`cd --token ab`cd', 'password=[REDACTED] --token [REDACTED]'],
    ['name inside a url', 'url: https://x/cb?access_token=abc&page=1', 'url: https://x/cb?access_token=[REDACTED]&page=1'],
    ['name inside a quoted value', 'note="password: abc" key=1', 'note="password: [REDACTED]" key=1'],
    ['name after a variable', "token='$TOKEN' password='abc'", "token='$TOKEN' password='[REDACTED]'"],
  ])('redacts %s', (_name, input, expected) => expect(redactSecrets(input)).toBe(expected))

  it('redacts several secrets in one string', () => {
    const input = `TOKEN=a1 PASSWORD=b2 curl -H 'Authorization: Bearer c3' --api-key d4 ${GHP} AKIAABCDEFGHIJKLMNOP`
    const output = redactSecrets(input)
    for (const secret of ['a1', 'b2', 'c3', 'd4', GHP, 'AKIAABCDEFGHIJKLMNOP']) expect(output).not.toContain(secret)
    expect(output.match(/\[REDACTED\]/g)).toHaveLength(6)
  })

  it.each([
    'The author has authority over authentication.',
    'max_tokens: 4096; tokenizer: cl100k; input_tokens=12',
    'const token: string = readToken()',
    'auth: true, secret: null',
    'TOKEN=$GITHUB_TOKEN ./deploy',
    'Bearer authentication is described in RFC 6750',
    'see https://example.com/docs?page=2 and risk-assessment-for-something-12345',
    'docker login --password-stdin -u me',
    'sessionId=abc-123 session=open',
    'key = 42',
    'Use `password:` to set it, `API_KEY=` for the key and `--token=` for the token.',
    'Use `password:`-style entries, or the `token:`s of the other file, then restart. The `Authorization:`-only call stays.',
    '修改`token:`字段后，重启服务器即可生效。然后 打开 http://localhost:3000 检查页面。`Authorization:`头 不需要改动。',
    "if (line.startsWith('password=')) return line.slice('password='.length).trim() // the rest",
    'next(l.split("password=")[1] for l in lines if "password=" in l)',
    "args.find((arg) => arg.startsWith('--token='))?.slice('--token='.length) // the rest",
    "headers.split('Authorization: ')[1] ?? headers.split('authorization: ')[1]",
    'git checkout sk-login-2024',
    'It is in locales/sk-SK-2024-10',
    '- `token`: the access token of the user',
    '',
  ])('leaves ordinary text alone: %j', (text) => expect(redactSecrets(text)).toBe(text))

  it('is idempotent and closes a value glued to an earlier redaction', () => {
    const once = redactSecrets(`export TOKEN=${GHP}; Authorization: Bearer abc; -----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----`)
    expect(redactSecrets(once)).toBe(once)
    expect(redactSecrets('TOKEN=[REDACTED]cdef')).toBe('TOKEN=[REDACTED]')
  })

  it('is deterministic', () => {
    const input = `PASSWORD=x ${GHP}`
    expect(redactSecrets(input)).toBe(redactSecrets(input))
  })

  it.each([
    ['plain', 'a'.repeat(1 << 20)],
    ['assignments', 'a=b '.repeat(1 << 18)],
    ['glued assignments', 'a=b='.repeat(1 << 18)],
    ['kept values', 'token=$T '.repeat(1 << 17)],
    ['open backticks', 'token=`'.repeat(150_000)],
    ['secret assignments', 'token=x '.repeat(1 << 17)],
    ['unterminated quotes', 'token="'.repeat(150_000)],
    ['flags', '--token '.repeat(131_072)],
    ['pem markers without end', '-----BEGIN PRIVATE KEY-----'.repeat(40_000)],
    ['key prefixes', 'sk-'.repeat(350_000)],
    ['bearer words', 'bearer '.repeat(150_000)],
    ['prose', 'lorem ipsum dolor sit amet, '.repeat(37_500)],
  ])('stays linear on a 1 MB %s input', (_name, input) => {
    const started = performance.now()
    redactSecrets(input)
    expect(performance.now() - started).toBeLessThan(3_000)
  })
})

describe('a text that was cut', () => {
  it.each([
    ['a key', 'the key is ghp_A1b2C3d4E5', 'the key is [REDACTED]'],
    ['a value in quotes', 'user: admin\npassword: "a1;b2 c', 'user: admin\npassword: "[REDACTED]"'],
    ['a value in backticks', 'Its **password:** `a1;b2 c', 'Its **password:** `[REDACTED]`'],
    ['a value in three backticks', 'password: ```a1;b2 c', 'password: ```[REDACTED]```'],
    ['the value of a flag', "tool --password 'a1;b2 c", "tool --password '[REDACTED]'"],
    ['the password of a URL', 'It is postgres://admin:S3cret-Pass', 'It is postgres://admin:[REDACTED]'],
    ['a password of digits', 'It is postgres://admin:12345', 'It is postgres://admin:[REDACTED]'],
    ['a value after others', "a='b' token='$TOKEN' password=\"it's c", "a='b' token='$TOKEN' password=\"[REDACTED]\""],
  ])('does not end with the beginning of %s', (_name, text, expected) => {
    expect(redactCutText(text)).toBe(expected)
    expect(redactSecrets(expected)).toBe(expected)
  })

  it.each([
    'Forgot the password',
    'It opens at http://localhost:3000',
    'It opens at http://localhost:3000.',
    'It opens at https://shop.example.com:8080',
    'It is in https://example.com/docs:a',
    'Use `password:` and `the',
    "split('password='",
    'password: "a1;b2 c\nuser: "admin',
    'token="$TOKEN and',
    'risk-assessment-2024',
    '',
  ])('keeps the end that is no secret: %j', (text) => expect(redactCutText(text)).toBe(redactSecrets(text)))

  it('says so only when something was cut', () => {
    expect(cutText('git checkout sk-login-2024', 26)).toBe('git checkout sk-login-2024')
    expect(cutText('git checkout sk-login-2024 -f', 26)).toBe('git checkout [REDACTED]')
    expect(cutText('It opens at nine.', 8)).toBe('It opens')
  })

  it('looks no further than a value can be long', () => {
    const line = 'password="a b" '.repeat(70_000)
    const started = performance.now()
    expect(redactCutText(`${line}password="a b`)).toMatch(/ password="\[REDACTED\]"$/)
    expect(performance.now() - started).toBeLessThan(500)
  })
})

/**
 * Write `text` in pieces (`next` gives where each one ends) and redact it as it
 * is written: what can go goes, what is left goes at the end, which `last` redacts.
 */
function redactWhileWritten(text: string, next: (at: number) => number, last = redactSecrets): string[] {
  const shown: string[] = []
  let pending = ''
  let tried = 0
  for (let at = 0; at < text.length;) {
    const end = next(at)
    pending += text.slice(at, end)
    at = end
    const length = redactableLength(pending, tried)
    if (length > 0) shown.push(redactSecrets(pending.slice(0, length)))
    pending = pending.slice(length)
    tried = pending.length
  }
  return pending ? [...shown, last(pending)] : shown
}

/** A generator that gives the same numbers for the same seed. */
function seeded(seed: number): (below: number) => number {
  let state = seed
  return (below) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff
    return (state >>> 8) % below
  }
}

describe('the first line of a private key', () => {
  const BEGIN = '-----BEGIN PRIVATE KEY-----'
  const END = '-----END PRIVATE KEY-----'
  const LINE = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC'.repeat(2)
  const PROSE = 'Keep that file out of the repository, and give the server its path in the settings. '

  it.each([
    ['its file', [BEGIN, LINE, LINE, LINE, LINE, END].join('\n')],
    ['its file without the end', [BEGIN, LINE, LINE, LINE, LINE].join('\n')],
    ['one with headers', [BEGIN, 'Proc-Type: 4,ENCRYPTED', 'DEK-Info: DES-EDE3-CBC,0123456789ABCDEF', '', LINE, LINE, LINE, END].join('\n')],
    ['a script', [BEGIN, LINE, LINE, LINE, END].map((line) => `echo "${line}" >> /etc/shop/tls/private.pem`).join('\n')],
    ['a list', [BEGIN, LINE, LINE, LINE, END].map((line, index) => `${index + 1}. \`${line}\``).join('\n')],
  ])('takes with it the key that comes after it in %s', (_name, text) => {
    expect(redactSecrets(text)).not.toContain(LINE)
    expect(redactWhileWritten(text, (at) => Math.min(at + 7, text.length)).join('')).toBe(redactSecrets(text))
  })

  it('takes nothing with it when a text only names it, and holds back no more than tells so', () => {
    const text = `The file begins with \`${BEGIN}\`. ${PROSE.repeat(4)}It ends with \`${END}\`.`
    expect(redactSecrets(text)).toBe(text.replace(BEGIN, '[REDACTED]'))
    expect(redactWhileWritten(text, (at) => Math.min(at + 7, text.length)).join('')).toBe(redactSecrets(text))
    expect(redactableLength(text.slice(0, 150))).toBe('The file begins with '.length)
    expect(redactableLength(text.slice(0, 300))).toBeGreaterThan(290)
  })
})

describe('redactableLength', () => {
  const PEM = '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA1 c2\nGHIJ3k==\n-----END RSA PRIVATE KEY-----'

  it.each([
    ['github token', `It is ${GHP} as I said`, 'A1b2C3d4E5'],
    ['openai key', 'It is sk-proj-abcdefghij1234567890KLMNOP as I said', 'efghij123'],
    ['aws key', 'It is AKIAABCDEFGHIJKLMNOP as I said', 'EFGHIJ'],
    ['google key', 'k=AIzaSyA-1234567890abcdefghijklmnopqrstu; next', '567890abc'],
    ['slack token', 'xoxb-1234567890-abcdefghij and more', '567890-abc'],
    ['jwt', 'It is eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.dozjgNryP4J3jVmNHl0w5N as I said', 'dozjgNryP4'],
    ['password', 'The password: hunter2, and the user is admin', 'unter'],
    ['password in quotes', 'The password: "correct horse battery" is good', 'horse'],
    ['password in backticks', 'Its **password:** `correct horse battery`. Change it', 'horse'],
    ['assignment', 'Run export API_KEY=abc123def && ./run now', 'bc123de'],
    ['flag', 'Run gh auth login --token abc123def --hostname x', 'bc123de'],
    ['authorization', 'Send Authorization: Bearer abc123def and go', 'bc123de'],
    ['authorization in a command', 'curl -H "Authorization: Basic abc123def" https://x and go', 'bc123de'],
    ['bearer', 'Send Bearer abcdefghijklmnop1234 and go', 'ghijklmnop'],
    ['url', 'Open postgres://user:pa55word@db:5432/x and go', 'a55wor'],
    ['key in a url', 'url: https://x/cb?access_token=abc123def&page=1 and go', 'bc123de'],
    ['private key', `Here it is:\n\n${PEM}\n\nKeep it safe`, 'IBAAKCAQ'],
    ['private key without its end', 'Here it is:\n-----BEGIN PRIVATE KEY-----\nMIIEpAIBAAKCAQEA1 c2\nGHIJ3k', 'IBAAKCAQ'],
  ])('never lets a %s out in pieces, wherever it is cut', (_name, text, secret) => {
    const whole = redactSecrets(text)
    expect(whole).not.toContain(secret)
    for (let cut = 1; cut < text.length; cut++) {
      expect(redactWhileWritten(text, (at) => (at < cut ? cut : text.length)).join('')).toBe(whole)
    }
    for (const size of [1, 2, 3, 7]) {
      expect(redactWhileWritten(text, (at) => Math.min(at + size, text.length)).join('')).toBe(whole)
    }
  })

  it('gives the same as redacting the whole text, whatever it is and however it is cut', () => {
    const parts = [
      GHP, 'sk-proj-abcdefghij1234567890KLMNOP', 'AKIAABCDEFGHIJKLMNOP', 'hunter2', 'pa55wörd', '密码是', PEM, '-----BEGIN PRIVATE KEY-----',
      '-----END PRIVATE KEY-----', '-----BEGIN ', 'postgres://user:pa55@db/x', 'password', 'token', 'Authorization', 'Proxy-Authorization',
      'Bearer', 'Basic', '--token', '-secret', 'api_key', 'note', '$TOKEN', '[REDACTED]', 'the', 'canción', '你好世界', '👩‍💻', '\u00a0', '3.14',
      'It opens at nine and closes at six, and never on a Sunday. '.repeat(2), 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC'.repeat(2),
    ]
    const glue = [' ', ' ', ' ', ' ', '  ', '\n', '\r\n', '\t', ': ', ':', '=', ' = ', '"', "'", '`', ',', ';', '.', '-', '/', '(', ')', '|', '**', ':** ', '         ']
    for (let seed = 1; seed <= 4_000; seed++) {
      const random = seeded(seed)
      let text = ''
      for (let count = 2 + random(14); count > 0; count--) text += random(2) ? parts[random(parts.length)]! : glue[random(glue.length)]!
      const size = 1 + random(12)
      for (const last of [redactSecrets, redactCutText]) {
        const pieces = redactWhileWritten(text, (at) => Math.min(at + 1 + random(size), text.length), last)
        expect({ text, redacted: pieces.join('') }).toEqual({ text, redacted: last(text) })
      }
    }
  })

  it.each([
    ['a word that may go on', 'It opens at ni', 'It opens at '],
    ['a finished line', 'It opens at nine.\n', 'It opens at nine.\n'],
    ['a name and its separator', 'Use the password: ', 'Use the '],
    ['a value that may go on', 'Use the password: hunter2', 'Use the '],
    ['a finished value', 'Use the password: hunter2 ', 'Use the password: hunter2 '],
    ['an open quote', 'Use password="a b ', 'Use '],
    ['a scheme without its key', 'Send Authorization: Bearer ', 'Send '],
    ['a flag without its value', 'Run x --token ', 'Run x '],
    ['an open private key', 'Here it is: -----BEGIN PRIVATE KEY-----\nMIIEpA\nIBAAKC\n', 'Here it is: '],
    ['ordinary text about secrets', 'The token is in the file, and the password too, ', 'The token is in the file, and the password too, '],
    ['a language without spaces', '它在早上九点开', '它在早上九点'],
    ['the first of two halves of a character', '你好👩'.slice(0, -1), '你好'],
    ['a text without a space', 'aGVsbG8gd29ybGQ', ''],
    ['nothing', '', ''],
  ])('says what can go of %s', (_name, text, expected) => {
    expect(text.slice(0, redactableLength(text))).toBe(expected)
  })

  it('looks only at what was not tried before', () => {
    expect(redactableLength('password: hunter2', 'password: '.length)).toBe(0)
    expect(redactableLength('password: hunter2 and', 'password: hunter2'.length)).toBe('password: hunter2 '.length)
  })

  it.each([
    ['private key', '-----BEGIN PRIVATE KEY-----\n' + 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n'.repeat(490)],
    ['quote', 'password="' + 'a b '.repeat(1_000)],
    ['line without a space', 'a'.repeat(1 << 20)],
  ])('does not get slow while a %s stays open', (_name, text) => {
    const started = performance.now()
    expect(redactableLength(text)).toBe(0)
    expect(performance.now() - started).toBeLessThan(500)
  })
})

describe('redactSecretsDeep', () => {
  it('redacts secret-named keys at any depth and scans every other string', () => {
    const input = {
      command: 'export SECRET=1 && run',
      env: { GITHUB_TOKEN: GHP, PATH: '/bin', max_tokens: 5 },
      headers: [{ name: 'x', Authorization: 'Bearer abc' }],
      credentials: { user: 'admin', pass: 'p', retries: 3 },
      nested: { deeper: [[{ apiKey: 'k1' }, 'Bearer abcdefghijklmnop1234']] },
      flags: { auth: true, token: null, count: 2 },
    }
    expect(redactSecretsDeep(input)).toEqual({
      command: 'export SECRET=[REDACTED] && run',
      env: { GITHUB_TOKEN: REDACTED, PATH: '/bin', max_tokens: 5 },
      headers: [{ name: 'x', Authorization: REDACTED }],
      credentials: { user: REDACTED, pass: REDACTED, retries: 3 },
      nested: { deeper: [[{ apiKey: REDACTED }, 'Bearer [REDACTED]']] },
      flags: { auth: true, token: null, count: 2 },
    })
    expect(input.env.GITHUB_TOKEN).toBe(GHP)
  })

  it('passes primitives through', () => {
    expect(redactSecretsDeep(7)).toBe(7)
    expect(redactSecretsDeep(null)).toBe(null)
    expect(redactSecretsDeep(undefined)).toBe(undefined)
    expect(redactSecretsDeep(`x ${GHP}`)).toBe('x [REDACTED]')
  })

  it('bounds recursion depth', () => {
    let deep: unknown = { token: 'leaf' }
    for (let index = 0; index < 100; index++) deep = { next: deep }
    expect(() => redactSecretsDeep(deep)).not.toThrow()
  })
})

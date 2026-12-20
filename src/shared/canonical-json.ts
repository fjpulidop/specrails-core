import { createHash } from 'node:crypto'

export const MAX_JSON_DEPTH = 64
const invalidSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u

function fail(message: string): never { throw new Error(message) }
function validString(value: string): void {
  if (invalidSurrogate.test(value)) fail('JSON strings must contain valid Unicode scalar values')
}

/** RFC 8785: emit sorted keys directly, avoiding JS integer-key enumeration order. */
export function canonicalJson(value: unknown): string {
  const active = new Set<object>()
  function encode(item: unknown, depth: number): string {
    if (depth > MAX_JSON_DEPTH) fail(`JSON exceeds depth ${MAX_JSON_DEPTH}`)
    if (item === null || typeof item === 'boolean') return JSON.stringify(item)
    if (typeof item === 'number') {
      if (!Number.isFinite(item)) fail('JSON numbers must be finite')
      return JSON.stringify(item)
    }
    if (typeof item === 'string') { validString(item); return JSON.stringify(item) }
    if (typeof item !== 'object') return fail('Only JSON values are permitted')
    if (active.has(item)) fail('JSON must not contain cycles')
    if (!Array.isArray(item) && ![Object.prototype, null].includes(Object.getPrototypeOf(item))) fail('JSON objects must have a plain prototype')
    if (Object.getOwnPropertySymbols(item).length) fail('JSON objects must not contain symbol keys')
    active.add(item)
    let encoded: string
    if (Array.isArray(item)) {
      encoded = '[' + Array.from({ length: item.length }, (_, index) => {
        const descriptor = Object.getOwnPropertyDescriptor(item, String(index))
        if (!descriptor || !('value' in descriptor)) fail('JSON arrays must not contain holes or accessors')
        return encode(descriptor.value, depth + 1)
      }).join(',') + ']'
    } else {
      encoded = '{' + Object.keys(item).sort().map(key => {
        validString(key)
        const descriptor = Object.getOwnPropertyDescriptor(item, key)!
        if (!('value' in descriptor)) fail('JSON objects must not contain accessors')
        return JSON.stringify(key) + ':' + encode(descriptor.value, depth + 1)
      }).join(',') + '}'
    }
    active.delete(item)
    return encoded
  }
  return encode(value, 0)
}

export function contentDigest(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex')
}

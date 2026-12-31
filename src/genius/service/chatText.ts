/**
 * Text that Postgres will store. A JavaScript string can hold two things a jsonb value cannot: half of an emoji (a lone surrogate, which is what
 * cutting a string at a fixed length leaves behind) and the NUL character. Either one makes the database refuse the WHOLE document, so one
 * bad character used to stop every later save of the chat.
 */
const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g
const NUL = /\u0000/g

export const storable = (s: string): string => s.replace(NUL, '').replace(LONE, '\uFFFD')

/** the first `n` UTF-16 units, never ending in the middle of a character */
export const cut = (s: string, n: number): string => {
  if (s.length <= n) return s
  const c = s.charCodeAt(n - 1)
  return s.slice(0, c >= 0xd800 && c <= 0xdbff ? n - 1 : n)
}

/** every string inside a JSON value made storable; anything else is returned as it is */
export function storableJson<T>(v: T): T {
  if (typeof v === 'string') return storable(v) as T
  if (Array.isArray(v)) return v.map(storableJson) as T
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [storable(k), storableJson(x)])) as T
  return v
}

const enc = new TextEncoder()
export const bytesOf = (v: unknown): number => enc.encode(typeof v === 'string' ? v : JSON.stringify(v)).length

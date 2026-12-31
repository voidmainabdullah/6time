/** Names as people type them: accents, case, punctuation and spacing do not make a different customer, a slip of the finger is only a suggestion. */
export const normName = (s: string): string => s.normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase().replace(/[^\p{L}\p{N}@.+]+/gu, ' ').replace(/(^|\s)\.+|\.+(?=\s|$)/g, '$1').replace(/\s+/g, ' ').trim()

/** edits between two words, neighbouring letters swapped counting once */
export function distance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)])
  for (let j = 0; j <= b.length; j++) d[0][j] = j
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1)
  }
  return d[a.length][b.length]
}

/** 1 the same name, 0 nothing alike */
export function likeness(name: string, said: string): number {
  const a = normName(name), b = normName(said)
  if (!a || !b) return 0
  if (a === b) return 1
  const as = a.split(' '), bs = b.split(' ')
  let sum = 0
  for (const w of as) {
    const best = Math.max(...bs.map((x) => (x === w ? 1 : Math.min(w.length, x.length) < 4 ? 0 : Math.max(0, 1 - distance(w, x) / Math.max(w.length, x.length)))))
    sum += best >= 0.7 ? best : 0
  }
  return Math.min(0.99, sum / as.length)
}

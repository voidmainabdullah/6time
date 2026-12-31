/**
 * How many separate changes a message lists, counted by rule: "add these 12 companies", or one name per line. The model writes the
 * calls, this says how many there should be, so an early stop is noticed. 0: the message does not say.
 */
const THINGS = '(?:leads|contacts|deals|customers|clients|companies|accounts|tasks|products|orders|invoices|projects|employees|students|patients|vendors|suppliers|tickets|candidates|records|people|items|entries)'

export function expectedChanges(message: string): number {
  const said = Number(new RegExp(`\\b(\\d{1,4})\\s+(?:new\\s+|more\\s+)?${THINGS}\\b`, 'iu').exec(message)?.[1] ?? 0)
  const lines = message.split('\n').map((l) => l.trim()).filter(Boolean)
  // the first line is the instruction unless it is itself an entry of a list
  const entry = (l: string) => /^(?:[-*•]|\d{1,4}[.)])\s+\S/.test(l)
  const marked = lines.filter(entry).length
  const listed = marked >= 2 ? marked : lines.length >= 4 && /:\s*$/.test(lines[0]) ? lines.length - 1 : 0
  const after = /:\s*([^\n]+)$/.exec(lines[0] ?? '')
  const commas = lines.length === 1 && after && new RegExp(`\\b${THINGS}\\b`, 'iu').test(lines[0].slice(0, lines[0].indexOf(':'))) ? after[1].split(/\s*(?:,|;|\band\b|\baur\b)\s*/iu).filter((x) => x.trim()).length : 0
  // "Name, email" pairs on one line are not a list of names
  const inline = commas >= 4 && !/@/.test(after![1]) ? commas : 0
  return Math.max(said, listed, inline)
}

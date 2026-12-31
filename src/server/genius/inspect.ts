import { normName } from '#/genius/intelligence/names'
import type { VagueGoal } from '#/genius/intelligence/vague'
import type { CrmModuleRow, CrmRecordRow } from '#/lib/crm/types'
import type { CrmRepository } from '#/server/crm/repository'

/**
 * A read-only look at the workspace for a wish without a change in it. Every number below is counted from the person's own records, as
 * them; what was only partly read says so; the proposals are sentences the planner understands. Nothing is planned or written here.
 */
type F = { id: string; label: string; type: string; options?: { id: string; label: string }[]; pipeline?: unknown }
const SCAN = 500
const DAY = 86_400_000
const fieldsOf = (m: CrmModuleRow) => m.fields as unknown as F[]
const empty = (v: unknown) => v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length)
const n = (x: number, one: string, many = `${one}s`) => `${x} ${x === 1 ? one : many}`
const singular = (s: string) => normName(s).replace(/ies$/, 'y').replace(/s$/, '')

interface Found { facts: string[]; ideas: string[]; ask?: string }

async function scan(repo: CrmRepository, ws: string, m: CrmModuleRow): Promise<{ rows: CrmRecordRow[]; total: number; note: string }> {
  const r = await repo.queryRecords(ws, m.id, { limit: SCAN, orderBy: 'updatedAt', desc: true })
  return { rows: r.records, total: r.total, note: r.total > r.records.length ? ` (among the ${r.records.length} most recently changed of ${r.total})` : '' }
}

async function records(repo: CrmRepository, ws: string, m: CrmModuleRow): Promise<Found> {
  const { rows, total, note } = await scan(repo, ws, m)
  if (!total) return { facts: [`${m.name} has no records yet.`], ideas: [`Paste a list of ${m.name.toLowerCase()} and I will prepare them for approval`] }
  const fs = fieldsOf(m)
  const facts = [`${m.name} has ${n(total, 'record')}.`], ideas: string[] = []
  for (const f of fs.filter((x) => ['email', 'phone'].includes(x.type) || /^(e-?mail|phone|mobile)/i.test(x.label)).slice(0, 2)) {
    const by = new Map<string, number>()
    for (const r of rows) { const v = r.data[f.id]; if (typeof v === 'string' && v.trim()) { const k = f.type === 'phone' ? v.replace(/\D/g, '') : v.trim().toLowerCase(); by.set(k, (by.get(k) ?? 0) + 1) } }
    const twice = [...by.values()].filter((c) => c > 1)
    if (twice.length) { facts.push(`${n(twice.length, `${f.label} value is`, `${f.label} values are`)} on more than one record, ${n(twice.reduce((a, b) => a + b, 0), 'record')} in all${note}.`); ideas.push(`Merge duplicate ${m.name} with the same ${f.label}`) }
    const none = rows.filter((r) => empty(r.data[f.id])).length
    if (none) { facts.push(`${n(none, 'record')} ${none === 1 ? 'has' : 'have'} no ${f.label}${note}.`); ideas.push(`Show ${m.name} without ${/^[aeiou]/i.test(f.label) ? 'an' : 'a'} ${f.label}`) }
  }
  const unused = fs.filter((f) => rows.every((r) => empty(r.data[f.id])))
  if (unused.length && rows.length >= 5) facts.push(`${unused.length === 1 ? 'This field is' : 'These fields are'} empty on every record${note}: ${unused.slice(0, 6).map((f) => f.label).join(', ')}${unused.length > 6 ? ` and ${unused.length - 6} more` : ''}.`)
  const status = fs.find((f) => f.options?.length && /status|stage|type/i.test(f.label))
  if (status) { const none = rows.filter((r) => empty(r.data[status.id])).length; if (none) { facts.push(`${n(none, 'record')} ${none === 1 ? 'has' : 'have'} no ${status.label}${note}.`); ideas.push(`Set ${status.label} to ${status.options![0].label} for ${m.name} where ${status.label} is empty`) } }
  if (facts.length === 1) facts.push(`I found no duplicates and no missing contact details${note}.`)
  return { facts, ideas }
}

async function workspace(repo: CrmRepository, ws: string, mods: CrmModuleRow[]): Promise<Found> {
  const looked = mods.slice(0, 12)
  const seen = await Promise.all(looked.map(async (m) => ({ m, ...(await scan(repo, ws, m)) })))
  const facts = [`${n(mods.length, 'module')}: ${seen.map((s) => `${s.m.name} (${s.total})`).join(', ')}${mods.length > looked.length ? ` and ${mods.length - looked.length} more that I did not read` : ''}.`], ideas: string[] = []
  const bare = seen.filter((s) => !s.total)
  if (bare.length) facts.push(`No records in: ${bare.map((s) => s.m.name).join(', ')}.`)
  const names = new Map<string, string[]>()
  for (const m of mods) names.set(singular(m.name), [...(names.get(singular(m.name)) ?? []), m.name])
  for (const same of names.values()) if (same.length > 1) facts.push(`${same.join(' and ')} have nearly the same name.`)
  for (const s of seen) {
    const f = fieldsOf(s.m).find((x) => x.type === 'email')
    if (!f) continue
    const by = new Map<string, number>()
    for (const r of s.rows) { const v = r.data[f.id]; if (typeof v === 'string' && v.trim()) by.set(v.trim().toLowerCase(), (by.get(v.trim().toLowerCase()) ?? 0) + 1) }
    const twice = [...by.values()].filter((c) => c > 1).length
    if (twice) { facts.push(`${s.m.name}: ${n(twice, 'email address is', 'email addresses are')} on more than one record${s.note}.`); ideas.push(`Merge duplicate ${s.m.name} with the same ${f.label}`) }
  }
  const biggest = [...seen].sort((a, b) => b.total - a.total)[0]
  if (biggest?.total) ideas.push(`Clean up my ${biggest.m.name.toLowerCase()}`)
  if (bare.length) ideas.push(`Archive the ${bare[0].m.name} module (needs Full access)`)
  return { facts, ideas, ask: 'What bothers you most today: finding records, duplicates, or modules you do not use?' }
}

async function process(repo: CrmRepository, ws: string, mods: CrmModuleRow[], now: number): Promise<Found> {
  const at = mods.flatMap((m) => { const f = fieldsOf(m).find((x) => x.pipeline) ?? (/deal|opportunit|lead|sale/i.test(m.name) ? fieldsOf(m).find((x) => x.options?.length && /stage|status/i.test(x.label)) : undefined); return f ? [{ m, f }] : [] })[0]
  if (!at) return { facts: ['There is no pipeline or stage field in this workspace yet.'], ideas: ['Create a Deals module with a sales pipeline'], ask: 'Which steps does a sale go through at your company, from first contact to paid?' }
  const { rows, total, note } = await scan(repo, ws, at.m)
  const facts = [`${at.m.name} has ${n(total, 'record')} and moves through ${at.f.label}: ${(at.f.options ?? []).map((o) => o.label).join(' → ')}.`], ideas: string[] = []
  if (total) {
    const by = new Map<string, number>()
    for (const r of rows) by.set(String(r.data[at.f.id] ?? ''), (by.get(String(r.data[at.f.id] ?? '')) ?? 0) + 1)
    facts.push(`Now${note}: ${[...(at.f.options ?? []).map((o) => [o.label, by.get(o.id) ?? 0] as const), ...(by.get('') ? [['no stage', by.get('')!] as const] : [])].map(([l, c]) => `${l} ${c}`).join(', ')}.`)
    const closed = new Set((at.f.options ?? []).filter((o) => /won|lost|closed|done|paid|complete/i.test(o.label)).map((o) => o.id))
    const quiet = rows.filter((r) => !closed.has(String(r.data[at.f.id] ?? '')) && now - Date.parse(r.updatedAt) > 14 * DAY).length
    if (quiet) { facts.push(`${n(quiet, 'open record')} ${quiet === 1 ? 'was' : 'were'} not touched for more than 14 days${note}.`); ideas.push(`Create a workflow that makes a follow-up task when a ${singular(at.m.name)} changes ${at.f.label}`) }
    const money = fieldsOf(at.m).find((f) => f.type === 'currency')
    if (money) { const none = rows.filter((r) => empty(r.data[money.id])).length; if (none) facts.push(`${n(none, 'record')} ${none === 1 ? 'has' : 'have'} no ${money.label}${note}.`) }
    else ideas.push(`Add a currency field called Value to ${at.m.name}`)
  }
  ideas.push(`Create a dashboard with ${at.m.name} by ${at.f.label}`)
  return { facts, ideas, ask: 'Where do sales get stuck most often?' }
}

async function dashboard(repo: CrmRepository, ws: string, mods: CrmModuleRow[]): Promise<Found> {
  const snap = await repo.snapshot(ws, null, 1)
  const boards = ((snap.objects ?? []) as unknown as { kind: string; name?: string; doc?: { name?: string; widgets?: { title?: string }[] }; deletedAt?: string | null }[]).filter((o) => o.kind === 'dashboard' && !o.deletedAt)
  const facts = boards.length ? boards.slice(0, 5).map((b) => `“${b.name ?? b.doc?.name ?? 'Dashboard'}” has ${n(b.doc?.widgets?.length ?? 0, 'widget')}${b.doc?.widgets?.length ? `: ${b.doc.widgets.slice(0, 8).map((w) => w.title).filter(Boolean).join(', ')}` : ''}.`) : ['There is no dashboard in this workspace yet.']
  const ideas: string[] = []
  for (const m of mods.slice(0, 12)) {
    const money = fieldsOf(m).find((f) => f.type === 'currency'), stage = fieldsOf(m).find((f) => f.pipeline) ?? fieldsOf(m).find((f) => f.options?.length)
    if (money) ideas.push(`Create a dashboard with the total ${money.label} of ${m.name}${stage ? ` and ${m.name} by ${stage.label}` : ''}`)
    else if (stage) ideas.push(`Create a dashboard with ${m.name} by ${stage.label}`)
    if (ideas.length >= 3) break
  }
  return { facts, ideas, ask: 'Which decision should the dashboard help you make every day?' }
}

export async function inspect(repo: CrmRepository, ws: string, goal: VagueGoal, o: { discussOnly?: boolean; now?: number } = {}): Promise<string | null> {
  const mods = ((await repo.snapshot(ws, null, 1)).modules ?? []).filter((m) => !m.deletedAt && !(m as { archived?: boolean }).archived)
  if (!mods.length) return null
  let found: Found
  if (goal.about === 'records') {
    const m = mods.filter((x) => singular(x.name) === singular(goal.module))
    if (m.length !== 1) return null // not something of this workspace: the usual path answers
    found = await records(repo, ws, m[0])
  } else found = goal.about === 'workspace' ? await workspace(repo, ws, mods) : goal.about === 'process' ? await process(repo, ws, mods, o.now ?? Date.now()) : await dashboard(repo, ws, mods)
  const ideas = [...new Set(found.ideas)].slice(0, 4)
  return [
    `I looked at what is there now. Nothing was changed.\n\n${found.facts.map((f) => `- ${f}`).join('\n')}`,
    ideas.length ? `${o.discussOnly ? 'Discuss Only is on, so these are ideas only. When it is off you can send one of them' : 'You can send one of these, and you get a plan or a list to check first'}:\n${ideas.map((i, k) => `${k + 1}. ${i}`).join('\n')}` : '',
    found.ask ?? '',
  ].filter(Boolean).join('\n\n')
}

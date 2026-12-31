/**
 * The requirement list of a CRM design request, derived before any operation is generated, and the deterministic coverage of a plan
 * against it. Coverage is counted by requirement, never by number of actions or agents: one module.create can satisfy many field
 * requirements, and a plan with a gap is never presented as complete. English, Roman Urdu, mixed language and common typos.
 */
export type CountMode = 'each' | 'total' | 'at_least' | 'exact'
export interface ModuleRequirement { id: string; name?: string; fields: string[]; fieldCount?: number; fieldMode?: CountMode }
export interface FieldAddRequirement { id: string; module: string; fields: string[]; count?: number }
export interface BuildRequirements {
  moduleCount?: number
  fieldsPerModule?: number
  fieldMode?: CountMode
  modules: ModuleRequirement[]
  fieldAdds: FieldAddRequirement[]
  domain?: string
  /** ordinary names and types were left to Genius ("names khud rakhna", "useful fields") */
  delegatesNames: boolean
  exclusions: ('send' | 'records' | 'automations')[]
  /** the person gave data to add ("add the following records", pasted rows): records in the plan are then asked for */
  providesRecords: boolean
  extras: ('dashboard')[]
  /** how fields are counted, shown on the plan */
  convention?: string
  conflicts: string[]
}

const NUM: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, ek: 1, aik: 1, teen: 3, char: 4, chaar: 4, panch: 5, paanch: 5, chhe: 6, che: 6, saat: 7, aath: 8, nau: 9, das: 10 }
const TYPOS: [RegExp, string][] = [
  [/\b(?:moduels?|modles?|moduls?|modual?s?|mdoules?|modeuls?|modulez|modules)\b/g, 'modules'],
  [/\bmodule\b/g, 'module'],
  [/\b(?:fileds?|feilds?|filds?|fiedls?|fieldz|feild|fiels|fields)\b/g, 'fields'],
  [/\b(?:hr|har)\s+(?:aik|ek|ik|eik)\b|\bharek\b|\bhar\s+module\b/g, 'each'],
  [/\bk(?:e)?\s+li(?:y)?e\b|\bke\s+liye\b/g, 'for'],
]
/** typos and Roman Urdu normalised for matching only; the original words (labels, names) are kept elsewhere */
export function normalizeBuildText(text: string): string {
  let t = ` ${text.toLowerCase().replace(/[’']/g, "'")} `
  for (const [re, to] of TYPOS) t = t.replace(re, to)
  t = t.replace(/\b(one|two|three|four|five|six|seven|eight|nine|ten|ek|aik|teen|chaa?r|paa?nch|chhe|che|saat|aath|nau|das)\b(?=\s+(?:\w+\s+){0,2}(?:modules?|fields?)\b)/g, (w) => String(NUM[w] ?? w))
  return t.replace(/\s+/g, ' ').trim()
}

const FIELD_WORDS = 'name|full name|email|e-mail|phone|mobile|city|country|address|status|description|date|close date|due date|start date|end date|amount|total|price|budget|notes?|source|owner|stage|priority|website|company|title|type|category|quantity|rent|area|order date|deadline|value|rating|tags?|url|link|birthday|age|gender|salary'
const FIELD_WORD = new RegExp(`^(?:${FIELD_WORDS})$`, 'i')
const KNOWN_PLURAL = /^(?:leads|contacts|deals|customers|clients|companies|accounts|tasks|products|orders|invoices|projects|employees|students|patients|vendors|suppliers|tickets|candidates|opportunities|properties|buyers|owners|tenants|viewings|leases|teachers|classes|courses|payments|jobs|sites|materials|machines|shipments|inventory)$/i
const LIST_SPLIT = /\s*(?:,\s*(?:and\s+|aur\s+|&\s+)?|\s+(?:and|aur|&|or)\s+)\s*/i
const clean = (s: string) => s.replace(/^\s*(?:(?:a|an|the|new|my|our)\s+)+/i, '').replace(/\s+(?:fields?|columns?)\s*$/i, '').replace(/[.!?;:]+$/, '').trim()
const titleCase = (s: string) => s.replace(/\b\p{L}/gu, (c) => c.toUpperCase())
const keyOf = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '').replace(/(?:ies)$/, 'y').replace(/s$/, '')
export const sameName = (a: string, b: string) => keyOf(a) === keyOf(b)
/** a planned label covers a requested one when it is that name or contains it ("Phone Number" for "Phone") */
const covers = (label: string, wanted: string) => sameName(label, wanted) || (keyOf(wanted).length >= 3 && keyOf(label).includes(keyOf(wanted)))
const slug = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_|_$/g, '').slice(0, 60)

const DELEGATE_NAMES = /\b(?:names?|labels?|naam)\s+(?:bhi\s+)?(?:khud|apne\s+hisab|yourself|for me|aap\s+khud)|\bkhud\s+(?:hi\s+)?rakh\w*|\bapne\s+hisab\b|\bname\s+them\s+yourself\b|\b(?:choose|pick|decide|select|suggest)\s+(?:the\s+)?(?:\w+\s+){0,4}?(?:names?|labels?|fields?|modules?)(?:\s+\w+){0,2}?\s+(?:yourself|for me)\b|\b(?:choose|pick)\s+(?:useful|sensible|good)\s+fields\b|\b(?:useful|sensible|right|relevant|suitable|appropriate|proper)\s+fields\b|\bwith\s+fields\b|\bfields\s+(?:k|ke)\s+sath\b/i
/** the person left ordinary names and types to Genius; a material business decision (currency, who sends what) is not included */
export const delegatesNames = (text: string): boolean => DELEGATE_NAMES.test(normalizeBuildText(text))

const DOMAIN = [
  /\bfor\s+(?:a|an|my|our|the)?\s*((?:[a-z&'-]+\s+){0,3}?(?:dealer|agency|company|business|school|factory|clinic|shop|store|gym|restaurant|hospital|firm|office|academy|estate|construction|wholesale|retail|salon|hotel|consultancy))\b/i,
  /\b((?:[a-z&'-]+\s+){0,2}?(?:dealer|agency|company|business|school|factory|clinic|shop|store|gym|restaurant))\s+for\b/i,
  /\bfor\s+(real estate|construction|wholesale|retail|education|healthcare|property|manufacturing)\b/i,
  /\b(real estate|wholesale|construction|property)\s+(?:crm|business|agency)\b/i,
]

export function extractRequirements(text: string, existing: { id: string; name: string }[] = []): BuildRequirements {
  const original = text.split(/\n\n(?:You asked|Selected record|Data): /)[0]
  const t = normalizeBuildText(original)
  const r: BuildRequirements = { modules: [], fieldAdds: [], delegatesNames: delegatesNames(original), exclusions: [], extras: [], conflicts: [], providesRecords: /\n\nData: /.test(text) || /\b(?:records?|rows?|entries|following|import|seed|sample data)\b/i.test(original) && !/\b(?:no|don'?t|do not|without|mat)\s+(?:\w+\s+){0,2}?(?:records?|sample data)\b/i.test(original) }
  const mc = /\b(\d{1,2})\s+(?:(?:new|useful|crm|different)\s+)?modules?\b/.exec(t)
  if (mc) r.moduleCount = Number(mc[1])
  const each = /\b(?:each|per module|per each|every module|in each|for each)\b/.test(t)
  const fc = /\b(?:(at least|minimum|exactly|only)\s+)?(\d{1,2})\s+(?:(?:useful|sensible|business|new|more|different)\s+)?fields?\b/.exec(t)
  if (fc && (r.moduleCount || each || /\bmodules?\b/.test(t))) {
    r.fieldsPerModule = Number(fc[2])
    r.fieldMode = /at least|minimum/.test(fc[1] ?? '') ? 'at_least' : /\b(?:total|in total|overall|altogether)\b/.test(t) ? 'total' : each || !r.moduleCount || r.moduleCount === 1 ? (fc[1] === 'exactly' ? 'exact' : 'each') : 'total'
    r.convention = r.fieldMode === 'total' ? `${r.fieldsPerModule} visible business fields in total across the modules (the title field counts once; system fields are not counted)` : `${r.fieldMode === 'at_least' ? 'at least ' : ''}${r.fieldsPerModule} visible business fields in each module, counting the title field and any link once; system fields are not counted`
  }
  for (const re of DOMAIN) { const d = re.exec(t)?.[1]; if (d) { r.domain = d.trim(); break } }
  if (/\b(?:don'?t|do not|never|no|mat|nahi|without)\s+(?:\w+\s+){0,2}?(?:send|e-?mails?|messages?|bhej\w*)/.test(t)) r.exclusions.push('send')
  if (/\b(?:no|don'?t|do not|without|mat)\s+(?:\w+\s+){0,2}?(?:records?|sample data|data entries)\b/.test(t)) r.exclusions.push('records')
  if (/\b(?:no|don'?t|do not|without)\s+(?:\w+\s+){0,2}?(?:automations?|workflows?)\b/.test(t)) r.exclusions.push('automations')
  if (/\b(?:include|with|plus|and|also)\s+(?:a|an|one)?\s*dashboards?\b/.test(t) && !/\bno\s+dashboard/.test(t)) r.extras.push('dashboard')

  const named = new Map<string, ModuleRequirement>()
  const addModule = (raw: string, fields: string[] = []) => {
    const name = titleCase(clean(raw))
    if (!name || name.length > 40 || /^(?:\d+|modules?|crm|useful|sensible|new|the|fields?|dashboards?|reports?|pipelines?|forms?|workflows?|automations?|views?|charts?)$/i.test(name)) return
    const k = keyOf(name)
    const cur = named.get(k) ?? { id: `module_${slug(name)}`, name, fields: [] }
    for (const f of fields) if (!cur.fields.some((x) => sameName(x, f))) cur.fields.push(f)
    named.set(k, cur)
  }
  const splitList = (s: string) => s.split(LIST_SPLIT).map(clean).filter(Boolean)
  // "a Customers module with Name and Email, and an Orders module with Order Date and Total"
  for (const m of original.matchAll(/(?<!\b(?:to|in|into|from|inside|of|on|within)\s+)\b(?:a|an|the)\s+([\p{L}][\p{L}\p{N} &'-]{0,30}?)\s+module\s*(?:with\s+(?:the\s+)?(.+?))?(?=,?\s+(?:and|then)\s+(?:an?\s+[\p{L}][\p{L}\p{N} &'-]{0,30}?\s+module|send|post)\b|[.;\n]|,\s*then\b|$)/giu)) {
    if (/^(?:new|single|separate|crm)$/i.test(m[1])) continue
    addModule(m[1], m[2] && !/\b(?:useful|sensible|right|relevant)\s+fields\b/i.test(m[2]) ? splitList(m[2].replace(/\s+fields?\b.*$/i, '')).map(titleCase) : [])
  }
  // "a module called Monday with a Date field"
  for (const m of original.matchAll(/\bmodule\s+(?:called|named)\s+["“]?([\p{L}][\p{L}\p{N} &'-]{0,30}?)["”]?(?:\s+with\s+(?:an?\s+)?(.+?))?(?=[.;\n]|$)/giu)) addModule(m[1], m[2] ? splitList(m[2].replace(/\s+fields?\b.*$/i, '')).map(titleCase) : [])
  // "modules for Leads, Contacts and Deals", "modules named ...", "Include Properties, Buyers, Owners", "Add Customers, Deals and Tasks modules"
  const lists = [
    /\bmodules?\s*(?::|\s(?:for|named|called|like)\b:?)\s*((?:[\p{L}][\p{L}\p{N}&'-]*(?:\s+[\p{L}][\p{L}\p{N}&'-]*)?\s*(?:,\s*(?:and\s+)?|\s+(?:and|aur|&)\s+)?)+)/giu,
    /\binclud(?:e|ing)\s+((?:[\p{L}][\p{L}\p{N}&'-]*\s*(?:,\s*(?:and\s+)?|\s+(?:and|aur|&)\s+)?)+)/giu,
    /\b(?:add|create|make|build)\s+((?:[\p{L}][\p{L}\p{N}&'-]*\s*(?:,\s*(?:and\s+)?|\s+(?:and|aur|&)\s+))+[\p{L}][\p{L}\p{N}&'-]*)\s+modules\b/giu,
  ]
  for (const re of lists) for (const m of original.matchAll(re)) {
    const items = splitList(m[1].replace(/\b(?:with|that|which|choose|and choose|for me)\b.*$/i, ''))
    if (items.length && items.every((x) => x.split(/\s+/).length <= 2 && !/^(?:me|you|the|right|useful|fields?)$/i.test(x))) for (const x of items) addModule(x)
  }
  // "leads deals customers k modules": plural nouns before modules
  const before = /^((?:[a-z]+[\s,]+(?:and\s+|aur\s+)?){2,6})(?:k|ke|ka|ki)?\s*modules\b/.exec(t)
  if (before) { const xs = before[1].split(/[\s,]+/).filter((w) => w && !/^(?:and|aur|k|ke|ka|ki)$/.test(w)); if (xs.every((w) => KNOWN_PLURAL.test(w))) for (const w of xs) addModule(w) }

  // field additions to modules: "Add Phone and City to Customers and Amount and Close Date to Deals", "Add 3 fields to Customers"
  const isModuleName = (s: string) => KNOWN_PLURAL.test(s) || existing.some((m) => sameName(m.name, s)) || named.has(keyOf(s)) || /^[\p{Lu}]/u.test(s)
  const fieldish = (items: string[]) => items.length > 0 && items.every((x) => FIELD_WORD.test(x) || /\b(?:field|url|link|id)\b/i.test(x) || /^\d+$/.test(x))
  const addField = (mod: string, items: string[], count?: number) => {
    const module = titleCase(clean(mod))
    const prior = r.fieldAdds.find((x) => sameName(x.module, module))
    if (prior) { prior.fields.push(...items); if (count) prior.count = (prior.count ?? 0) + count; return }
    r.fieldAdds.push({ id: `fields_${slug(module)}`, module, fields: items, ...(count ? { count } : {}) })
  }
  const adds = /\badd\s+(.+?)$/i.exec(original.split(/[.;\n]/)[0])
  if (adds && !/\bmodules\b/i.test(adds[1].replace(/\b(?:to|in|into|on)\s+(?:the\s+)?\w+\s+modules?\b/gi, ''))) {
    for (const m of adds[1].matchAll(/(?:^|\s*,?\s*\band\s+)(.+?)\s+(?:to|in|into|on)\s+(?:the\s+)?([\p{L}][\p{L}\p{N}&'-]*)(?:\s+modules?)?(?=\s*,?\s*\band\b|[.,;!]|$)/giu)) {
      const target = m[2]
      if (!isModuleName(target)) continue
      const raw = m[1].replace(/^\s*and\s+/i, '').trim()
      const count = /^(\d{1,2}|one|two|three|four|five|six)\s+(?:\w+\s+)?fields?$/i.exec(raw)
      if (count) { addField(target, [], Number(NUM[count[1].toLowerCase()] ?? count[1])); continue }
      if (/^(?:these|those|them|it|this|that|the|all|both|such)(?:\s+(?:new\s+)?fields?)?$/i.test(raw)) continue
      const items = splitList(raw.replace(/\s+fields?$/i, ''))
      const single = /\bfield\b/i.test(raw) && !LIST_SPLIT.test(raw) ? [clean(raw.replace(/\s+field$/i, ''))] : items
      if (fieldish(single) || /\bfields?\b/i.test(raw)) addField(target, single.map((x) => (/^[\p{Lu}]/u.test(x) ? x : titleCase(x))))
    }
  }
  // Roman Urdu: "Customers mein phone aur city add karo aur Deals mein amount aur close date add karo"
  for (const m of original.matchAll(/([\p{L}][\p{L}\p{N}&'-]*)\s+(?:mein|me|main|men|mai)\s+(.+?)\s+(?:fields?\s+)?(?:add|shamil|daal\w*)\s*(?:karo|kar\s*do|krdo|kr\s*do|kardo|kar\s*dein|kijiye)?/giu)) {
    const items = splitList(m[2].replace(/\s+fields?$/i, ''))
    const count = items.length === 1 && /^\d{1,2}$/.test(items[0]) ? Number(items[0]) : undefined
    if (isModuleName(m[1]) && (fieldish(items) || /\bfields?\b/i.test(m[2]))) addField(m[1], count ? [] : items.map(titleCase), count)
  }
  for (const f of r.fieldAdds) named.delete(keyOf(f.module))
  r.modules = [...named.values()]
  if (r.moduleCount && r.modules.length > r.moduleCount) r.conflicts.push(`You asked for ${r.moduleCount} modules but named ${r.modules.length}: ${r.modules.map((m) => m.name).join(', ')}. Which should it be?`)
  for (const m of r.modules) if (r.fieldsPerModule && r.fieldMode !== 'total' && m.fields.length > r.fieldsPerModule && r.fieldMode !== 'at_least') r.conflicts.push(`${m.name} has ${m.fields.length} named fields, more than the ${r.fieldsPerModule} asked for each module.`)
  return r
}

/** a design request with concrete structure: it goes to the planner, never to the record assistant */
export const isSchemaDesign = (r: BuildRequirements) => !!r.moduleCount || r.fieldAdds.length > 0 || r.modules.length > 0
export const requestsSchema = (text: string, existing?: { id: string; name: string }[]) => isSchemaDesign(extractRequirements(text, existing))

// ---- coverage ---------------------------------------------------------------------------------------------------------------------

type PlanField = { id: string; label: string; type?: string; hidden?: boolean; system?: boolean }
type PlanOp = { id: string; op: string; module?: { id: string; name: string; fields: PlanField[] }; moduleId?: string; field?: PlanField; records?: unknown[]; dashboard?: unknown; workflow?: { actions?: { type?: string }[] } }
type ShapeModule = { id: string; name: string; fields: { id: string; label: string }[] }
export type CoverageStatus = 'covered' | 'reused' | 'missing' | 'conflict' | 'excluded'
export interface CoverageItem { id: string; text: string; status: CoverageStatus; evidence?: string; agent: 'schema' | 'struct' }
export interface Coverage { items: CoverageItem[]; complete: boolean; counts: Record<CoverageStatus, number>; convention?: string }

const visible = (fs: PlanField[]) => fs.filter((f) => !f.hidden && !f.system && !/^(?:id|created_?at|updated_?at|created_?by|owner_?id)$/i.test(f.id))

export function requirementCoverage(req: BuildRequirements, ops: PlanOp[], shape: { modules: ShapeModule[] }): Coverage {
  const items: CoverageItem[] = []
  const creates = ops.filter((o) => o.op === 'module.create' && o.module) as (PlanOp & { module: NonNullable<PlanOp['module']> })[]
  const add = (i: CoverageItem) => items.push(i)
  const findModule = (name: string) => {
    const c = creates.find((o) => sameName(o.module.name, name) || sameName(o.module.id, name))
    if (c) return { id: c.module.id, created: true, fields: c.module.fields.map((f) => f.label) }
    const e = shape.modules.find((m) => sameName(m.name, name) || sameName(m.id, name))
    return e ? { id: e.id, created: false, fields: e.fields.map((f) => f.label) } : undefined
  }
  const addsTo = (moduleId: string) => ops.filter((o) => (o.op === 'field.add' || o.op === 'formula.create') && o.moduleId === moduleId && o.field).map((o) => o.field!.label)
  for (const m of req.modules) {
    const hit = m.name ? findModule(m.name) : undefined
    add({ id: m.id, agent: 'schema', text: `Module ${m.name}`, status: hit ? (hit.created ? 'covered' : 'reused') : 'missing', ...(hit ? { evidence: hit.id } : {}) })
    for (const f of m.fields) {
      const labels = hit ? [...hit.fields, ...addsTo(hit.id)] : []
      add({ id: `${m.id}.${slug(f)}`, agent: 'schema', text: `${m.name} › ${f}`, status: labels.some((l) => covers(l, f)) ? 'covered' : 'missing' })
    }
  }
  if (req.moduleCount) {
    const n = creates.length + req.modules.filter((m) => m.name && !creates.some((c) => sameName(c.module.name, m.name!)) && shape.modules.some((x) => sameName(x.name, m.name!))).length
    add({ id: 'module_count', agent: 'schema', text: `${req.moduleCount} modules`, status: n === req.moduleCount ? 'covered' : n > req.moduleCount ? 'conflict' : 'missing', evidence: `${n} of ${req.moduleCount}` })
  }
  if (req.fieldsPerModule && req.fieldMode !== 'total') {
    for (const c of creates) {
      const n = visible(c.module.fields).length + addsTo(c.module.id).length
      const ok = req.fieldMode === 'at_least' ? n >= req.fieldsPerModule : n === req.fieldsPerModule
      add({ id: `${c.module.id}.field_count`, agent: 'schema', text: `${c.module.name}: ${req.fieldMode === 'at_least' ? 'at least ' : ''}${req.fieldsPerModule} fields`, status: ok ? 'covered' : n > req.fieldsPerModule ? 'conflict' : 'missing', evidence: `${n} of ${req.fieldsPerModule}` })
    }
  } else if (req.fieldsPerModule && req.fieldMode === 'total') {
    const n = creates.reduce((s, c) => s + visible(c.module.fields).length, 0)
    add({ id: 'field_total', agent: 'schema', text: `${req.fieldsPerModule} fields in total`, status: n === req.fieldsPerModule ? 'covered' : n > req.fieldsPerModule ? 'conflict' : 'missing', evidence: `${n} of ${req.fieldsPerModule}` })
  }
  for (const fa of req.fieldAdds) {
    const target = findModule(fa.module)
    if (!target) { add({ id: fa.id, agent: 'struct', text: `Module ${fa.module} for the new fields`, status: 'missing' }); continue }
    const added = target.created ? target.fields : addsTo(target.id)
    for (const f of fa.fields) add({ id: `${fa.id}.${slug(f)}`, agent: target.created ? 'schema' : 'struct', text: `${fa.module} › ${f}`, status: added.some((l) => covers(l, f)) ? 'covered' : shape.modules.find((m) => m.id === target.id)?.fields.some((x) => covers(x.label, f)) ? 'reused' : 'missing' })
    if (fa.count) add({ id: `${fa.id}.count`, agent: 'struct', text: `${fa.count} new fields on ${fa.module}`, status: addsTo(target.id).length === fa.count ? 'covered' : addsTo(target.id).length > fa.count ? 'conflict' : 'missing', evidence: `${addsTo(target.id).length} of ${fa.count}` })
  }
  if (req.extras.includes('dashboard')) add({ id: 'dashboard', agent: 'schema', text: 'A dashboard', status: ops.some((o) => o.op === 'dashboard.create') ? 'covered' : 'missing' })
  if (req.exclusions.includes('records') || ((req.moduleCount || req.modules.length) && !req.providesRecords)) {
    const recs = ops.filter((o) => o.op === 'records.create')
    if (recs.length) add({ id: 'no_records', agent: 'schema', text: 'No sample records', status: 'conflict', evidence: recs.map((o) => o.id).join(', ') })
  }
  if (req.exclusions.includes('send')) {
    const sends = ops.filter((o) => o.op === 'workflow.create' && o.workflow?.actions?.some((a) => /notify|email|send/i.test(a.type ?? '')))
    if (sends.length) add({ id: 'no_send', agent: 'schema', text: 'Nothing is sent', status: 'conflict', evidence: sends.map((o) => o.id).join(', ') })
  }
  const counts = { covered: 0, reused: 0, missing: 0, conflict: 0, excluded: 0 } as Record<CoverageStatus, number>
  for (const i of items) counts[i.status]++
  return { items, complete: !counts.missing && !counts.conflict, counts, ...(req.convention ? { convention: req.convention } : {}) }
}

/** what the planner is told to fix, naming only the requirements that are not met */
export const coverageCorrections = (c: Coverage): { agent: 'schema' | 'struct'; text: string }[] =>
  c.items.filter((i) => i.status === 'missing' || i.status === 'conflict').map((i) => ({ agent: i.agent, text: i.status === 'missing' ? `The request requires "${i.text}"${i.evidence ? ` (now ${i.evidence})` : ''} and the plan does not provide it. Add exactly what is missing and keep every other operation unchanged.` : `The plan does not match "${i.text}"${i.evidence ? ` (${i.evidence})` : ''}. Correct it without changing anything else.` }))

/** the requirement brief handed to the planner, so counts and delegated names are explicit to it */
export function requirementBrief(r: BuildRequirements): string {
  const lines: string[] = []
  if (r.moduleCount) lines.push(`- Exactly ${r.moduleCount} new modules${r.domain ? ` for a ${r.domain}` : ''}.`)
  for (const m of r.modules) lines.push(`- Module "${m.name}"${m.fields.length ? ` with fields exactly labelled: ${m.fields.map((f) => `"${f}"`).join(', ')}` : ''}.`)
  if (r.fieldsPerModule) lines.push(`- Fields: ${r.convention}.`)
  for (const f of r.fieldAdds) lines.push(`- Add to the existing module "${f.module}": ${f.fields.length ? f.fields.map((x) => `"${x}"`).join(', ') : `${f.count} new fields you choose`}. Do not create records.`)
  if (r.delegatesNames) lines.push('- Names and types not given were left to you: choose useful domain names. Do not ask for them.')
  if (r.extras.includes('dashboard')) lines.push('- Include one dashboard grounded in these modules.')
  if (r.exclusions.length) lines.push(`- Do not include: ${r.exclusions.map((x) => (x === 'send' ? 'anything that sends messages' : x === 'records' ? 'sample records' : 'automations')).join(', ')}.`)
  lines.push('- Do not add sample records, dashboards, pipelines, forms or automations that were not asked for.')
  return lines.length > 1 ? `Requirements (every one must be covered):\n${lines.join('\n')}` : ''
}

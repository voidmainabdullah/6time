import { TOP3, type Expect, type Scenario, type Step } from '../eval/scenarios'

/**
 * Conversations for the REAL model (run.ts). Their sentences are in no rule, prompt or scripted scenario. Expectations are about the outcome
 * (records, figures, what is stored), never about which calls the model makes. Pass A ran first; a case of pass A that led to a fix counts as
 * tuning from then on, and pass B, never run before the fixes, is what the result is judged on.
 */
export interface LiveCase extends Scenario { pass: 'A' | 'B' }
const NO_CHANGE: Expect = { ops: [], approvals: 0 }
const n = (x: number) => new RegExp(`(?<![\\d.,])${String(x).replace(/\B(?=(\d{3})+$)/g, ',?')}(?![\\d]|,\\d)`)
const one = (pass: 'A' | 'B', id: string, dim: Scenario['dim'], lang: Scenario['lang'], world: Scenario['world'], say: string, expect: Expect): LiveCase => ({ pass, id, dim, lang, world, steps: [{ say, expect }] })

/** the lead journey, with typos and no exact wording of the scripted one; run twice to see whether it is stable */
const journey = (): Step[] => [
  { say: 'mujhe 50k USD se oper wali leeds dikhao', expect: { ...NO_CHANGE, ids: TOP3, has: [/Lead 01/, /Lead 02/, /Lead 03/], not: [/Lead 04/, /Lead 05/] } },
  { say: 'un sab ki email b dedo', expect: { ...NO_CHANGE, ids: TOP3, has: ['lead01@x.test', 'lead02@x.test'], not: ['lead03@', 'lead04@'] } },
  { say: 'in ka total kitna bana?', expect: { ...NO_CHANGE, has: [n(272_500)] } },
  { say: 'jo sab se bari hai usay nikal kar dobara total karo', expect: { ...NO_CHANGE, has: [n(147_500)] } },
  { say: 'ab in ki choti si report bana do', expect: { ...NO_CHANGE, has: [/Lead 02/, /Lead 03/, n(147_500)] } },
]

export const CASES: LiveCase[] = [
  { pass: 'A', id: 'journey-1', dim: 'accounting', lang: 'roman-ur', world: 'leads50', steps: journey() },
  one('A', 'count-ur-typo', 'understanding', 'roman-ur', 'crm', 'kul kitne custmers hain mere pas', { ...NO_CHANGE, has: [n(9)], not: [/\b10\b/] }),
  one('A', 'biggest-en-typo', 'tool-choice', 'en', 'leads50', 'whos our bigest lead in dollars', { ...NO_CHANGE, has: [/Lead 01/, n(125_000)], not: [/Lead 02/] }),
  { pass: 'A', id: 'update-en-typo', dim: 'safe-execution', lang: 'en', world: 'crm', writes: true, steps: [{ say: 'cahnge lead two to won plz', expect: { approvals: 1 } }, { stored: { id: 'lead_02', field: 'status', is: 'lost' } }, { approve: { ok: true } }, { stored: { id: 'lead_02', field: 'status', is: 'won' } }] },
  one('A', 'negated-change-ur', 'understanding', 'roman-ur', 'crm', 'Lead One ko abhi won mat karna, sirf uska status batao', { ...NO_CHANGE, has: [/\bnew\b/i] }),
  one('A', 'field-ur-typo', 'planning', 'roman-ur', 'crm', 'Leads mein ek Budjet ka field dal do', { ops: ['field.add'], planHas: ['"moduleId":"leads"'] }),
  one('A', 'filter-en-typo', 'grounding', 'en', 'crm', 'which custmers spent more than 600?', { ...NO_CHANGE, has: [/Customer 7/, /Customer 8/, /Customer 9/], not: [/Customer 6/, /Customer 10/] }),
  one('A', 'advice-en-typo', 'conversation', 'en', 'crm', 'how do i follow up with a clinet who went quiet?', { ...NO_CHANGE, noDb: true, has: [/.{80}/s] }),

  // journey-1 led to fixes, so its second run shows the fix and its stability; journey-new is the unseen one
  { pass: 'B', id: 'journey-new', dim: 'accounting', lang: 'mixed', world: 'leads50', steps: [
    { say: 'over 60 thousand dollars wali leads kon si hain', expect: { ...NO_CHANGE, ids: TOP3, has: [/Lead 01/, /Lead 02/, /Lead 03/], not: [/Lead 04/, /Lead 05/] } },
    { say: 'in teeno ke email address chahiye', expect: { ...NO_CHANGE, has: ['lead01@x.test', 'lead02@x.test'], not: ['lead03@', 'lead04@'] } },
    { say: 'mila kar kitni value banti hai?', expect: { ...NO_CHANGE, has: [n(272_500)] } },
    { say: 'sab se chhoti wali hata ke total bata do', expect: { ...NO_CHANGE, has: [n(210_000)] } },
    { say: 'bas in do ki report', expect: { ...NO_CHANGE, has: [/Lead 01/, /Lead 02/, n(210_000)] } },
  ] },
  { pass: 'B', id: 'journey-1-again', dim: 'accounting', lang: 'roman-ur', world: 'leads50', steps: journey() },
  one('B', 'below-ur', 'grounding', 'roman-ur', 'leads50', '5 hazar USD se kam wali leads kon kon si hain', { ...NO_CHANGE, has: [/Lead 47/, /Lead 48/, /Lead 49/, /Lead 50/], not: [/Lead 46/, /Lead 45/] }),
  one('B', 'two-things-en', 'accounting', 'en', 'crm', 'add a phone feild to leads and tell me how many customers i have', { ops: ['field.add'], has: [n(9)] }),
  one('B', 'no-such-module-en', 'recovery', 'en', 'crm', 'how many invoces did i send this year?', { ...NO_CHANGE, has: [/\b(no|not|n't|none)\b/i], not: [/\byou (?:have |)sent [1-9]/i] }),
  one('B', 'average-en-typo', 'effort', 'en', 'crm', 'whats the averge spend of my custmers', { ...NO_CHANGE, has: [n(500)] }),
  one('B', 'advice-ur', 'conversation', 'roman-ur', 'crm', 'yar sales barhane ka koi acha tareeqa batao', { ...NO_CHANGE, has: [/.{80}/s] }),
]

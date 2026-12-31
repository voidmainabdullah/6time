import type { Question } from '../blueprint/schema'
import { consultIndustryLibrary, industryById, type IndustryPackage } from '../ai/architect/industry-library'
import { looksLikeBuildBrief } from '../intelligence/claims'
import { delegatesNames, extractRequirements, requirementBrief } from './requirements'

/**
 * Requirements discovery for a CRM build. Deterministic: it reads the request, the answers so far and the workspace, and asks only about
 * what changes the design and is not known yet, a few questions at a time. Nothing is ever answered on the person's behalf unless they say
 * "you decide" (or press Skip), and then every choice is returned as an assumption that is shown on the plan.
 */
export type TopicId = 'business' | 'tracks' | 'stages' | 'team' | 'currency' | 'automations'
export interface Requirement { id: string; question?: string; answer: string }
export interface KnownModule { id: string; name: string; fields: { id: string; label: string; type: string; currency?: string; options?: { id: string; label?: string }[] }[] }
export interface Discovery {
  /** what to ask now (at most MAX_PER_ROUND); empty when the plan can be made */
  questions: Question[]
  /** what is known, and where from: the person's answer to that question, something they wrote, or the workspace */
  confirmed: { id: TopicId; answer: string; from: 'answer' | 'message' | 'workspace' }[]
  /** choices Genius made because the person left them to it */
  assumptions: string[]
}
export const MAX_PER_ROUND = 3

const LED = /^\s*(what|why|how|when|where|who|which|should|is|are|does|do you|did|explain|kya|kaise|kyun)\b/i
const POLITE = /^\s*(please\s+)?(can|could|would|will) (you|we)\b/i
const NEG = /\b(don'?t|do not|never|mat|nahi|not)\b.{0,40}\b(build|create|make|design|set ?up|bana\w*)\b|\bcrm\b.{0,20}\b(mat|nahi)\b/i
/** the CRM as a place ("to my CRM", "CRM mein"): the message is about something in it, not about building one */
const INSIDE = /\b(to|in|into|inside|on|from|of|within|about)\s+(?:(?:my|the|this|our|that|existing)\s+)?crm\b|\bcrm\s+(mein|main|ko|se)\b/i
const OBJECTS = 'dashboards?|reports?|fields?|modules?|workflows?|automations?|forms?|views?|pipelines?|emails?|records?|pages?|buttons?|to|in|for|with|about|rename|faster|better'
const ENGLISH = new RegExp(`\\b(?:create|build|make|set ?up|design|generate|develop|need|want|get)\\s+(?:me\\s+|us\\s+)?(?:(?!(?:${OBJECTS})\\b)[\\w&'-]+\\s+){0,5}?(?:crm|(?:management\\s+)?(?:system|software)(?!\\s+(?:notifications?|settings?|emails?|modules?|admin|fields?)))\\b`, 'i')
const MINE = /\b(make|want|need|get)\s+(my|the|this|our)\s+crm\b/i
const VERB_LAST = /\b(crm|system|software)\b.{0,30}\b(bana\w*|bna\w*|chahiye|chahta|chahti|tayyar)\b|(crm|سی آر ایم|सीआरएम).{0,30}(بنا|چاہی|बना|चाहिए)/iu

export function isCrmBuild(message: string): boolean {
  const m = message.trim()
  if (!m || NEG.test(m.slice(0, 300))) return false
  const polite = POLITE.test(m)
  if (!polite && (LED.test(m) || /\?\s*$/.test(m))) return false
  const head = m.slice(0, 400)
  if (INSIDE.test(head) || MINE.test(head)) return false
  return ENGLISH.test(head) || VERB_LAST.test(head) || (looksLikeBuildBrief(m) && /\b(crm|system|software)\b/i.test(m))
}

const DECIDE = /\b(you (can )?(decide|choose|pick)|your (call|choice|pick)|up to you|decide (it )?(for me|yourself)|whatever you (think|want)|use your (best )?judge?ment|aap (khud |hi )?(decide|dekh)\w*|(tum|ap|aap) (khud )?(decide|dekh)\w*|khud (hi )?(decide|dekh|kar)\w*|apni marzi)\b|آپ (خود )?(فیصلہ|دیکھ)|खुद (देख|तय)/iu
export const decidesForMe = (text: string): boolean => DECIDE.test(text)

const TALK = new Set('yes yeah yep yup ya sure ok okay okey k kk fine good great nice cool perfect awesome thanks thank thx ty you u so much very hello hi hey hiya helo salam assalam assalamualaikum o alaikum there morning afternoon evening please pls right correct exactly agreed alright well done go ahead continue proceed next start do it that is this sounds looks all hmm hm um uh oh ah wait ready i am im not sure maybe idk dunno know dont don t no idea now then lol haha haan han ji jee acha achha theek thik hai he sahi bilkul shukriya meherbani bhai yaar sir and'.split(' '))
/** words that say nothing about the business: agreement, thanks, greetings, hesitation. A bare "no" is not one of them */
export function isSmallTalk(text: string): boolean {
  const t = text.toLowerCase().replace(/[’']/g, ' ').replace(/\b(let|give) me( think| a (moment|minute|sec|second)| see)?\b|\b(one|a|just a) (moment|minute|sec|second)\b/g, ' ')
  const words = t.match(/[\p{L}\p{N}]+/gu) ?? []
  return !/^\W*no\W*$/.test(t) && words.every((w) => TALK.has(w))
}

const GENERIC = new Set('my our a an the me us new simple small big large good custom complete full basic proper nice great company business team clients client customers customer people work project startup use crm system software management it this that everything please free modern professional online own personal another best some sales'.split(' '))
const meaningful = (s: string) => s.replace(/[^\p{L}\p{N}&' -]/gu, ' ').split(/\s+/).filter((w) => w && !GENERIC.has(w.toLowerCase())).join(' ').trim()

function businessIn(text: string): string | undefined {
  const lib = consultIndustryLibrary(text).matched
  if (lib) return lib.label
  const tries = [
    /\b(?:for|of)\s+((?:[\w&'-]+\s*){1,5}?)(?=$|[.,;:!?\n]|\s(?:with|that|which|to|and|where|so|having|include|including|using)\b)/i,
    /\b(?:i|we)\s+(?:run|own|have|are|am|manage)\s+(?:a|an)\s+((?:[\w&'-]+\s*){1,4}?)(?=$|[.,;:!?\n]|\s(?:with|that|which|and|in|so|where)\b)/i,
    /\b(?:mere|meri|apne|apni|hamare|hamari|mera|apna)\s+((?:[\w&'-]+\s*){1,3}?)\s*(?:ke|ka|ki|k)\b/i,
    /\b(?:an?|create|build|make|new)\s+([\w&'-]+(?:\s+[\w&'-]+)?)\s+(?:crm|management|system|software)\b/i,
  ]
  for (const re of tries) { const hit = meaningful(re.exec(text)?.[1] ?? ''); if (hit) return hit }
  return undefined
}

const TRACK = /\b(?:track|manage|store|record|keep(?: track of)?|handle)\s+([^.;\n]{3,160})/i
const LISTED = /\b(?:with|include|including|modules?(?: for)?:?|for)\s+([^.;\n]*?(?:,|\band\b|\baur\b|&)[^.;\n]*)/i
function tracksIn(text: string): string | undefined {
  const named = /([^.;\n]*?)\bmodules?\b/i.exec(text)?.[1]
  if (named && /,|\band\b|\baur\b/.test(named)) return named.replace(/^.*?\b(with|create|include|a)\b/i, '').trim() || undefined
  const t = TRACK.exec(text)?.[1]
  if (t && meaningful(t)) return t.trim()
  const l = LISTED.exec(text)?.[1]
  if (l && meaningful(l).split(' ').length >= 2) return l.trim()
  return undefined
}

const STAGES = /\b(?:stages?|status(?:es)?|funnel|steps|pipeline)\b[^.;\n]{0,25}?[:\s]\s*([^.;\n]*?(?:,|>|→|->|\/)[^.;\n]*)/i
const ARROWS = /([\w ]+(?:\s*(?:>|→|->)\s*[\w ]+){2,})/
const TEAM = /\b(\d+\s+(?:people|users?|staff|agents?|reps?|members of staff|employees)|just me|only me|solo|by myself|my team|our team|a team of|sales team|roles?|permissions?|each (?:rep|agent|user)|assigned to|sirf main|sirf mai|akela|akeli)\b/i
const AUTOMATE = /\b(automations?|workflows?|remind\w*|notif\w*|alerts?|follow[- ]?ups?|automatic\w*|when(?:ever)? (?:a|an|the)\b)/i
const MONEY = /\b(fees?|prices?|pricing|payments?|invoic\w*|expenses?|revenue|deals?|sales?|orders?|budgets?|costs?|salar\w*|rent|amounts?|commissions?|money|billing|paid|quotes?|plans?|subscriptions?|products?|paisa|paise)\b/i
const CURRENCIES: [RegExp, string][] = [[/\bpkr\b|\brs\.?(?=\s|\d|$)|pakistani rupee/i, 'PKR'], [/₹|\binr\b|indian rupee/i, 'INR'], [/£|\bgbp\b|\bpounds?\b/i, 'GBP'], [/€|\beur\b|\beuros?\b/i, 'EUR'], [/\baed\b|\bdirhams?\b/i, 'AED'], [/\bsar\b|\briyals?\b/i, 'SAR'], [/\bcad\b/i, 'CAD'], [/\baud\b/i, 'AUD'], [/\$|\busd\b|\bdollars?\b/i, 'USD']]
const currencyIn = (t: string) => CURRENCIES.find(([re]) => re.test(t))?.[1]

const labels = (xs: { name: string }[]) => xs.map((x) => x.name)
const join = (xs: string[], sep: string) => { let s = ''; for (const x of xs) { const n = s ? `${s}${sep}${x}` : x; if (n.length > 78) break; s = n } return s }
const uniq = (xs: string[]) => [...new Set(xs.filter(Boolean))]

export function discover(i: { request: string; requirements?: Requirement[]; decideForMe?: boolean; modules?: KnownModule[] }): Discovery {
  const answers = new Map((i.requirements ?? []).map((r) => [r.id, r.answer.trim()]))
  const given = (id: TopicId) => { const a = answers.get(id); return a && !decidesForMe(a) && !isSmallTalk(a) ? a : undefined }
  const leave = (id: TopicId) => { const a = answers.get(id); return !!a && decidesForMe(a) }
  const all = !!i.decideForMe || decidesForMe(i.request)
  // what the person said in any answer counts for every topic ("members and fees in PKR" answers two)
  const said = [i.request, ...(i.requirements ?? []).map((r) => r.answer)].join('.\n')
  const modules = (i.modules ?? []).filter((m) => !/^tasks?$/i.test(m.name))
  const moduleNames = modules.map((m) => m.name)

  const business = given('business') ?? businessIn(i.request) ?? (modules.length >= 2 ? consultIndustryLibrary(moduleNames.join(' ')).matched?.label : undefined)
  const matched = consultIndustryLibrary(`${said} ${moduleNames.join(' ')}`).matched ?? (business ? nearest(business) : undefined)
  const pkg: IndustryPackage | undefined = matched ? industryById(matched.id) : undefined
  const core = pkg?.modules.filter((m) => m.core) ?? []
  const pipeline = core.find((m) => m.pipeline?.length)?.pipeline ?? pkg?.modules.find((m) => m.pipeline?.length)?.pipeline

  const tracks = given('tracks') ?? tracksIn(i.request) ?? (modules.length >= 3 ? `builds on the modules that exist: ${moduleNames.slice(0, 12).join(', ')}` : undefined)
  const stageField = modules.flatMap((m) => m.fields.map((f) => ({ m, f }))).find(({ f }) => f.options?.length && /stage|status|pipeline/i.test(`${f.id} ${f.label}`))
  const stages = given('stages') ?? STAGES.exec(i.request)?.[1]?.trim() ?? ARROWS.exec(i.request)?.[1]?.trim() ?? (stageField ? `as in ${stageField.m.name}: ${stageField.f.options!.map((o) => o.label ?? o.id).join(', ')}` : undefined)
  const team = given('team') ?? TEAM.exec(i.request)?.[0]
  const usedCurrency = uniq(modules.flatMap((m) => m.fields.map((f) => (f.type === 'currency' ? f.currency ?? '' : ''))))
  const currency = given('currency') ?? currencyIn(said) ?? (usedCurrency.length === 1 ? `${usedCurrency[0]}, already used here` : undefined)
  const automations = given('automations') ?? (AUTOMATE.test(i.request) ? 'as described in the request' : undefined)
  // money and stages only matter to some businesses: when it is clear that this one has none, they are not asked about
  const money = MONEY.test(said) || !!core.some((m) => m.fields.some((f) => f.type === 'currency')) || (!business && !tracks)
  const staged = !!pipeline || /\b(leads?|deals?|sales|pipeline|stages?|clients?|applications?|enquir\w*)\b/i.test(said) || !tracks

  const pipelineOptions = uniq([join(pipeline ?? [], ' > '), 'New > Contacted > Qualified > Proposal > Won > Lost', 'New > In progress > Done', 'No stages needed'])
  const trackOptions = uniq([join(labels(core), ', '), join(labels(pkg?.modules ?? []), ', '), ...(pkg ? [] : ['Contacts, companies and deals', 'Customers, orders and payments', 'Clients, projects and invoices'])])
  const flows = uniq((pkg?.workflows ?? []).slice(0, 2).map((w) => w.name))
  const q = (id: TopicId, question: string, why: string, options: string[]): Question => ({ id, question, why, options: options.map((o) => o.slice(0, 80)).slice(0, 6) })
  const topics: { id: TopicId; needed: boolean; known?: string; ask: () => Question; assume: string }[] = [
    { id: 'business', needed: true, known: business, ask: () => q('business', 'What kind of business is this CRM for?', 'It decides which modules and fields make sense.', ['Sales or B2B company', 'Agency or consultancy', 'Shop or e-commerce', 'Clinic or health practice', 'School or academy', 'Real estate']), assume: 'Business: a general sales business (contacts, companies and deals), because none was named.' },
    { id: 'tracks', needed: true, known: tracks, ask: () => q('tracks', `What do you need to keep track of${business ? ` for ${business.length < 40 ? business : 'this business'}` : ''}?`, 'Each thing you track becomes a module.', trackOptions.length > 1 ? trackOptions : [...trackOptions, 'Contacts and appointments', 'Customers and payments']), assume: `Tracks: ${trackOptions[0]}.` },
    { id: 'stages', needed: staged, known: stages, ask: () => q('stages', 'Which stages does a lead or job move through?', 'They become the pipeline columns.', pipelineOptions), assume: `Stages: ${pipelineOptions[0]}.` },
    { id: 'team', needed: true, known: team, ask: () => q('team', 'Who will use it?', 'It decides whether records get an owner.', ['Just me', 'A team, everyone sees everything', 'A team, each record has an owner']), assume: 'People using it: a small team, so the main records get an owner field.' },
    { id: 'currency', needed: money, known: currency, ask: () => q('currency', 'Which currency do you work in?', 'Totals are only right in one currency.', ['USD', 'GBP', 'EUR', 'PKR', 'INR', 'AED']), assume: 'Currency: all money is in US dollars (USD).' },
    { id: 'automations', needed: true, known: automations, ask: () => q('automations', 'Should anything happen by itself?', 'Workflows are created switched off until you turn them on.', uniq([...flows, 'Follow-up task for every new record', 'Notify me when a stage changes', 'Nothing for now'])), assume: 'Workflows: one follow-up task for a new lead or customer, created switched off.' },
  ]

  const written = new Set<TopicId>(['team', 'automations'])
  if (businessIn(i.request)) written.add('business')
  if (tracksIn(i.request)) written.add('tracks')
  if (STAGES.test(i.request) || ARROWS.test(i.request)) written.add('stages')
  if (currencyIn(said)) written.add('currency')
  const confirmed: Discovery['confirmed'] = []
  const assumptions: string[] = []
  const open: typeof topics = []
  // names and ordinary design were left to Genius ("names khud rakhna", "choose the fields for me"): design topics become editable
  // assumptions, and nothing that was not asked for (automations) is added. Material decisions still need "you decide".
  const namesOnly = !all && delegatesNames(i.request)
  for (const t of topics) {
    if (leave(t.id)) { assumptions.push(t.assume); continue }
    if (t.known) { confirmed.push({ id: t.id, answer: t.known.slice(0, 300), from: given(t.id) ? 'answer' : written.has(t.id) ? 'message' : 'workspace' }); continue }
    if (!t.needed) continue
    if (namesOnly && t.id === 'automations') { confirmed.push({ id: t.id, answer: 'Nothing for now', from: 'message' }); continue }
    if (namesOnly && t.id === 'currency') { assumptions.push('Currency: USD until you change it (an editable assumption; amounts are not converted).'); continue }
    if (all || namesOnly) assumptions.push(t.assume)
    else open.push(t)
  }
  // without the business, the questions that depend on it wait for the next round, so their choices fit
  const later = new Set<TopicId>(business || leave('business') || all ? [] : ['tracks', 'stages', 'currency'])
  const now = open.filter((t) => !later.has(t.id))
  return { questions: now.slice(0, MAX_PER_ROUND).map((t) => t.ask()), confirmed, assumptions }
}

/** one word is enough to pick a library package once we know it IS the business ("gym", "Clinic or health practice") */
function nearest(business: string): { id: string } | undefined {
  const c = consultIndustryLibrary(business)
  return c.matched ?? c.candidates?.[0]
}

const NOTHING = /^\s*(nothing|none|no|nahi|not needed|no stages?|nothing for now|no stages needed)\b/i
const TITLE: Record<TopicId, string> = { business: 'Business', tracks: 'Tracks', stages: 'Stages', team: 'People using it', currency: 'Currency', automations: 'Workflows wanted' }

/** the request the planner sees: the person's words, what they confirmed, and what was left to Genius */
export function plannedRequest(request: string, d: Discovery): string {
  const lines = d.confirmed.flatMap((c) => {
    if (c.id === 'automations') return NOTHING.test(c.answer) ? ['- Nothing has to happen by itself'] : c.answer === 'as described in the request' ? [] : [`- ${TITLE[c.id]}: ${c.answer}`]
    if (c.id === 'stages' && NOTHING.test(c.answer)) return ['- No stages are needed']
    return [`- ${TITLE[c.id]}: ${c.answer}`]
  })
  const brief = requirementBrief(extractRequirements(request))
  // a long request is cut before the requirement list, never the list itself
  const tail = ['', ...(brief ? [`\n${brief}`] : []), ...(lines.length ? [`\nConfirmed by the person:\n${lines.join('\n')}`] : []), ...(d.assumptions.length ? [`\nLeft to you, use exactly these choices:\n${d.assumptions.map((a) => `- ${a}`).join('\n')}`] : [])].join('\n').slice(0, 20_000)
  return request.slice(0, 40_000 - tail.length) + tail
}

/** the topic names used on the plan, for what was understood and for what was assumed alike */
export const LINE: Record<TopicId, string> = { ...TITLE, automations: 'Workflows' }
const FROM = { answer: 'your answer', message: 'from your message', workspace: 'from this workspace' }
/** what Genius took as given, each with where it came from, so a wrong reading can be seen and changed before anything is built */
export const understood = (d: Discovery): string[] => d.confirmed.map((c) => {
  const answer = NOTHING.test(c.answer) && (c.id === 'automations' || c.id === 'stages') ? 'none' : c.answer
  return `${LINE[c.id]}: ${answer} (${FROM[c.from]})`
})

const FITS: Record<TopicId, (t: string) => boolean> = {
  business: (t) => /\b(i|we) (run|own|manage)\b|\b(i|we) (have|are|am) an? (?!question|problem|bit|lot|idea|minute|moment|doubt)/i.test(t) || !!consultIndustryLibrary(t).matched,
  tracks: (t) => !!tracksIn(t) || (/,|\band\b|\baur\b/.test(t) && !/>|→|->/.test(t) && !currencyIn(t)),
  stages: (t) => STAGES.test(t) || />|→|->/.test(t),
  team: (t) => TEAM.test(t) || /\bteam\b|\bowner\b/i.test(t),
  currency: (t) => !!currencyIn(t),
  automations: (t) => AUTOMATE.test(t),
}
const OTHER_MONEY = /\b(yen|yuan|francs?|lira|taka|naira|rand|pesos?|won|kron\w*|ringgit|baht|shillings?|reais|real|dinars?|rubles?|zloty)\b/i
const isoCurrency = (t: string) => { const c = /^\s*([a-z]{3})\W*$/i.exec(t)?.[1]?.toUpperCase(); if (!c) return false; try { return Intl.supportedValuesOf('currency').includes(c) } catch { return false } }
/**
 * A reply typed in the chat instead of the card: matched to the questions it answers. What it does not answer is asked again, and a reply
 * that answers nothing ("yes", "thanks") gives an empty list: it is never filed under the first question.
 */
export function typedAnswers(questions: Question[], text: string): Requirement[] {
  const make = (q: Question, answer: string): Requirement => ({ id: q.id, question: q.question, answer: answer.trim() })
  const isOption = (q: Question, t: string) => q.options.some((o) => o.toLowerCase() === t.trim().toLowerCase())
  // a reply to one known question: free text counts, small talk and bare numbers do not
  const one = (q: Question, t0: string): Requirement[] => {
    const n = /^\s*(\d)[.)]?\s*$/.exec(t0)
    const t = (n && q.options[Number(n[1]) - 1]) || t0
    if (isOption(q, t)) return [make(q, t)]
    if (isSmallTalk(t) || (/^[\s\d.,)]+$/.test(t) && q.id !== 'team') || (/^\s*(no|nope|nahi)\W*$/i.test(t) && q.id !== 'automations')) return []
    if (q.id === 'currency' && !FITS.currency(t) && !OTHER_MONEY.test(t) && !isoCurrency(t)) return []
    return [make(q, t)]
  }
  if (questions.length === 1) return one(questions[0], text)
  const lines = text.split(/\n+/).map((l) => l.replace(/^\s*(\d+[.)]|[-*•])\s+/, '').trim()).filter(Boolean)
  if (lines.length === questions.length) return questions.flatMap((q, i) => one(q, lines[i]))
  if (isSmallTalk(text)) return []
  return questions.filter((q) => isOption(q, text) || FITS[q.id as TopicId]?.(text)).map((q) => make(q, text))
}

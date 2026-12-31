import type { Question } from '../blueprint/schema'
import type { QuestionAnswer } from '../state/types'

/**
 * Which clarifying questions the client may settle itself:
 *  - what the request already says (it names one of the options, or a currency)
 *  - a small question that comes with its own safe default
 * Everything else is asked, a few at a time. A question that changes the design (currency, stages, who uses it, what is tracked...) is
 * never answered with a guess, a region or a first option.
 */
export const MAX_ASKED = 3

const CURRENCY_IN_TEXT: [RegExp, string][] = [[/£|\bgbp\b|\bpounds?\b|\bsterling\b/i, 'GBP'], [/\$|\busd\b|\bdollars?\b/i, 'USD'], [/€|\beur\b|\beuros?\b/i, 'EUR'], [/\baud\b/i, 'AUD'], [/\bcad\b/i, 'CAD'], [/₹|\binr\b|\bindian rupees?\b/i, 'INR'], [/\bpkr\b|\bpakistani rupees?\b/i, 'PKR']] // "rupees" alone could be either: it is asked

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

export interface AutoAnswers {
  /** answered silently */
  auto: QuestionAnswer[]
  /** for the person to answer (at most MAX_ASKED at a time) */
  ask: Question[]
  /** more questions for the person: asked after these, never answered for them */
  later: Question[]
}

/**
 * Questions about a calculation, rule or dashboard are about WHICH real field or module the person meant. Picking the first
 * option or a "safe default" would be a guess, so only a question with exactly one possible answer is settled silently.
 */
export function autoAnswerConfigure(questions: Question[], now = new Date()): AutoAnswers {
  const auto: QuestionAnswer[] = []
  const ask: Question[] = []
  const at = now.toISOString()
  for (const q of questions) {
    if (q.options.length === 1) auto.push({ questionId: q.id, question: q.question, answer: q.options[0], at })
    else ask.push(q)
  }
  return { auto, ask: ask.slice(0, MAX_ASKED), later: ask.slice(MAX_ASKED) }
}

/** answers that decide what is built: guessing one means building the wrong CRM */
const CONSEQUENTIAL = /\b(currenc\w*|stages?|pipelines?|roles?|permissions?|team|users?|who|business|industry|track|modules?|automations?|workflows?|delete|existing data)\b/i

export function autoAnswer(questions: Question[], request: string, now = new Date()): AutoAnswers {
  const text = norm(request)
  const auto: QuestionAnswer[] = []
  const ask: Question[] = []
  const at = now.toISOString()
  const done = (q: Question, answer: string) => auto.push({ questionId: q.id, question: q.question, answer, at })

  for (const q of questions) {
    const named = q.options.find((o) => o.length > 1 && new RegExp(`\\b${norm(o).replace(/ /g, '\\s+')}\\b`).test(text))
    if (named) { done(q, named); continue }
    const money = /currenc/i.test(`${q.id} ${q.question}`) ? CURRENCY_IN_TEXT.find(([re]) => re.test(request))?.[1] : undefined
    if (money) { done(q, money); continue }
    // a small question takes the default it came with (shown in the chat); one that changes the design never does
    if (q.safeDefault && !CONSEQUENTIAL.test(`${q.id.replace(/_/g, ' ')} ${q.question}`)) { done(q, q.safeDefault); continue }
    ask.push(q)
  }
  return { auto, ask: ask.slice(0, MAX_ASKED), later: ask.slice(MAX_ASKED) }
}

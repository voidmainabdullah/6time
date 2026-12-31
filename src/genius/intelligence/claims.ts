/**
 * Two guards for the same failure: a long request that DESCRIBES a CRM to build is answered as a chat (nothing is created), and the
 * chat reply then says everything is ready. (1) `looksLikeBuildBrief` makes such a brief a build request instead of a discussion.
 * (2) `claimsCompletion` / `withNoChangeNote` make sure that a text-only answer can never leave the impression that something was
 * created: if it says so, it is followed by a plain note that nothing was changed.
 */
const BUILD_CUE = /\b(create|build|make|set ?up|generate|design|banao|bana do|bana dein|banana hai|chahiye|i want|i need|we need|should have|must have|include|add)\b|مجھے|چاہیے|بنائ/iu
const ARTIFACTS = /\b(modules?|fields?|dashboards?|pipelines?|workflows?|automations?|forms?|views?|crm|database|tables?|reports?|widgets?|stages?|roles?|permissions?)\b/giu
const QUESTION_LED = /^\s*(what|why|how|when|where|who|which|can you explain|could you explain|explain|is it|are there|do you|does|kya|kaise|kyun|kab|kaun)\b/iu
const NEGATED = /\b(don'?t|do not|never|without|mat |nahi|na kar)\b.{0,40}\b(create|build|change|modify|add)\b/iu

export function looksLikeBuildBrief(message: string): boolean {
  const m = message.trim()
  const lines = m.split(/\n+/).filter((l) => l.trim()).length
  if (m.length < 300 && lines < 5) return false
  if (QUESTION_LED.test(m) || NEGATED.test(m) || /\?\s*$/.test(m)) return false
  const nouns = new Set((m.match(ARTIFACTS) ?? []).map((x) => x.toLowerCase().replace(/s$/, '')))
  return nouns.size >= 3 && BUILD_CUE.test(m)
}

/**
 * Is this a request to build a CRM (even a short one)? Used to keep it away from the one-off shortcuts (send an email, add a record,
 * data for /Module) that match a few of its words: "Create a CRM with Leads and Deals and a workflow to send email to new leads".
 */
export function asksForNewCrm(message: string): boolean {
  const m = message.trim()
  if (looksLikeBuildBrief(m)) return true
  if (QUESTION_LED.test(m) || NEGATED.test(m) || /\?\s*$/.test(m)) return false
  if (/\bcrm\b/i.test(m) && BUILD_CUE.test(m)) return true
  const nouns = new Set((m.match(ARTIFACTS) ?? []).map((x) => x.toLowerCase().replace(/s$/, '')))
  return m.length >= 100 && nouns.size >= 3 && BUILD_CUE.test(m)
}

const CLAIM = /\b(i(?:'ve| have)? (?:now )?(?:created|built|set up|added|made|configured)|(?:has|have) been (?:created|built|set up|added|configured)|(?:is|are) (?:now )?(?:ready|live|built|created|set up)|all (?:done|set|ready)|everything (?:is )?(?:built|ready|done|created|set up)|successfully (?:created|built|added)|(?:bana|add|create|setup|set up)(?: kar)? (?:diya|dia|di|diye|liye|kar diya|kar di)(?: hain| hai)?|bana (?:diye|diya|di)\b|ban gaya|ban gya|ban gayi|ban gaye|sab (?:kuch )?(?:ban|bana|ho gaya|ready)|ready hai|tayar hai)\b|بنا دیا|بن گیا|تیار ہے/iu

export const claimsCompletion = (text: string) => {
  // Conditional/future trigger descriptions and questions are not evidence of a
  // completed write. Examine each sentence; do not suppress an independent claim.
  return text.split(/(?<=[.!?])\s+|\n+/).some(line => {
    if (/^\s*(?:[-*•]\s*|\d+[.)]\s*)?(?:\*{1,2})?(?:trigger:?\*{0,2}\s*)?(?:when(?:ever)?|if|once|after|each time|every time|as soon as|jab(?: bhi)?|jaise hi)\b/iu.test(line)) {
      // A conditional sentence may describe an actual independent execution after a
      // comma ("When ... , I have created ..."); check only that affirmative clause.
      const actual = line.match(/[,;:]\s*(?:i(?:'ve| have)?\s+(?:now\s+)?(?:created|built|configured|added|made|set up)|everything (?:is )?(?:done|ready))/iu)
      return !!actual
    }
    if (/\?\s*$/.test(line) || /\b(?:would|could|should|will|might)\b.{0,40}\b(?:be|have)\b.{0,18}\b(?:created|built|ready|set up)\b/iu.test(line)) return false
    return CLAIM.test(line)
  })
}

export const NO_CHANGE_NOTE = 'Nothing was created or changed in this turn.'

/** the answer, with the note added when it claims something was done although this turn made no change */
export function withNoChangeNote(text: string, changed: boolean): string {
  if (changed || !claimsCompletion(text) || text.includes(NO_CHANGE_NOTE)) return text
  return `${text.trimEnd()}\n\n${NO_CHANGE_NOTE}`
}

/** An approval is an actual structured review, never a model's textual assertion. */
export const claimsPendingApproval = (text: string): boolean => {
  const t=text.replace(/[’‘]/g,"'")
  return /\b(?:i(?:'ve| have)?\s+(?:now\s+)?(?:proposed|prepared|created|submitted)\s+(?:a |an |the |this )?(?:plan|proposal|approval|change|review|adding|creating|updating|removing|deleting|linking)\b)/i.test(t)
    && /\b(?:approval|approve|review|proposed)\b/i.test(t)
    || /(?:^|\n|[.!?]\s+)(?:it(?:'s| is)|the (?:plan|proposal|change|action) is|now)\s+(?:currently\s+)?(?:waiting|awaiting|pending)\s+(?:for\s+)?(?:your\s+)?approval\b/i.test(t)
    || /(?:^|\n)\s*(?:waiting for your approval|approve (?:the|this) (?:card|proposal|plan) below)\b/i.test(t)
}

export function withoutPhantomApproval(text:string, hasReview:boolean):string {
  return !hasReview && claimsPendingApproval(text)
    ? 'I could not prepare an actual approval card for this request. Nothing was changed. You can retry the request.'
    : text
}

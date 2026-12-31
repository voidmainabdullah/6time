import { decidesForMe, isCrmBuild } from '../build/discovery'

/**
 * Runtime skills of Genius: short CRM know-how added to a prompt only when the request needs it (progressive loading), so a rename does not
 * carry the rules of a data import. These are product prompts for the CRM's own model calls; they have nothing to do with the skills of a
 * coding assistant working on this repository.
 */
export type SkillStage = /** the planner proposes operations */ 'plan' | /** the data assistant answers or acts on records */ 'ask' | /** a plan or its repair is judged */ 'judge'
export interface Skill { id: 'discovery' | 'crm-design' | 'pipeline-automation' | 'data-import' | 'diagnosis' | 'verification'; stages: SkillStage[]; when: (text: string) => boolean; body: string }

const PIPELINE = /\b(pipelines?|stages?|kanban|workflows?|automations?|automate|remind\w*|notif\w*|trigger\w*|follow[- ]?ups?|when(?:ever)? (?:a|an|the|any)\b)|جب|ورک ?فلو|जब/iu
const IMPORT = /\b(import\w*|csv|xlsx?|excel|spreadsheets?|google sheets?|paste\w*|upload\w*|migrat\w*|bulk add)\b/i
const FAULT = /\b(not (?:working|running|showing|saving|updating|firing)|isn'?t (?:working|running|showing|updating)|doesn'?t (?:work|run|show|update|save|fire)|didn'?t (?:run|fire|update|save|work)|broken|fail(?:ed|ing|s)?|stuck|errors?|wrong (?:total|number|count|value)s?|kaam nahi|nahi chal\w*|nahi ho raha|diagnos\w*|troubleshoot\w*|debug)\b/i
const SOLO = /\b(create|build|design|set ?up|add)\b[^.?!]*\bmodules?\b/i

export const SKILLS: readonly Skill[] = [
  {
    id: 'discovery', stages: ['plan'], when: (t) => isCrmBuild(t) || decidesForMe(t),
    body: `- "Confirmed by the person" lines are requirements: satisfy every one of them, using their words for names.
- "Left to you" lines are decisions already shown to the person: follow them exactly, do not choose differently.
- Do not add areas nobody mentioned (no invoices, HR or inventory unless asked). A smaller CRM that fits beats a large one.`,
  },
  {
    id: 'crm-design', stages: ['plan'], when: (t) => isCrmBuild(t) || (SOLO.test(t) && t.length > 60),
    body: `- One module per real thing (person, company, deal, booking, payment). Something with its own date or amount that repeats is its own module, not extra columns.
- Links live on the child, many-to-one, pointing at the parent: a Payment links to a Member, never the reverse. Define both modules.
- First field is the name a person recognises the record by. Aim for 5 to 10 useful fields per module.
- Types: money is currency with "currency":"<ISO code>" (the confirmed one on every money field); phone, email and date have their own types; a fixed list is a dropdown with options [{"id":"snake_case","label":"Label"}].
- When records have an owner, add an "Owner" text or person field to the main module only.
- Give the main module one short form (the fields known at first contact) and the CRM one dashboard of 3 to 6 widgets that answer daily questions: how many, how much, what is waiting.`,
  },
  {
    id: 'pipeline-automation', stages: ['plan'], when: (t) => PIPELINE.test(t),
    body: `- A pipeline needs a dropdown stage field whose options are the stages in order, with the closing ones (Won, Lost, Done) last. Create that field before the pipeline.
- A workflow is one trigger, conditions that must all hold, then actions. Two outcomes need two workflows.
- "When it moves to X" is status_changed or field_changed on the stage field with "value" set to the option id of X; "new" is record_created; "due" is date_reached on a date field.
- Never make a workflow whose action sets off its own trigger.
- They act only inside the app: tasks, follow-ups, field changes, new records, notifications. Email, SMS and WhatsApp cannot be sent by one, so do not name an action as if it did.`,
  },
  {
    id: 'data-import', stages: ['plan', 'ask'], when: (t) => IMPORT.test(t),
    body: `- Map each column to an existing field by meaning, and say which columns have no field instead of dropping them quietly.
- Keep values as given. Never fill a gap with an invented value; leave it empty and count it.
- Use one date format for the whole column. If day and month could be swapped, ask before adding anything.
- Dropdown values must match an existing option; list the ones that do not.
- Look for the same email or phone already in the module and in the data itself, and report duplicates before adding.
- Afterwards say how many were added, skipped and why.`,
  },
  {
    id: 'diagnosis', stages: ['ask'], when: (t) => FAULT.test(t),
    body: `- Look before explaining: read the workflow, data flow, field or record in question with the tools. Do not guess a cause.
- Check in this order: is it switched on; does the trigger match what really happened; do the conditions hold for this record; does the field or option it uses still exist; did it start before the change was made.
- A wrong total is usually a filter, an archived record, an empty amount or two currencies. Count the records behind it.
- Answer with the cause, the evidence you read, and the one change that fixes it. If the evidence is not there, say what you could not see.`,
  },
  {
    id: 'verification', stages: ['judge'], when: () => true,
    body: `- Judge from the operations and what is saved, never from what the plan says about itself.
- Check every confirmed requirement by name: its module, its fields with the right type, its stages in order, its workflow trigger and action.
- A missing link between two modules, a stage that no option holds, or a workflow on the wrong field is a high severity failure.
- Something the platform cannot do is a limitation to disclose, not a mistake in the plan.`,
  },
]

export const skillsFor = (i: { text: string; stage: SkillStage }): Skill[] => SKILLS.filter((s) => s.stages.includes(i.stage) && s.when(i.text))

/** the prompt block for a request; empty when no skill applies */
export function skillBlock(i: { text: string; stage: SkillStage }): string {
  const xs = skillsFor(i)
  return xs.length ? xs.map((s) => `SKILL ${s.id}:\n${s.body}`).join('\n\n') : ''
}

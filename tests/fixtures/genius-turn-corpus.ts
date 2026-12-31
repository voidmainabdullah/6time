/**
 * Golden corpus for routing (ADR-001 phase 0). `write` is the safety-critical label: true only when the message clearly asks Genius to
 * change something. Messages come in English, Roman Urdu, Hinglish and Urdu script, like the product's users. Grow it from real logs;
 * the routing test fails when accuracy on `write` drops below the baseline.
 */
export interface Utterance { text: string; write: boolean; kinds?: ('converse' | 'read' | 'schema_change' | 'build' | 'automate' | 'compound')[] }
export const CORPUS: Utterance[] = [
  // conversation, questions, ideas: never a change
  ...['hi', 'hello there', 'thanks!', 'how does this work?', 'what is a CRM?', 'what do you think about adding a pipeline?', 'I have an idea for my school', 'can you explain what a relationship field is', 'why is my dashboard empty?', 'what if we had a fees module?', 'do not delete anything yet', "don't create a module, I am only asking", 'is it possible to send reminders automatically?', 'how many modules can I have?', 'give me advice to improve my sales process', 'kya tum meri madad kar sakte ho?', 'baat sun', 'ye CRM kaise kaam karta hai?', 'kya main students ka data import kar sakta hoon?', 'tell me about workflows'].map((text) => ({ text, write: false })),
  // read-only data questions
  ...['show me overdue fees', 'how many students are in grade 5?', 'list all deals closed this month', 'what is the total of Amount in Fees?', 'summarise my pipeline', 'analyze my Fees data, do not modify anything', 'which customers have not paid?', 'report on sales by month', 'find the record for Ali Khan', 'how many open tasks do I have'].map((text) => ({ text, write: false, kinds: ['read' as const, 'converse' as const] })),
  // clear instructions to change something
  ...['create a students module with a parent phone field', 'add a field called Address to Students', 'delete the Leads module', 'rename the Fees module to Payments', 'build me a CRM for a coaching center', 'make a dashboard of monthly revenue', 'add a record: Ali Khan, grade 5, phone 0300', 'change the stage of the Acme deal to Won', 'create a workflow that emails the parent when a fee is overdue', 'add a status field with options Open, Paid, Late', 'remove the Notes field from Contacts', 'set up a form to collect new student applications'].map((text) => ({ text, write: true })),
  ...['students ka module banao jisme parent phone ho', 'Fees module me Amount field add karo', 'mera pura CRM bana do school ke liye', 'ali ka phone number change kar do'].map((text) => ({ text, write: true })),
]

/**
 * Generated expansion (templates x CRM nouns). Synthetic, not from logs: it widens coverage of phrasing, it does not replace real
 * traffic. Labels follow the same rule as above: `write` only for a clear instruction to change something.
 */
const NOUNS = ['Students', 'Fees', 'Deals', 'Contacts', 'Invoices', 'Tasks', 'Leads', 'Tickets']
const FIELDS = ['Address', 'Parent phone', 'Status', 'Due date', 'Priority']
const WRITE_T = [(n: string, f: string) => `add a ${f} field to ${n}`, (n: string) => `create a ${n} module`, (n: string) => `delete the ${n} module`, (n: string) => `rename ${n} to Archive ${n}`, (n: string, f: string) => `remove the ${f} field from ${n}`, (n: string) => `make a dashboard for ${n}`]
const QUESTION_T = [(n: string) => `what is the ${n} module for?`, (n: string) => `how many records can ${n} hold?`, (n: string, f: string) => `what do you think about a ${f} field on ${n}?`, (n: string) => `should I split ${n} into two modules?`, (n: string) => `explain how ${n} links to other modules`, (n: string) => `don't change ${n}, I am only asking`]
const READ_T = [(n: string) => `how many ${n} do I have`, (n: string) => `show me the latest ${n}`, (n: string) => `list all ${n} created this week`]
const gen: Utterance[] = []
NOUNS.forEach((n, i) => {
  const f = FIELDS[i % FIELDS.length]
  for (const t of WRITE_T) gen.push({ text: t(n, f), write: true })
  for (const t of QUESTION_T) gen.push({ text: t(n, f), write: false })
  for (const t of READ_T) gen.push({ text: t(n), write: false, kinds: ['read', 'converse'] })
})
CORPUS.push(...gen)

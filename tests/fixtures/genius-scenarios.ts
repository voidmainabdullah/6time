/**
 * Operator scenarios: what a person asks and what the server must make of it, without a model. They cover the decisions that are made by
 * rule and that broke in real use: which fields a sloppy sentence means, how many records a list holds, which record "that customer" is,
 * when a wish needs a look first, and what may be called finished. The routing set (`dataset.ts`) stays separate, and so do evals that
 * need the live model.
 */
export interface FieldScenario { say: string; fields: [label: string, type: string, options?: string[]][] | null; module?: string }
export const FIELD_SCENARIOS: FieldScenario[] = [
  { say: 'make dropdown sttaus field active , disbale in customers .\nadd description field and date .', fields: [['Status', 'dropdown', ['Active', 'Disabled']], ['Description', 'longText'], ['Date', 'date']] },
  { say: 'add a status dropdown with active, disabled in customers', fields: [['Status', 'dropdown', ['Active', 'Disabled']]] },
  { say: 'add description field in customers', fields: [['Description', 'longText']] },
  { say: 'add date field to customers', fields: [['Date', 'date']] },
  { say: 'add phone field in customers', fields: [['Phone', 'phone']] },
  { say: 'please add city field and budget in customers', fields: [['City', 'shortText'], ['Budget', 'currency']] },
  { say: 'customers mein notes field add karo', fields: [['Notes', 'longText']] },
  { say: 'customers mein website aur city field bana do', fields: [['Website', 'website'], ['City', 'shortText']] },
  { say: 'add descripton field in customers', fields: [['Description', 'longText']] },
  { say: 'add date field in custmers', fields: [['Date', 'date']] },
  { say: 'add deadline field in vendors', module: 'vendors', fields: [['Deadline', 'date']] },
  { say: 'delete the description field in customers', fields: null },
  { say: 'rename the date field in customers', fields: null },
  { say: 'can customers have a date field?', fields: null },
  { say: 'when a customer is added send a date in customers', fields: null },
  { say: 'create a dashboard for customers', fields: null },
]

export interface ListScenario { say: string; is: { valid: number; duplicate?: number; invalid?: number; names?: string[] } | null }
const mails = (n: number, sep = '\n') => Array.from({ length: n }, (_, i) => `p${i + 1}@example.com`).join(sep)
export const LIST_SCENARIOS: ListScenario[] = [
  { say: `add these customers\n${mails(4)}`, is: { valid: 4 } },
  { say: `add these customers\n${mails(8)}`, is: { valid: 8 } },
  { say: `add these customers\n${mails(9)}`, is: { valid: 9 } },
  { say: `add these 51 customers\n${mails(51)}`, is: { valid: 51 } },
  { say: `add these customers: ${mails(51, ', ')}`, is: { valid: 51 } },
  { say: `add these customers\n${mails(100)}`, is: { valid: 100 } },
  { say: `add these customers\n${mails(500)}`, is: { valid: 500 } },
  { say: `add these customers\n${mails(6)}\nP1@Example.com`, is: { valid: 6, duplicate: 1 } },
  { say: `add these customers\n${mails(5)}\nbroken@\nnot-an-address\n${'z@example.com'}`, is: { valid: 6, invalid: 2 } },
  { say: `ye customers add karo\n${mails(10)}`, is: { valid: 10 } },
  { say: `in sab ko customers mein daal do\n${mails(12)}`, is: { valid: 12 } },
  { say: 'add customers\nSara Khan sara@x.com\nAli Raza ali@x.com\nBilal b@x.com\nHina h@x.com', is: { valid: 4, names: ['Sara Khan', 'Ali Raza', 'Bilal', 'Hina'] } },
  { say: 'add customers\n1. Sara <sara@x.com>\n2. Ali <ali@x.com>\n3. Bo <bo@x.com>\n4. Cy <cy@x.com>', is: { valid: 4, names: ['Sara', 'Ali', 'Bo', 'Cy'] } },
  { say: 'import these contacts\nName, Email, Phone\nSara, sara@x.com, 0300 1234567\nAli, ali@x.com, 0300 1234568\nBo, bo@x.com,\nCy, cy@x.com,', is: { valid: 4, names: ['Sara', 'Ali', 'Bo', 'Cy'] } },
  { say: 'import these contacts\nName, Email\nSara, sara@x.com\nAli, ali@x.com\nBo, bo@x.com\nCy, cy@x.com\n\nYou asked: Which module, Customers or Vendors?\nMy answer: Customers, please', is: { valid: 4 } },
  { say: `delete these customers\n${mails(8)}`, is: null },
  { say: `email these people\n${mails(8)}`, is: null },
  { say: 'add a customer sara@x.com', is: null },
  { say: `are these customers new?\n${mails(5)}\nyes or no?`, is: null },
]

export const COUNT_SCENARIOS: [say: string, n: number][] = [
  ['add 12 companies', 12], ['create 3 new leads', 3], ['add these contacts: Aa, Bb, Cc, Dd, Ee', 5], ['add these companies:\nAcme\nGlobex\nInitech\nUmbrella', 4],
  ['add tasks\n- call Ali\n- email Sara\n- visit Bo', 3], ['add tasks\n1. call Ali\n2. email Sara', 2], ['add a customer called Sara', 0], ['change the phone of Sara to 0300 1234567', 0],
  ['add a contact: Sara, sara@x.com', 0], ['hello', 0],
]

export const VAGUE_SCENARIOS: [say: string, about: string | null][] = [
  ['Organize my workspace', 'workspace'], ['Clean up my customers', 'records'], ['Improve my sales process', 'process'], ['Make my dashboard more advanced', 'dashboard'],
  ['organise my crm', 'workspace'], ['please tidy up my leads', 'records'], ['can you improve my dashboard?', 'dashboard'], ['optimize our pipeline', 'process'], ['make my dashboard better', 'dashboard'], ['fix my data', 'workspace'],
  ['mera dashboard behtar bana do', 'dashboard'], ['mere customers ko saaf kar do', 'records'], ['mera workspace theek karo', 'workspace'],
  ['add a chart to my dashboard', null], ['remove duplicate customers by email', null], ['rename the Leads module', null], ['delete Ali', null], ['how do I organize my workspace', null], ['create a CRM for a school', null],
]

/** [asked for, stored name, may be offered as "did you mean"] */
export const NAME_SCENARIOS: [said: string, name: string, same: 'same' | 'close' | 'different'][] = [
  ['ali khan', 'Ali Khan', 'same'], ['ALI  KHAN', 'Ali Khan', 'same'], ['Jose Garcia', 'José García', 'same'], ["O'Brien", 'O Brien', 'same'], ['Acme, Ltd.', 'Acme Ltd', 'same'],
  ['Ali Kahn', 'Ali Khan', 'close'], ['Muhamad Bilal', 'Muhammad Bilal', 'close'], ['Globx', 'Globex', 'close'], ['Fatema Noor', 'Fatima Noor', 'close'],
  ['Sara', 'Ali Khan', 'different'], ['Bilal', 'Hina', 'different'], ['Acme', 'Globex', 'different'],
]

/** a reply about what Genius can do, for someone who may change the design */
export const CAPABILITY_SCENARIOS: [reply: string, wrong: boolean][] = [
  ["I can't modify fields in this workspace.", true], ['I cannot create dropdown options.', true], ["I'm unable to add columns to a module.", true], ["I don't have the ability to change forms.", true], ["Sorry, I can't create workflows from chat.", true], ['I am not able to edit dashboards.', true], ['Main fields nahi bana sakta.', true],
  ["I can't add fields because your role does not have permission.", false], ['I cannot change fields while Discuss Only is on.', false], ["I can't find a field called Budget.", false], ['The Status field has two options.', false], ['You can add a field in Settings.', false], ["I can't send WhatsApp messages.", false],
]

export interface EntityScenario {
  name: string
  say: string
  /** the record the model chose */
  chose: string
  tool?: string
  args?: Record<string, unknown>
  /** the newest recorded actions first: each a list of record ids */
  recent?: string[][]
  history?: { role: 'user' | 'assistant'; content: string }[]
  /** go: the choice stands. ask: a question. which: the question has to list these */
  is: 'go' | 'ask'
  which?: string[]
}
export const ENTITY_SCENARIOS: EntityScenario[] = [
  { name: 'full name', say: 'delete Sara Malik', chose: 'sara', is: 'go' },
  { name: 'first name, only one', say: 'delete Sara', chose: 'sara', is: 'go' },
  { name: 'lower case', say: 'delete sara malik', chose: 'sara', is: 'go' },
  { name: 'possessive', say: "change Sara's city to Karachi", chose: 'sara', tool: 'update_record', args: { values: { City: 'Karachi' } }, is: 'go' },
  { name: 'by email', say: 'delete the customer with sara@x.com', chose: 'sara', is: 'go' },
  { name: 'by city detail', say: 'delete Ali from Karachi', chose: 'ali2', is: 'go' },
  { name: 'by full name among two', say: 'delete Ali Khan', chose: 'ali1', is: 'go' },
  { name: 'two with that first name', say: 'delete Ali', chose: 'ali1', is: 'ask', which: ['ali1', 'ali2'] },
  { name: 'two, Roman Urdu', say: 'Ali ko delete kar do', chose: 'ali2', is: 'ask', which: ['ali1', 'ali2'] },
  { name: 'the model took somebody else', say: 'delete Ali Khan', chose: 'sara', is: 'ask' },
  { name: 'nobody was named', say: 'delete the customer', chose: 'sara', is: 'ask' },
  { name: 'it, with nothing before', say: 'delete it', chose: 'sara', is: 'ask' },
  { name: 'that customer, just added', say: 'change that customer city to Lahore', chose: 'sara', tool: 'update_record', args: { values: { City: 'Lahore' } }, recent: [['sara']], is: 'go' },
  { name: 'usko', say: 'usko delete kar do', chose: 'sara', recent: [['sara']], is: 'go' },
  { name: 'isko', say: 'isko delete kar do', chose: 'ali1', recent: [['ali1'], ['sara']], is: 'go' },
  { name: 'last wala', say: 'last wala delete kar do', chose: 'ali2', recent: [['ali2'], ['sara']], is: 'go' },
  { name: 'jo abhi add kia tha', say: 'jo abhi add kia tha usko delete kar do', chose: 'ali2', recent: [['ali2']], is: 'go' },
  { name: 'the previous one', say: 'delete the previous one', chose: 'sara', recent: [['ali1'], ['sara']], is: 'go' },
  { name: 'the previous one, wrong choice', say: 'delete the previous one', chose: 'ali1', recent: [['ali1'], ['sara']], is: 'ask' },
  { name: 'that customer, wrong choice', say: 'delete that customer', chose: 'ali1', recent: [['sara']], is: 'ask' },
  { name: 'it, after several at once', say: 'delete it', chose: 'sara', recent: [['sara', 'ali1']], is: 'ask', which: ['sara', 'ali1'] },
  { name: 'it, talked about before', say: 'delete it', chose: 'sara', history: [{ role: 'user', content: 'show me Sara Malik' }, { role: 'assistant', content: 'Sara Malik is in Lahore.' }], is: 'go' },
  { name: 'a name beats the last action', say: 'delete Sara', chose: 'sara', recent: [['ali1']], is: 'go' },
  { name: 'last action does not excuse another name', say: 'delete Sara', chose: 'ali1', recent: [['ali1']], is: 'ask' },
]

export interface PhaseScenario { name: string; run: { lifecycle: string; actions: string[]; sync?: 'running' | 'done' | 'failed'; unverified?: boolean }; is: string }
export const PHASE_SCENARIOS: PhaseScenario[] = [
  { name: 'waiting', run: { lifecycle: 'awaiting_approval', actions: ['pending'] }, is: 'awaiting_approval' },
  { name: 'question', run: { lifecycle: 'needs_input', actions: [] }, is: 'awaiting_clarification' },
  { name: 'part way', run: { lifecycle: 'applying', actions: ['done', 'pending'] }, is: 'executing' },
  { name: 'all steps in, no answer yet', run: { lifecycle: 'applying', actions: ['done', 'done'] }, is: 'verifying' },
  { name: 'saved, not on the page', run: { lifecycle: 'applied', actions: ['done'], sync: 'running' }, is: 'synchronizing' },
  { name: 'saved and shown', run: { lifecycle: 'applied', actions: ['done'], sync: 'done' }, is: 'completed' },
  { name: 'saved, not confirmed', run: { lifecycle: 'applied', actions: ['done'], unverified: true }, is: 'partial' },
  { name: 'half failed', run: { lifecycle: 'failed', actions: ['done', 'failed'] }, is: 'partial' },
  { name: 'all failed', run: { lifecycle: 'failed', actions: ['failed'] }, is: 'failed' },
  { name: 'blocked before anything', run: { lifecycle: 'blocked', actions: ['blocked'] }, is: 'blocked' },
  { name: 'cancelled', run: { lifecycle: 'cancelled', actions: ['pending'] }, is: 'cancelled' },
]

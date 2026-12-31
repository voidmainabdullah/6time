import { describe, expect, it } from 'vitest'
import { actionRequest } from '#/genius/intelligence/chatAction'
import { classifyTurn } from '#/genius/intelligence/conversationGate'

/** Requests about the design of the CRM that used to be answered as talk, or handed to the record assistant, which cannot do them. */
const DESIGN = [
  'When a deal is won create a task Send invoice',
  'When a lead is Qualified, set the linked contact stage to Customer',
  'Keep the note of a task the same as the title of its deal with a data flow',
  'Change the Title to note data flow so it always writes Closed',
  'Delete the Title to note data flow',
  'Copy the structure of the Deals module as Old deals',
  'Jab deal won ho jaye to ek task bana do',
]
/** ...and what must stay as it was */
const TALK = ['What happens when a deal is won?', 'When I create a task, where does it go?', 'What if I deleted the data flow?', 'When a deal is won, who gets the money?', 'I was thinking about data flows', 'Do not delete the data flow']

describe('a request to design something reaches the planner', () => {
  it.each(DESIGN)('%s', (t) => {
    expect(actionRequest(t)).toBeNull()
    const c = classifyTurn(t, { hasModules: true, knownNames: ['Deals', 'Tasks', 'Leads'] })
    expect([c.kind, c.mutating]).toEqual([c.kind, true])
  })
  it.each(TALK)('no change: %s', (t) => {
    expect(actionRequest(t)).toBeNull()
    expect(classifyTurn(t, { hasModules: true, knownNames: ['Deals', 'Tasks'] }).mutating).toBe(false)
  })
  it('one record is still one record', () => {
    for (const t of ['Delete the deal Acme', 'Change the city of Ali to Lahore', 'Add the deal Big one']) expect(actionRequest(t)).toBe('record')
  })
})

import { describe, expect, it } from 'vitest'
import { limitNotes } from '#/genius/intelligence/capability'

/** What cannot happen here is said, whatever the model's reply left out. */
const off = { email: false, meetings: false }
describe('limits the reply left out', () => {
  it('the case that was seen: WhatsApp asked for, an email drafted, nothing said about email being off', () => {
    const n = limitNotes('Send a WhatsApp message to Ali saying hello', 'I drafted an email to Ali instead: "Hello Ali".', off).join(' ')
    expect(n).toMatch(/WhatsApp and SMS messages cannot be sent/)
    expect(n).toMatch(/Email is not connected/)
  })
  it.each([
    ['email Ali a follow up', 'Here is a draft for Ali.', /Email is not connected/], ['Ali ko email bhejo', 'Draft: salam Ali', /Email is not connected/], ['WhatsApp Ali hello', 'Sure, say hello to Ali.', /WhatsApp/],
    ['call Ali', 'Ali is in your leads.', /phone calls/], ['cancel the meeting with Ali', 'Okay.', /move or cancel a meeting/], ['book a meeting with Ali tomorrow 3pm', 'Which Ali?', /No meeting service is connected/],
    ['charge Ali 500 dollars', 'Done soon.', /charge, refund or collect/], ['send the invoice to Ali', 'Ready.', /invoice document/],
  ])('%s', (m, reply, want) => expect(limitNotes(m, reply, off).join(' ')).toMatch(want))
  it.each([
    ['email Ali a follow up', 'No email service is connected, so the email cannot be sent.'], ['WhatsApp Ali hello', 'I cannot send WhatsApp messages from here.'], ['call Ali', "I can't make phone calls."], ['Ali ko WhatsApp karo', 'WhatsApp message yahan se nahi bhej sakta.'],
  ])('already said, not said twice: %s', (m, reply) => expect(limitNotes(m, reply, {})).toEqual([]))
  it.each(["change Ali's email to a@x.com", "add Ali's WhatsApp number 0300 1234567", 'did you email Ali?', "don't email Ali", 'create a task to call Ali', 'add an invoice for Ali 500', 'show invoices', 'move Ali to Won', 'set the city of Ali to Lahore', 'uska email ali@x.com kar do'])('nothing to say about: %s', (m) => expect(limitNotes(m, 'Okay.', off)).toEqual([]))
  it('connected, or a card is on screen: no note', () => {
    expect(limitNotes('email Ali a follow up', 'Ready.', { email: true })).toEqual([])
    expect(limitNotes('email Ali a follow up', 'Ready.', { email: false, prepared: true })).toEqual([])
    expect(limitNotes('email Ali a follow up', 'Ready.', {})).toEqual([]) // not known: nothing is claimed
  })
})

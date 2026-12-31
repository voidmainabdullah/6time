import { describe, expect, it } from 'vitest'
import { isChatAction } from '#/genius/intelligence/chatAction'
import { changeOfSet, readReference, type RecordSet } from '#/genius/intelligence/recordSet'
import { mayNeedWorkspace, ruleLane, workLane } from '#/server/genius/chatLane'
import { setLine } from '#/server/genius/recordSets'

const set = (n: number, over: Partial<RecordSet> = {}): RecordSet => ({
  v: 1, id: 'rs_1', kind: 'list', moduleId: 'deals', module: 'Deals', where: [], at: '2026-12-01T00:00:00Z',
  ids: Array.from({ length: n }, (_, i) => `rec_${i}`), labels: Object.fromEntries(Array.from({ length: n }, (_, i) => [`rec_${i}`, `Deal ${i}`])), ...over,
})

describe('records picked by an amount or an order are a question about the data', () => {
  it.each(['contacts over 20 visits', '10 lakh se zyada wali deals dikhao', 'invoices below 300 EUR', 'highest deals by amount'])('"%s" is read without a classify call', (text) => {
    expect(ruleLane({ text })).toBeNull()
    expect(workLane({ text })).toBe('READ')
  })
  it.each(['how do I get more than 100 customers?', 'we closed over 50 deals last year', 'give me 5 ideas to get above 100 leads', 'what is a lead?', 'delete deals below 100'])('"%s" is not', (text) => {
    expect(workLane({ text })).not.toBe('READ')
  })
})

describe('taking a record out before adding up', () => {
  it.each(['sab se bari deal nikaal ke total batao', 'sab se chhoti deal hata kar total batao'])('"%s" leaves one out', (text) => expect(readReference(text, [set(3)])?.action).toBe('exclude'))
  it.each(['sab se bari deal hata do', 'sab se bari deal delete kar do'])('"%s" is a deletion and never answered from the list', (text) => expect(readReference(text, [set(3)])).toBeNull())
})

describe('found with the real model on 27 Dec 2026', () => {
  it.each(['un sab ki email b dedo', 'unki email dedo', 'in ki emails chahiye', 'un ka email address bata do'])('"%s" asks for the addresses and writes to nobody', (text) => {
    expect(isChatAction(text)).toBe(false)
    expect(readReference(text, [set(3)])?.action).toBe('show')
  })
  it.each(['un sab ko email bhej do', 'unko email karo', 'Ali ki email bhej do', 'status won kar do aur unki email do'])('"%s" is still an instruction', (text) => expect(isChatAction(text)).toBe(true))
  it.each(['cahnge lead two to won plz', 'udpate the status of Sara to lost', 'delte Ali'])('"%s" is an instruction in spite of the slip in its verb', (text) => expect(isChatAction(text)).toBe(true))
  it.each(['which custmers spent more than 600?', 'which clients spent more than 600?', 'lead two shud be won'])('"%s" is never settled as talk by rule', (text) => {
    expect(ruleLane({ text })).toBeNull()
    expect(mayNeedWorkspace({ text })).toBe(true)
  })
  it.each(['what is a lead?', 'how do i follow up with a client who went quiet?', 'exalin me categories of bnest crm', 'any tips for cold outreach to dentists?', 'Hey bro'])('"%s" still is', (text) => expect(ruleLane({ text })).toBe('CHAT'))
  it('"these three" and "these two" are the records of the last answer', () => {
    expect(readReference('in teeno ke email address chahiye', [set(3)])?.action).toBe('show')
    expect(readReference('bas in do ki report', [set(3)])?.action).toBe('report')
    expect(readReference('how many deals close in 3 days', [set(3)])).toBeNull()
  })
  it('a longer sentence that says which one goes is about the same records; "all leads" is not', () => {
    expect(readReference('jo sab se bari hai usay nikal kar dobara total karo', [set(3)])).toMatchObject({ action: 'exclude', end: 'max' })
    expect(readReference('all leads mein se jo sab se bari hai usay nikal kar total karo', [set(3)])).toBeNull()
  })
})

describe('a change for a whole list', () => {
  it('is recognised only when it is for all of them', () => {
    expect(changeOfSet('mark all of those deals as won', [set(100)])?.id).toBe('rs_1')
    expect(changeOfSet('how many of those are won?', [set(100)])).toBeNull()
    expect(changeOfSet("don't change those", [set(100)])).toBeNull()
    expect(changeOfSet('remove those fields from Deals', [set(100)])).toBeNull()
    expect(changeOfSet('in sab ko delete kar do', [set(100)])?.id).toBe('rs_1')
    expect(changeOfSet('mark Deal 4 as won', [set(100)])).toBeNull()
  })
  it('the model is told how many it does not see', () => {
    expect(setLine([set(60)])).not.toMatch(/more/)
    expect(setLine([set(61)])).toMatch(/and 1 more that are NOT listed here/)
    expect(setLine([set(500, { truncated: true })])).toMatch(/more than 500 in Deals[\s\S]*more than 440 more that are NOT listed/)
    const long = set(60, { labels: Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`rec_${i}`, 'x'.repeat(120)])) })
    const line = setLine([long])!, lines = line.split('\n').filter((l) => /\(record rec_\d+\)$/.test(l)).length
    expect(line.length).toBeLessThan(4000); expect(line).toContain(`and ${60 - lines} more`)
  })
})

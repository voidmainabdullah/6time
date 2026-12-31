import { describe, expect, it } from 'vitest'
import { actionRequest } from '#/genius/intelligence/chatAction'
import { analyzeSpeechAct, grantsWrite } from '#/genius/intelligence/speechAct'
import { EARLIER_MARK, STATE_MARK, latestCount, recentRecords, workState } from '#/genius/intelligence/workState'
import { fallbackLane, ruleLane } from '#/server/genius/chatLane'
import { deserializeSession, serializeSession } from '#/genius/service/chatPersist'
import type { ChatItem } from '#/stores/studioStore'

/** What a conversation has to keep: which record is meant, and what was asked for before, also after a reload. */
const isWrite = (m: string) => grantsWrite(analyzeSpeechAct(m))

describe('an instruction about "the one I just added" is an instruction, not a question', () => {
  it.each([
    'jo abhi add kiya uski city Sialkot kar do', 'jo abhi add kia uski city sialkot kar do', 'jo customer abhi add kiya hai uska status active kar do', 'jo abhi add kia tha usko delete kar do',
    'jo lead maine kal banayi thi usko Won kar do', 'the one I just added, set its city to Lahore', 'the customer I just created, change her city to Multan', 'uski priority high kar do', 'isko Won stage mein le jao', 'mark it as done',
    'set her city to quetta',
  ])('%s', (m) => {
    expect(isWrite(m)).toBe(true)
    expect(actionRequest(m)).toBe('record')
  })
  it.each(['jo abhi add kiya uski city kya hai?', 'jo abhi add kiya usko delete mat karo', 'humne kal leads add kiye thay', 'maine abhi customer add kiya', 'ye kis ne add kiya?', 'jo humne discuss kiya', 'Sara ka email kia hai', 'kiya main fields add kar sakta hoon?', 'the one I just added', 'did you change her city?', 'uski city kya hai'])('still not: %s', (m) => expect(isWrite(m)).toBe(false))
  it.each(['make it required', 'make the probability required', 'usko required kar do'])('%s changes the design, so the planner gets it', (m) => {
    expect(isWrite(m)).toBe(true)
    expect(actionRequest(m)).toBeNull()
  })
  it('an address given to "her email" is a value to save, not somewhere to write', () => {
    expect(actionRequest('uska email ali@x.com kar do')).toBe('record')
    expect(actionRequest('ali@x.com ko email kar do')).toBe('email')
  })
  it.each(['cancel the meeting with Ali', 'call Ali', 'charge Ali 500 dollars', 'refund the last invoice', 'WhatsApp Ali hello', 'mark it as done'])('%s never goes to the lane that has no tools', (m) => {
    expect(ruleLane({ text: m })).toBeNull()
    expect(fallbackLane({ text: m })).toBeNull()
  })
})

const user = (text: string, n = 0): ChatItem => ({ id: `u${n}${text.slice(0, 8)}`, kind: 'user', text })
const bot = (text: string): ChatItem => ({ id: `a${text.slice(0, 8)}`, kind: 'assistant', text })
const applied = (request: string, ops: unknown[]): ChatItem => ({ id: `r${request.slice(0, 5)}`, kind: 'serverRun', request, ops, planHash: 'h', lifecycle: 'applied', response: '', actions: ops.map((o) => ({ id: (o as { id: string }).id, type: 'x', dependsOn: [], status: 'done' })) }) as ChatItem

describe('what was asked for earlier stays with the conversation', () => {
  const long: ChatItem[] = [
    user('Build a CRM for my car rental, all amounts in PKR'), bot('Here is the plan.'),
    applied('Build a CRM for my car rental, all amounts in PKR', [{ id: 'm', op: 'module.create', module: { id: 'cars', name: 'Cars' } }]),
    user('never add a phone field'), bot('Understood.'),
    ...Array.from({ length: 12 }, (_, i) => [user(`what is a good idea number ${i}?`, i), bot(`idea ${i}`)]).flat(),
    user('add a price field to cars'),
  ]
  it('requirements that left the last few lines are still sent, oldest first, once', () => {
    const s = workState(long)!
    expect(s.startsWith(STATE_MARK)).toBe(true)
    const earlier = s.slice(s.indexOf(EARLIER_MARK))
    expect(earlier).toContain('all amounts in PKR')
    expect(earlier).toContain('never add a phone field')
    expect(earlier.indexOf('PKR')).toBeLessThan(earlier.indexOf('phone'))
    expect(s.match(/all amounts in PKR/g)).toHaveLength(1)
    expect(earlier).not.toContain('good idea')
    expect(earlier).not.toContain('add a price field') // it is the message being answered
  })
  it('a cancelled plan is not a standing requirement', () => {
    const cancelled = { ...(applied('Add a Budget field to cars', []) as object), lifecycle: 'cancelled' } as ChatItem
    const chat = [user('Add a Budget field to cars'), cancelled, ...long.slice(5)]
    expect(workState(chat) ?? '').not.toContain('Budget')
  })
  it('it does not disturb which record "that one" is', () => {
    const chat = [...long.slice(0, -1), applied('add Sara', [{ id: 'c', op: 'records.create', moduleId: 'cars', records: [{ id: 'rec_1', values: { name: 'Sara' } }] }]), user('delete it')]
    const h = [{ content: workState(chat)! }]
    expect(recentRecords(h)[0]).toEqual(['rec_1'])
    expect(latestCount(h)).toBe(1)
  })
  it('it stays small however long the chat is', () => {
    const chat = Array.from({ length: 80 }, (_, i) => user(`add a field number ${i} to cars ${'x'.repeat(400)}`, i))
    expect(workState(chat)!.length).toBeLessThanOrEqual(3500)
  })
})

describe('open questions survive a reload', () => {
  const q = { id: 'currency', question: 'Which currency?', options: ['PKR', 'USD'] }
  const open = { chat: [], openQuestion: { request: "change Ali's city", question: 'Which Ali?', candidates: [{ id: 'r1', text: 'Ali Khan (Leads, record r1)' }] }, asking: [q], building: { request: 'Build a CRM for a gym', requirements: [{ id: 'business', answer: 'gym' }] } }
  it('the question and the request it belongs to come back', () => {
    const back = deserializeSession(JSON.parse(JSON.stringify(serializeSession(open as never))))
    expect(back.openQuestion).toEqual(open.openQuestion)
    expect(back.building).toEqual(open.building)
    expect(back.asking).toEqual(open.asking)
  })
  it('nothing open: nothing saved; a broken copy is ignored', () => {
    expect(serializeSession({ chat: [] } as never)).toBeUndefined()
    for (const x of [null, 'x', { openQuestion: 5 }, { building: { request: 1 } }, { asking: [{}], building: { request: 'a', requirements: [] } }]) expect(deserializeSession(x)).toEqual({})
  })
  it('questions of the local designer are not restored without their run', () => expect(serializeSession({ chat: [], asking: [q] } as never)).toBeUndefined())
})

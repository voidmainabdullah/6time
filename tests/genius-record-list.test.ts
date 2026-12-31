import { describe, expect, it } from 'vitest'
import { actionRequest } from '#/genius/intelligence/chatAction'
import { isRecordList, listModule, planRecordList, readRecordList, type ListModule } from '#/genius/build/recordList'

const M: ListModule[] = [
  { id: 'customers', name: 'Customers', fields: [{ id: 'name', label: 'Name', type: 'shortText' }, { id: 'email', label: 'Email', type: 'email' }, { id: 'phone', label: 'Phone', type: 'phone' }, { id: 'status', label: 'Status', type: 'dropdown', options: [{ id: 'active', label: 'Active' }] }] },
  { id: 'vendors', name: 'Vendors', fields: [{ id: 'name', label: 'Name', type: 'shortText' }, { id: 'email', label: 'Email', type: 'email' }] },
]
const mails = (n: number) => Array.from({ length: n }, (_, i) => `person${i + 1}@example.com`)
let n = 0
const plan = (text: string, existing: string[] = []) => {
  const m = listModule(text, M)
  if ('ask' in m) throw new Error(m.ask)
  const p = planRecordList(readRecordList(text)!, m.module, new Set(existing), () => `r${++n}`)
  if ('ask' in p) throw new Error(p.ask)
  return p
}

describe('a pasted list is read entry by entry', () => {
  for (const size of [4, 8, 9, 51, 100, 500]) it(`${size} addresses give ${size} records`, () => {
    for (const text of [`add these customers:\n${mails(size).join('\n')}`, `add these ${size} customers: ${mails(size).join(', ')}`, `${mails(size).join('\n')}\nin sab ko customers mein add karo`]) {
      const p = plan(text)
      expect(p.tally).toEqual({ requested: size, valid: size, duplicate: 0, invalid: 0, existing: 0, approved: size })
      const emails = p.ops.flatMap((o) => o.records.map((r) => r.values.email))
      expect(emails).toEqual(mails(size))
      expect(p.ops.every((o) => o.records.length <= 50 && o.moduleId === 'customers')).toBe(true)
    }
  })

  it('every entry is in exactly one column', () => {
    const p = plan(`Please add 9 customers\nali@x.com\nALI@x.com\nbroken@\n@nobody.com\nsara@x.com\nno address here\nold@x.com\nzed@x..com\nlast@x.com`, ['old@x.com'])
    expect(p.tally).toEqual({ requested: 9, valid: 4, duplicate: 1, invalid: 4, existing: 1, approved: 3 })
    const t = p.tally
    expect(t.approved + t.existing + t.duplicate + t.invalid).toBe(t.requested)
    expect(p.notes.join(' ')).toMatch(/broken@.*no address here/)
  })

  it('takes names and phone numbers from the usual ways of writing them', () => {
    const p = plan('add to customers:\n1. Ali Khan - ali@x.com\n2) Sara <sara@x.com>\n- Bob Lee, bob@x.com, +92 300 1234567\nzed@x.com (Zed)')
    expect(p.ops[0].records.map((r) => r.values)).toEqual([
      { name: 'Ali Khan', email: 'ali@x.com' }, { name: 'Sara', email: 'sara@x.com' }, { name: 'Bob Lee', email: 'bob@x.com', phone: '+92 300 1234567' }, { name: 'Zed', email: 'zed@x.com' },
    ])
    const one = plan('add customers Ali Khan ali@x.com, Sara sara@x.com, Bob bob@x.com and Zed zed@x.com to customers')
    expect(one.ops[0].records.map((r) => r.values.name)).toEqual(['Ali Khan', 'Sara', 'Bob', 'Zed'])
  })

  it('reads a table by its title row, and says what has no place', () => {
    const p = plan('import these customers\nName,Email,Status,Shoe size\nAli,ali@x.com,active,42\nSara,sara@x.com,Active,38\nBob,bad-address,Active,40\nZed,zed@x.com,,\nIda,ida@x.com,Active,39')
    expect(p.ops[0].records[0].values).toEqual({ name: 'Ali', email: 'ali@x.com', status: 'active' })
    expect(p.tally).toMatchObject({ requested: 5, invalid: 1, approved: 4 })
    expect(p.notes.join(' ')).toContain('Shoe size')
  })

  it('a different stated number is mentioned', () => { expect(plan(`add these 51 customers: ${mails(8).join(' ')}`).notes.join(' ')).toMatch(/You wrote 51, and I found 8/) })

  it('is only used for adding, and never guesses the module', () => {
    const four = mails(4).join(', ')
    for (const t of [`delete ${four}`, `send an email to ${four}`, `what do ${four} have in common?`, 'add ali@x.com to customers']) expect(isRecordList(t)).toBe(false)
    expect(listModule(`add ${four}`, M)).toHaveProperty('ask')
    expect(listModule(`add ${four} to vendors`, M)).toMatchObject({ module: { id: 'vendors' } })
    expect(planRecordList(readRecordList(`add ${four}`)!, { id: 'x', name: 'Notes', fields: [] }, new Set(), () => 'r')).toHaveProperty('ask')
  })

  it('an address that contains a design or email word does not change what the message means', () => {
    expect(actionRequest('add form@tables.com to customers')).toBe('record')
  })
})

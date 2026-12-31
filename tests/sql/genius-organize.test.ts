import { beforeAll, describe, expect, it } from 'vitest'
import { vagueGoal } from '#/genius/intelligence/vague'
import { CrmRepository } from '#/server/crm/repository'
import { RunStore } from '#/server/execution/grants'
import { handleGeniusExecute, type ExecuteDeps } from '#/server/genius/execute'
import { createTestDb, rpcClient, type TestDb } from './harness'

/**
 * "Organize my workspace" and the like: what is said is counted from the real rows (real migrations, local database), at most one question is
 * asked, no plan is invented, and nothing at all is written. No model is involved: the test fails if one is asked.
 */
const WS = 'ws_tidy'
let db: TestDb, repo: CrmRepository, owner = ''
let asked = 0
const f = (id: string, label: string, type = 'shortText', extra: object = {}) => ({ id, name: id, label, type, ...extra })
const opts = (...xs: string[]) => ({ options: xs.map((x) => ({ id: x.toLowerCase(), label: x })) })
const never = async () => { asked++; throw new Error('a model was asked') }
const say = (request: string, extra: object = {}) => handleGeniusExecute({
  repo, userId: owner, grants: { store: new RunStore(rpcClient(db, 'service_role')), repoFor: () => repo }, secret: 'x'.repeat(40), hasModules: true, knownNames: ['Customers', 'Deals', 'Old notes'],
  answer: never, propose: never, runtime: { wanted: 'inline' },
} as unknown as ExecuteDeps, { workspaceId: WS, request, history: [], ...extra } as never)
/** every table, so a write anywhere shows */
const stamp = async () => {
  const out: string[] = []
  for (const { t } of await db.q<{ t: string }>(`select tablename as t from pg_tables where schemaname = 'public' order by 1`)) out.push(`${t}:${JSON.stringify((await db.q<{ h: string }>(`select count(*) || coalesce(md5(string_agg(x::text, '|' order by x::text)), '') as h from public.${t} x`))[0].h)}`)
  return out
}
const lines = (s: string) => s.split('\n').filter((l) => l.startsWith('- '))
const ideas = (s: string) => s.split('\n').filter((l) => /^\d\. /.test(l)).map((l) => l.replace(/^\d\. /, ''))

beforeAll(async () => {
  db = await createTestDb()
  owner = await db.addUser('tidy@example.com')
  repo = new CrmRepository(rpcClient(db, { user: owner }))
  await repo.createWorkspace({ id: WS, name: 'Tidy' } as never)
  await repo.upsertModule(WS, { id: 'customers', name: 'Customers', fields: [f('name', 'Name'), f('email', 'Email', 'email'), f('phone', 'Phone', 'phone')] } as never, null)
  await repo.upsertModule(WS, { id: 'deals', name: 'Deals', fields: [f('title', 'Title'), f('amount', 'Amount', 'currency'), f('stage', 'Stage', 'dropdown', opts('New', 'Won', 'Lost'))] } as never, null)
  await repo.upsertModule(WS, { id: 'notes', name: 'Old notes', fields: [f('text', 'Text')] } as never, null)
  const people = [['Ali', 'ali@example.com', '0300 1'], ['Ali K', 'ALI@example.com', '0300 2'], ['Sara', 'sara@example.com', ''], ['Omar', '', '0300 4'], ['Hina', 'hina@example.com', '0300 5']]
  for (const [i, [name, email, phone]] of people.entries()) await repo.createRecord(WS, { id: `c${i}`, moduleId: 'customers', data: { name, ...(email ? { email } : {}), ...(phone ? { phone } : {}) } })
  for (const [i, d] of [{ stage: 'new', amount: 10 }, { stage: 'new' }, { stage: 'won', amount: 30 }].entries()) await repo.createRecord(WS, { id: `d${i}`, moduleId: 'deals', data: { title: `D${i}`, ...d } })
  await repo.upsertObject(WS, { type: 'object.upsert', kind: 'dashboard', id: 'b1', name: 'Overview', doc: { id: 'b1', name: 'Overview', widgets: [{ id: 'w1', type: 'metric', title: 'All customers', moduleId: 'customers', agg: 'count' }] } } as never)
}, 120_000)

describe('a wish without a change in it', () => {
  const CASES: [string, RegExp[]][] = [
    ['Organize my workspace', [/3 modules: .*Customers \(5\).*Deals \(3\)/, /No records in: Old notes/, /Customers: 1 email address is on more than one record/]],
    ['Clean up my customers', [/Customers has 5 records/, /1 Email value is on more than one record, 2 records in all/, /1 record has no Email/, /1 record has no Phone/]],
    ['Improve my sales process', [/Deals has 3 records and moves through Stage: New → Won → Lost/, /New 2, Won 1, Lost 0/, /1 record has no Amount/]],
    ['Make my dashboard more advanced', [/“Overview” has 1 widget: All customers/]],
  ]
  for (const [request, facts] of CASES) it(`"${request}": true figures, at most one question, nothing planned, nothing written`, async () => {
    const before = await stamp()
    const r = await say(request)
    for (const x of facts) expect(r.response).toMatch(x)
    expect(r).toMatchObject({ route: 'read', kind: 'analysis', actions: [] })
    expect(r).not.toHaveProperty('threadId'); expect(r).not.toHaveProperty('approval')
    expect((r.response.match(/\?/g) ?? []).length).toBeLessThanOrEqual(1)
    expect(r.response).toContain('Nothing was changed')
    expect(await stamp()).toEqual(before)
    expect(asked).toBe(0)
    // what it offers is about modules that exist, and is an instruction the planner takes, not another wish (a clean-up of one module is the exception)
    const offered = ideas(r.response)
    expect(offered.length).toBeGreaterThan(0)
    for (const i of offered) { expect(i).toMatch(/Customers|Deals|Old notes|deal|customers/); if (!/^Clean up/.test(i)) expect(vagueGoal(i)).toBeNull() }
  })
  it('the figures follow the data: after one more duplicate the next look counts it', async () => {
    await repo.createRecord(WS, { id: 'c9', moduleId: 'customers', data: { name: 'Sara 2', email: 'sara@example.com', phone: '0300 9' } })
    expect((await say('Clean up my customers')).response).toMatch(/2 Email values are on more than one record, 4 records in all/)
  })
  it('Discuss Only says the same and offers no plan', async () => {
    const r = await say('Clean up my customers', { discussOnly: true })
    expect(lines(r.response).length).toBeGreaterThan(1); expect(r.response).toContain('Discuss Only is on')
  })
  it('somebody who is not a member learns nothing', async () => {
    const stranger = new CrmRepository(rpcClient(db, { user: await db.addUser('other@example.com') }))
    const { inspect } = await import('#/server/genius/inspect')
    await expect(inspect(stranger, WS, { about: 'workspace' })).rejects.toThrow()
  })
})

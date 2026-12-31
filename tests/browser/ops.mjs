/**
 * Items 6 and 7, once per kind of operation: Review changes says it in words, the preview marks it, nothing is saved before Approve, the
 * database holds it afterwards and the marks are gone. The model is scripted (tests/live/fakeModel.ts), everything else is real. See ops.sh.
 */
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
import { ready, signIn } from './ready.mjs'
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM ?? '/usr/lib/node_modules/@playwright/mcp/package.json')('playwright')
const APP = `http://127.0.0.1:${process.env.E2E_APP_PORT}`, DB = `http://127.0.0.1:${process.env.E2E_BACKEND_PORT}`, API = `http://127.0.0.1:${process.env.E2E_API_PORT}`
const only = process.argv.slice(2)
const post = async (base, path, body) => (await fetch(`${base}${path}`, { method: 'POST', body: JSON.stringify(body ?? {}) })).json()
const sql = (q, p) => post(DB, '/test/sql', { sql: q, params: p })
const one = async (q, p) => (await sql(q, p))[0]
const field = (id, label, type = 'shortText', extra = {}) => ({ id, name: id, label, type, order: 0, ...extra })
const obj = (id) => one(`select id, name, doc, deleted_at from crm_objects where id = $1`, [id])
const fld = (id, m = 'deals') => one(`select label, type, required, config, to_jsonb(crm_fields)->>'deleted_at' as gone from crm_fields where module_id = $2 and id = $1`, [id, m])
const flow = (id) => one(`select to_jsonb(f) as f from crm_dataflows f where to_jsonb(f)->>'id' = $1`, [id]).then((r) => r?.f)
const recs = (m = 'deals') => sql(`select id, data, archived from crm_records where module_id = $1 and deleted_at is null order by id`, [m])
const stamp = async () => JSON.stringify([await sql(`select id, version, deleted_at from crm_modules order by id`), await sql(`select id, version from crm_records order by id`), await sql(`select id, version, deleted_at from crm_objects where kind <> 'activity' order by id`), await sql(`select to_jsonb(f) as f from crm_dataflows f order by 1`)])

/** [message, operation, words in Review changes, mark in the preview or null, needs Full access, what the database must hold] */
const CASES = {
  'module.create': ['Create an Invoices module with a number', { module: { id: 'invoices', name: 'Invoices', fields: [{ id: 'no', label: 'Number', type: 'shortText' }] } }, ['Invoices', 'Number'], /NEW/, false, async () => assert.equal((await one(`select name from crm_modules where id = 'invoices'`))?.name, 'Invoices')],
  'field.add': ['Link deals to tasks with a new field', { moduleId: 'deals', field: { id: 'task', label: 'Task', type: 'relationship', relation: { moduleId: 'tasks', cardinality: 'many-to-one' } } }, ['Task', 'Link to Tasks'], /NEW/, false, async () => assert.equal((await fld('task'))?.type, 'relationship')],
  'field.update': ['Rename the amount field of deals to Value and use PKR', { moduleId: 'deals', fieldId: 'amount', patch: { label: 'Value', currency: 'PKR' } }, ['Amount', 'Value', 'PKR'], /UPDATED/, false, async () => assert.equal((await fld('amount')).label, 'Value')],
  'formula.create': ['Add a calculation Tax to deals, ten percent of the amount', { moduleId: 'deals', field: { id: 'tax', label: 'Tax', expression: '{amount} * 0.1', resultType: 'currency' } }, ['Tax', '0.1'], /NEW/, false, async () => assert.equal((await fld('tax'))?.type, 'formula')],
  'form.create': ['Create a Quick add form for deals with title and stage', { form: { id: 'f_quick', moduleId: 'deals', name: 'Quick add', fieldIds: ['title', 'stage'] } }, ['Quick add', 'Title, Stage'], /NEW/, false, async () => assert.equal((await obj('f_quick'))?.name, 'Quick add')],
  'view.create': ['Create a Won deals view for deals', { view: { id: 'v_won', moduleId: 'deals', name: 'Won deals', type: 'table', filters: [{ fieldId: 'stage', op: 'equals', value: 'won' }] } }, ['Won deals', 'Stage equals Won'], /NEW/, false, async () => assert.equal((await obj('v_won'))?.name, 'Won deals')],
  'pipeline.create': ['Create a Sales pipeline for deals by stage', { pipeline: { id: 'p_sales', moduleId: 'deals', name: 'Sales pipeline', stageFieldId: 'stage' } }, ['Sales pipeline', 'Won'], /NEW/, false, async () => assert.equal((await obj('p_sales'))?.name, 'Sales pipeline')],
  'dashboard.create': ['Create a Sales board dashboard with the total value of won deals', { dashboard: { id: 'd_board', name: 'Sales board', widgets: [{ id: 'x1', type: 'metric', title: 'Won value', moduleId: 'deals', fieldId: 'amount', agg: 'sum', filters: [{ fieldId: 'stage', op: 'equals', value: 'won' }] }] } }, ['Sales board', 'Won value', 'Stage equals Won'], /NEW/, false, async () => assert.equal((await obj('d_board'))?.doc.widgets.length, 1)],
  'object.update': ['On the Sales board dashboard add a chart of deals by stage', { kind: 'dashboard', objectId: 'd_board', patch: { widgets: [{ id: 'x1', type: 'metric', title: 'Won value', moduleId: 'deals', fieldId: 'amount', agg: 'sum', filters: [{ fieldId: 'stage', op: 'equals', value: 'won' }] }, { id: 'x2', type: 'bar', title: 'By stage', moduleId: 'deals', groupByFieldId: 'stage', agg: 'count' }] } }, ['By stage'], /NEW|UPDATED/, false, async () => assert.equal((await obj('d_board')).doc.widgets.length, 2)],
  'object.clone': ['Copy the Quick add form as Quick add 2', { kind: 'form', objectId: 'f_quick', newId: 'f_quick2', name: 'Quick add 2' }, ['Quick add 2'], /NEW/, false, async () => assert.equal((await obj('f_quick2'))?.name, 'Quick add 2')],
  'workflow.create': ['When a deal is won create a task Send invoice', { workflow: { id: 'w_won', moduleId: 'deals', name: 'On won', trigger: { type: 'field_changed', fieldId: 'stage', value: 'won' }, actions: [{ type: 'create_record', moduleId: 'tasks', values: { subject: 'Send invoice' } }] } }, ['On won', 'Won', 'Send invoice'], null, false, async()=>{const doc=(await obj('w_won')).doc;assert.equal(doc.enabled,true);assert.ok(doc.approval?.hash&&doc.approval.by)}],
  'workflow.enable': ['Turn on the On won automation', { workflowId: 'w_won', enabled: true }, ['On won'], null, true, async () => assert.equal((await obj('w_won')).doc.enabled, true)],
  'dataflow.create': ['Keep the note of a task the same as the title of its deal with a data flow', { flow: { id: 'fl_note', name: 'Title to note', source: { objectId: 'deals', fieldId: 'title' }, target: { objectId: 'tasks', fieldId: 'note' }, value: { kind: 'copy' } } }, ['Title to note', 'Deals · Title', 'Tasks · Note'], null, false, async () => assert.ok(await flow('fl_note'))],
  'dataflow.update': ['Change the Title to note data flow so it always writes Closed', { flowId: 'fl_note', flow: { value: { kind: 'constant', value: 'Closed' } } }, ['Closed'], null, false, async () => assert.match(JSON.stringify(await sql('select * from crm_dataflow_versions').catch(() => [])) + JSON.stringify(await flow('fl_note')), /Closed/)],
  'dataflow.activate': ['Activate the Title to note data flow', { flowId: 'fl_note' }, ['Title to note'], null, true, async () => assert.match(JSON.stringify(await flow('fl_note')), /"(enabled|active)":\s*true|"status":\s*"active"/)],
  'dataflow.restore': ['Roll back the Title to note data flow to version 1', { flowId: 'fl_note', version: 1 }, ['Version 1'], null, true, async () => assert.doesNotMatch(JSON.stringify(await flow('fl_note')), /"enabled":\s*true/)],
  'dataflow.delete': ['Delete the Title to note data flow', { flowId: 'fl_note' }, ['Title to note'], null, true, async () => { const f = await flow('fl_note'); assert.ok(!f || f.deleted_at || /archiv|delet/.test(String(f.status))) }],
  'records.create': ['Add Big one as a row in the deals table', { moduleId: 'deals', records: [{ id: 'r_big', values: { title: 'Big one', stage: 'won', amount: 5 } }] }, ['Big one', 'Won'], null, false, async () => assert.ok((await recs()).some((r) => r.data.title === 'Big one'))],
  'records.bulk': ['Archive every lost deal', { moduleId: 'deals', where: [{ field: 'stage', op: 'equals', value: 'lost' }], action: 'archive' }, ['Stage equals Lost', 'Archived'], null, true, async () => assert.equal((await recs()).filter((r) => r.data.stage === 'lost' && !r.archived).length, 0)],
  'records.dedupe': ['Merge the duplicate deals with the same title', { moduleId: 'deals', matchFieldId: 'title' }, ['Title'], null, true, async () => assert.equal((await recs()).filter((r) => r.data.title === 'Twin' && !r.archived).length, 1)],
  'module.update': ['Rename the Tasks module to To-dos', { moduleId: 'tasks', patch: { name: 'To-dos' } }, ['Tasks', 'To-dos'], /UPDATED/, false, async () => assert.equal((await one(`select name from crm_modules where id = 'tasks'`)).name, 'To-dos')],
  'module.clone': ['Copy the structure of the Deals module as Old deals', { moduleId: 'deals', newId: 'old_deals', name: 'Old deals' }, ['Old deals', 'Deals'], /NEW/, false, async () => assert.equal((await one(`select name from crm_modules where id = 'old_deals'`))?.name, 'Old deals')],
  'object.delete': ['Delete the Won deals view', { kind: 'view', objectId: 'v_won' }, ['Won deals'], /REMOVED/, true, async () => assert.ok((await obj('v_won')).deleted_at)],
  'field.delete': ['Delete the priority field of deals', { moduleId: 'deals', fieldId: 'priority' }, ['Priority'], /REMOVED/, true, async () => { const f = await fld('priority'); assert.ok(!f || f.gone) }],
}

const browser = await chromium.launch()
const ctx = await browser.newContext({ viewport: { width: 1700, height: 950 } })
await ctx.route((u) => !['127.0.0.1', 'localhost'].includes(new URL(u).hostname), (r) => r.abort())
await ctx.route('**/api/genius/turn', async (r) => { const h = { ...r.request().headers() }; delete h.host; return r.continue({ url: `${API}/api/genius/turn`, headers: h }) })
const page = await ctx.newPage()
page.setDefaultTimeout(15_000)
await signIn(page, APP)
for (let i = 0; i < 60 && !(await sql('select 1 from workspaces')).length; i++) await page.waitForTimeout(500)
await sql(`select public.grant_credits((select id from auth.users where email = 'browser@example.com'), 1000, 'admin', 'test', 'ops-test')`)
const stage = field('stage', 'Stage', 'dropdown', { order: 1, options: [{ id: 'new', label: 'New' }, { id: 'won', label: 'Won' }, { id: 'lost', label: 'Lost' }] })
await post(DB, '/test/seed', { modules: [
  { id: 'deals', name: 'Deals', fields: [field('title', 'Title'), stage, { ...field('amount', 'Amount', 'currency'), order: 2 }, { ...field('priority', 'Priority'), order: 3 }] },
  { id: 'tasks', name: 'Tasks', fields: [field('subject', 'Subject'), { ...field('note', 'Note'), order: 1 }] },
] })
const ws = (await one('select id from workspaces')).id, me = (await one('select user_id from workspace_members')).user_id
for (const [i, d] of [{ title: 'Twin', stage: 'new', amount: 1 }, { title: 'Twin', stage: 'new' }, { title: 'Gone', stage: 'lost' }, { title: 'Kept', stage: 'new' }].entries()) await sql(`insert into crm_records (workspace_id, id, module_id, data, created_by, updated_by) values ($1, $2, 'deals', $3::jsonb, $4, $4)`, [ws, `seed_${i}`, JSON.stringify(d), me])
await page.reload(); await ready(page)
// The default dashboard can finish synchronizing after login. Complete that setup
// before taking the baseline, keeping every table in the no-write assertion.
await page.evaluate(async workspaceId => {
 const {ensureDefaultDashboard}=await import('/src/engine/defaultDashboard.ts')
 ensureDefaultDashboard(workspaceId)
 await (await import('/src/crm/sync/engine.ts')).syncNow()
},ws)
for(let attempt=0;attempt<50&&!await obj('dash_overview_'+ws);attempt++)await page.waitForTimeout(200)
assert.ok(await obj('dash_overview_'+ws),'the initial overview did not finish syncing')


const approve = () => page.getByTestId('server-run-approve')
const lastSaid = () => page.evaluate(() => document.querySelector('main')?.innerText.slice(-500) ?? document.body.innerText.slice(-500))
const frame = () => page.frameLocator('iframe').first()
let full = false, passed = 0, failed = 0
const setFull = async (on) => { if (on === full) return; await page.getByRole('switch', { name: /full access/i }).first().click(); full = on; await page.waitForTimeout(200) }
for (const [kind, [message, op, words, marked, needsFull, check]] of Object.entries(CASES).filter(([k]) => !only.length || only.includes(k))) {
  const did = [], wrong = []
  // what is shown wrongly is a failure, but the plan is still approved: the later kinds work on what this one makes
  const soft = async (name, run) => { try { await run(); did.push(name) } catch (e) { wrong.push(String(e.message ?? e).split('\n').slice(0, 3).join(' ')) } }
  try {
    await setFull(needsFull)
    await post(API, '/test/script', { ops: [{ id: `s_${kind.replace('.', '_')}`, op: kind, ...op }] })
    const before = await stamp()
    await page.locator('textarea').last().fill(message); await page.keyboard.press('Enter')
    await approve().waitFor().catch(async () => { throw new Error(`no plan. Asked: ${JSON.stringify(await post(API, '/test/asked'))}. Screen: ${await lastSaid()}`) })
    did.push('plan')
    assert.equal(await approve().count(), 1)
    assert.equal(await stamp(), before, 'saved before approval')
    await page.getByTestId('view-all-changes').last().click()
    const table = page.getByTestId('change-table'); await table.waitFor()
    const said = await table.innerText()
    await soft('review', () => {
      for (const w of words) assert.ok(said.includes(w), `Review changes does not say "${w}": ${said.slice(-400)}`)
      assert.ok(!/[{}]|\[object|undefined/.test(said), `raw values in Review changes: ${said.slice(-300)}`)
    })
    await page.getByRole('tab', { name: 'Preview' }).click()
    const marks = frame().getByTestId('change-mark')
    if (marked) await soft('marked', async () => {
      await marks.first().waitFor({ state: 'attached', timeout: 6000 }).catch(async () => { await page.screenshot({ path: `/tmp/ops-mark-${kind}.png` }); throw new Error('no mark in the preview') })
      assert.match((await marks.allInnerTexts()).join(' '), marked)
    })
    await approve().click()
    await page.getByTestId('execution-state').last().filter({ hasText: /^Applied/ }).waitFor({ timeout: 40_000 }).catch(async () => { throw new Error(`not applied: ${await lastSaid()}`) })
    await check(); did.push('saved')
    await page.waitForTimeout(300)
    assert.equal(await marks.count(), 0, 'marks left after it was applied'); did.push('clean')
    assert.ok(!/choose a field to group by/i.test(await frame().locator('body').innerText()), 'the saved pipeline is not grouped on screen')
    if(process.env.E2E_CHECK_TRIGGER==='1'&&kind==='workflow.create'){
      const win=()=>page.evaluate(async()=>{
        const s=(await import('/src/stores/recordStore.ts')).useRecordStore.getState()
        return !!s.update('seed_3',{stage:'won'})
      })
      assert.equal(await win(),true)
      const count=async()=>(await recs('tasks')).filter(r=>r.data.subject==='Send invoice').length
      for(let i=0;i<50&&!await count();i++)await page.waitForTimeout(300)
      assert.equal(await count(),1)
      await win();await page.waitForTimeout(1200);assert.equal(await count(),1)
      did.push('persisted task on Won, no duplicate')
    }
    if(process.env.E2E_CHECK_TRIGGER==='1' && kind.startsWith('workflow.')){
      await page.locator('[data-testid="preview-frame"][data-ready="true"]').first().waitFor({state:'visible',timeout:90000})
      did.push('preview handshake')
    }
    if (wrong.length) throw new Error(wrong.join(' | '))
    passed++; console.log(`ok    ${kind}: ${did.join(', ')}`)
  } catch (e) {
    failed++; console.log(`FAIL  ${kind} after ${did.join(', ') || 'nothing'}: ${String(e.message ?? e).slice(0, 1100)}`)
    await page.screenshot({ path: `/tmp/ops-${kind}.png` }).catch(() => {})
    const cancel = page.getByTestId('execution-card').last().getByRole('button', { name: 'Cancel' })
    if (await cancel.count()) await cancel.click().catch(() => {})
    await page.waitForTimeout(500)
  }
}
console.log(`\n${passed} passed, ${failed} failed`)
if(process.env.E2E_CHECK_TRIGGER==='1'){
 const settings=await ctx.newPage()
 settings.on('pageerror',e=>console.warn(e.message.slice(0,120)))
 await settings.route('**/api/integrations/genius',async r=>{
    const b=r.request().postDataJSON()
    await r.fulfill({json:b.op==='list'?{configured:true,enabled:['hubspot','salesforce'],accounts:[{slug:'hubspot',server:'test'}]}:{tools:[{name:'HUBSPOT_GET_DEAL',read:true}]}})
  })
 await settings.goto(APP+'/integrations?tab=genius',{timeout:90000,waitUntil:'domcontentloaded'})
 const panel=settings.getByTestId('genius-connections')
 await panel.getByText('Salesforce',{exact:true}).waitFor({timeout:60000})
 await panel.getByRole('button',{name:'Test tools'}).click()
 await panel.getByText(/HUBSPOT_GET_DEAL/).waitFor()
 await panel.getByPlaceholder('Search apps').fill('salesforce')
 assert.equal(await panel.getByText('HubSpot',{exact:true}).count(),0)
 console.log('ok    Genius MCP connection list, tools and search (stubbed API)')
}
await browser.close()
process.exit(failed ? 1 : 0)

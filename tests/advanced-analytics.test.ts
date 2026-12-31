import { describe, expect, it } from 'vitest'
import type { CrmRecord } from '#/types'
import type { AnalyticsInput } from '#/analytics/metrics'
import { formatDelta, formatValue } from '#/analytics/metrics'
import { ADVANCED_WIDGETS, computeAdvanced, newAdvancedWidget } from '#/analytics/registry'
import { STANDARD_WIDGET_KINDS } from '#/engine/schema'
import { field, mod, rec } from './engine-fixtures'

const NOW = new Date('2026-06-15T12:00:00')
const deals = mod('mod_deals', 'Deals', [
  field('name', 'shortText'),
  field('stage', 'dropdown', { label: 'Stage', options: [{ id: 'pros', label: 'Prospecting' }, { id: 'won', label: 'Won' }, { id: 'lost', label: 'Lost' }] }),
  field('amount', 'currency', { label: 'Amount', currency: 'USD' }),
  field('close', 'date', { label: 'Expected Close' }),
  field('owner', 'user', { label: 'Owner' }),
])
const contacts = mod('mod_contacts', 'Contacts', [field('name', 'shortText')])
const at = (iso: string) => ({ createdAt: iso, updatedAt: iso })
const records: CrmRecord[] = [
  rec('mod_deals', 'd1', { stage: 'won', amount: 1000, close: '2026-06-10', owner: 'u1' }, at('2026-05-01T00:00:00Z')),
  rec('mod_deals', 'd2', { stage: 'won', amount: 3000, close: '2026-06-01' }, at('2026-05-10T00:00:00Z')),
  rec('mod_deals', 'd3', { stage: 'lost', amount: 500, close: '2026-06-05' }, at('2026-05-20T00:00:00Z')),
  rec('mod_deals', 'd4', { stage: 'pros', amount: 2000 }, at('2026-06-01T00:00:00Z')),
  rec('mod_deals', 'd5', { stage: 'won', amount: 9999, close: '2026-06-02' }, { ...at('2026-05-01T00:00:00Z'), deletedAt: '2026-06-03T00:00:00Z' }),
  rec('mod_contacts', 'c1', {}, at('2026-06-14T00:00:00Z')),
]
const input = (over: Partial<AnalyticsInput> = {}): AnalyticsInput => ({ modules: [deals, contacts], records, activities: [], runs: [], workflows: [], now: NOW, userId: 'u1', ...over })

describe('advanced analytics metrics', () => {
  it('sums won deals in the period by close date and ignores trashed records', () => {
    const d = computeAdvanced(input(), { key: 'kpi_revenue', range: '30d' })
    expect(d).toMatchObject({ kind: 'accent', value: 4000 })
  })

  it('computes the win rate from closed deals', () => {
    const d = computeAdvanced(input(), { key: 'sales_win_rate', range: '90d' })
    expect(d.kind).toBe('stat')
    if (d.kind === 'stat') expect(d.value).toBeCloseTo((2 / 3) * 100)
  })

  it('totals open pipeline from deals not won or lost', () => {
    expect(computeAdvanced(input(), { key: 'kpi_pipeline' })).toMatchObject({ kind: 'ticks', value: 2000 })
  })

  it('narrows to the viewer’s records with scope "mine"', () => {
    expect(computeAdvanced(input(), { key: 'kpi_revenue', range: '30d', scope: 'mine' })).toMatchObject({ kind: 'accent', value: 1000 })
  })

  it('names the module it needs instead of inventing numbers', () => {
    expect(computeAdvanced(input({ modules: [contacts] }), { key: 'kpi_revenue' }).kind).toBe('missing')
    const t = computeAdvanced(input(), { key: 'support_tickets' })
    expect(t.kind).toBe('missing')
    if (t.kind === 'missing') expect(t.message).toMatch(/ticket/i)
    expect(computeAdvanced(input(), { key: 'fin_invoices' }).kind).toBe('missing')
  })

  it('asks for goals before showing goal progress', () => {
    expect(computeAdvanced(input(), { key: 'kpi_goals' }).kind).toBe('empty')
    expect(computeAdvanced(input(), { key: 'kpi_goals', range: '30d', goalDeals: 4 })).toMatchObject({ kind: 'goals', goals: [{ name: 'Deals won', current: 2, target: 4 }] })
  })

  it('runs every catalog widget against real-shaped data without throwing', () => {
    for (const def of ADVANCED_WIDGETS) {
      const d = computeAdvanced(input(), { key: def.key, range: def.defaultRange })
      expect(d.kind, def.key).toBeTruthy()
      expect(def.definition.length, def.key).toBeGreaterThan(20)
    }
    expect(computeAdvanced(input(), { key: 'nope' }).kind).toBe('missing')
  })

  it('creates dashboard widgets at the catalog size', () => {
    const def = ADVANCED_WIDGETS.find((w) => w.key === 'pipeline_stream')!
    expect(newAdvancedWidget(def, 'w1')).toMatchObject({ id: 'w1', type: 'advanced', layout: { w: 3, h: 2 }, advanced: { key: 'pipeline_stream', range: '12m' } })
  })

  it('formats values and changes', () => {
    expect(formatValue(1234, { kind: 'money', currency: 'USD' })).toMatch(/1,234/)
    expect(formatDelta(12.345)).toBe('↑ 12.3%')
    expect(formatDelta(-4, 'pp')).toBe('↓ 4.0 pp')
    expect(formatDelta(null)).toBeNull()
  })
})

describe('workload analytics (real configured record sources)', () => {
  const tasks = mod('mod_tasks', 'Tasks', [
    field('state', 'dropdown', { label: 'Status', options: [{ id: 'todo', label: 'Open' }, { id: 'done', label: 'Completed' }, { id: 'not', label: 'Not completed' }] }),
    field('assignee', 'user', { label: 'Assignee' }),
  ])
  const taskRecords: CrmRecord[] = [
    rec('mod_tasks', 't1', { state: 'done', assignee: ['u1', 'u2'] }, at('2026-05-10T00:00:00Z')),
    rec('mod_tasks', 't2', { state: 'todo', assignee: 'u2' }, at('2026-06-01T00:00:00Z')),
    rec('mod_tasks', 't3', { state: 'not', assignee: 'u1' }, at('2026-06-02T00:00:00Z')),
    rec('mod_tasks', 't4', {}, at('2026-06-03T00:00:00Z')),
    rec('mod_tasks', 't5', { state: 'done', assignee: 'u-hidden' }, { ...at('2026-06-03T00:00:00Z'), deletedAt: '2026-06-04T00:00:00Z' }),
    rec('mod_tasks', 't6', { state: 'done', assignee: 'u1' }, at('2026-06-20T00:00:00Z')),
    { ...rec('mod_tasks', 't7', { state: 'done', assignee: 'u1' }, at('2026-06-03T00:00:00Z')), workspaceId: 'other' },
  ]
  const source = input({ modules: [tasks], records: taskRecords, users: [{ id: 'u1', name: 'Rosa' }, { id: 'u2', name: 'Alex' }] })
  const cfg = { modules: ['mod_tasks'], range: '6m' as const }

  it('includes unassigned status and excludes trash, future and foreign workspace records', () => {
    const d = computeAdvanced(source, { ...cfg, key: 'status_workload', groupBy: 'state' })
    expect(d.kind).toBe('bars')
    if (d.kind === 'bars') {
      expect(d.chart).toBe('donut')
      expect(d.items.map(x => [x.name,x.value])).toEqual([['Completed',1],['Open',1],['Not completed',1],['Not set',1]])
      expect(d.headline?.value).toBe('4')
    }
  })
  it('counts each completed assignee but never falsely recognizes Not completed', () => {
    const d = computeAdvanced(source, { ...cfg, key: 'completed_by_person', groupBy: 'assignee', field: 'state' })
    expect(d).toMatchObject({ kind: 'series', chart: 'bar', labels: ['Alex', 'Rosa'], series: [{ values: [1, 1] }] })
  })
  it('counts actual assignments, including unassigned, and uses display names', () => {
    expect(computeAdvanced(source, { ...cfg, key: 'assignment_workload', groupBy: 'assignee' })).toMatchObject({ kind: 'series', labels: ['Alex','Rosa','Unassigned'], series: [{ values: [2,2,1] }] })
  })
  it('line and stacked-area share the exact current-state creation cohort, not historical transitions', () => {
    const line = computeAdvanced(source, { ...cfg, key: 'status_trend', groupBy: 'state' })
    const area = computeAdvanced(source, { ...cfg, key: 'status_stacked_area', groupBy: 'state' })
    expect(line).toMatchObject({ kind: 'series', chart: 'line', stacked: false })
    expect(area).toMatchObject({ kind: 'series', chart: 'area', stacked: true })
    if (line.kind === 'series' && area.kind === 'series') {
      expect(area.series).toEqual(line.series)
      expect(area.caption).toContain('not historical')
      expect(area.series.flatMap(s => s.values).reduce((a,b) => a+b,0)).toBe(4)
    }
  })
  it('does not read hidden/removed fields or silently fall back to another field', () => {
    const hidden = input({ modules: [{ ...tasks, fields: tasks.fields.filter(f => f.id !== 'state') }], records: taskRecords })
    expect(computeAdvanced(hidden, { ...cfg, key: 'status_workload', groupBy: 'state' }).kind).toBe('missing')
    expect(computeAdvanced(source, { ...cfg, key: 'status_workload', groupBy: 'invalid' }).kind).toBe('missing')
    expect(computeAdvanced(input({ modules: [tasks], records: [] }), { ...cfg, key: 'status_workload', groupBy: 'state' }).kind).toBe('empty')
  })
})

describe('dashboard visual chart catalog', () => {
  const m = mod('metric', 'Measurements', [
    field('category','dropdown',{label:'Category', options:[{id:'a',label:'A'},{id:'b',label:'B'},{id:'c',label:'C'}]}),
    field('amount','number',{label:'Amount'}),
  ])
  const rs = [
    rec('metric','a1',{category:'a',amount:2},at('2026-06-01T00:00:00Z')),
    rec('metric','a2',{category:'a',amount:6},at('2026-06-02T00:00:00Z')),
    rec('metric','a3',{category:'a',amount:''},at('2026-06-03T00:00:00Z')),
    rec('metric','b1',{category:'b',amount:8},at('2026-06-04T00:00:00Z')),
    rec('metric','c1',{category:'c',amount:12},at('2026-06-05T00:00:00Z')),
  ]
  const cfg={modules:['metric'],groupBy:'category',field:'amount'}
  const source=input({modules:[m],records:rs})
  it('provides at least 30 distinct standard and advanced widgets', () => {
    expect(new Set([...STANDARD_WIDGET_KINDS,...ADVANCED_WIDGETS.map(w=>w.key)]).size).toBeGreaterThanOrEqual(30)
  })
  it('radar compares sums in one unit and denies negative or mixed fields', () => {
    const d=computeAdvanced(source,{...cfg,key:'metric_radar'})
    expect(d).toMatchObject({kind:'radar',items:[{name:'C',value:12},{name:'A',value:8},{name:'B',value:8}]})
    expect(computeAdvanced(source,{...cfg,key:'metric_radar',field:'category'}).kind).toBe('missing')
    expect(computeAdvanced(input({modules:[m],records:[...rs,rec('metric','neg',{category:'a',amount:-10},at('2026-06-05T00:00:00Z'))]}),{...cfg,key:'metric_radar'}).kind).toBe('missing')
  })
  it('computes actual min/max/average and ignores blank measurements', () => {
    const d=computeAdvanced(source,{...cfg,key:'metric_range'})
    expect(d).toMatchObject({kind:'ranges',items:[{name:'A',min:2,max:6,average:4,count:2},{name:'B',min:8,max:8,average:8,count:1},{name:'C',min:12,max:12,average:12,count:1}]})
    expect(computeAdvanced(source,{...cfg,key:'metric_range',field:undefined}).kind).toBe('missing')
  })
})

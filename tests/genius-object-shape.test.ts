import { describe, expect, it } from 'vitest'
import { appObject } from '#/crm/sync/shape'
import { objectFromRow } from '#/crm/sync/model'
import { emptyViewConfig, defaultPublicSettings } from '#/services/defaults'
import type { Dashboard, Form, View } from '#/types'

const read = <T>(kind: string, doc: Record<string, unknown>) => objectFromRow({ kind, id: String(doc.id), workspaceId: 'w', doc } as never) as unknown as T

describe('what a plan saves is what the screens show', () => {
  it('a pipeline is grouped by its stage', () => expect(read<View>('view', { id: 'p', name: 'P', type: 'kanban', pipeline: true, stageFieldId: 'stage', groupByFieldId: 'stage', filters: [], sort: [] }).config.groupBy).toBe('stage'))
  it('a view keeps its filter, order and columns', () => {
    const v = read<View>('view', { id: 'v', name: 'Won', type: 'table', filters: [{ fieldId: 'stage', op: 'equals', value: 'won' }], sort: [{ fieldId: 'amount', dir: 'desc' }], fieldIds: ['title', 'stage'], hiddenFieldIds: ['amount'] })
    expect(v.config.filters).toMatchObject([{ fieldId: 'stage', op: 'equals', value: 'won' }])
    expect(v.config.sorts).toMatchObject([{ fieldId: 'amount', dir: 'desc' }])
    expect([v.config.fieldOrder, v.config.hiddenFieldIds]).toEqual([['title', 'stage'], ['amount']])
  })
  it('a form shows only its fields, and is private until it is published', () => {
    const f = read<Form>('form', { id: 'f', name: 'Quick', fieldIds: ['title'], published: false })
    expect(f.sections.flatMap((s) => s.items.map((i) => i.fieldId))).toEqual(['title'])
    expect(f.public.enabled).toBe(false)
    expect(read<Form>('form', { ...f, published: true } as never).public.enabled).toBe(true)
  })
  it('a chart is grouped and filtered', () => {
    const d = read<Dashboard>('dashboard', { id: 'd', name: 'D', widgets: [{ id: 'x', type: 'bar', title: 'By stage', moduleId: 'deals', groupByFieldId: 'stage', filters: [{ field: 'stage', op: 'equals', value: 'won' }] }] })
    expect(d.widgets[0]).toMatchObject({ groupBy: 'stage', agg: 'count', dateRange: 'all', filters: [{ fieldId: 'stage' }] })
  })
  it('what the screens saved themselves comes back unchanged', () => {
    const v = { id: 'v', name: 'V', type: 'table', order: 2, config: { ...emptyViewConfig(), groupBy: 'x', filters: [{ id: 'a', fieldId: 'stage', op: 'equals', value: 1 }] } }
    expect(appObject('view', v)).toEqual(v)
    const f = { id: 'f', name: 'F', sections: [{ id: 's', title: '', columns: 2, items: [] }], submitLabel: 'Go', public: { ...defaultPublicSettings('F'), enabled: true } }
    expect(appObject('form', f)).toEqual(f)
    const once = appObject('view', { id: 'v', filters: [{ fieldId: 'a', op: 'eq', value: 1 }], groupByFieldId: 'b' })
    expect(appObject('view', once)).toEqual(once)
  })
})

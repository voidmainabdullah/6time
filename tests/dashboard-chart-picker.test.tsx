// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { AddWidgetPicker } from '#/components/analytics/AddWidgetPicker'
import { AdvancedBody } from '#/components/analytics/AdvancedCharts'
import { ADVANCED_WIDGETS } from '#/analytics/registry'
import { STANDARD_WIDGET_KINDS } from '#/engine/schema'
vi.mock('#/components/analytics/AdvancedWidgetView', () => ({ useAnalyticsInput: () => ({ modules: [], records: [], activities: [], runs: [], workflows: [], now: new Date('2026-06-01') }) }))
afterEach(cleanup)
it('exposes real chart options on the main picker and hands the registered definition to dashboard config', () => {
  const pick=vi.fn(), standard=vi.fn()
  render(<AddWidgetPicker open onClose={vi.fn()} onPickAdvanced={pick} onPickStandard={standard}/>)
  const workload=screen.getByRole('region',{name:'Workload analytics'})
  for(const title of ['Completed by assignee','Records by assignee','Workload by status','Status trend · multi-line','Status mix · stacked area','Radar comparison','Numeric range by category']) {
    const button=within(workload).getByRole('button',{name:new RegExp(title)})
    expect(button).toBeTruthy()
    fireEvent.click(button)
  }
  expect(pick).toHaveBeenCalledTimes(7)
  expect(pick).toHaveBeenLastCalledWith(expect.objectContaining({key:'metric_range',section:'Workload'}))
  const chart=screen.getByRole('region',{name:'Chart types'})
  expect(within(chart).getAllByRole('button')).toHaveLength(STANDARD_WIDGET_KINDS.length)
  expect(STANDARD_WIDGET_KINDS.length+ADVANCED_WIDGETS.length).toBeGreaterThanOrEqual(30)
})
it('renders radar and numeric range with visible actual metric labels', () => {
  const {rerender}=render(<AdvancedBody data={{kind:'radar',items:[{name:'A',value:3},{name:'B',value:5},{name:'C',value:1}],fmt:{kind:'number'},caption:'Count by category'}} />)
  expect(screen.getByRole('img',{name:'Radar chart, same-unit categories'})).toBeTruthy()
  expect(screen.getByText('A')).toBeTruthy()
  expect(within(screen.getByRole('list')).getByText('3')).toBeTruthy()
  rerender(<AdvancedBody data={{kind:'ranges',items:[{name:'A',min:2,max:6,average:4,count:2}],fmt:{kind:'number'},caption:'Actual measure'}}/>)
  expect(screen.getByRole('img',{name:'A: min 2, average 4, max 6'})).toBeTruthy()
})

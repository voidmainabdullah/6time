import type { Widget } from '#/types'
import type { DashboardWidgetShape } from './schema'

/** The CRM object is the durable envelope; the engine widget is the single rendering/config contract. */
export function wrapEngineWidget(widget: DashboardWidgetShape): Widget {
  return { id: widget.id, title: widget.title, type: 'metric', agg: 'count', dateRange: 'all', filters: [], w: widget.layout.w as Widget['w'], h: widget.layout.h as Widget['h'], enabled: widget.enabled, engineWidget: widget }
}
/** Layout/identity fields on the envelope are used by the legacy drag, duplicate and visibility controls. */
export function unwrapEngineWidget(widget: Widget): DashboardWidgetShape | undefined {
  if (!widget.engineWidget) return undefined
  return { ...widget.engineWidget, id: widget.id, title: widget.title, enabled: widget.enabled ?? widget.engineWidget.enabled, layout: { ...widget.engineWidget.layout, w: widget.w, h: widget.h } }
}

import type { WorkspaceShape } from '#/server/genius/propose'

/**
 * What the model is shown of a workspace. A small workspace is shown whole. A large one (hundreds of modules) cannot be pasted into a
 * prompt, and does not need to be: the modules the request names and the ones linked to them are shown in full, every other module
 * by name only, and the count of what was left out is said. Validation never uses this view: it always checks the whole workspace.
 */
export function scopeShape(shape: WorkspaceShape, text: string, budgetChars = 24_000): { shape: WorkspaceShape; omitted: number } {
  if (JSON.stringify(shape).length <= budgetChars) return { shape, omitted: 0 }
  const t = text.toLowerCase()
  const named = new Set(shape.modules.filter((m) => t.includes(m.id.toLowerCase()) || t.includes(m.name.toLowerCase())).map((m) => m.id))
  const linked = new Set<string>()
  // Preserve source modules even when the request names only the dashboard, not its ORM names.
  for(const d of shape.objects??[]){
    if(d.kind!=='dashboard'||!(t.includes(d.id.toLowerCase())||!!d.name&&t.includes(d.name.toLowerCase())))continue
    for(const raw of d.widgets??[]){
      const w=raw as {moduleId?:string;engineWidget?:{source?:{entity?:string};calculation?:{entity?:string};advanced?:{modules?:string[]}}}
      for(const id of [w.moduleId,w.engineWidget?.source?.entity,w.engineWidget?.calculation?.entity,...(w.engineWidget?.advanced?.modules??[])])if(id)linked.add(id)
    }
  }
  for (const m of shape.modules) for (const f of m.fields as { relation?: { moduleId?: string } }[]) {
    const to = f.relation?.moduleId
    if (!to) continue
    if (named.has(m.id) && to) linked.add(to)
    if (to && named.has(to)) linked.add(m.id)
  }
  const full = new Set([...named, ...linked])
  let used = 0
  const modules: WorkspaceShape['modules'] = []
  let omitted = 0
  for (const m of shape.modules) {
    const entry = full.has(m.id) ? m : { id: m.id, name: m.name, fields: [] }
    const size = JSON.stringify(entry).length
    if (used + size > budgetChars && !full.has(m.id)) { omitted++; continue }
    used += size
    modules.push(entry)
  }
  // Dashboard-specific catalog: keep named dashboards first, at most a small bounded overhead.
  // Full workspace validation still checks IDs and the runtime loads the actual reviewed widget configuration.
  const dashboards=(shape.objects??[]).filter(o=>o.kind==='dashboard').map(o=>({...o,widgets:o.widgets?.map(raw=>{const w=raw as {id?:string;title?:string;type?:string;engineWidget?:Record<string,unknown>;moduleId?:string;fieldId?:string;agg?:string;groupBy?:string;dateRange?:unknown;filters?:unknown;w?:number;h?:number};const e=w.engineWidget;return {id:w.id,title:w.title,type:w.type,...(e?{engineWidget:{type:e.type,source:e.source,calculation:e.calculation,advanced:e.advanced,layout:e.layout,style:e.style,format:e.format,target:e.target}}:{moduleId:w.moduleId,fieldId:w.fieldId,agg:w.agg,groupBy:w.groupBy,dateRange:w.dateRange,filters:w.filters,w:w.w,h:w.h})}})}))
  dashboards.sort((a,b)=>Number(t.includes(b.id.toLowerCase())||!!b.name&&t.includes(b.name.toLowerCase()))-Number(t.includes(a.id.toLowerCase())||!!a.name&&t.includes(a.name.toLowerCase())))
  const objects:NonNullable<WorkspaceShape['objects']>=[]
  let dashboardChars=0
  for(const d of dashboards){
    const header={...d,widgets:[] as unknown[]};let size=JSON.stringify(header).length
    if(dashboardChars+size>8000)continue
    for(const raw of d.widgets??[]){
      const fullSize=JSON.stringify(raw).length
      if(dashboardChars+size+fullSize<=8000){header.widgets.push(raw);size+=fullSize;continue}
      const w=raw as {id?:string;title?:string;type?:string};const brief={id:w.id,title:w.title,type:w.type}
      const small=JSON.stringify(brief).length
      if(dashboardChars+size+small<=8000){header.widgets.push(brief);size+=small}
    }
    objects.push(header);dashboardChars+=size
  }
  return { shape: { modules, ...(objects.length?{objects}:{}) }, omitted }
}

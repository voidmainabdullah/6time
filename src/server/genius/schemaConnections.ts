import { analyseGraph, dependenciesOf, typeCheck, type FormulaSchema } from '#/genius/formula/analysis'
import { parseExpression } from '#/genius/formula/parser'
import type { FormulaSpec } from '#/genius/formula/ast'
import { FIELD_TYPES_AI } from '#/genius/blueprint/schema'
import type { SchemaOp } from './schemaOps'
import type { WorkspaceShape, OpIssue } from './propose'

type Field = { id: string; label: string; type: string; [key: string]: any }
type Mod = { id: string; name: string; fields: Field[] }
const fieldTypes = new Set<string>([...FIELD_TYPES_AI,'relationship','formula','password'])
const persistedId = /^[A-Za-z0-9_.:-]{1,120}$/
const cardinalities = new Set(['one-to-one','many-to-one','one-to-many','many-to-many'])
const key = (m: string, f: string) => JSON.stringify([m,f])
const norm = (s: string) => s.trim().replace(/\s+/g,' ').toLowerCase()
const exact = <T extends {id:string}>(ref:string, items:T[], labels:(x:T)=>unknown[]) => {
  const hit=items.find(x=>x.id===ref)
  if(hit) return hit.id
  const matches=items.filter(x=>labels(x).some(v=>typeof v==='string' && norm(v)===norm(ref)))
  return matches.length===1 ? matches[0].id : ref
}

/** Formula fields created in chat must use the very same typed AST as the record UI and Studio. */
export function formulaField(field: Field, previous?: Field): Field {
  const old=previous?.formulaSpec as FormulaSpec|undefined
  const given=field.formulaSpec as FormulaSpec|undefined
  const expression=field.expression ?? field.formula ?? given?.expression ?? old?.expression
  if(typeof expression!=='string' || !expression.trim()) throw Error('A calculation needs an expression.')
  const raw=field.resultType ?? given?.resultType ?? old?.resultType ?? 'decimal'
  const resultType=raw==='number'?'decimal':raw==='currency'?'money':raw
  if(!['decimal','money','percentage','integer','text','boolean','date'].includes(resultType)) throw Error('Unsupported calculation result type.')
  const cfg={...old,...given}
  if(cfg.rounding!==undefined&&!['half_up','half_even','down','up','floor','ceil'].includes(cfg.rounding))throw Error('Unsupported calculation rounding mode.')
  if(cfg.nullBehavior!==undefined&&!['zero','null','error'].includes(cfg.nullBehavior))throw Error('Unsupported calculation null behavior.')
  if(cfg.divByZero!==undefined&&!['zero','null','error'].includes(cfg.divByZero))throw Error('Unsupported calculation division-by-zero behavior.')
  const precision=cfg.precision ?? (resultType==='integer'||resultType==='text'||resultType==='boolean'||resultType==='date'?0:2)
  if(!Number.isInteger(precision)||precision<0||precision>12) throw Error('Calculation precision must be between 0 and 12.')
  const currency=field.currency ?? cfg.currency
  if(currency!==undefined && (typeof currency!=='string'||!/^[A-Z]{3}$/.test(currency))) throw Error('Invalid calculation currency.')
  const spec:FormulaSpec={id:field.id,expression,ast:parseExpression(expression),resultType,precision,rounding:cfg.rounding??'half_up',nullBehavior:cfg.nullBehavior??'null',divByZero:cfg.divByZero??'null',...(currency?{currency}:{})}
  return {...field,type:'formula',formula:expression,expression,resultType:raw,formulaSpec:spec,readOnly:true}
}

/** Build the projected schema in two passes; ordering in the model response must not affect reference resolution. */
export function projectedModules(modules: WorkspaceShape['modules'], ops: SchemaOp[]): Mod[] {
  const map=new Map<string,Mod>(modules.map(m=>[m.id,{...m,fields:m.fields.map(f=>({...f}))}]))
  for(const o of ops) if(o.op==='module.create') {
    const prev=map.get(o.module.id)
    const fs=new Map<string,Field>((prev?.fields??[]).map(f=>[f.id,f]))
    for(const f of o.module.fields) fs.set(f.id,{...f})
    map.set(o.module.id,{id:o.module.id,name:o.module.name,fields:[...fs.values()]})
  }
  for(const o of ops) if(o.op==='field.add'||o.op==='formula.create') {
    const m=map.get(o.moduleId); if(!m)continue
    const f={...o.field,type:o.op==='formula.create'?'formula':o.field.type} as Field
    const i=m.fields.findIndex(x=>x.id===f.id);if(i<0)m.fields.push(f);else m.fields[i]=f
  }
  for(const o of ops) if(o.op==='field.update') {
    const m=map.get(o.moduleId), f=m?.fields.find(f=>f.id===o.fieldId)
    if(!f)continue
    const next={...f,...o.patch,...(o.patch.relation?{relation:{...f.relation,...o.patch.relation}}:{})}
    if(f.type==='formula'&&(o.patch.expression!==undefined||o.patch.resultType!==undefined))try{Object.assign(next,formulaField(next,f))}catch{/* reported below */}
    m!.fields=m!.fields.map(x=>x.id===f.id?next:x)
  }
  return [...map.values()]
}

/** Only exact, unique human names can be bound to IDs; never fuzzy-match ambiguous targets. */
export function normalizeRelationshipRefs(ops:SchemaOp[], modules:WorkspaceShape['modules']):SchemaOp[] {
  const all=projectedModules(modules,ops)
  const bind=(f:Field):Field=>{
    if(!f.relation)return f
    const moduleId=exact(f.relation.moduleId,all,m=>[m.name])
    const target=all.find(m=>m.id===moduleId)
    const lookupFieldId=f.relation.lookupFieldId&&target?exact(f.relation.lookupFieldId,target.fields,x=>[x.label,x.name]):f.relation.lookupFieldId
    return {...f,relation:{...f.relation,moduleId,...(lookupFieldId?{lookupFieldId}:{})}}
  }
  return ops.map(o=>{
    if(o.op==='module.create')return {...o,module:{...o.module,fields:o.module.fields.map(f=>bind(f))}} as SchemaOp
    if(o.op==='field.add')return {...o,field:bind(o.field)} as SchemaOp
    if(o.op==='field.update'&&o.patch.relation){
      const f=bind({id:o.fieldId,label:'',type:'relationship',relation:o.patch.relation})
      return {...o,patch:{...o.patch,relation:f.relation}} as SchemaOp
    }
    return o
  })
}

export function schemaConnectionIssues(ops:SchemaOp[], modules:WorkspaceShape['modules']):OpIssue[]{
  const all=projectedModules(modules,ops), byId=new Map(all.map(m=>[m.id,m]))
  const issues:OpIssue[]=[]
  const bad=(id:string,message:string)=>issues.push({opId:id,code:'proposal_invalid',message:message+' Nothing was changed.'})
  const touched=new Map<string,{opId:string,m:string,f:Field}>()
  const created=new Set<string>(), fields=new Set<string>()
  const add=(opId:string,m:string,f:Field)=>{
    const k=key(m,f.id)
    if(!persistedId.test(f.id)||!f.label.trim())bad(opId,`Field ${m}.${f.id} needs a valid stored ID and label.`)
    if(!fieldTypes.has(f.type))bad(opId,`Field ${m}.${f.id} uses unsupported type ${f.type}.`)
    if(Array.isArray(f.options)){
      const opts=new Set<string>()
      for(const option of f.options)if(!option||typeof option.id!=='string'||!option.id.trim()||typeof option.label!=='string'||!option.label.trim()||opts.has(option.id)){
        bad(opId,`Field ${m}.${f.id} has invalid or duplicate option IDs.`);break
      }else opts.add(option.id)
    }
    if(fields.has(k)) bad(opId,`The plan creates the same field twice: ${m}.${f.id}.`)
    const prior=modules.find(x=>x.id===m)?.fields.find(x=>x.id===f.id)
    const replacement=ops.some(o=>o.op==='field.delete'&&o.moduleId===m&&o.fieldId===f.id)
    if(prior&&!replacement&&(prior.type!==f.type||prior.label.trim()!==f.label.trim()||f.relation&&(prior.relation?.moduleId!==f.relation.moduleId||prior.relation?.cardinality!==f.relation.cardinality)))bad(opId,`Field ${m}.${f.id} already exists with a different definition. Use a reviewed field edit instead.`)
    fields.add(k);touched.set(k,{opId,m,f})
  }
  for(const o of ops){
    if(o.op==='module.create'){
      if(!persistedId.test(o.module.id)||!o.module.name.trim()||o.module.fields.length>500)bad(o.id,`Object ${o.module.id} needs a valid stored ID and at most 500 fields.`)
      if(created.has(o.module.id))bad(o.id,`The plan creates the same object twice: ${o.module.id}.`)
      const prior=modules.find(m=>m.id===o.module.id)
      if(prior&&prior.name.trim()!==o.module.name.trim())bad(o.id,`Object ID ${o.module.id} belongs to a different existing object.`)
      created.add(o.module.id)
      for(const f of o.module.fields)add(o.id,o.module.id,f)
    }
    if(o.op==='field.add')add(o.id,o.moduleId,o.field)
    if(o.op==='formula.create')add(o.id,o.moduleId,{...o.field,type:'formula'})
    if(o.op==='field.update'&&(o.patch.relation||o.patch.expression!==undefined||o.patch.resultType!==undefined||o.patch.type)){
      const f=byId.get(o.moduleId)?.fields.find(x=>x.id===o.fieldId)
      if(f)touched.set(key(o.moduleId,f.id),{opId:o.id,m:o.moduleId,f})
    }
  }
  const schema:FormulaSchema=(id)=>byId.get(id)
  const formulas:{moduleId:string;fieldId:string;deps:ReturnType<typeof dependenciesOf>}[]=[]
  for(const {opId,m,f} of touched.values()){
    if(f.type==='relationship' || f.relation){
      const r=f.relation
      if(f.type!=='relationship'||!r||!cardinalities.has(r.cardinality)){
        bad(opId,`Link ${m}.${f.id} needs an existing target object and a valid relationship cardinality.`)
      }else if(byId.has(r.moduleId)&&r.lookupFieldId&&!byId.get(r.moduleId)?.fields.some(x=>x.id===r.lookupFieldId)){
        bad(opId,`Link ${m}.${f.id} refers to missing lookup field ${r.moduleId}.${r.lookupFieldId}.`)
      }
      if(r?.deletePolicy&&!['restrict','cascade','set_null'].includes(r.deletePolicy))bad(opId,`Link ${m}.${f.id} has an unsupported deletion policy.`)
    }
    if(f.type==='formula'){
      try{
        const canonical=formulaField(f), spec=canonical.formulaSpec as FormulaSpec
        const checked=typeCheck(spec.ast!,m,schema)
        for(const issue of checked.issues)bad(opId,`Calculation ${m}.${f.id}: ${issue.message}.`)
        const expected=['decimal','money','percentage','integer'].includes(spec.resultType)?'number':spec.resultType
        if(checked.type.kind!=='any'&&checked.type.kind!=='null'&&checked.type.kind!==expected)bad(opId,`Calculation ${m}.${f.id} returns ${checked.type.kind}, not ${expected}.`)
      }catch(e){bad(opId,`Calculation ${m}.${f.id}: ${e instanceof Error?e.message:'invalid expression'}.`)}
    }
  }
  // Existing calculation dependencies are included for cycles introduced by new or edited fields.
  for(const m of all)for(const f of m.fields)if(f.type==='formula')try{
    const spec=formulaField(f).formulaSpec as FormulaSpec
    formulas.push({moduleId:m.id,fieldId:f.id,deps:dependenciesOf(spec.ast!,m.id,schema)})
  }catch{/* old unrelated invalid formula is not a reason to block other edits */}
  for(const cycle of analyseGraph(formulas).cycles){
    const t=[...touched.values()].find(x=>cycle.includes(`${x.m}.${x.f.id}`))
    if(t)bad(t.opId,`Circular calculation dependency: ${cycle.join(' → ')}.`)
  }
  return issues
}

/** Prepare reviewable steps for cyclic links; foundations first, link fields second.
 * This transforms only unapproved proposals. Generated steps are displayed and included in the approval hash. */
export function stageSchemaConnections(input:SchemaOp[], modules:WorkspaceShape['modules']):SchemaOp[]{
  const ops=normalizeRelationshipRefs(input,modules)
  const creates=new Map(ops.flatMap(o=>o.op==='module.create'?[[o.module.id,o] as const]:[]))
  const edges=new Map([...creates].map(([m,o])=>[m,o.module.fields.flatMap(f=>f.relation&&creates.has(f.relation.moduleId)?[f.relation.moduleId]:[])]))
  const reaches=(from:string,to:string)=>{
    const seen=new Set<string>(),todo=[from]
    while(todo.length){const n=todo.pop()!;if(n===to)return true;if(seen.has(n))continue;seen.add(n);todo.push(...(edges.get(n)??[]))}
    return false
  }
  const ids=new Set(ops.map(o=>o.id));let n=0
  const unique=()=>{let id:string;do{id='schema_connection_'+(++n)}while(ids.has(id));ids.add(id);return id}
  const deferred:SchemaOp[]=[]
  const foundational=ops.map(o=>{
    if(o.op!=='module.create')return o
    const keep:typeof o.module.fields=[]
    o.module.fields.forEach((f,i)=>{
      const target=f.relation?.moduleId
      const lookupAdded=!!f.relation?.lookupFieldId&&ops.some(x=>(x.op==='field.add'||x.op==='formula.create')&&x.moduleId===target&&x.field.id===f.relation!.lookupFieldId)
      if(f.type==='formula'||(target&&target!==o.module.id&&creates.has(target)&&reaches(target,o.module.id))||lookupAdded){
        deferred.push({id:unique(),op:'field.add',moduleId:o.module.id,field:{order:i,...f},dependsOn:[o.id]})
      }else keep.push({order:i,...f})
    })
    return deferred.some(x=>x.op==='field.add'&&x.moduleId===o.module.id)?{...o,module:{...o.module,fields:keep}}:o
  })
  const staged=[...foundational,...deferred]
  const projected=projectedModules(modules,staged)
  const schema:FormulaSchema=id=>projected.find(m=>m.id===id)
  const adder=new Map(staged.flatMap(o=>o.op==='field.add'||o.op==='formula.create'?[[key(o.moduleId,o.field.id),o.id] as const]:[]))
  return staged.map(o=>{
    const deps=new Set(o.dependsOn??[])
    const refs:{moduleId:string;fieldId:string}[]=[]
    const addRefs=(m:string,f:Field)=>{
      if(f.relation?.lookupFieldId)refs.push({moduleId:f.relation.moduleId,fieldId:f.relation.lookupFieldId})
      if(f.type==='formula')try{
        const spec=formulaField(f).formulaSpec as FormulaSpec
        refs.push(...dependenciesOf(spec.ast!,m,schema))
      }catch{/* validation reports */}
    }
    if(o.op==='module.create')for(const f of o.module.fields)addRefs(o.module.id,f)
    if(o.op==='field.add')addRefs(o.moduleId,o.field)
    if(o.op==='formula.create')addRefs(o.moduleId,{...o.field,type:'formula'})
    if(o.op==='field.update'&&(o.patch.relation||o.patch.expression!==undefined)){
      const f=schema(o.moduleId)?.fields.find(x=>x.id===o.fieldId) as Field|undefined
      if(f)addRefs(o.moduleId,f)
    }
    for(const r of refs){
      const parent=adder.get(key(r.moduleId,r.fieldId));if(parent&&parent!==o.id)deps.add(parent)
      const creator=creates.get(r.moduleId);if(creator&&creator.id!==o.id)deps.add(creator.id)
    }
    if(o.op==='records.create'){
      for(const x of staged)if(x.op==='field.add'&&x.moduleId===o.moduleId&&x.field.type==='relationship')deps.add(x.id)
      const m=schema(o.moduleId)
      // Follow exact linked record IDs in the same plan, not arbitrary text values.
      for(const rec of o.records)for(const f of m?.fields??[])if(f.relation){
        const v=rec.values[f.id],vals=Array.isArray(v)?v:[v]
        for(const x of staged)if(x.op==='records.create'&&x.id!==o.id&&x.moduleId===f.relation.moduleId&&x.records.some(r=>vals.includes(r.id)))deps.add(x.id)
      }
    }
    return deps.size?{...o,dependsOn:[...deps]}:o
  })
}

/** Approval includes the exact schema versions read by calculations, not only the object being edited. */
export function formulaDependencyModules(ops:SchemaOp[], modules:WorkspaceShape['modules']):string[]{
  const projected=projectedModules(modules,ops)
  const schema:FormulaSchema=id=>projected.find(m=>m.id===id)
  const refs=new Set<string>()
  const read=(m:string,f:Field)=>{if(f.type==='formula')try{
    const spec=formulaField(f).formulaSpec as FormulaSpec
    for(const d of dependenciesOf(spec.ast!,m,schema))refs.add(d.moduleId)
  }catch{/* invalid formulas are rejected during preflight */}}
  for(const o of ops){
    if(o.op==='module.create')for(const f of o.module.fields)read(o.module.id,f)
    if(o.op==='field.add')read(o.moduleId,o.field)
    if(o.op==='formula.create')read(o.moduleId,{...o.field,type:'formula'})
    if(o.op==='field.update'&&o.patch.expression!==undefined){
      const f=schema(o.moduleId)?.fields.find(x=>x.id===o.fieldId) as Field|undefined
      if(f)read(o.moduleId,f)
    }
  }
  return [...refs]
}

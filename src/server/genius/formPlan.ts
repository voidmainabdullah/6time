import { z } from 'zod'
import { appObject } from '#/crm/sync/shape'
import { ApiError } from '#/server/http'
import type { SchemaOp } from './schemaOps'
import type { CrmRepository } from '#/server/crm/repository'

const Id=z.string().regex(/^[A-Za-z0-9_.:-]{1,160}$/)
const Section=z.object({id:Id,title:z.string().max(200),description:z.string().max(2000).optional(),columns:z.union([z.literal(1),z.literal(2),z.literal(3)]),items:z.array(z.object({fieldId:Id}).strict()).max(200)}).strict()
const Public=z.object({enabled:z.boolean().optional(),title:z.string().max(200).optional(),description:z.string().max(2000).optional(),submitLabel:z.string().max(100).optional(),thankYouTitle:z.string().max(200).optional(),thankYouMessage:z.string().max(2000).optional(),redirectUrl:z.string().url().regex(/^https?:\/\//i).optional(),accent:z.string().regex(/^#[0-9a-f]{6}$/i).optional(),background:z.string().regex(/^#[0-9a-f]{6}$/i).optional(),radius:z.number().min(0).max(32).optional(),showBranding:z.boolean().optional()}).strict()
const Patch=z.object({name:z.string().min(1).max(200).optional(),description:z.string().max(2000).optional(),submitLabel:z.string().min(1).max(100).optional(),fieldIds:z.array(Id).min(1).max(200).optional(),sections:z.array(Section).min(1).max(100).optional(),public:Public.optional(),published:z.boolean().optional()}).strict()
type Obj=Record<string,any>
type Field={id:string;label?:string;type?:string;required?:boolean;readOnly?:boolean;defaultValue?:unknown}
export const sectionFieldIds=(doc:Obj):string[]=>{
  if(Array.isArray(doc.sections))return doc.sections.flatMap((s:Obj)=>Array.isArray(s.items)?s.items.map((i:Obj)=>i.fieldId):[])
  return Array.isArray(doc.fieldIds)?doc.fieldIds:[]
}
const same=(a:string[],b:string[])=>JSON.stringify(a)===JSON.stringify(b)
const invalid=(message:string):never=>{throw new ApiError(422,'plan_invalid',message+' Nothing was changed.')}
export function formPatch(patch:Obj):Obj {
  const p=Patch.safeParse(patch)
  if(!p.success)return invalid('The form contains an unsupported or invalid setting: '+p.error.issues[0]?.path.join('.'))
  const clean=p.data
  if(clean.sections&&clean.fieldIds&&!same(sectionFieldIds({sections:clean.sections}),clean.fieldIds))return invalid('The form sections and field list disagree.')
  if(clean.public?.enabled!==undefined&&clean.published!==undefined&&clean.public.enabled!==clean.published)return invalid('The form publication settings disagree.')
  return clean
}
export function formCreateDoc(form:Obj):Obj {
  const {id,moduleId,...patch}=form
  const clean=formPatch(patch)
  // Creation never publishes a form; ask for a separate, explicitly reviewed publication.
  if(clean.published===true||clean.public?.enabled===true)return invalid('A new form must be saved privately before it can be published.')
  return {...clean,id,moduleId,published:false}
}
export function mergeFormDoc(old:Obj,patch:Obj):Obj {
  const before=appObject('form',old)
  const clean=formPatch(patch)
  const {public:settings,published,fieldIds,sections,...rest}=clean
  const layout=sections??(fieldIds?[{id:'sec_'+before.id,title:'Details',columns:fieldIds.length>5?2:1,items:fieldIds.map((fieldId:string)=>({fieldId}))}]:before.sections)
  return {...before,...rest,sections:layout,public:{...before.public,...settings,...(published===undefined?{}:{enabled:published})}}
}
export function validateFormFields(doc:Obj,fields:Field[]):void {
  const ids=sectionFieldIds(doc), byId=new Map(fields.map(f=>[f.id,f]))
  if(!ids.length)return invalid('A form needs at least one editable field.')
  if(new Set(ids).size!==ids.length)return invalid('A form cannot include the same field more than once.')
  if(Array.isArray(doc.sections)&&new Set(doc.sections.map((s:Obj)=>s.id)).size!==doc.sections.length)return invalid('A form cannot repeat a section ID.')
  for(const id of ids){
    const f=byId.get(id)
    if(!f)return invalid('Form field '+id+' does not exist in the selected module.')
    if(f.type==='formula'||f.type==='autoId'||f.readOnly)return invalid('Form field '+(f.label??id)+' is not editable.')
  }
  for(const f of fields)if(f.required&&!f.readOnly&&!['autoId','formula'].includes(f.type??'')&&!ids.includes(f.id)&&f.defaultValue==null)return invalid('The form leaves out the required field '+(f.label??f.id)+'.')
}
export async function prepareFormUpdates(repo:CrmRepository,ws:string,ops:SchemaOp[]):Promise<SchemaOp[]> {
  if(!ops.some(o=>o.op==='form.create'||o.op==='object.update'&&o.kind==='form'))return ops
  const snap=await repo.snapshot(ws)
  const modules=new Map((snap.modules??[]).filter(m=>!m.deletedAt).map(m=>[m.id,[...m.fields] as Field[]]))
  for(const o of ops)if(o.op==='module.create')modules.set(o.module.id,[...o.module.fields])
  for(const o of ops){
    if(o.op==='field.add')modules.get(o.moduleId)?.push(o.field)
    if(o.op==='formula.create')modules.get(o.moduleId)?.push({...o.field,type:'formula'})
    if(o.op==='field.update')modules.set(o.moduleId,(modules.get(o.moduleId)??[]).map(f=>f.id===o.fieldId?{...f,...o.patch}:f))
    if(o.op==='field.delete')modules.set(o.moduleId,(modules.get(o.moduleId)??[]).filter(f=>f.id!==o.fieldId))
  }
  const existing=(snap.objects??[]).filter(o=>o.kind==='form'&&!o.deletedAt)
  const seen=new Set<string>(), seenNames=new Set<string>()
  const result:SchemaOp[]=[]
  for(const o of ops){
    if(o.op==='form.create'){
      if(seen.has(o.form.id))return invalid('The plan repeats the same form.')
      seen.add(o.form.id)
      const nameKey=o.form.moduleId+'|'+o.form.name.trim().toLowerCase()
      if(seenNames.has(nameKey)||existing.some(x=>x.id===o.form.id||x.moduleId===o.form.moduleId&&x.name?.trim().toLowerCase()===o.form.name.trim().toLowerCase()))return invalid('A form with this name or identifier already exists in the module. Edit that form instead.')
      seenNames.add(nameKey)
      const doc=formCreateDoc(o.form)
      validateFormFields(doc,modules.get(o.form.moduleId)??[])
    }
    if(o.op==='object.update'&&o.kind==='form'){
      if(seen.has(o.objectId))return invalid('Combine changes to the same form into one review.')
      seen.add(o.objectId)
      const ob=await repo.getObject(ws,'form',o.objectId) as unknown as {moduleId:string;version:number;doc:Obj;deletedAt?:string|null}
      if(ob.deletedAt||!ob.moduleId||!modules.has(ob.moduleId))return invalid('The form no longer belongs to an active module.')
      const patch=formPatch(o.patch), doc=mergeFormDoc(ob.doc,patch)
      validateFormFields(doc,modules.get(ob.moduleId)!)
      result.push({...o,patch,formVersion:ob.version,formModuleId:ob.moduleId})
      continue
    }
    result.push(o)
  }
  return result
}

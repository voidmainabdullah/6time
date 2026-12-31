import type { CrmRecord, Field, Module, Role } from '#/types'
import { canSeeRecord, fieldAccess, type Actor } from '#/genius/permissions/policy'

export type RecordFact={label:string;value:string}
export type RecordSnapshot={facts:RecordFact[];omitted:number;allowed:boolean;recordType:string}
const forbiddenLabel=/\b(?:password|passcode|secret|token|api\s*key|credential|ssn|national\s*id|passport|pin|otp|tax\s*id|credit\s*card|card\s*number|bank\s*account|account\s*number|iban|routing\s*number|salary|birth|dob|medical|diagnosis|health|personal|private|email|e-mail|phone|mobile|address|social\s*security|full\s*name|first\s*name|last\s*name|contact\s*name|person\s*name)\b/i
const clean=(s:string,max=120)=>s.replace(/[\u0000-\u001f\u007f]/g,' ').trim().slice(0,max)
const textValue=(v:unknown,max=180)=>{
  if(typeof v!=='string')return null
  const s=clean(v,max)
  // Do not forward direct contact identifiers, URLs, bearer credentials, or long identifier-like strings.
  if(!s||/@|https?:\/\/|www\.|\b(?:bearer|password|api[_ -]?key|token|secret|otp)\b|\b[A-Za-z0-9_-]{28,}\b|(?:\+?\d[\d ().-]{7,}\d)/i.test(s))return null
  return s
}
const dateValue=(v:unknown)=>typeof v==='string'&&/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)?)?$/.test(v)&&Number.isFinite(Date.parse(v))?v:null
function valueOf(f:Field,v:unknown):string|null {
  if(v===undefined||v===null||v==='')return null
  switch(f.type){
    case 'shortText':return textValue(v)
    case 'number':case 'currency':case 'percentage':case 'rating':{
      const n=typeof v==='number'?v:typeof v==='string'&&/^-?\d+(?:\.\d+)?$/.test(v.trim())?Number(v):NaN
      if(!Number.isFinite(n))return null
      // Render the stored value without rounding or inferred currency.
      return f.type==='currency'?`${/^[A-Z]{3}$/.test(f.currency??'')?f.currency+' ':''}${String(n)}`:f.type==='percentage'?`${n}%`:String(n)
    }
    case 'yesNo':return v===true?'Yes':v===false?'No':null
    case 'date':case 'datetime':return dateValue(v)
    case 'time':return typeof v==='string'&&/^\d\d:\d\d(?::\d\d)?$/.test(v)?v:null
    case 'dropdown':case 'radio':case 'multiSelect':case 'checkboxes': {
      const values=Array.isArray(v)?v:[v]
      const labels=[...new Set(values.map(x=>typeof x==='string'?f.options?.find(o=>o.id===x||o.label===x)?.label:undefined).filter((x):x is string=>!!x).map(x=>textValue(x)).filter((x):x is string=>!!x))]
      return labels.length?labels.slice(0,8).join(', '):null
    }
    default:return null
  }
}
/** Only the explicitly selected, authorized record is processed. Never resolves relationships/formulas or forwards free-form notes,
 * attachments, private fields or raw contact details. Unknown option IDs are not interpreted as names. */
export function collectRecordSummary(module:Module,record:CrmRecord,ws:string,actor:Actor):RecordSnapshot {
  const allowed=!!ws&&!!actor.userId&&module.workspaceId===ws&&record.workspaceId===ws&&record.moduleId===module.id&&!record.deletedAt&&canSeeRecord(actor,module,record)
  if(!allowed)return {facts:[],omitted:0,allowed:false,recordType:'Record'}
  const recordType=textValue(module.singularName??module.name,80)??'Record'
  const facts:RecordFact[]=[];let omitted=0
  for(const f of module.fields){
    if(fieldAccess(actor.role,f)==='hidden')continue // never expose hidden field labels or even their presence
    const raw=record.data[f.id]
    if(raw===null||raw===undefined||raw===''||(Array.isArray(raw)&&!raw.length))continue
    const label=textValue(f.label,100)
    const value=!f.sensitive&&!f.calculated&&!f.formulaSpec&&!/^(?:name|title)$/i.test(f.label.trim())&&!forbiddenLabel.test(`${f.id.replace(/[_-]/g,' ')} ${f.name.replace(/[_-]/g,' ')} ${f.label}`)?valueOf(f,raw):null
    if(!label||!value||facts.length>=24){omitted++;continue}
    facts.push({label,value})
  }
  return {facts,omitted,allowed:true,recordType}
}

/** Header identity uses only readable local fields, never hidden field text or foreign related records. */
export function readableRecordHeader(module:Module,record:CrmRecord,role:Role|undefined){
  const fields=module.fields.filter(f=>fieldAccess(role,f)!=='hidden'&&f.type!=='password')
  const keys=new Set(fields.map(f=>f.id))
  return {module:{...module,fields},record:{...record,data:Object.fromEntries(Object.entries(record.data).filter(([k])=>keys.has(k)))}}
}

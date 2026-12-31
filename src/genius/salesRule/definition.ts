import { z } from 'zod'
import { Decision, checkDecision } from './decision'
import { compareDecimal, type DealFacts } from './core'
import { newDeals } from './poll'
import { simulate } from './simulate'
const id=z.string().trim().min(1).max(160)
const connection=z.string().regex(/^cp_[a-zA-Z0-9_-]+$/).max(30)
const tool=z.string().regex(/^[A-Za-z0-9_]+$/).max(80)
const path=z.string().regex(/^(?:[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)?$/).max(160)
const binding=z.object({server:connection,tool,arguments:z.record(z.string(),z.unknown())}).strict()
const action=z.object({kind:z.enum(['assign','task','slack','email']),binding,dependsOn:z.array(z.enum(['assign','task','slack','email'])).max(4).default([])}).strict()
export const SalesDefinition=z.object({lineageId:z.string().uuid(),rule:z.object({pipelineId:id,currency:z.string().regex(/^[A-Z]{3}$/),minAmountExclusive:z.string().refine(v=>compareDecimal(v,v)!==null),activatedAtMs:z.number().int().nonnegative(),settleWindowMs:z.number().int().min(60_000).max(86_400_000),reps:z.array(id).min(1).max(100),timeZone:z.string().refine(v=>{try{new Intl.DateTimeFormat('en',{timeZone:v});return true}catch{return false}})}).strict(),portalId:connection,
 source:binding.extend({rowsPath:path,nextCursorPath:path.nullable(),fields:z.object({id:path,pipelineId:path,createdAtMs:path,amount:path,currency:path,eligibleContactIds:path,ownerId:path}).strict()}).strict(),
 externalWrites:z.boolean().default(false),actions:z.array(action).min(1).max(4),reportHour:z.number().int().min(0).max(23),expiresAt:z.string().datetime({offset:true}),limits:z.object({perRun:z.number().int().min(1).max(4),perDay:z.number().int().min(1).max(1000)}).strict()}).strict().superRefine((d,ctx)=>{
 if(d.source.server!==d.portalId)ctx.addIssue({code:'custom',message:'Source must use the exact approved HubSpot connection',path:['source','server']})
 const sourceArgs=JSON.stringify(d.source.arguments)
 if(!sourceArgs.includes('"$fromMs"')||!sourceArgs.includes('"$toMs"')||(d.source.nextCursorPath!==null&&!sourceArgs.includes('"$cursor"')))ctx.addIssue({code:'custom',message:'Source requires explicit time bounds and cursor binding',path:['source','arguments']})
 for(const a of d.actions){
  const rendered=JSON.stringify(a.binding.arguments)
  if(a.kind==='assign'&&(!rendered.includes('"$dealId"')||!rendered.includes('"$ownerId"')))ctx.addIssue({code:'custom',message:'Assignment must bind the current deal and selected owner',path:['actions']})
  if(a.kind==='task'&&!rendered.includes('"$dealId"')&&!rendered.includes('"$contactId"'))ctx.addIssue({code:'custom',message:'Task must bind the current deal or contact',path:['actions']})
 }
 const kinds=new Set(d.actions.map(a=>a.kind));if(kinds.size!==d.actions.length)ctx.addIssue({code:'custom',message:'A step may appear once',path:['actions']})
 for(const a of d.actions)if((a.kind==='assign'||a.kind==='task')&&a.binding.server!==d.portalId)ctx.addIssue({code:'custom',message:'CRM effects must use the source portal',path:['actions']})
 if(new Set(d.rule.reps).size!==d.rule.reps.length)ctx.addIssue({code:'custom',message:'Duplicate reps',path:['rule','reps']})
 const proposal=decisionOf(d);if(!checkDecision(proposal,new Set(d.actions.map(a=>`${a.binding.server}.${a.binding.tool}`))).ok)ctx.addIssue({code:'custom',message:'Invalid action dependency graph',path:['actions']})
})
export type SalesDefinition=z.infer<typeof SalesDefinition>
export function decisionOf(d:{actions: Array<z.infer<typeof action>>}): z.infer<typeof Decision>{return {kind:'propose',scope:'recurring',trigger:{source:'polling',object:'deal',event:'created',verified:true},constraints:[],requiredOutcomes:[],unresolved:[],steps:d.actions.map(a=>({id:a.kind,action:a.kind,tool:`${a.binding.server}.${a.binding.tool}`,dependsOn:a.dependsOn,retry:'reconcile_first'}))}}
const allowedVars=new Set(['fromMs','toMs','cursor','dealId','ownerId','contactId','amount','currency','dueDate'])
/** A whole-value placeholder, not code or interpolation. All literals and allowed dynamic fields are signed in the definition. */
export function renderArguments(value:unknown,vars:Record<string,unknown>,depth=0):unknown{
 if(depth>12)throw new Error('Argument nesting exceeds bound')
 if(typeof value==='string'&&/^\$[A-Za-z]+$/.test(value)) {const key=value.slice(1);if(!allowedVars.has(key)||!(key in vars))throw new Error('Unresolved approved argument: '+key);return vars[key]}
 if(Array.isArray(value))return value.map(x=>renderArguments(x,vars,depth+1))
 if(value&&typeof value==='object'){const out=Object.create(null) as Record<string,unknown>;for(const [k,v] of Object.entries(value)){if(['__proto__','prototype','constructor'].includes(k))throw new Error('Invalid argument property');out[k]=renderArguments(v,vars,depth+1)}return out}
 return value
}
export function atPath(value:unknown,p:string):unknown{for(const k of p.split('.').filter(Boolean)){if(['__proto__','constructor','prototype'].includes(k)||!value||typeof value!=='object'||!Object.prototype.hasOwnProperty.call(value,k))return undefined;value=(value as Record<string,unknown>)[k]}return value}
export function readPage(def:SalesDefinition,result:unknown):{rows:DealFacts[];next:string|null}{
 const rows=atPath(result,def.source.rowsPath);if(!Array.isArray(rows)||rows.length>1000)throw new Error('Provider page is not a bounded list')
 const fields=def.source.fields
 const facts=rows.map((r):DealFacts=>{const get=(k:keyof typeof fields)=>atPath(r,fields[k]);const id=String(get('id')??'');const time=get('createdAtMs');const created=typeof time==='number'?time:typeof time==='string'&&/^\d+$/.test(time)?Number(time):typeof time==='string'?Date.parse(time):NaN;if(!id||!Number.isFinite(created))throw new Error('Provider deal has missing stable ID or creation time');const optional=(k:keyof typeof fields)=>{const x=get(k);return typeof x==='string'||typeof x==='number'?String(x):null};const contacts=get('eligibleContactIds');return {id,createdAtMs:created,pipelineId:optional('pipelineId'),amount:optional('amount'),currency:optional('currency'),ownerId:optional('ownerId'),eligibleContactIds:Array.isArray(contacts)?[...new Set(contacts.filter((x): x is string|number => typeof x==='string'||typeof x==='number').map(String))]:[]}})
 const cursor=def.source.nextCursorPath===null?null:atPath(result,def.source.nextCursorPath);if(cursor!=null&&typeof cursor!=='string'&&typeof cursor!=='number')throw new Error('Provider cursor is not scalar')
 return {rows:newDeals(facts,new Set()),next:cursor==null||cursor===''?null:String(cursor)}
}
export const previewFacts=(def:SalesDefinition,rows:DealFacts[],now:number)=>simulate(def.rule,rows,now)

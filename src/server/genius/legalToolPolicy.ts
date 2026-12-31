import {qualityObject as obj,qualityId as id,qualityText as text} from './qualityToolPolicy'
/** Exact verified legal/compliance APIs. Any new paid check or sensitive onboarding lookup requires human approval.
 * Never make a sanctions/legal conclusion or change a person's access/eligibility from a provider score. */
export const LEGAL_TOOLKITS=new Set(['enigma','conveyor','_21risk','identitycheck'])
export const documentedLegalReads=new Set(['ENIGMA_GET_DECISION','CONVEYOR_GET_QUESTIONNAIRES','CONVEYOR_GET_AUTHORIZATION_REQUEST','_21RISK_GET_COMPLIANCE','_21RISK_GET_ITEMS','IDENTITYCHECK_CHECK_API_HEALTH'])
export const documentedLegalWrites=new Set(['ENIGMA_KYB_VERIFICATION','ENIGMA_MATCH_BUSINESS','ENIGMA_SCREENING_VERIFICATION','IDENTITYCHECK_RETRIEVE_ONBOARDING_STATUS'])
const keys=(x:Record<string,unknown>,allowed:string[])=>Object.keys(x).every(k=>allowed.includes(k))
const address=(x:unknown)=>obj(x)&&keys(x,['street_address1','street_address2','city','state','postal_code'])&&text(x.street_address1)&&text(x.city)&&typeof x.state==='string'&&/^[A-Z]{2}$/.test(x.state)&&typeof x.postal_code==='string'&&/^\d{5}(?:-\d{4})?$/.test(x.postal_code)&&Object.values(x).every(v=>text(v))
export function legalInputErrors(tool:string,args:unknown):string[]{
 if(!documentedLegalReads.has(tool)&&!documentedLegalWrites.has(tool))return ['Unverified compliance operation.']
 if(!obj(args))return ['Provide structured compliance fields.']
 const bad=(m:string)=>[m]
 if(tool==='ENIGMA_GET_DECISION')return keys(args,['decision_id'])&&id(args.decision_id)?[]:bad('Choose one exact previous decision ID.')
 if(tool==='ENIGMA_KYB_VERIFICATION'||tool==='ENIGMA_MATCH_BUSINESS'){
  const isKyb=tool==='ENIGMA_KYB_VERIFICATION'
  return keys(args,isKyb?['name','address','package','top_n']:['name','address','business_entity_type','top_n'])&&text(args.name)&&address(args.address)&&(args.top_n===undefined||args.top_n===1)&&(isKyb?args.package===undefined||['identify','verify'].includes(String(args.package)):args.business_entity_type==='business'||args.business_entity_type==='business_location')?[]:bad('Verify one named US organization at its known business address, no owner/people data, no threshold override.')
 }
 if(tool==='ENIGMA_SCREENING_VERIFICATION'){
  const a=args.searches
  if(!keys(args,['tag','searches'])||!id(args.tag)||!Array.isArray(a)||a.length!==1||!obj(a[0])||!keys(a[0],['type','entity_description'])||a[0].type!=='ENTITY'||!obj(a[0].entity_description))return bad('Screen one explicit business organization only; no free-text, batch, or threshold override.')
  const e=a[0].entity_description
  return keys(e,['org_name','country_of_affiliation','address'])&&Array.isArray(e.org_name)&&e.org_name.length===1&&text(e.org_name[0])&&Array.isArray(e.country_of_affiliation)&&e.country_of_affiliation.length===1&&e.country_of_affiliation[0]==='US'&&Array.isArray(e.address)&&e.address.length===1&&text(e.address[0],280)?[]:bad('Provide one US organization name and verified business address; no person/DOB/individual screening.')
 }
 if(tool==='CONVEYOR_GET_AUTHORIZATION_REQUEST')return keys(args,['authorization_request_id'])&&id(args.authorization_request_id)?[]:bad('Choose one exact authorization request ID.')
 if(tool==='CONVEYOR_GET_QUESTIONNAIRES')return keys(args,['status','due_at_end','due_at_start','created_at_end','created_at_start','completed_at_end','completed_at_start','product_line_ids'])&&Object.entries(args).every(([k,v])=>k.endsWith('_end')||k.endsWith('_start')?typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v):text(v,100)&&!String(v).includes(','))?[]:bad('Use a bounded questionnaire metadata filter, not content download or administrative changes.')
 if(tool==='_21RISK_GET_COMPLIANCE'||tool==='_21RISK_GET_ITEMS'){
  return keys(args,['top','skip','count','select','orderby','skiptoken','_maxPageSizeInMb'])&&Number.isInteger(args.top)&&Number(args.top)>=1&&Number(args.top)<=25&&(args.skip===undefined||Number.isInteger(args.skip)&&Number(args.skip)>=0&&Number(args.skip)<=10000)&&(args._maxPageSizeInMb===undefined||args._maxPageSizeInMb===1)&&(args.select===undefined||typeof args.select==='string'&&/^[a-zA-Z0-9_, ]{1,100}$/.test(args.select)&&!/person|email|phone|password|token|secret/i.test(args.select))&&(args.orderby===undefined||typeof args.orderby==='string'&&/^[a-zA-Z0-9_]+(?: (?:asc|desc))?$/.test(args.orderby))&&(args.skiptoken===undefined||id(args.skiptoken))?[]:bad('Use 1–25 compliance records per page, flat metadata only; no OData expressions or expanded private relations.')
 }
 if(tool==='IDENTITYCHECK_CHECK_API_HEALTH')return keys(args,['method'])&&(args.method===undefined||args.method==='HEAD')?[]:bad('Only the fixed provider health endpoint; no arbitrary path or raw output.')
 if(tool==='IDENTITYCHECK_RETRIEVE_ONBOARDING_STATUS')return keys(args,['uid'])&&id(args.uid)?[]:bad('Choose exact authorized existing onboarding UID, never request documents or whole account records.')
 return bad('Unreviewed compliance action.')
}
export function legalToolGuidance(slug:string):string{
 const detail:Record<string,string>={enigma:'US business KYB, match and one organization screening only; human reviewer resolves ambiguous or potential matches. No personal sanctions screening.',conveyor:'Read questionnaire metadata or exact authorization request. No documents, edits, or submission.',_21risk:'Read bounded compliance and item metadata only; provider data is not evidence of legal compliance.',identitycheck:'Fixed health status and exact pre-existing authorized onboarding UID via approval only. Summarize provider progress/status minimally; no identity documents, CIS details, biometric data or new identity onboarding.'}
 return 'Never infer a legal violation, identity, fraud, or eligibility from provider data; record provider-reported status with timestamp, ambiguous/unknown clearly labeled, and refer to a human reviewer. No automatic denial, watchlist labels, CRM writes or compliance decisions. New screening and sensitive verification require explicit approved scope and may consume credits. '+(detail[slug]??'')
}
/** IdentityCheck can embed document/CIS analysis. Keep only bounded known status values and valid ISO times,
 * never freeform strings or arbitrary nested details, even under an innocent-looking key. */
export function identityCheckStatusResult(part:string):string{
 const statusKeys=new Set(['status','state','onboardingstatus','verificationstatus','resultstatus','progressstatus','analysisstatus'])
 const timeKeys=new Set(['createdat','updatedat','completedat','startedat','finishedat','submittedat','timestamp'])
 const allowedStatus=new Set(['pending','created','started','processing','in_progress','in-progress','submitted','completed','complete','finished','failed','error','cancelled','canceled','expired','verified','unverified','approved','rejected','review','under_review','needs_review','unknown','not_started','not_applicable','success','successful','ready','done'])
 const fields:Record<string,string|boolean>={}
 const visit=(v:unknown,depth=0)=>{
  if(depth>5||!obj(v))return
  for(const [k,x] of Object.entries(v)){
   const key=k.toLowerCase().replace(/[_-]/g,'')
   if(statusKeys.has(key)&&typeof x==='string'&&allowedStatus.has(x.toLowerCase()))fields[key]=x.toLowerCase()
   else if(timeKeys.has(key)&&typeof x==='string'&&/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z)?$/.test(x))fields[key]=x
   else if((key==='successful'||key==='success')&&typeof x==='boolean')fields[key]=x
   else if(['data','result','onboarding','response'].includes(key))visit(x,depth+1)
  }
 }
 try{visit(JSON.parse(part))}catch{/* raw sensitive response withheld */}
 return JSON.stringify({provider:'IdentityCheck',statusOnly:true,...fields,...(!Object.keys(fields).some(k=>statusKeys.has(k))?{status:'unknown',notice:'No recognized provider status. Check the authorized onboarding in IdentityCheck.'}:{})})
}

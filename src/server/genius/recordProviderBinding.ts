import { z } from 'zod'
import type { CrmCtx } from '#/server/crm/context'
import { ApiError } from '#/server/http'

const Id=z.string().regex(/^[A-Za-z0-9_.:-]{1,120}$/)
export const RecordProviderBinding=z.object({moduleId:Id,recordId:Id,recipient:z.string().min(1).max(25)}).strict()
export type RecordProviderBinding=z.infer<typeof RecordProviderBinding>
const object=(v:unknown):Record<string,unknown>=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:{}
const arr=(v:unknown):unknown[]=>Array.isArray(v)?v:[]
const single=(v:unknown)=>Array.isArray(v)?v.length===1?v[0]:undefined:v
type Extractor=(a:Record<string,unknown>)=>unknown
// Exact provider destination paths (not generic text search); existing provider policy
// and live input schemas independently reject multi-recipient or unsafe parameters.
const routes:Record<string,[string,Extractor]> = {
 AIRCALL_START_OUTBOUND_CALL:['aircall',a=>a.to],
 DIALPAD_INITIATE_OUTBOUND_CALL_VIA_API:['dialpad',a=>a.phone_number],
 DIALPAD_SEND_SMS_WITH_OPTIONAL_MEDIA_AND_GROUP_SENDER:['dialpad',a=>single(a.to_numbers)],
 CALLRAIL_CREATE_OUTBOUND_CALL:['callrail',a=>a.customer_phone_number],
 CALLRAIL_SEND_TEXT_MESSAGE:['callrail',a=>a.customer_phone_number],
 RING_CENTRAL_RINGEX_CREATE_RING_OUT_CALL:['ring_central',a=>object(a.to).phoneNumber],
 RING_CENTRAL_RINGEX_CREATE_SMS_MESSAGE:['ring_central',a=>object(single(a.to)).phoneNumber],
 WHATSAPP_SEND_MESSAGE:['whatsapp',a=>typeof a.to_number==='string'?'+'+a.to_number:undefined],
 TWILIO_SEND_SMS:['twilio',a=>a.to_number],
 CLICKSEND_CREATE_SMS_SEND:['clicksend',a=>object(single(a.messages)).to],
 FACEBOOK_SEND_MESSAGE:['facebook',a=>a.recipient_id],
 INSTAGRAM_SEND_TEXT_MESSAGE:['instagram',a=>a.recipient_id],
 TELEGRAM_SEND_MESSAGE:['telegram',a=>typeof a.chat_id==='number'?String(a.chat_id):a.chat_id],
}
export async function validateRecordProviderBinding(ctx:CrmCtx,workspaceId:string,toolkit:string|undefined,tool:string,args:Record<string,unknown>,binding:RecordProviderBinding,write:boolean){
 const route=routes[tool]
 if(!write||!route||route[0]!==toolkit||route[1](args)!==binding.recipient)throw new ApiError(403,'record_binding_mismatch','The chosen provider, action or recipient does not match this CRM record. Nothing was sent.')
 const ok=await ctx.repo.call<boolean>('crm_provider_record_binding',{p_workspace:workspaceId,p_module:binding.moduleId,p_record:binding.recordId,p_recipient:binding.recipient,p_toolkit:toolkit})
 if(!ok)throw new ApiError(403,'record_binding_stale','The CRM recipient is no longer uniquely readable or the record cannot be edited. Nothing was sent.')
}
/** Accepted means the provider returned a concrete typed submission identifier;
 * a transport success or empty generic success is not evidence of acceptance.
 * Delivery/connection never inferred. */
export function recordProviderAccepted(tool:string,text:string,args:Record<string,unknown>):boolean{
 let parsed:unknown
 try{parsed=JSON.parse(text)}catch{return false}
 const root=object(parsed);if(root.successful===false||root.success===false||root.error)return false
 const a=object(root.data??root.result??root)
 if(a.error||a.success===false||a.successful===false||[a.status,a.state,a.messageStatus].some(x=>typeof x==='string'&&/(?:fail|reject|error|undeliver|cancel|denied|invalid)/i.test(x)))return false
 const id=(v:unknown)=>typeof v==='string'&&v.trim().length>0&&v.length<=300||typeof v==='number'&&Number.isSafeInteger(v)&&v>0
 const matching=(v:unknown,expected:unknown)=>v===undefined||String(v)===String(expected)
 switch(tool){
 case 'TWILIO_SEND_SMS':return typeof a.sid==='string'&&/^SM[a-fA-F0-9]{32}$/.test(a.sid)&&matching(a.to,args.to_number)&&!['failed','undelivered','canceled'].includes(String(a.status))
 case 'WHATSAPP_SEND_MESSAGE':return arr(a.messages).length===1&&typeof object(arr(a.messages)[0]).id==='string'&&String(object(arr(a.messages)[0]).id).startsWith('wamid.')
 case 'FACEBOOK_SEND_MESSAGE':case 'INSTAGRAM_SEND_TEXT_MESSAGE':return id(a.message_id)&&matching(a.recipient_id,args.recipient_id)
 case 'TELEGRAM_SEND_MESSAGE':{const m=object(a.result??a);return id(m.message_id)&&String(object(m.chat).id)===String(args.chat_id)}
 case 'CLICKSEND_CREATE_SMS_SEND':{const m=object(single(object(a.data??a).messages));return id(m.message_id)&&m.status==='SUCCESS'&&matching(m.to,object(single(args.messages)).to)}
 case 'AIRCALL_START_OUTBOUND_CALL':return id(object(a.call).id)
 case 'DIALPAD_INITIATE_OUTBOUND_CALL_VIA_API':return id(a.call_id)
 case 'DIALPAD_SEND_SMS_WITH_OPTIONAL_MEDIA_AND_GROUP_SENDER':return id(a.id??a.message_id)
 case 'CALLRAIL_CREATE_OUTBOUND_CALL':return id(a.id??a.call_id)
 case 'CALLRAIL_SEND_TEXT_MESSAGE':return id(a.id??a.message_id)
 case 'RING_CENTRAL_RINGEX_CREATE_RING_OUT_CALL':return id(a.id)&&!!a.status
 case 'RING_CENTRAL_RINGEX_CREATE_SMS_MESSAGE':return id(a.id)&&!!a.messageStatus&&!['SendingFailed','DeliveryFailed'].includes(String(a.messageStatus))
 default:return false
 }
}

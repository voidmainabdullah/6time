// Verified direct actions from the official Composio inventories and provider API references.
// https://docs.composio.dev/toolkits/{aircall,dialpad,ring_central,zoom_phone,callrail}
export const CALLING_TOOLKITS=new Set(['aircall','dialpad','ring_central','zoom_phone','callrail'])
export const documentedCallingReads=new Set([
 'AIRCALL_GET_CALL','AIRCALL_LIST_CALLS','AIRCALL_SEARCH_CALLS','AIRCALL_GET_CONTACT','AIRCALL_LIST_CONTACTS','AIRCALL_SEARCH_CONTACTS',
 'AIRCALL_GET_USER','AIRCALL_LIST_USERS','AIRCALL_GET_NUMBER','AIRCALL_LIST_NUMBERS','AIRCALL_LIST_USER_NUMBERS','AIRCALL_GET_USER_AVAILABILITY','AIRCALL_LIST_USERS_AVAILABILITY',
 'AIRCALL_GET_TAG','AIRCALL_LIST_TAGS','AIRCALL_GET_TEAM','AIRCALL_LIST_TEAMS',
 'DIALPAD_RETRIEVE_CALL_INFORMATION','DIALPAD_GET_CURRENT_USER','DIALPAD_GET_CONTACT','DIALPAD_RETRIEVE_CONTACT_BY_ID','DIALPAD_RETRIEVE_CONTACT_LIST',
 'DIALPAD_SEARCH_CONTACTS','DIALPAD_LIST_USERS','DIALPAD_RETRIEVE_NUMBERS_VIA_API_V2','DIALPAD_GET_PHONE_NUMBER_DETAILS','DIALPAD_GET_SMS_FOR_TARGET',
 'DIALPAD_GET_USER_CALLER_ID','DIALPAD_RETRIEVE_SMS_OPT_OUT_BY_COMPANY_ID','DIALPAD_GET_CALL_LABELS',
 'RING_CENTRAL_RINGEX_GET_USER_CALL_LOG','RING_CENTRAL_RINGEX_GET_USER_CALL_RECORD','RING_CENTRAL_RINGEX_GET_RING_OUT_CALL_STATUS',
 'RING_CENTRAL_RINGEX_LIST_CONTACTS','RING_CENTRAL_RINGEX_GET_USER','RING_CENTRAL_RINGEX_GET_USER_PRESENCE_STATUS',
 'RING_CENTRAL_RINGEX_GET_ACCOUNT_PHONE_NUMBER','RING_CENTRAL_RINGEX_LIST_ACCOUNT_PHONE_NUMBERS_V2','RING_CENTRAL_RINGEX_GET_EXTENSION_CALLER_ID',
 'ZOOM_PHONE_GET_CALL_HISTORY','ZOOM_PHONE_GET_USER_S_CALL_HISTORY','ZOOM_PHONE_GET_USER_S_SMS_SESSIONS','ZOOM_PHONE_GET_SMS_SESSION_DETAILS',
 'ZOOM_PHONE_GET_SMS_BY_MESSAGE_ID','ZOOM_PHONE_GET_USER_S_PROFILE','ZOOM_PHONE_GET_PHONE_NUMBER','ZOOM_PHONE_GET_EXTERNAL_CONTACT_DETAILS',
 'ZOOM_PHONE_LIST_EXTERNAL_CONTACTS','ZOOM_PHONE_GET_USER_S_WHATS_APP_SESSIONS','ZOOM_PHONE_GET_WHATS_APP_SESSION_DETAILS','ZOOM_PHONE_GET_WHATS_APP_MESSAGE_BY_MESSAGE_ID',
 'CALLRAIL_LIST_CALLS','CALLRAIL_GET_CALL','CALLRAIL_GET_CALL_SUMMARY_REPORT','CALLRAIL_GET_CALL_TIMESERIES_REPORT',
 'CALLRAIL_LIST_SMS_THREADS','CALLRAIL_GET_SMS_THREAD','CALLRAIL_GET_TEXT_CONVERSATION','CALLRAIL_LIST_TEXT_CONVERSATIONS',
 'CALLRAIL_LIST_COMPANIES','CALLRAIL_GET_COMPANY','CALLRAIL_LIST_OUTBOUND_CALLER_IDS','CALLRAIL_GET_OUTBOUND_CALLER_ID','CALLRAIL_GET_LEAD_TIMELINE','CALLRAIL_LIST_TAGS',
])
export const documentedCallingWrites=new Set([
 'AIRCALL_START_OUTBOUND_CALL','AIRCALL_COMMENT_CALL','AIRCALL_TAG_CALL',
 'DIALPAD_INITIATE_OUTBOUND_CALL_VIA_API','DIALPAD_SEND_SMS_WITH_OPTIONAL_MEDIA_AND_GROUP_SENDER',
 'RING_CENTRAL_RINGEX_CREATE_RING_OUT_CALL','RING_CENTRAL_RINGEX_CREATE_SMS_MESSAGE',
 'ZOOM_PHONE_ADD_CLIENT_CODE_TO_CALL_HISTORY',
 'CALLRAIL_CREATE_OUTBOUND_CALL','CALLRAIL_SEND_TEXT_MESSAGE',
])
const contactActions=new Set(['AIRCALL_START_OUTBOUND_CALL','DIALPAD_INITIATE_OUTBOUND_CALL_VIA_API','DIALPAD_SEND_SMS_WITH_OPTIONAL_MEDIA_AND_GROUP_SENDER','RING_CENTRAL_RINGEX_CREATE_RING_OUT_CALL','RING_CENTRAL_RINGEX_CREATE_SMS_MESSAGE','CALLRAIL_CREATE_OUTBOUND_CALL','CALLRAIL_SEND_TEXT_MESSAGE'])
const smsActions=new Set(['DIALPAD_SEND_SMS_WITH_OPTIONAL_MEDIA_AND_GROUP_SENDER','RING_CENTRAL_RINGEX_CREATE_SMS_MESSAGE','CALLRAIL_SEND_TEXT_MESSAGE'])
const e164=(v:unknown)=>typeof v==='string'&&/^\+[1-9]\d{7,14}$/.test(v)
type Obj=Record<string,unknown>
const obj=(v:unknown):v is Obj=>!!v&&typeof v==='object'&&!Array.isArray(v)
const key=(k:string)=>k.toLowerCase().replace(/[_-]/g,'')
const destinationKeys=new Set(['to','tonumbers','tonumber','destination','destinationnumber','recipient','recipients','recipientnumber','recipientnumbers','customerphonenumber','targetnumber','phonenumber'])
const sourceKeys=new Set(['from','fromnumber','fromphonenumber','trackingnumber','callerid','callernumber','businessphonenumber','sender','sendernumber'])
const actorKeys=new Set(['userid','id','numberid','groupid','extensionid','targetid'])
export function callingInputErrors(tool:string,args:unknown):string[]{
 if(!documentedCallingWrites.has(tool))return []
 const errors:string[]=[];const targets:unknown[]=[],sources:unknown[]=[],actors:unknown[]=[],texts:string[]=[]
 const collectPhone=(v:unknown,out:unknown[])=>{
  if(Array.isArray(v)){v.forEach(x=>collectPhone(x,out));return}
  if(obj(v)){for(const [k,x]of Object.entries(v))if(['phonenumber','number','numberid'].includes(key(k)))out.push(x);return}
  out.push(v)
 }
 const walk=(v:unknown)=>{
  if(!obj(v)||errors.length>=8)return
  for(const [k,x]of Object.entries(v)){
   const n=key(k)
   if(/record|monitor|supervis|whisper|barge|transfer|forward|anonymous|blocked|emergency|ivr|media|attachment|url|channelhashtag/i.test(n)&&x!==false&&x!==null&&x!==undefined)errors.push(k+': recording, live-control, external-media, emergency and hidden caller actions are out of scope')
   if(contactActions.has(tool)){
    if(destinationKeys.has(n)){collectPhone(x,targets);continue}
    if(sourceKeys.has(n)){collectPhone(x,sources);continue}
    if(actorKeys.has(n)&&typeof x!=='object')actors.push(x)
    if(['text','message','body','content'].includes(n)&&typeof x==='string')texts.push(x)
   }
   if(obj(x))walk(x)
   else if(Array.isArray(x))x.forEach(walk)
  }
 }
 walk(args)
 if(contactActions.has(tool)){
   if(targets.length!==1||!e164(targets[0]))errors.push('recipient: use exactly one verified E.164 phone number')
   if(sources.some(x=>!e164(x)))errors.push('caller/sender: use only an explicitly chosen E.164 number (no anonymous or hidden caller ID)')
   if(sources.includes(targets[0]))errors.push('caller and recipient must be distinct')
   if(!sources.length&&!actors.length)errors.push('caller/sender: specify the actual authorized user or source number')
   if(tool==='AIRCALL_START_OUTBOUND_CALL'){
     const a=args as Obj;if(!Object.keys(a??{}).some(k=>key(k)==='numberid'))errors.push('number_id: choose the actual Aircall outbound number ID')
   }
   if(tool==='CALLRAIL_CREATE_OUTBOUND_CALL'){
     const a=args as Obj;if(!Object.keys(a??{}).some(k=>key(k)==='businessphonenumber')||!Object.keys(a??{}).some(k=>key(k)==='callerid'))errors.push('business_phone_number and caller_id: specify both actual caller legs')
   }
   if(smsActions.has(tool)&&(texts.length!==1||!texts[0].trim()||texts[0].length>1600))errors.push('message: provide exact non-empty text, up to 1,600 characters')
 }
 return errors.slice(0,8)
}
export function callingToolGuidance(slug:string):string{
 if(slug==='zoom_phone')return ' Read actual call history and permitted message records. This toolkit has no verified outbound dial or ordinary SMS send action; a client-code update only annotates an existing call. Its documented WhatsApp send operation is intentionally not enabled until the exact session/recipient contract is verified. No live control, record or download.'
 return ' Resolve the actual authorized calling user/number and single destination, display exact recipient and content before explicit approval. Provider acceptance is not proof of a connected call or delivered message. No bulk sends, recording, anonymous caller or automatic retry. Check an actual provider call/message status when available.'
}

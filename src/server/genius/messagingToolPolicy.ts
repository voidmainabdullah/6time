/** Exact action names and arguments from official Composio toolkit docs.
 * Existing account binding, live schema validation, role permissions and durable approval gates still apply.
 * Single-recipient business replies only; no campaign, bulk, media, voice, admin or arbitrary API action. */
export const MESSAGING_TOOLKITS=new Set(['whatsapp','twilio','facebook','instagram','telegram','clicksend'])
export const documentedMessagingReads=new Set([
 'WHATSAPP_GET_PHONE_NUMBER','WHATSAPP_GET_MESSAGE_TEMPLATES','WHATSAPP_GET_TEMPLATE_STATUS',
 'TWILIO_FETCH_MESSAGE','TWILIO_LIST_MESSAGE',
 'FACEBOOK_GET_PAGE_CONVERSATIONS','FACEBOOK_GET_CONVERSATION_MESSAGES','FACEBOOK_GET_MESSAGE_DETAILS',
 'INSTAGRAM_GET_CONVERSATION','INSTAGRAM_LIST_ALL_CONVERSATIONS','INSTAGRAM_LIST_ALL_MESSAGES','INSTAGRAM_GET_MESSAGE',
 'TELEGRAM_GET_ME','TELEGRAM_GET_CHAT',
 'CLICKSEND_SMS_RECEIPTS_BY_MESSAGE_ID_GET','CLICKSEND_GET_SMS_HISTORY','CLICKSEND_GET_SMS_INBOUND',
])
export const documentedMessagingWrites=new Set([
 'WHATSAPP_SEND_MESSAGE','TWILIO_SEND_SMS','FACEBOOK_SEND_MESSAGE','INSTAGRAM_SEND_TEXT_MESSAGE','TELEGRAM_SEND_MESSAGE','CLICKSEND_CREATE_SMS_SEND',
])
const obj=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v)
const text=(v:unknown,max:number)=>typeof v==='string'&&v.trim().length>0&&v.length<=max&&!/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(v)
const id=(v:unknown)=>text(v,400)&&typeof v==='string'&&!/[\s?#/]/.test(v)
const numeric=(v:unknown)=>typeof v==='string'&&/^\d{5,30}$/.test(v)
const e164=(v:unknown)=>typeof v==='string'&&/^\+[1-9]\d{6,14}$/.test(v)
const botChat=(v:unknown)=>typeof v==='string'?/^[1-9]\d{0,18}$/.test(v):typeof v==='number'&&Number.isSafeInteger(v)&&v>0
const writeKeys:Record<string,string[]>={
 WHATSAPP_SEND_MESSAGE:['text','to_number','message_id','preview_url','phone_number_id'],
 TWILIO_SEND_SMS:['body','to_number','account_sid','from_number'],
 FACEBOOK_SEND_MESSAGE:['page_id','message_text','recipient_id','messaging_type'],
 INSTAGRAM_SEND_TEXT_MESSAGE:['text','ig_user_id','recipient_id','reply_to_message_id','use_human_agent_tag'],
 TELEGRAM_SEND_MESSAGE:['text','chat_id','reply_to_message_id','disable_notification','disable_web_page_preview'],
 CLICKSEND_CREATE_SMS_SEND:['messages'],
}
const privateKeys=new Set(['key','apikey','accesstoken','oauthtoken','refreshtoken','authorization','credential','credentials','password','secret','clientsecret','connectedaccountid','authconfigid','authconfig','composiouserid','proxy','rawhttp','customapi','callback','callbackurl','statuscallback','webhook','mediaurl','fileurl','imageurl','url','base64','campaignid','bulk','recipients','listid','riskcheck','forcedelivery','schedule','sendat','replymarkup','graphapiversion'])
export function messagingInputErrors(tool:string,args:unknown):string[]{
 if(!documentedMessagingReads.has(tool)&&!documentedMessagingWrites.has(tool))return ['Messaging operation is not in the verified business-messaging allowlist.']
 if(!obj(args))return ['Use structured messaging arguments.']
 const errs:string[]=[];const fail=(s:string)=>{if(!errs.includes(s))errs.push(s)}
 const inspect=(x:unknown,depth=0)=>{
  if(depth>6){fail('Messaging arguments are too deeply nested.');return}
  if(Array.isArray(x)){if(x.length>30)fail('Use a bounded request.');x.forEach(v=>inspect(v,depth+1));return}
  if(!obj(x))return
  for(const [k,v] of Object.entries(x)){
   const key=k.toLowerCase().replace(/[^a-z0-9]/g,'')
   if(privateKeys.has(key)||['__proto__','constructor','prototype'].includes(k))fail('No credentials, external media, callbacks, campaign, scheduling or risk bypass fields.')
   if(['limit','pagesize'].includes(key)&&(!Number.isInteger(v)||Number(v)<1||Number(v)>50))fail('Read at most 50 results per page.')
   if(['after','before','cursor','nextcursor','pagetoken'].includes(key)&&(!text(v,3000)||typeof v!=='string'||/https?:\/\/|javascript:|data:/i.test(v)))fail('Use an opaque provider pagination token, not a URL.')
   if(key==='fields'&&(typeof v!=='string'||!v.trim()||v.length>300||!/^[A-Za-z0-9_, ]+$/.test(v)||/token|permissions|credential|secret|password|\*/i.test(v)))fail('Use a bounded flat non-secret field projection.')
   inspect(v,depth+1)
  }
 }
 inspect(args)
 try{if(JSON.stringify(args).length>16000)fail('Keep message review below 16 KB.')}catch{fail('Invalid structured message request.')}
 const keys=writeKeys[tool]
 if(keys&&Object.keys(args).some(k=>!keys.includes(k)))fail('Use only the exact reviewed single-recipient text fields.')
 const msg=(k:string,max:number)=>{if(!text(args[k],max))fail('Provide explicit bounded message text.')}
 if(tool==='WHATSAPP_SEND_MESSAGE'){
  msg('text',4096)
  if(!numeric(args.phone_number_id)||typeof args.to_number!=='string'||! /^[1-9]\d{6,14}$/.test(args.to_number))fail('Choose a WhatsApp Business sender ID and one international recipient number without +.')
  if(args.preview_url!==undefined&&args.preview_url!==false)fail('Remote URL previews are not supported.')
  if(args.message_id!==undefined&&!id(args.message_id))fail('Use an exact reply message ID.')
 }
 if(tool==='TWILIO_SEND_SMS'){
  msg('body',1600)
  if(!e164(args.to_number)||!e164(args.from_number))fail('Choose one E.164 SMS recipient and one Twilio-owned E.164 sender.')
  if(typeof args.account_sid!=='string'||!/^AC[a-fA-F0-9]{32}$/.test(args.account_sid))fail('Use the exact connected Twilio account SID.')
 }
 if(tool==='FACEBOOK_SEND_MESSAGE'){
  msg('message_text',2000)
  if(!numeric(args.page_id)||!numeric(args.recipient_id)||args.messaging_type!=='RESPONSE')fail('Use the connected Page ID, exact recipient PSID and RESPONSE within an eligible inbound reply window.')
 }
 if(tool==='INSTAGRAM_SEND_TEXT_MESSAGE'){
  msg('text',1000)
  if(!numeric(args.recipient_id)||args.ig_user_id!==undefined&&!numeric(args.ig_user_id))fail('Use an exact recipient PSID from an existing Instagram Business conversation.')
  if(args.use_human_agent_tag!==undefined&&args.use_human_agent_tag!==false)fail('Do not bypass the messaging window using the human-agent tag.')
  if(args.reply_to_message_id!==undefined&&!id(args.reply_to_message_id))fail('Use an exact reply message ID.')
 }
 if(tool==='TELEGRAM_SEND_MESSAGE'){
  msg('text',4096)
  if(!botChat(args.chat_id))fail('Choose one existing private bot chat with its numeric ID, not a group, channel or username.')
  if(args.disable_web_page_preview!==true)fail('Disable remote URL previews in the bot reply.')
  if(args.reply_to_message_id!==undefined&&(!Number.isInteger(args.reply_to_message_id)||Number(args.reply_to_message_id)<1))fail('Use an exact positive reply message ID.')
 }
 if(tool==='CLICKSEND_CREATE_SMS_SEND'){
  const a=args.messages
  if(!Array.isArray(a)||a.length!==1||!obj(a[0]))fail('Provide exactly one SMS recipient.')
  else{const m=a[0];if(Object.keys(m).some(k=>!['to','body','from'].includes(k))||!e164(m.to)||!text(m.body,1600)||m.from!==undefined&&!e164(m.from))fail('Use one E.164 recipient, explicit message and optional account-owned E.164 sender; no contact lists, schedule or campaign.')}
 }
 if(tool==='TWILIO_FETCH_MESSAGE'||tool==='TWILIO_LIST_MESSAGE'){
  if(typeof args.account_sid!=='string'||!/^AC[a-fA-F0-9]{32}$/.test(args.account_sid))fail('Use the exact connected Twilio account SID.')
  if(tool==='TWILIO_FETCH_MESSAGE'&&!id(args.sid))fail('Choose one exact message SID.')
  if(tool==='TWILIO_LIST_MESSAGE'&&!e164(args.to)&&!e164(args.from_))fail('Filter history by one explicit E.164 sender or recipient.')
 }
 if(tool==='CLICKSEND_GET_SMS_HISTORY'||tool==='CLICKSEND_GET_SMS_INBOUND'){
  if(typeof args.q!=='string'||! /^(?:to|from):\+[1-9]\d{6,14}$/.test(args.q))fail('Filter message history by one exact phone number, not the full account inbox.')
 }
 if(tool==='TELEGRAM_GET_CHAT'&&!botChat(args.chat_id))fail('Choose a private bot chat numeric ID.')
 return errs
}
export function messagingToolGuidance(slug:string):string{
 const base='Use only documented single-recipient business messaging actions. Ask for explicit opt-in/legitimate service context, sender, exact recipient and final text before approval. Never infer opt-in, send in bulk, bypass provider policy or promise delivery from an accepted response. Check only available status/receipt tools; distinguish queued/accepted from delivered. '
 const by:Record<string,string>={
  whatsapp:'WhatsApp Business only. Verify prior customer-inbound 24-hour window; if outside, use the native provider workflow for an approved opt-in template. This Genius path deliberately excludes template sends and marketing. No personal WhatsApp access.',
  twilio:'SMS via account-owned E.164 sender only. Confirm recipient consent and carrier rules. No calls, WhatsApp channel, templates, schedule, campaign or risk bypass.',
  facebook:'Facebook Page Messenger only, prior inbound reply within 24 hours, exact PSID from verified conversation. RESPONSE only, never message tags or unsolicited outreach.',
  instagram:'Business/Creator DMs only, existing conversation and valid provider messaging window. Exact PSID from a prior conversation; no human-agent override, replies to arbitrary usernames or first-contact DM.',
  telegram:'Bot token setup; existing private numeric chat with the bot only. No personal account, group/channel sends, polling or claim of complete chat history.',
  clicksend:'One opt-in SMS recipient in E.164 format, no campaigns or bulk list; status by exact receipt ID. Billing may apply.',
 }
 return base+(by[slug]??'')
}

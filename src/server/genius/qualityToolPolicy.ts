/** Exact documented Composio tools, reviewed disclosure/credit use is approval-gated even for verification requests. */
export const QUALITY_TOOLKITS=new Set(['zerobounce','kickbox','dropcontact','google_address_validation','realphonevalidation'])
export const documentedQualityReads=new Set(['ZEROBOUNCE_GET_CREDIT_BALANCE','DROPCONTACT_RETRIEVE_ENRICHMENT_RESULTS'])
export const documentedQualityWrites=new Set(['ZEROBOUNCE_VALIDATE_EMAIL','KICKBOX_CHECK_DISPOSABLE','KICKBOX_SINGLE_VERIFICATION_API','DROPCONTACT_ENRICH_CONTACTS','GOOGLE_ADDRESS_VALIDATION_VALIDATE_ADDRESS','REALPHONEVALIDATION_VALIDATE_PHONE_TURBO_V3'])
export const qualityObject=(x:unknown):x is Record<string,unknown>=>!!x&&typeof x==='object'&&!Array.isArray(x)
export const qualityText=(x:unknown,n=200)=>typeof x==='string'&&x.trim().length>0&&x.length<=n&&!/[\u0000-\u001f]/.test(x)
export const qualityId=(x:unknown)=>typeof x==='string'&&/^[a-zA-Z0-9_-]{1,180}$/.test(x)
const email=(x:unknown)=>typeof x==='string'&&x.length<=254&&/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(x)
const domain=(x:unknown)=>typeof x==='string'&&/^(?:[a-zA-Z0-9-]+\.)+[a-zA-Z]{2,63}$/.test(x)&&x.length<=253
const keys=(x:Record<string,unknown>,allowed:string[])=>Object.keys(x).every(k=>allowed.includes(k))
export function qualityInputErrors(tool:string,args:unknown):string[]{
 if(!documentedQualityReads.has(tool)&&!documentedQualityWrites.has(tool))return ['Unverified data-quality operation.']
 if(!qualityObject(args))return ['Provide structured verification fields.']
 const invalid=(message:string)=>[message]
 if(tool==='ZEROBOUNCE_GET_CREDIT_BALANCE')return keys(args,[])?[]:invalid('No account overrides allowed.')
 if(tool==='DROPCONTACT_RETRIEVE_ENRICHMENT_RESULTS')return keys(args,['request_id'])&&qualityId(args.request_id)?[]:invalid('Use one exact previous enrichment request ID.')
 if(tool==='ZEROBOUNCE_VALIDATE_EMAIL')return keys(args,['email','credits_info'])&&email(args.email)&&(args.credits_info===undefined||typeof args.credits_info==='boolean')?[]:invalid('Provide exactly one email; no IP, credential or other private identifiers.')
 if(tool==='KICKBOX_CHECK_DISPOSABLE')return keys(args,['domain_or_email'])&&(email(args.domain_or_email)||domain(args.domain_or_email))?[]:invalid('Enter one email or domain.')
 if(tool==='KICKBOX_SINGLE_VERIFICATION_API')return keys(args,['email','timeout','disable_catch_all'])&&email(args.email)&&(args.timeout===undefined||Number.isInteger(args.timeout)&&Number(args.timeout)>=0&&Number(args.timeout)<=20000)&&(args.disable_catch_all===undefined||typeof args.disable_catch_all==='boolean')?[]:invalid('Provide exactly one email and optional bounded timeout; no webhooks.')
 if(tool==='DROPCONTACT_ENRICH_CONTACTS'){
  if(!keys(args,['data','siren','language'])||!Array.isArray(args.data)||args.data.length!==1||args.siren!==undefined&&args.siren!==false||args.language!==undefined&&!['en','fr'].includes(String(args.language)))return invalid('Only one business contact; no bulk or extra identifiers.')
  const c=args.data[0]
  return qualityObject(c)&&((keys(c,['email'])&&email(c.email))||(keys(c,['first_name','last_name','company'])&&qualityText(c.first_name)&&qualityText(c.last_name)&&qualityText(c.company)))?[]:invalid('Supply one approved business email or first name, last name and company; no private profile scraping.')
 }
 if(tool==='GOOGLE_ADDRESS_VALIDATION_VALIDATE_ADDRESS'){
  const a=args.address
  return keys(args,['address','enableUspsCass'])&&qualityObject(a)&&keys(a,['addressLines','regionCode','locality','sublocality','administrativeArea','postalCode','sortingCode','revision'])&&Array.isArray(a.addressLines)&&a.addressLines.length>=1&&a.addressLines.length<=3&&a.addressLines.every(v=>qualityText(v,280))&&a.addressLines.join(' ').length<=280&&typeof a.regionCode==='string'&&/^[A-Z]{2}$/.test(a.regionCode)&&Object.entries(a).every(([k,v])=>k==='addressLines'||k==='revision'&&v===0||k!=='revision'&&qualityText(v,100))&&(args.enableUspsCass===undefined||args.enableUspsCass===false||args.enableUspsCass===true&&['US','PR'].includes(a.regionCode))?[]:invalid('Use one complete address with exact country; no occupant, organization, recipient, or session details.')
 }
 if(tool==='REALPHONEVALIDATION_VALIDATE_PHONE_TURBO_V3')return keys(args,['phone','output'])&&typeof args.phone==='string'&&/^[2-9]\d{9}$/.test(args.phone)&&args.output==='json'?[]:invalid('Use one 10-digit US phone number and JSON; never place an API token in arguments.')
 return invalid('Unreviewed verification operation.')
}
export function qualityToolGuidance(slug:string):string{
 const details:Record<string,string>={zerobounce:'One email validation; credits may apply. Balance read does not validate deliverability.',kickbox:'Single email validation or disposable-domain check; status is advisory, not certainty.',dropcontact:'One business email or first and last name plus company; async result may be pending. Use exact returned request ID only. Do not initiate multiple jobs.',google_address_validation:'Validate one existing address with country code. Result may suggest correction, not proof of residence.',realphonevalidation:'US ten-digit numbers only, Turbo V3 structured JSON; connection/type outcome is not identity or consent to contact. Other token-in-arguments variants excluded.'}
 return 'Request approval before disclosing the exact CRM field(s) or consuming provider credits. Use only one authorized record per request. Return provider evidence, uncertainty and timestamp, never guarantee accuracy. No auto-overwrite, no bulk, no fraud/eligibility inference, no outbound message or follow-up contact. '+(details[slug]??'')
}

import {documentedCallingWrites} from './callingToolPolicy'
import {documentedQualityWrites} from './qualityToolPolicy'
import {documentedProspectingWrites} from './prospectingToolPolicy'
import {documentedLegalWrites} from './legalToolPolicy'
import {intentClauses} from '#/genius/intelligence/compoundIntent'
import { integrationNames, pickedApps, apps } from '#/genius/integrations'
import { actionRequest, actionText, scopedActionText } from '#/genius/intelligence/chatAction'
import type { EmailProviderId } from '#/server/integrations/email'
import type { MeetingProvider, Outreach } from './outreach'
import { analyzeSpeechAct, grantsWrite } from '#/genius/intelligence/speechAct'
import { ApiError } from '#/server/http'
import { requestsSchema } from '#/genius/build/requirements'

const MAIL_NATIVE = ['resend', 'sendgrid', 'postmark', 'mailgun'] as const
const MEET_NATIVE: Record<string, MeetingProvider> = { googlemeet: 'google_meet', zoom: 'zoom' }
const MAIL_MCP = new Set(['gmail', 'outlook', 'zoho_mail', 'front', 'resend', 'sendgrid', 'postmark'])
const MEET_MCP = new Set(['googlemeet', 'zoom', 'googlecalendar'])
const SMS_MCP=new Set(['twilio','clicksend','dialpad','ring_central','callrail'])
const BILLING_MCP=new Set(['stripe','paypal','square','razorpay','whop'])
const label = (n: string) => apps.find(a => a.slug === n)?.name ?? n
const explicitMcp = /\b(?:mcp|composio)\b/i
const explicitNative = /\b(?:native|built[ -]?in|original|zedue (?:email|meeting|integration|provider))\b/i
export type ProviderRouting = {
  mcp: string[]
  /** null means the native tool is unavailable for this turn, even if its underlying connector is healthy. */
  nativeMail: EmailProviderId | null
  nativeMeeting: MeetingProvider | null
}

type NarrowCategory='outbound call'|'email verification'|'business contact enrichment'|'business company enrichment'|'US business KYB'
type ImplicitCategory='spreadsheet'|'team chat'|'calendar'
type ExternalCategory='email'|'meeting'|'SMS'|'payment link'|ImplicitCategory|NarrowCategory
const IMPLICIT_POOL:Record<ImplicitCategory,[string[],string]>={
 spreadsheet:[['googlesheets','microsoft_excel','excel','airtable','smartsheet'],'googlesheets'],
 'team chat':[['slack','microsoft_teams','discord','googlechat'],'slack'],
 calendar:[['googlecalendar','outlook','outlook_calendar'],'googlecalendar'],
}
/** an app chosen by the object of the request when no app is named: "add a row to my spreadsheet", "#sales pe bhejo", "kal ki meetings dikhao".
 * A field or module being designed ("a Google Sheets URL field") and a question or comparison never select an app. */
export function implicitCategories(text:string):ImplicitCategory[]{
 if(requestsSchema(text)||/^\s*(?:what|why|how|explain|compare|tell me about|difference between|kya|kaise|kyun)\b/i.test(text))return []
 const out:ImplicitCategory[]=[]
 if(/\b(?:spreadsheet|google sheets?|excel sheet|my sheet|the sheet|sheet mein|sheet me)\b/i.test(text)&&/\b(?:rows?|add|append|update|read|show|list|dikhao|daal\w*|likh\w*|write)\b/i.test(text))out.push('spreadsheet')
 if((/#[a-z][\w-]*/i.test(text)||/\bchannel\b/i.test(text))&&/\b(?:send|post|share|bhej\w*|daal\w*|message|msg)\b/i.test(text))out.push('team chat')
 if(/\b(?:meetings|events|calendar|appointments)\b/i.test(text)&&/\b(?:show|list|dikhao|dekhao|bata\w*|what are|kal ki|aaj ki|today'?s|tomorrow'?s|my)\b/i.test(text)&&!/\b(?:book|schedule|reschedule|cancel|invite|bhej\w*|send)\b/i.test(text))out.push('calendar')
 return out
}
// Exact locally reviewed provider actions, not a claim that a connection has granted access.
// Candidates must remain catalogued and supported by the existing policy.
const narrowCandidates:Record<NarrowCategory,readonly [string,string,Set<string>][]>={
 'outbound call':[
  ['aircall','AIRCALL_START_OUTBOUND_CALL',documentedCallingWrites],['dialpad','DIALPAD_INITIATE_OUTBOUND_CALL_VIA_API',documentedCallingWrites],['ring_central','RING_CENTRAL_RINGEX_CREATE_RING_OUT_CALL',documentedCallingWrites],['callrail','CALLRAIL_CREATE_OUTBOUND_CALL',documentedCallingWrites],
 ],
 'email verification':[['zerobounce','ZEROBOUNCE_VALIDATE_EMAIL',documentedQualityWrites],['kickbox','KICKBOX_SINGLE_VERIFICATION_API',documentedQualityWrites]],
 'business contact enrichment':[['apollo','APOLLO_PEOPLE_ENRICHMENT',documentedProspectingWrites],['hunter','HUNTER_PEOPLE_ENRICHMENT',documentedProspectingWrites],['dropcontact','DROPCONTACT_ENRICH_CONTACTS',documentedQualityWrites]],
 'business company enrichment':[['apollo','APOLLO_ORGANIZATION_ENRICHMENT',documentedProspectingWrites],['hunter','HUNTER_COMPANY_ENRICHMENT',documentedProspectingWrites]],
 'US business KYB':[['enigma','ENIGMA_KYB_VERIFICATION',documentedLegalWrites]],
}
function narrowExternal(t:string):NarrowCategory|undefined{
 // Explicitly exclude bulk, sensitive personal/identity searches, automated decisions and hypothetical advice.
 if(/\b(?:bulk|batch|all|every|everyone|mass|list of|multiple|personal|private email|home address|identity|passport|sanctions|watchlist|screen (?:person|individual)|automat\w*|daily|whenever)\b/i.test(t))return
 const imperative=/^\s*(?:(?:please|kindly|can you|could you)\s+)*(?:dial|call|place|make|verify|validate|check|enrich|run|perform|do)\b/i.test(t)
 if(!imperative)return
 const emails=t.match(/[^\s,;<>()]+@[^\s,;<>()]+\.[a-z]{2,}/gi)??[]
 if(emails.length===1&&/\b(?:verify|validate|check)\b/i.test(t)&&/\b(?:e-?mail|deliverab\w*)\b/i.test(t)&&!/\b(?:field|format|syntax|column)\b/i.test(t))return 'email verification'
 if(/\b(?:kyb|know your business)\b/i.test(t)&&/\b(?:verify|check|run|perform|do)\b/i.test(t)&&/\b(?:US|USA|United States)\b/.test(t)&&/\b(?:company|business|organization)\b/i.test(t))return 'US business KYB'
 if(/\benrich\b/i.test(t)&&/\b(?:business contact|work contact|professional contact)\b/i.test(t))return 'business contact enrichment'
 if(/\benrich\b/i.test(t)&&/\b(?:company|business|organization)\b/i.test(t)&&! /\b(?:contact|person|people|lead)\b/i.test(t))return 'business company enrichment'
 if(/\b(?:dial|call|place|make)\b/i.test(t)&&(/\+[1-9]\d{7,14}\b/.test(t)||/\b(?:phone call|outbound call|dial)\b/i.test(t))&&!/\b(?:meeting|video|function|api|webhook|schedule|book)\b/i.test(t))return 'outbound call'
}
function providerPool(category:ExternalCategory):[Set<string>,string]{
 if(category==='email')return [MAIL_MCP,'gmail']
 if(category==='meeting')return [MEET_MCP,'googlemeet']
 if(category==='SMS')return [SMS_MCP,'twilio']
 if(category==='payment link')return [BILLING_MCP,'stripe']
 if(category in IMPLICIT_POOL){const [slugs,def]=IMPLICIT_POOL[category as ImplicitCategory];return [new Set(slugs),def]}
 const options=narrowCandidates[category as NarrowCategory].filter(([slug,tool,set])=>apps.some(a=>a.slug===slug)&&set.has(tool)).map(([slug])=>slug)
 return [new Set(options),options[0]??'']
}
function externalCategories(message:string):ExternalCategory[]{
  const cats:ExternalCategory[]=[]
  for(const clause of intentClauses(actionText(message))){
    if(clause.conditional||clause.effect==='blocked')continue
    const t=clause.text, speech=analyzeSpeechAct(t)
    const literalPaymentCommand=/^\s*(?:(?:please|kindly)\s+)*(?:create|generate|make)\s+(?:(?:a|the|new)\s+)*(?:payment link|checkout link)\b/i.test(t)
    // A bare imperative may not be a CRM write intent yet; it is sufficient to recommend prerequisites, not to execute.
    const narrow=narrowExternal(t)
    if(narrow){if(!cats.includes(narrow))cats.push(narrow);continue}
    if(/\b(?:verify|validate|check|enrich|screen)\b/i.test(t)&&/\b(?:e-?mail|emails|contact|identity|field|company)\b/i.test(t)&&!/\b(?:send|reply|forward|bhej\w*)\b/i.test(t))continue
    if(!grantsWrite(speech)&&!literalPaymentCommand)continue
    const intent=actionRequest(t)
    const sms=/\b(?:sms|text message)\b/i.test(t)&&/\b(?:send|bhej\w*|karo|kar do|text)\b/i.test(t)
    // Sending an existing payment link via email is email, not a billing mutation.
    const payment=/\b(?:create|generate|make|bana\w*)\b.{0,100}\b(?:payment link|checkout link)\b|\b(?:payment link|checkout link)\b.{0,80}\bbana\w*\b/i.test(t)
    const meeting=intent==='meeting'||/\b(?:create|make|generate|arrange|book|schedule)\b.{0,72}\b(?:video meeting|meeting with|meeting link|google meet|zoom meeting)\b/i.test(t)
    const add=(v:ExternalCategory)=>{if(!cats.includes(v))cats.push(v)}
    if(sms)add('SMS')
    if(payment)add('payment link')
    if(meeting)add('meeting')
    if(intent==='email'&&!sms&&!payment&&!meeting||/\b(?:send|draft|reply|forward)\b.{0,80}\b(?:e-?mail|mail)\b|\b(?:e-?mail|mail)\b.{0,80}\bbhej\w*\b/i.test(t))add('email')
  }
  return cats
}
/** A user-selected @app is always the connected MCP account. Native tools can only be offered after actual connection checks.
 * A native Google Meet connector is not a general Google Calendar connector. Named providers are never substituted silently.
 * For an unqualified send/book, first try the connected native integration, otherwise the sole compatible MCP account. */
export async function routeProviders(message: string, outreach: Outreach | undefined, availableMcp: () => Promise<string[]>): Promise<ProviderRouting | undefined> {
  const picked = pickedApps(message)
  const text = actionText(message)
  const names = [...new Set([...picked, ...integrationNames(text)])]
  const intent = actionRequest(message)
  const speech=analyzeSpeechAct(scopedActionText(message,names),{externalApp:!!names.length})
  if(speech.negated||speech.hypothetical||['ask_how','recommend','reject'].includes(speech.act)||/^\s*(?:if|unless|when|whenever|once|jab|agar)\b/i.test(text))return undefined
  const concrete=grantsWrite(speech)
  const wantsSms=concrete&&/\b(?:sms|text message)\b/i.test(text)&&/\b(?:send|bhej\w*|karo|kar do|text)\b/i.test(text)
  const wantsPayment=concrete&&/\b(?:create|generate|make|bana\w*)\b.{0,100}\b(?:payment link|checkout link)\b|\b(?:payment link|checkout link)\b.{0,80}\bbana\w*\b/i.test(text)
  const wantsMail=intent==='email'&&!wantsSms&&!wantsPayment&&!narrowExternal(text)&&!(/\b(?:verify|validate|check|enrich|screen)\b/i.test(text)&&!/\b(?:send|reply|forward|bhej\w*)\b/i.test(text))
  const wantsMeeting = intent === 'meeting' || (!!intent && /\b(?:create|make|generate|arrange)\b.{0,72}\b(?:video meeting|meeting with|meeting link|google meet|zoom meeting)\b/i.test(text))
  const genericCategories:ExternalCategory[]=names.length?[]:externalCategories(message)
  if(!names.length)for(const c of implicitCategories(text)){
    // "send the report to the sales channel": a channel is a team-chat destination, not an email, unless email is actually named
    if(c==='team chat'&&genericCategories.includes('email')){if(/\be-?mail\b/i.test(text))continue;genericCategories.splice(genericCategories.indexOf('email'),1)}
    if(!genericCategories.includes(c))genericCategories.push(c)
  }
  if(!names.length&&!genericCategories.length&&/\b(?:kyb|know your business)\b/i.test(text)&&/^(?:verify|check|run|perform|do)\b/i.test(text)&&!speech.hypothetical&&!speech.negated)throw new ApiError(409,'provider_ambiguous','Which business and jurisdiction should be verified? The supported Enigma workflow is US business KYB only. Nothing was changed.')
  const route: ProviderRouting = { mcp: [], nativeMail: null, nativeMeeting: null }
  if(!picked.length&&!concrete&&/^\s*(?:what|why|how|explain|compare|tell me about|difference between|kya|kaise|kyun)\b/i.test(text)&&! /\b(?:my|our|mere|meri)\b/i.test(text))return undefined
  if(!picked.length&&!concrete&&speech.route==='conversation'&&!wantsMail&&!wantsMeeting&&!wantsSms&&!wantsPayment&&!genericCategories.length)return undefined
  if(names.length>1&&/\b(?:or|ya|yaa|versus|vs)\b/i.test(text))throw new ApiError(409,'provider_ambiguous',`Which app should I use: ${names.map(label).join(', ')}? Nothing was changed.`)
  const nativeRequested = explicitNative.test(text)
  const mcpRequested = explicitMcp.test(text) || picked.length > 0
  if (nativeRequested && mcpRequested && (wantsMail || wantsMeeting)) throw new ApiError(409, 'provider_ambiguous', 'Choose either the native integration or the MCP connection. Nothing was sent or booked.')
  if (!names.length && !wantsMail && !wantsMeeting && !wantsSms && !wantsPayment && !genericCategories.length) return undefined
  let active: string[] | undefined
  const mcp = async () => active ??= await availableMcp()
  const missing:string[]=[]
  const needConnection=(slugs:string[],message:string)=>new ApiError(409,'not_connected',message,{connectSlugs:slugs})
  const selectMcp = async (name: string) => {
    if (!(await mcp()).includes(name)){if(!missing.includes(name))missing.push(name);return}
    if (!route.mcp.includes(name)) route.mcp.push(name)
  }
  const tryEmail = async (preferred?: EmailProviderId) => {
    const s = await outreach?.emailStatus(preferred)
    if (s?.ok) {
      // Real status always reports provider; the fallback only covers older injected test/adapter contracts.
      const provider = s.provider ?? MAIL_NATIVE.find(p => p.toLowerCase() === s.via.toLowerCase())
      if (provider && (!preferred || provider === preferred)) { route.nativeMail = provider; return true }
    }
    return false
  }
  const tryMeeting = async (preferred?: MeetingProvider) => {
    const s = await outreach?.meetingStatus(preferred)
    if (s?.ok && (!preferred || s.provider === preferred)) { route.nativeMeeting = s.provider; return true }
    return false
  }
  for (const name of names) {
    const nativeMail = wantsMail && MAIL_NATIVE.includes(name as EmailProviderId) && !mcpRequested
    const nativeMeeting = wantsMeeting && MEET_NATIVE[name] && !mcpRequested
    if (nativeMail && await tryEmail(name as EmailProviderId)) continue
    if (nativeMeeting && await tryMeeting(MEET_NATIVE[name])) continue
    if (nativeRequested) throw new ApiError(409, 'not_connected', `The requested native ${label(name)} integration is not connected or does not support this action. Nothing was changed.`)
    await selectMcp(name)
  }
  if(missing.length)throw needConnection(missing,`Connect ${missing.map(label).join(', ')} before this request can run. Nothing was changed.`)
  // Discover every independent external prerequisite before exposing any executable route.
  if(!names.length){
    const categories=genericCategories.length?genericCategories:[...(wantsMail?['email' as const]:[]),...(wantsMeeting?['meeting' as const]:[]),...(wantsSms?['SMS' as const]:[]),...(wantsPayment?['payment link' as const]:[])]
    const ambiguous:string[]=[],recommended:string[]=[],nativeMissing:string[]=[]
    for(const category of categories){
      if(category==='email'&&!mcpRequested&&await tryEmail())continue
      if(category==='meeting'&&!mcpRequested&&await tryMeeting())continue
      if(nativeRequested){nativeMissing.push(category);continue}
      const [pool,def]=providerPool(category)
      if(!def){ambiguous.push(`Which supported app should I use for ${category}?`);continue}
      const opts=[...new Set((await mcp()).filter(a=>pool.has(a)))]
      if(opts.length>1){ambiguous.push(`Which connected ${category} app should I use: ${opts.map(label).join(', ')}?`);continue}
      if(opts.length===1)await selectMcp(opts[0])
      else{missing.push(def);recommended.push(`No ${category} ${category==='email'?'provider':'service'} is connected. I recommend ${label(def)} for this request.`)}
    }
    if(missing.length)throw needConnection([...new Set(missing)],[...recommended,...ambiguous,...nativeMissing.map(c=>`No native ${c} provider is connected.`),'Nothing was changed.'].join(' '))
    if(nativeMissing.length)throw new ApiError(409,'not_connected',`No native ${nativeMissing.join(', ')} provider is connected. Nothing was changed.`)
    if(ambiguous.length)throw new ApiError(409,'provider_ambiguous',ambiguous.join(' ')+' Nothing was changed.')
    // The continuation engine currently binds steps only to provider names explicitly supplied by the user.
    // Do not dispatch a partial generic multi-provider request, native or MCP.
    if(categories.length>1){
      const chosen=[...(route.nativeMail?[`native ${label(route.nativeMail)} (email)`]:[]),...(route.nativeMeeting?[`native ${route.nativeMeeting==='google_meet'?'Google Meet':'Zoom'} (meeting)`]:[]),...route.mcp.map(label)]
      throw new ApiError(409,'provider_ambiguous',`I found ${chosen.join(', ')} for these steps. To review each action safely, send each step separately with its provider named. Nothing was changed.`)
    }
  }
  return route
}

import { apps, integrationNames, pickedApps } from '#/genius/integrations'
import { analyzeSpeechAct, grantsWrite, normalizeMessage } from './speechAct'
import { intentClauses } from './compoundIntent'
import { actionRequest } from './chatAction'
import type { ChatItem } from '#/stores/studioStore'

const resumeWords = /^(?:now|ab|abhi|continue|resume|proceed|go ahead|now do it|ab karo|ab kro|ab kar do|chalo karo)[.!]?$/i
/** A deliberate resume in the original chat, limited to a connection-blocked request with no action card since it.
 * Never called during OAuth; only a new user message can trigger planning again. */
export function blockedConnectionRequest(chat: readonly ChatItem[], latest: string, workspaceId: string): string | undefined {
  if (!resumeWords.test(latest.trim())) return
  let end = chat.length
  if (chat.at(-1)?.kind === 'user' && (chat.at(-1) as Extract<ChatItem,{kind:'user'}>).text === latest) end--
  for (let i=end-1;i>=0;i--) {
    const item=chat[i]
    if(item.kind==='steps')continue
    if(item.kind==='assistant'&&item.connectionWait?.workspaceId===workspaceId) {
      const prior=chat.slice(0,i).reverse().find(c=>c.kind==='user'&&!resumeWords.test(c.text.trim()))
      const request=item.connectionWait.request
      if(prior?.kind==='user' && request.length<=4000&&prior.text.trim()===request.trim())return request
      return
    }
    if(item.kind==='assistant'&&item.appConnect?.workspaceId===workspaceId&&item.appConnect.resumeMessage) {
      const original=item.appConnect.resumeMessage
      const prior=chat.slice(0,i).reverse().find(c=>c.kind==='user')
      // Do not resurrect an older card after a different request, approval or result.
      if(prior?.kind==='user' && prior.text.trim()===original.trim())return original
      return
    }
    if(item.kind==='assistant') continue
    if(item.kind==='user') return
    return
  }
}

const mailApps=new Set(['gmail','outlook','zoho_mail','front','resend','sendgrid','postmark','mailgun'])
const directSend=/^(?:please\s+)?(?:send|swend|bhej\w*)\s+(?:(?:the|an?|them)\s+)?(?:e-?mails?\s+)?(?:directly|direct|seedha|sidha)[.!]?$/i
const mailVerb=/\b(?:send|swend|bhej\w*)\b.{0,90}\b(?:e-?mail|mail)\b|\b(?:e-?mail|mail)\b.{0,90}\b(?:send|bhej\w*|kro|karo)\b/i
const emailCommand=(s:string)=>{
  const speech=analyzeSpeechAct(s)
  if(speech.negated||speech.hypothetical||['ask_how','recommend','reject','recall'].includes(speech.act)||/^\s*(?:how|what|why|if|agar)\b/i.test(s)||/\b(?:do not|don['’]t|never|mat|nahi|nhi)\b/i.test(s))return false
  return actionRequest(s)==='email'||(grantsWrite(speech)&&mailVerb.test(s))||intentClauses(s).some(c=>!c.conditional&&c.effect==='write'&&mailVerb.test(c.text))
}
const addresses=(s:string)=>[...new Set(s.match(/[^\s,;<>()\[\]"']+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/gu)??[])]
type Line={role:'user'|'assistant';text:string}
const lines=(history:string[]):Line[]=>history.flatMap(l=>{const m=/^(user|assistant)\s*:\s*([\s\S]*)$/i.exec(l);return m?[{role:m[1].toLowerCase() as Line['role'],text:m[2]}]:[]})
const choice = (s:string):string|undefined=>{
  const t=normalizeMessage(s).replace(/^[\s@]+|[.!]+$/g,'').trim().replace(/^(?:send|swend|use)\s+(?:it\s+|(?:the )?e-?mail\s+)?(?:via|using|with)\s+/,'')
  const hits=apps.filter(a=>mailApps.has(a.slug)&&[a.name,a.slug,...(a.slug==='outlook'?['Microsoft Outlook']:[])].some(n=>normalizeMessage(n)===t))
  return hits.length===1?hits[0].slug:undefined
}
const unfinished=(text:string)=>/nothing (?:was|has been) (?:changed|sent)|(?:could not|couldn't|cannot|can't|do not have|don't have|not able to|unable to).{0,100}(?:send|tool|find)|\b(?:which|would you|please|what).{0,180}\?/is.test(text)
const completed=(text:string)=>/\b(?:sent successfully|email(?:s)? (?:was|were|has been|have been) sent|successfully sent|ready for your approval|waiting for your approval|approved and applied)\b/i.test(text)

/** Resolve only explicit reply choices, never a generic yes or stale history as write authority.
 * Earlier assistant output provides a choice, but recipient addresses must be grounded in earlier user text.
 * This constructs a new request for review only; provider policy, explicit body, permissions and signature still apply.
 */
export function contextualEmailRequest(latest:string, history:string[], discussOnly=false):string {
  if(discussOnly)return latest
  const provider=choice(latest)
  const direct=directSend.test(latest.trim())
  if(!provider&&!direct)return latest
  const h=lines(history)
  if(h.at(-1)?.role==='user'&&h.at(-1)?.text.trim()===latest.trim())h.pop()
  let priorIndex=h.map(l=>l.role).lastIndexOf('user')
  if(priorIndex<0)return latest
  const repliesAt=(i:number,end:number)=>h.slice(i+1,end).filter(l=>l.role==='assistant').map(l=>l.text).join('\n')
  let end=h.length
  // Switching from Gmail to Resend after a refusal should still refer to the same unresolved send.
  // Stop on any unrelated message, successful operation, or absent refusal.
  for(let n=0;n<3&&priorIndex>=0&&choice(h[priorIndex].text);n++){
    const reply=repliesAt(priorIndex,end)
    if(!unfinished(reply)||completed(reply))return latest
    end=priorIndex;priorIndex=h.slice(0,priorIndex).map(l=>l.role).lastIndexOf('user')
  }
  if(priorIndex<0)return latest
  const prior=h[priorIndex].text, replies=repliesAt(priorIndex,end)
  if(!emailCommand(prior)||!unfinished(replies)||completed(replies))return latest
  // A provider-only reply cannot silently replace a compound workflow with an email.
  if(provider&&!directSend.test(prior.trim())&&/\b(?:then|after that|also|and (?:save|add|create|update|delete|verify|enrich)|phir)\b/i.test(prior))return latest
  const prevDirect=directSend.test(prior.trim())
  // An explicit provider reply may preserve exact recipients of the current send request.
  let targets=addresses(prior)
  let request=prior
  if(!targets.length && (direct||prevDirect)) {
    const earlierIndex=h.slice(0,priorIndex).map(l=>l.role).lastIndexOf('user')
    const offer=prevDirect&&earlierIndex>=0?h.slice(earlierIndex+1,priorIndex).filter(l=>l.role==='assistant').map(l=>l.text).join('\n'):replies
    const source=prevDirect&&earlierIndex>=0?h[earlierIndex].text:prior
    if(!emailCommand(source)||!/\b(?:directly|direct)\b/i.test(offer))return latest
    const offered=addresses(offer)
    const supplied=new Set(h.slice(0,priorIndex+1).filter(l=>l.role==='user').flatMap(l=>addresses(l.text)).map(a=>a.toLowerCase()))
    if(!offered.length||offered.some(a=>!supplied.has(a.toLowerCase())))return latest
    targets=offered
    request=source
  }
  if(direct&&!targets.length)return latest
  // Never copy an earlier provider or CRM mutation into a new direct-send request.
  // The old message remains present in conversation history as context (including its content/topic).
  const chosen=provider??integrationNames(request).filter(a=>mailApps.has(a)).at(-1)
  // Dual native/MCP mail providers keep their original selection semantics.
  // A plain Resend name is resolved by server connection routing; only @/MCP pins MCP.
  const dual=new Set(['resend','sendgrid','postmark','mailgun'])
  const providerRef=(slug:string)=>dual.has(slug)&&!pickedApps(provider?latest:request).includes(slug)&&!/\b(?:mcp|composio)\b/i.test(provider?latest:request)?(apps.find(a=>a.slug===slug)?.name??slug):'@'+slug
  if(targets.length) return `Send email directly to ${targets.join(', ')}${chosen?' via '+providerRef(chosen):''}.\n\nYou asked: Which recipients/provider and email content should I use?\nMy answer: ${latest}`
  if(provider) return `Send the previously requested email via ${providerRef(provider)}.\n\nYou asked: Which email provider should I use?\nMy answer: ${latest}`
  return latest
}

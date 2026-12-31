import { scopedActionText } from './chatAction'
import { analyzeSpeechAct, grantsWrite, normalizeMessage } from './speechAct'
/** Ordered candidate requirements; decomposition is not execution authority. */
export interface IntentClause { text:string; ordinal:number; dependsOn:number[]; effect:'read'|'write'|'blocked'|'unknown'; conditional:boolean }
const START=/^(?:(?:please|kindly|and|aur)\s+)*(?:@[a-z0-9_]+\s+)*(?:find|search|lookup|list|get|show|fetch|read|check|verify|validate|calculate|count|analy[sz]e|summari[sz]e|report|give|create|add|make|build|update|change|edit|set|assign|move|send|reply|notify|post|book|schedule|cancel|delete|remove|archive|copy|sync|transfer|export|import|generate|connect|call|draft|pay|record|log|upload|download|append|publish|comment|forward|complete|resolve|reopen|enroll|restore|trash|untrash|label|pin|do not|don't|never|avoid|if|unless|when|dikhao|batao|dhundo|bhejo|banao|karo|rakho|hatao)\b/i
const END_COMMAND=/(?:\b(?:kar(?: ?do|o| dein|en)|bhej(?:o| do| dein)|bana(?:o| do| dein)|dikha(?:o| do)|bata(?:o| do)|rakho|badlo|hatao|nikalo|nikaalo|gin(?:o| lo))\b|(?:करो|कर दो|भेजो|बनाओ|दिखाओ|रखो|کریں|کر دو|بھیجو|بناؤ|دکھاؤ))/iu
const CONDITIONAL=/^\s*(?:if|unless|provided that|only if|when|whenever|once|agar|jab)\b|^\s*(?:अगर|जब|اگر|جب)/iu
const SEQ=/^(?:\s*(?:,\s*)?(?:and then|then|after that|afterwards|followed by|and finally|finally|aur phir|phir|fir|uske baad|iske baad|us ke baad|is ke baad|uske bad|iske bad|last mein|akhir mein)\s+|\s*(?:,\s*)?(?:اس کے بعد|پھر|उसके बाद|फिर)\s+)/iu
const CONNECT=/^(?:\s*,\s*(?:and\s+|aur\s+)?|\s+(?:and|aur|और|اور|but|lekin|magar|लेकिन|مگر)\s+)/iu
const BRK=/^(?:[;؛\n]+\s*|[.!?؟।]+\s+)/u
export function splitIntentClauses(request:string):string[]{
 const out:string[]=[];let start=0,quote='',depth=0
 const push=(end:number)=>{const text=request.slice(start,end).trim();if(text)out.push(text)}
 for(let i=0;i<request.length;i++){
  const c=request[i],prev=request[i-1],next=request[i+1]
  if(quote){if(c===quote&&prev!=='\\')quote='';continue}
  if(c==='"'||c==='`'||c==='“'||c==='‘'||(c==="'"&&!/[\p{L}\p{N}]/u.test(prev??'')&&/[\p{L}\p{N}]/u.test(next??''))){quote=c==='“'?'”':c==='‘'?'’':c;continue}
  if(c==='('||c==='['||c==='{'){depth++;continue}
  if(c===')'||c===']'||c==='}'){depth=Math.max(0,depth-1);continue}
  if(depth||i>0&&!/\s|[,;؛.!?؟।]/u.test(c))continue
  const rest=request.slice(i),explicit=SEQ.exec(rest),hard=BRK.exec(rest),soft=CONNECT.exec(rest),tail=soft?rest.slice(soft[0].length):''
  const preceding=request.slice(start,i).trim()
  const nextPart=tail.split(/[,;.!?،؛؟।]|\s+(?:and|aur|then|phir)\s+|\s+(?:और|اور|फिर|پھر)\s+/iu)[0]
  const chosen=explicit??hard??(soft&&(START.test(tail)||END_COMMAND.test(preceding)&&END_COMMAND.test(nextPart.slice(0,120)))?soft:null)
  if(!chosen)continue
  // Keep the person's sentence terminator verbatim in delegated instructions, while stripping the separator itself.
  const punctuation=chosen===hard?chosen[0].match(/^[.!?;؛؟।]+/u)?.[0].length??0:0
  push(i+punctuation);start=i+chosen[0].length;i=start-1
 }
 push(request.length)
 return out.slice(0,32)
}
export function intentClauses(request:string, providers:readonly string[]=[]):IntentClause[]{
 let conditionalContext=false
 return splitIntentClauses(request).map((text,i)=>{
  const normalized=normalizeMessage(text),a=analyzeSpeechAct(providers.length?scopedActionText(text,providers):text,{externalApp:!!providers.length})
  const introducesCondition=CONDITIONAL.test(text)||CONDITIONAL.test(normalized)||/\b(?:if|unless|provided that|only if|agar)\b|(?:अगर|اگر)/iu.test(text)
  conditionalContext ||= introducesCondition
  const conditional=conditionalContext
  const effect=a.negated||a.hypothetical||conditional?'blocked':grantsWrite(a)?'write':a.route==='read'||/\b(find|list|show|read|search|lookup|check|verify|validate|calculate|count|report|summary|analyze|analyse|dikhao|batao|nikalo|nikaalo|gino)\b/i.test(normalized)?'read':'unknown'
  return {text,ordinal:i+1,dependsOn:i?[i]:[],effect,conditional}
 })
}

/** A planning outcome, not an execution receipt. Kept on the reply so clarification survives refresh. */
export interface PlanRecovery {
  kind: 'clarify' | 'explain'
  question?: string
  code: string
  status: number
  traceId?:string
  turnId?:string
  requestId?:string
}
export interface RecoveryReply { response: string; recovery: PlanRecovery }

/** Only known pre-approval planning refusals qualify. Authentication, network, storage,
 * actual execution and uncertain external effects are never converted into successful plans. */
export function isPlanRefusal(code: string, status: number): boolean {
  return status===422 && (['no_plan','plan_invalid','proposal_invalid','needs_clarification','nothing_to_change','unsupported_workflow_action','full_access_required'].includes(code) || /^proposal_[a-z_]{1,50}$/.test(code))
}
function clean(text:string):string {
  return text.replace(/\b(?:req|cp|run|rec|mod|field|trace)_[a-z0-9_-]{5,}\b/gi,'').replace(/\b[a-f0-9]{24,}\b/gi,'').replace(/\b(?:https?:\/\/|sk-|ak_|Bearer\s+)[^\s,;]+/gi,'').replace(/\s+/g,' ').trim().slice(0,900)
}
export function planRecovery(code:string,status:number,reason='',revision=false):RecoveryReply {
  const safe=clean(reason).replace(/\s*Nothing was changed\.?$/i,'').trim()
  const still=revision?'Your existing plan is still waiting for review.':'Nothing was changed.'
  let response:string,question:string|undefined
  if(code==='needs_clarification'&&safe){
    const end=safe.lastIndexOf('?')
    response=safe
    if(!revision)question=end>=0?safe.slice(0,end+1):safe
  }else if(code==='nothing_to_change'){
    response=safe||'The requested changes are already in place. There is nothing else for me to apply.'
  }else if(code==='unsupported_workflow_action'){
    response=safe||'I can help plan the supported parts, but this workflow action is not available. We can choose another action or connection.'
  }else if(code==='full_access_required'){
    response='This change needs Full Access. Switch to Full Access in the message box, then ask me again. You will still review the change before it runs.'
  }else if(revision){
    response=code==='no_plan'?'I could not tell what to change in the plan. Which part should I edit, and what should it look like?':'I could not prepare a valid revision. Tell me which part of the existing plan you want to change, and I can try again.'
  }else if(code==='no_plan'){
    question='Which module, record, field or other part should I change, and what should the result be?'
    response='I couldn’t prepare a reviewable change from this request. '+question
  }else{
    question='Can you clarify the exact item to change and the result you expect?'
    response='I couldn’t prepare a valid change for review. '+question
  }
  return {response:response+' '+still,recovery:{kind:question?'clarify':'explain',...(question?{question}:{}),code,status}}
}

/** Normal conversational copy for transport or provider errors. Keep real actionable
 * explanations, but never surface provider payloads or stack traces in the chat. */
export function humanFailureText(text:string,kind:string,code?:string,status?:number):string {
  if(code&&status!==undefined&&isPlanRefusal(code,status))return planRecovery(code,status,text).response
  const internal=/\b(?:[A-Z]{3,}_[A-Z_]{3,}|(?:req|cp|run|rec|mod|field|trace)_[a-z0-9_-]{5,}|[a-f0-9]{24,}|(?:HTTP|status)\s*[45]\d\d|trace id|request id|stack trace|TypeError|SyntaxError|ECONNRESET|ENOTFOUND|Bearer\s+|sk-[a-z0-9_-]{10,}|ak_[a-z0-9_-]{10,})\b/i
  if(text.trim()&&!internal.test(text)&&!/^\s*[{[]/.test(text)&&text.length<=1600)return text
  switch(kind){
    case 'forbidden':return 'I don’t have the necessary permission for this in your workspace. Ask your workspace administrator to review your access.'
    case 'session_expired':return 'Your session expired. Sign in again and send the request once more.'
    case 'network':case 'interrupted':return 'I lost the connection before I could finish. Check your connection and try again.'
    case 'rate_limited':return 'I need a moment before I can handle another request. Please try again shortly.'
    case 'setup_required':return 'This feature needs to be configured before I can use it. Ask your workspace administrator to check the setup.'
    case 'ai_provider':case 'timeout':return 'I couldn’t finish the reply right now. Try again, or split the request into smaller steps.'
    case 'validation':return 'I couldn’t use the information as provided. Can you tell me exactly which item you want to work with, and what result you expect?'
    case 'conflict':return 'Something changed while I was working. Check the latest state before requesting the change again.'
    default:return 'I ran into a problem before I could confirm the result. Check any pending action before trying again.'
  }
}

import { describe, expect, it, vi } from 'vitest'
import { ConfirmationAuthority, CONFIRM_TTL_MS } from '#/genius/turn/confirmation'
import { MemoryIdempotency } from '#/genius/turn/idempotency'
import { withAnswer } from '#/genius/intelligence/chatAction'
import { recipientAddress, RECIPIENT_CONTEXT_MARK } from '#/genius/intelligence/recipientReply'
import { clarifyRecipient, exactMcpEmailRecipient, explicitEmailRecipients, findEmailRecipient, resumeRecipient } from '#/server/genius/recipientEnrichment'
import type { CrmRepository } from '#/server/crm/repository'
import type { CrmModuleRow, CrmRecordRow } from '#/lib/crm/types'

const ws='ws_example', actor='user_example', thread='thread_1', original='Send a welcome email to Abdullah in Candidates'
const module = (): CrmModuleRow => ({ id:'candidates', workspaceId:ws, name:'Candidates', version:1, fields:[{id:'name',name:'name',label:'Name',type:'shortText'},{id:'email',name:'email',label:'Email',type:'email'}], kind:'custom',order:0,createdAt:'',updatedAt:'',deletedAt:null })
const row = (): CrmRecordRow => ({ id:'record_a', workspaceId:ws, moduleId:'candidates', version:1, data:{name:'Abdullah Baloch'}, meta:{}, archived:false, deletedAt:null, createdBy:null,updatedBy:null,createdAt:'',updatedAt:'' })
function fixture() {
  const m=module(), r=row()
  const repo={
    snapshot:async()=>({modules:[m]}),
    queryRecords:async()=>({records:[r],total:1}),
    getRecord:async()=>r,
    getModule:async()=>m,
    myFieldAccess:vi.fn(async()=>({} as Record<string,'edit'|'view'|'hidden'>|null)),
  }
  let now=100_000
  const confirm=new ConfirmationAuthority({secret:'unit-test-signing-secret-not-an-actual-secret',store:new MemoryIdempotency(),now:()=>now})
  const scope={confirm,threadId:thread}
  const repoAs=repo as unknown as CrmRepository
  const start=async()=>{
    const lookup=await findEmailRecipient(repoAs,ws,original)
    if(lookup.kind!=='found')throw Error('fixture recipient missing')
    const c=await clarifyRecipient(scope,actor,ws,original,lookup.recipient)
    return withAnswer(original,c.question,'aisha.p@zedue.com')+RECIPIENT_CONTEXT_MARK+c.recipientContext
  }
  return {m,r,repo,repoAs,scope,start,advance:()=>{now+=CONFIRM_TTL_MS+1}}
}

describe('recipient context is not execution authority',()=>{
  it('is actor, workspace, thread, request and version bound', async()=>{
    const f=fixture(), text=await f.start()
    const resumed=await resumeRecipient(f.repoAs,f.scope,actor,ws,text)
    expect(resumed?.recipient.row.id).toBe('record_a')
    expect(resumed?.address).toBe('aisha.p@zedue.com')
    expect(resumed?.recipient.saveField?.id).toBe('email')
    expect(resumed?.clean).not.toContain(RECIPIENT_CONTEXT_MARK)
    await expect(resumeRecipient(f.repoAs,f.scope,'other_actor',ws,text)).rejects.toMatchObject({code:'recipient_context_stale'})
    await expect(resumeRecipient(f.repoAs,f.scope,actor,'other_workspace',text)).rejects.toMatchObject({code:'recipient_context_stale'})
    await expect(resumeRecipient(f.repoAs,{...f.scope,threadId:'other_thread'},actor,ws,text)).rejects.toMatchObject({code:'recipient_context_stale'})
    await expect(resumeRecipient(f.repoAs,f.scope,actor,ws,text.replace(original,'Send a cancellation email to Abdullah in Candidates'))).rejects.toMatchObject({code:'recipient_context_stale'})
    f.m.version++
    await expect(resumeRecipient(f.repoAs,f.scope,actor,ws,text)).rejects.toMatchObject({code:'recipient_context_stale'})
  })
  it('rejects expired and malformed proofs and never treats bare addresses as authority',async()=>{
    const f=fixture(), text=await f.start()
    await expect(resumeRecipient(f.repoAs,f.scope,actor,ws,'aisha.p@zedue.com')).resolves.toBeUndefined()
    await expect(resumeRecipient(f.repoAs,f.scope,actor,ws,text.slice(0,-10)+'abcdef')).rejects.toMatchObject({code:'recipient_context_stale'})
    f.advance()
    await expect(resumeRecipient(f.repoAs,f.scope,actor,ws,text)).rejects.toMatchObject({code:'recipient_context_stale'})
  })
  it('does not use or propose saving hidden fields or fields without verified access',async()=>{
    const f=fixture();f.r.data.email='hidden@company.com'
    for(const access of [{email:'hidden' as const},null]){
      f.repo.myFieldAccess.mockResolvedValue(access)
      const got=await findEmailRecipient(f.repoAs,ws,original)
      expect(got.kind).toBe('found')
      if(got.kind==='found'){expect(got.recipient.email).toBeUndefined();expect(got.recipient.saveField).toBeUndefined()}
    }
  })
  it('refuses an earlier proof if the field stopped being editable',async()=>{
    const f=fixture(), text=await f.start()
    f.repo.myFieldAccess.mockResolvedValue({email:'view'})
    await expect(resumeRecipient(f.repoAs,f.scope,actor,ws,text)).rejects.toMatchObject({code:'recipient_context_stale'})
  })
  it('extracts the recipient before an article and email purpose, rather than treating purpose as part of the name',async()=>{
    const f=fixture();f.r.data.email='known@company.com'
    for(const text of ['Send Abdullah Baloch a welcome email','Send Abdullah Baloch an onboarding follow-up email','Send a welcome email to Abdullah Baloch']){
      const got=await findEmailRecipient(f.repoAs,ws,text)
      expect(got.kind,text).toBe('found')
      if(got.kind==='found')expect(got.recipient.email).toBe('known@company.com')
    }
  })
  it('does not overwrite an existing valid address with a fresh clarification',async()=>{
    const f=fixture();f.r.data.email='known@company.com'
    const got=await findEmailRecipient(f.repoAs,ws,original)
    expect(got.kind).toBe('found')
    if(got.kind==='found'){expect(got.recipient.email).toBe('known@company.com');expect(got.recipient.saveField).toBeUndefined()}
  })
})

describe('exact direct email destination',()=>{
  for(const address of ['aisha.p@zedue.com','Email: aisha.p@zedue.com','uski email aisha.p@zedue.com hai']) it('recognizes one address: '+address,()=>expect(recipientAddress(address)).toBe('aisha.p@zedue.com'))
  for(const address of ['aisha.p@zedue.com and someone@company.com','Use this for another person: aisha.p@zedue.com','aisha.p@zedue.com but send to other@company.com','yes','aisha@zedue','aisha@zedue.com <b@x.com>']) it('refuses ambiguous input: '+address,()=>expect(recipientAddress(address)).toBeUndefined())
  it('binds Gmail and known provider send schemas, rejects new recipients and extra CC/BCC',()=>{
    const a='aisha.p@zedue.com'
    expect(exactMcpEmailRecipient('GMAIL_SEND_EMAIL',{recipient_email:a,subject:'Hi',body:'Text'},a)).toBe(true)
    expect(exactMcpEmailRecipient('OUTLOOK_SEND_EMAIL',{message:{toRecipients:[{emailAddress:{address:a}}]}},a)).toBe(true)
    expect(exactMcpEmailRecipient('ZOHO_MAIL_MESSAGES_SEND_EMAIL',{toAddress:a},a)).toBe(true)
    expect(exactMcpEmailRecipient('FRONT_SEND_MESSAGE',{to:[a]},a)).toBe(true)
    for(const x of [{recipient_email:'other@company.com'},{to:[a,'b@x.com']},{to:a,bcc:'other@company.com'},{to:a,cc_emails:['other@company.com']},{to:a,cc:'' ,recipient_email:a}])expect(exactMcpEmailRecipient('GMAIL_SEND_EMAIL',x,a)).toBe(false)
    expect(exactMcpEmailRecipient('GMAIL_FORWARD_MESSAGE',{to:a},a)).toBe(false)
  })
})

describe('explicit direct email recipient sets',()=>{
  const to=['a@company.com','b@company.com','c@company.com']
  it('requires an exact To list; addresses mentioned in copy are not extra targets',()=>{
    expect(explicitEmailRecipients('Send a welcome email to a@company.com, b@company.com and c@company.com via Gmail')).toEqual(to)
    expect(explicitEmailRecipients('Send email to a@company.com about b@company.com')).toEqual([])
    expect(explicitEmailRecipients('Send Ali an email about b@company.com')).toEqual([])
    expect(explicitEmailRecipients('Send email to a@company.com that pricing is ready')).toEqual(['a@company.com'])
  })
  it('shows only the exact approved recipient set, including provider comma-string encoding',()=>{
    expect(exactMcpEmailRecipient('RESEND_SEND_EMAIL',{to,subject:'Hi',text:'Hello'},to)).toBe(true)
    expect(exactMcpEmailRecipient('GMAIL_SEND_EMAIL',{recipient_email:to.join(', ')},to)).toBe(true)
    expect(exactMcpEmailRecipient('RESEND_SEND_EMAIL',{to:to.slice(1)},to)).toBe(false)
    expect(exactMcpEmailRecipient('RESEND_SEND_EMAIL',{to:[...to,'extra@company.com']},to)).toBe(false)
    expect(exactMcpEmailRecipient('RESEND_SEND_EMAIL',{to,bcc:['hidden@company.com']},to)).toBe(false)
    expect(exactMcpEmailRecipient('GMAIL_SEND_EMAIL',{to:[to[0],to[0],to[1]]},to)).toBe(false)
  })
})

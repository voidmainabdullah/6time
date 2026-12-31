import {describe,it,expect} from 'vitest'
import { contextualEmailRequest,blockedConnectionRequest } from '#/genius/intelligence/conversationContinuity'
import { stickyApps } from '#/genius/integrations'
import { assembleTurnContext } from '#/genius/turn/context'
import { turnWriteAuthority } from '#/genius/intelligence/authority'
import { actionText } from '#/genius/intelligence/chatAction'
import type { ChatItem } from '#/stores/studioStore'

const prior=[
 'user: add record to HubSpot contacts\nfirst@acme.org name: First\nsecond@acme.org name: Second\nthird@acme.org name: Third',
 'assistant: I could not verify whether the provider completed this action.',
 'user: Get emails of First Second Third from HubSpot and send them fired email via Gmail',
 'assistant: I could not find these records. Would you like me to send the email directly to the addresses you provided (first@acme.org, second@acme.org, third@acme.org)? Please tell me what the message should say. Nothing was changed.',
]
describe('conversation continuity at model routing',()=>{
 it('preserves all user-grounded recipients and selected provider when selecting direct email',()=>{
  const r=contextualEmailRequest('send email directly',prior)
  expect(r).toContain('Send email directly to first@acme.org, second@acme.org, third@acme.org via @gmail')
  expect(turnWriteAuthority(actionText(r),{externalApp:true}).allowed).toBe(true)
  expect(r).not.toContain('add record')
 })
 it('handles standalone provider selection and switches provider without reviving HubSpot',()=>{
  const h=[...prior,'user: send email directly','assistant: I could not find a connected-app tool that can do that. Nothing was changed.']
  expect(contextualEmailRequest('Gmail',h)).toContain('first@acme.org, second@acme.org, third@acme.org via @gmail')
  const r=contextualEmailRequest('send via Resend',h)
  expect(r).toContain('via Resend');expect(r).not.toContain('@gmail')
  expect(contextualEmailRequest('swend via Resend',[...h,'user: Gmail','assistant: I do not have a tool to send emails via Gmail. Nothing was changed.'])).toContain('first@acme.org, second@acme.org, third@acme.org via Resend')
 })
 it('does not grant authority from assistant-only addresses, unrelated context or read-only mode',()=>{
  expect(contextualEmailRequest('send email directly',prior.map(l=>l.replace(/first@acme.org name: First/,'First')))).toBe('send email directly')
  expect(contextualEmailRequest('Gmail',[...prior,'user: what is a CRM?','assistant: A CRM helps manage contacts.'])).toBe('Gmail')
  expect(contextualEmailRequest('Gmail',prior,true)).toBe('Gmail')
  expect(contextualEmailRequest('Gmail',['user: send email to first@acme.org','assistant: Email was sent successfully.'])).toBe('Gmail')
  expect(contextualEmailRequest('yes',prior)).toBe('yes')
  for(const original of ['Do not send an email to first@acme.org','How can I send email to first@acme.org?','If I send email to first@acme.org, what happens?'])expect(contextualEmailRequest('Gmail',['user: '+original,'assistant: Which tool should I use? Nothing was changed.'])).toBe('Gmail')
 })
 it('does not inherit stale providers for unrelated requests',()=>{
  expect(stickyApps('create a new module',['user: @hubspot find Ali'])).toBe('create a new module')
  expect(stickyApps('change his name to Ali',['user: @hubspot find Abdullah','assistant: Found Abdullah'])).toBe('change his name to Ali @hubspot')
  expect(stickyApps('change his name to Ali',['user: @hubspot find Abdullah','assistant: Found Abdullah','user: what is a pipeline?'])).toBe('change his name to Ali')
 })
 it('retains recent user turns even when workspace schema and memory are large',()=>{
  const c=assembleTurnContext({principal:{kind:'user',id:'u',permissions:[]},history:prior, schema:{modules:Array.from({length:60},(_,i)=>({id:'m'+i,name:'Module '+i,fields:Array.from({length:40},(_,j)=>({id:'f'+j,label:'Long Field '+j,type:'text'}))}))},extra:[{source:'memory',priority:90,trust:'memory',text:'x'.repeat(10000)}]})
  expect(c.history).toContain(prior[2]);expect(c.history).toContain(prior[0]);expect(c.tokens).toBeLessThanOrEqual(6000)
 })
 it('resumes only latest blocked request on explicit now, and never old cards',()=>{
  const request='Find HubSpot contacts and send email via Gmail'
  const chat:ChatItem[]=[{id:'u',kind:'user',text:request},{id:'a',kind:'assistant',text:'Connect Gmail',appConnect:{workspaceId:'w',slug:'gmail',resumeMessage:request}}]
  expect(blockedConnectionRequest(chat,'now','w')).toBe(request)
  expect(blockedConnectionRequest(chat,'hello','w')).toBeUndefined()
  expect(blockedConnectionRequest(chat,'now','other')).toBeUndefined()
  expect(blockedConnectionRequest([...chat,{id:'u2',kind:'user',text:'Find a new record'}],'now','w')).toBeUndefined()
 })
})

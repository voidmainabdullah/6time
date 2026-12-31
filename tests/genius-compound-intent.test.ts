import {describe,it,expect} from 'vitest'
import {understand} from '#/genius/salesRule/intent'
import {splitIntentClauses} from '#/genius/intelligence/compoundIntent'
import {decompose} from '#/genius/core/decompose'
import {verifyRoute} from '#/genius/core/strategy'
import {initialCrossApp,signCrossApp,checkCrossApp,acceptedCrossApp,followupState,chainComplete} from '#/server/genius/crossAppContinuation'
import {ConfirmationAuthority} from '#/genius/turn/confirmation'
import {MemoryIdempotency} from '#/genius/turn/idempotency'
const scope=()=>({principalId:'p',workspaceId:'w',confirm:new ConfirmationAuthority({secret:'synthetic-signing-key-012345678901234567890',store:new MemoryIdempotency()})})
describe('complex intent requirements, independent development cases',()=>{
 it.each([
 ['Find deal D1 in HubSpot then update deal D1 in HubSpot and create contact C1 in Salesforce',['search','record','record']],
 ['Show my invoices then calculate the total; generate a report',['read','calculate','report']],
 ['Book a meeting in Zoom then send an email using Outlook',['meeting','email']],
 ['Create a dashboard then add a workflow and verify the flows',['dashboard','workflow','verify']],
 ['Gmail se email bhejo phir Zoom meeting schedule karo',['email','meeting']],
 ['Show records in Salesforce फिर create a dashboard',['read','dashboard']],
 ['Find a contact in HubSpot پھر update contact C2 in Salesforce',['search','record']],
 ])('retains order in %s',(prompt,kinds)=>{const u=understand(prompt);expect(u.tasks.map(t=>t.kind)).toEqual(kinds);expect(u.tasks.map(t=>t.dependsOn)).toEqual(kinds.map((_,i)=>i?[`intent_${i}`]:[]))})
 it('recognizes weekday recurrence and separates verb-final calculation and negated payment clauses',()=>{
  expect(understand('Each Monday get the open deals and notify my team in Slack.').mode).toBe('recurring')
  expect(initialCrossApp('Each Monday get the open deals in HubSpot and notify my team in Slack.')).toBeUndefined()
  expect(splitIntentClauses('Deals ka total nikalo aur dashboard me chart banao.')).toHaveLength(2)
  const u=understand('Pehle Stripe ka data dikhao magar payment link create mat karo.')
  expect(u.tasks).toHaveLength(2);expect(u.tasks[1].effect).toBe('blocked')
 })
 it('keeps quoted text, literal comma data, decimals, and object list intact',()=>{
  expect(splitIntentClauses('Send "Please check, then reply" to Ali; create a record for USD 50,000.25')).toHaveLength(2)
  expect(splitIntentClauses('Create Accounts, Contacts and Deals modules')).toHaveLength(1)
 })
 it('keeps non-write or unsafe clauses blocked, rather than upgrades to executable commands',()=>{
  expect(initialCrossApp('Show HubSpot deals then do not send email via Gmail')).toBeUndefined()
  expect(initialCrossApp('Read HubSpot contact then update contact only if the user agrees')).toBeUndefined()
  expect(initialCrossApp('What would happen if I update HubSpot then send Gmail?')).toBeUndefined()
  expect(initialCrossApp('Every day list HubSpot deals then post a report to Slack')).toBeUndefined()
 })
 it('catalog provider expansion and repeated specialist requirements are retained',()=>{
  expect(understand('List files in Box then create a task in Asana').provider).toEqual(expect.arrayContaining(['box','asana']))
  expect(decompose('Create an Accounts module then create a Deals module')[0]?.instruction).toMatch(/Accounts[\s\S]*Deals/)
  expect(verifyRoute('Build both',[{agent:'schema',instruction:'Create Accounts'}],['schema.manage','workflows.manage'],decompose('Create Accounts module then create an automation that reminds owners'))?.map(t=>t.agent)).toEqual(['schema','automation'])
  expect(verifyRoute('Create Accounts then Create Deals',[{agent:'schema',instruction:'Create Accounts'},{agent:'schema',instruction:'Create Deals'}],['schema.manage'])?.[0].instruction).toMatch(/Accounts[\s\S]*Deals/)
 })
 it('same provider and same tool distinct explicit actions require independent approvals, cap and fingerprint stay binding',async()=>{
  const s=scope(),prompt='Update deal D1 in HubSpot then update deal D2 in HubSpot'
  const state=initialCrossApp(prompt);expect(state).toBeTruthy()
  const a={server:'cp_fixture',tool:'HUBSPOT_UPDATE_DEAL',arguments:{id:'D1',stage:'won'}},b={...a,arguments:{id:'D2',stage:'lost'}}
  const one=await signCrossApp(s,state!,a);await checkCrossApp(s,one,a,'one')
  const done=acceptedCrossApp(a,{ok:true,write:true,result:JSON.stringify({success:true,data:{id:'D1'}})})!
  const next=followupState(state!,done)
  await expect(signCrossApp(s,next,a)).rejects.toThrow(/duplicate/i)
  const two=await signCrossApp(s,next,b);await checkCrossApp(s,two,b,'two')
  await expect(checkCrossApp(s,two,b,'two-again')).rejects.toThrow()
  const final=followupState(next,acceptedCrossApp(b,{ok:true,write:true,result:JSON.stringify({success:true,data:{id:'D2'}})})!)
  expect(chainComplete(final)).toBe(true)
  await expect(signCrossApp(s,final,{...a,arguments:{id:'D3'}})).rejects.toThrow(/review limit/i)
 })
 it('rejects a different argument set for a repeated tool when user requested a different next provider',async()=>{
  const s=scope(),state=initialCrossApp('Update deal D1 in HubSpot then update contact C1 in Salesforce')!
  const a={server:'cp_fixture',tool:'HUBSPOT_UPDATE_DEAL',arguments:{id:'D1'}}
  const next=followupState(state,acceptedCrossApp(a,{ok:true,write:true,result:JSON.stringify({success:true,id:'D1'})})!)
  await expect(signCrossApp(s,next,{...a,arguments:{id:'D2'}})).rejects.toThrow(/duplicate/i)
 })
})

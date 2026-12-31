import {describe, expect,it,vi} from 'vitest'
import {classifyTurn} from '#/genius/intelligence/conversationGate'
import {actionRequest} from '#/genius/intelligence/chatAction'
import {decompose} from '#/genius/core/decompose'
import {workLane} from '#/server/genius/chatLane'
import {classifyCapability} from '#/genius/plan/capabilities'
import {withNoChangeNote,claimsCompletion} from '#/genius/intelligence/claims'
import {requestsWorkflowDefinition,splitWorkflowLimitations} from '#/genius/intelligence/workflowIntent'
import {route} from '#/genius/turn/router'
import {handleGeniusExecute,type ExecuteDeps} from '#/server/genius/execute'
import {proposeOps,type WorkspaceShape} from '#/server/genius/propose'
import {semanticIssues} from '#/server/genius/semanticCheck'
import {matchTrigger,planAction,idempotencyKey} from '#/genius/workflow/core'
import {limitsIn} from '#/genius/build/planView'
import type {SchemaOp} from '#/server/genius/schemaOps'

const mixed='When a candidate is created, send them a welcome email through Gmail. When a candidate’s Stage changes to Hired, create an Event Lead containing the candidate’s name, email and phone.'
const transition='When a candidate’s Stage changes to Hired, create an Event Lead containing the candidate’s name, email and phone.'
const shape:WorkspaceShape={modules:[
 {id:'candidates',name:'Candidates',fields:[{id:'candidate-name',label:'Name',type:'shortText'},{id:'candidate-email',label:'Email',type:'email'},{id:'candidate-phone',label:'Phone',type:'phone'},{id:'stage',label:'Stage',type:'dropdown',options:[{id:'shortlist',label:'Shortlisted'},{id:'hired',label:'Hired'}]}]},
 {id:'event_leads',name:'Event Leads',fields:[{id:'lead_name',label:'Lead Name',type:'shortText'},{id:'email',label:'Email',type:'email'},{id:'phone',label:'Phone',type:'phone'}]},
]}
const workflow:SchemaOp={id:'hire_flow',op:'workflow.create',workflow:{id:'hired_event_lead',name:'Create Event Lead on Hire',moduleId:'candidates',trigger:{type:'status_changed',fieldId:'stage',value:'hired'},conditions:[],actions:[{id:'map',type:'create_record',moduleId:'event_leads',values:{lead_name:'{{candidate-name}}',email:'{{candidate-email}}',phone:'{{candidate-phone}}'}}]}}

describe('future CRM rules are planning, not immediate provider actions',()=>{
 it.each([mixed,'Automatically send a welcome email whenever a candidate is created.', 'Jab bhi candidate create ho welcome email bhejo aur jab stage Hired ho Event Leads mein record add karo', 'Create 2 automations: welcome email for new Candidates, and when Stage changes to Hired create Event Lead.'])('routes future work and keeps each trigger: %s',(request)=>{
   expect(requestsWorkflowDefinition(request)).toBe(true)
   expect(classifyTurn(request).mutating).toBe(true)
   expect(actionRequest(request)).toBeNull()
   expect(workLane({text:request})).toBe('MUTATE')
   expect(classifyCapability(request,{mutating:true,kind:'compound'})).toBeUndefined()
   expect(decompose(request).map(x=>x.agent)).toEqual(['automation'])
   const caps=['crm.ask','studio.propose'].map(id=>({id,surfaces:['studio'],textEntry:id==='studio.propose'}))
   const registry={get:(id:string)=>caps.find(c=>c.id===id),visible:()=>caps} as never
   expect(route(registry,{surface:'studio',workspaceId:'ws',input:{type:'text',text:request}} as never).capability.id).toBe('studio.propose')
   expect(workLane({text:request,discussOnly:true})).toBeNull()
 })
 it.each(['How can I send a welcome email whenever a candidate is created?','When a candidate is created, do not send an email.','Email Ali the report through Gmail now.'])('does not treat a question/prohibition/one-off as a rule: %s',request=>expect(requestsWorkflowDefinition(request)).toBe(false))
 it('separates unsupported future delivery from independently supported record creation',()=>{
   const scope=splitWorkflowLimitations(mixed)
   expect(scope.limitations).toHaveLength(1)
   expect(scope.limitations[0]).toContain('Future email delivery')
   expect(scope.request).toContain('Stage changes to Hired')
   expect(scope.request).toContain('create an Event Lead')
   expect(scope.request).not.toContain('welcome email')
   expect(splitWorkflowLimitations(transition)).toEqual({request:expect.stringContaining('Event Lead'),limitations:[]})
   expect(limitsIn(transition,{workflows:true})).not.toContainEqual(expect.stringContaining('cannot send email'))
 })
 it('real execute entry returns a partial approval card, never an immediate send or prose-only workaround',async()=>{
   const propose=vi.fn(async(request:string)=> {
     expect(request).toContain('Stage changes to Hired')
     expect(request).not.toContain('welcome email')
     return [workflow]
   })
   const dep={repo:{snapshot:async()=>shape},userId:'u',grants:{},secret:'x'.repeat(40),hasModules:true,knownNames:['Candidates','Event Leads'],answer:vi.fn(async()=>{throw Error('Unexpected prose') }),propose,runtime:{wanted:'inline'}} as unknown as ExecuteDeps
   const out=await handleGeniusExecute(dep,{workspaceId:'ws',request:mixed,fullAccess:true})
   expect(out.lifecycle).toBe('awaiting_approval')
   expect(out.ops?.map(x=>x.op)).toEqual(['workflow.create'])
   expect(out.plan?.limitations.join(' ')).toContain('Future email delivery')
   expect(out.plan?.workflows?.[0]?.trigger).toMatch(/Stage changes.*Hired/)
   expect(propose).toHaveBeenCalledTimes(1)
   await expect(handleGeniusExecute(dep,{workspaceId:'ws',request:'Automatically send a welcome email whenever a candidate is created.',fullAccess:true})).rejects.toMatchObject({code:'unsupported_workflow_action'})
   expect(propose).toHaveBeenCalledTimes(1)
 })
 it('validates the actual source field and Hired option, rejects fabricated mapping',()=>{
   expect(semanticIssues([workflow],shape.modules as never)).toEqual([])
   const wrong=structuredClone(workflow)
   if(wrong.op!=='workflow.create')throw Error('fixture')
   wrong.workflow.trigger.value='not-an-option'
   wrong.workflow.actions[0].values={email:'{{invented-field}}'}
   expect(semanticIssues([wrong],shape.modules as never).map(x=>x.message).join(' ')).toMatch(/unknown option.*invented-field/)
 })
 it('transition does not repeat on unrelated updates while already hired; maps exact source IDs',()=>{
   if(workflow.op!=='workflow.create')throw Error('fixture')
   const record={id:'r1',moduleId:'candidates',updatedAt:'2026-12-30T00:01:00Z',data:{stage:'hired','candidate-name':'Example Candidate','candidate-email':'candidate@example.test','candidate-phone':'+15550102030'}}
   const previous={...record,data:{...record.data,stage:'shortlist'}}
   const event={type:'updated',record,previous,eventId:'transition-1'} as never
   expect(matchTrigger(workflow.workflow as never,event).ok).toBe(true)
   expect(matchTrigger(workflow.workflow as never,{...event as object,previous:record} as never).ok).toBe(false)
   expect(idempotencyKey(workflow.workflow as never,event)).toBe(idempotencyKey(workflow.workflow as never,event))
   const result=planAction({modules:shape.modules.map(m=>({...m,fields:m.fields.map(f=>({...f,name:f.id}))})),records:[],users:[],now:new Date('2026-12-30')} as never,workflow.workflow.actions[0] as never,record as never)
   expect(result.ok).toBe(true)
   expect(result.effect).toMatchObject({kind:'create',moduleId:'event_leads',data:{lead_name:'Example Candidate',email:'candidate@example.test',phone:'+15550102030'}})
 })
 it('repairs one model prose response into typed JSON; bounded failure otherwise',async()=>{
   const model=vi.fn().mockResolvedValueOnce({content:'I would create that workflow.'}).mockResolvedValueOnce({content:JSON.stringify([workflow])})
   expect(await proposeOps({request:transition,shape,model})).toMatchObject([{op:'workflow.create',id:'hire_flow'}])
   expect(model).toHaveBeenCalledTimes(2)
   const fail=vi.fn(async()=>({content:'Prose only'}))
   await expect(proposeOps({request:transition,shape,model:fail})).rejects.toMatchObject({code:'proposal_invalid'})
   expect(fail).toHaveBeenCalledTimes(2)
 })
})

describe('status truth',()=>{
 it.each(['When a record is created, send a welcome email.', '*   **Trigger:** When a new record is created in the Candidates module.', 'If a record is created, notify the owner.', 'When a record is created, a task will be created.'])('trigger condition is not completion: %s',text=>{
  expect(claimsCompletion(text)).toBe(false);expect(withNoChangeNote(text,false)).toBe(text)
 })
 it('independent execution claim requires actual evidence',()=>{
   const text='When a record is created, notify the owner. I have created this automation.'
   expect(claimsCompletion(text)).toBe(true)
   expect(withNoChangeNote(text,false)).toContain('Nothing was created or changed in this turn.')
   expect(withNoChangeNote(text,false)).not.toContain('send it as an instruction')
   expect(withNoChangeNote(text,true)).toBe(text)
 })
})

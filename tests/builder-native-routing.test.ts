import {describe,it,expect,vi} from 'vitest'
import {nativeSchemaDirective} from '#/genius/intelligence/schemaIntent'
import {classifyTurn} from '#/genius/intelligence/conversationGate'
import {route} from '#/genius/turn/router'
import {buildRegistry} from '#/server/genius/turn'
import {turnEvents} from '#/server/genius/fastPath'
import {withoutPhantomApproval} from '#/genius/intelligence/claims'
import {formCreateDoc,mergeFormDoc,validateFormFields} from '#/server/genius/formPlan'
import { foldOps, plannedShape } from '#/genius/build/revise'
import type { SchemaOp } from '#/server/genius/schemaOps'
import {appObject} from '#/crm/sync/shape'
const messages=[
 'Add a Candidates relationship field to the Companies module',
 'Companies mein Candidates relationship field add krdo',
 'Can you create an application form for Candidates?',
 'Add a Google Calendar URL field to Companies',
 'Create a new module named Candidates',
 'Rename the Candidates form to Job Application',
]
describe('native builder from the actual chat entry point',()=>{
  const ctx={repo:{},userId:'user',config:{ai:{apiKey:'k'}}} as never
  const registry=buildRegistry({ctx,workspaceId:'w',snapshot:{modules:[]}})
  const env=(text:string,discussOnly=false)=>({surface:'studio',workspaceId:'w',input:{type:'text',text,discussOnly}}) as const
  it.each(messages)('routes %s to the structured planner, not the tool-less answer',async text=>{
    expect(nativeSchemaDirective(text)).toBe(true)
    expect(classifyTurn(text).mutating).toBe(true)
    expect(route(registry,env(text)).capability.id).toBe('studio.propose')
    const classify=vi.fn(async()=> 'CHAT' as const)
    const handle=vi.fn(async()=>({output:{lifecycle:'awaiting_approval',ops:[{}]},turnId:'t',traceId:'t',kind:'schema_change',capability:'studio.propose',replayed:false}) as never)
    const events=[];for await(const e of turnEvents(ctx,env(text),{classify,handle}))events.push(e)
    expect(classify).not.toHaveBeenCalled()
    expect(events.at(-1)?.t).toBe('result')
    expect(handle).toHaveBeenCalledTimes(1)
  })
  it.each(['How do I create a relationship field?', 'Do not add a field to Companies', 'Add a candidate to the Candidates module','Update the status field of Ali to Active','@hubspot add a custom field','Add a custom field in HubSpot','In HubSpot create a custom field','Use Salesforce to create a custom field','Send an email about the candidate form'])('keeps other intent separate: %s',text=>expect(nativeSchemaDirective(text)).toBe(false))
  it('keeps read only read only',()=>expect(classifyTurn(messages[0],{discussOnly:true}).mutating).toBe(false))
  it('does not announce nonexistent approvals',()=>{
    const fake="I've proposed adding a Candidates relationship field to Companies. It's waiting for your approval."
    expect(withoutPhantomApproval(fake,false)).toContain('could not prepare an actual approval card')
    expect(withoutPhantomApproval(fake,true)).toBe(fake)
    const general='You can add a relationship field after approval.'
    expect(withoutPhantomApproval(general,false)).toBe(general)
  })
})
describe('form contract',()=>{
 const fields=[{id:'name',label:'Name',required:true,type:'shortText'},{id:'email',type:'email'},{id:'total',type:'formula'}]
 const form={id:'intake',moduleId:'candidates',name:'Intake',fieldIds:['name','email'],sections:[{id:'basic',title:'Basic information',columns:2,items:[{fieldId:'name'},{fieldId:'email'}]}]}
 it('retains exact sections and rejects unsafe or inconsistent shapes',()=>{
   const doc=formCreateDoc(form);validateFormFields(doc,fields)
   expect(appObject('form',doc).sections).toEqual(form.sections)
   expect(()=>formCreateDoc({...form,fieldIds:['email']})).toThrow('disagree')
   expect(()=>formCreateDoc({...form,published:true})).toThrow('privately')
   expect(()=>validateFormFields({fieldIds:['name','name']},fields)).toThrow('more than once')
   expect(()=>validateFormFields({fieldIds:['name','total']},fields)).toThrow('not editable')
   expect(()=>validateFormFields({fieldIds:['email']},fields)).toThrow('required')
   expect(()=>validateFormFields({fieldIds:['name','wrong']},fields)).toThrow('does not exist')
 })
 it('edits layout, preserves untouched settings and protects parent identity',()=>{
   const old=appObject('form',formCreateDoc(form))
   const next=mergeFormDoc(old,{fieldIds:['name'],public:{thankYouTitle:'Thanks'}})
   expect(next.sections[0].items).toEqual([{fieldId:'name'}])
   expect(next.public.enabled).toBe(false)
   expect(next.public.thankYouTitle).toBe('Thanks')
   expect(next.moduleId).toBe('candidates')
   expect(()=>mergeFormDoc(old,{moduleId:'wrong'})).toThrow('unsupported')
 })
 it('a pending form amendment preserves the actual form identity and updates its field list without an extra form',()=>{
   const ops:SchemaOp[]=[{id:'create_form',op:'form.create',form}]
   expect(plannedShape({modules:[]},ops).objects?.[0]).toMatchObject({id:'intake',fieldIds:['name','email']})
   const delta:SchemaOp[]=[{id:'edit',op:'object.update',kind:'form',objectId:'intake',patch:{sections:[{id:'new',title:'Name',columns:1,items:[{fieldId:'name'}]}]}}]
   const revised=foldOps(ops,delta)
   expect(revised.ops).toHaveLength(1)
   expect(revised.ops[0]).toMatchObject({form:{id:'intake',fieldIds:['name'],sections:[{id:'new'}]}})
 })

})

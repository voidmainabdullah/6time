import { describe, expect, it } from 'vitest'
import { SalesDefinition, readPage, renderArguments } from '#/genius/salesRule/definition'
const raw={lineageId:'00000000-0000-4000-8000-000000000001',rule:{pipelineId:'p',currency:'USD',minAmountExclusive:'50000',activatedAtMs:0,settleWindowMs:60000,reps:['a'],timeZone:'UTC'},portalId:'cp_hub',
 source:{server:'cp_hub',tool:'HUBSPOT_SEARCH_DEALS',arguments:{from:'$fromMs',to:'$toMs',cursor:'$cursor'},rowsPath:'results',nextCursorPath:'cursor',fields:{id:'id',pipelineId:'pipeline',createdAtMs:'time',amount:'amount',currency:'currency',eligibleContactIds:'contacts',ownerId:'owner'}},
 actions:[{kind:'assign',binding:{server:'cp_hub',tool:'HUBSPOT_UPDATE_DEAL',arguments:{id:'$dealId',owner:'$ownerId'}},dependsOn:[]}],reportHour:17,expiresAt:'2030-01-01T00:00:00Z',limits:{perRun:1,perDay:5}}
describe('structured recurring definition',()=>{
 it('requires exact private CRM bindings and defaults to no external writes',()=>{
  const d=SalesDefinition.parse(raw);expect(d.externalWrites).toBe(false)
  expect(SalesDefinition.safeParse({...raw,source:{...raw.source,server:'cp_other'}}).success).toBe(false)
  expect(SalesDefinition.safeParse({...raw,source:{...raw.source,arguments:{}}}).success).toBe(false)
  expect(SalesDefinition.safeParse({...raw,actions:[{...raw.actions[0],binding:{...raw.actions[0].binding,arguments:{id:'some-other-deal',owner:'a'}}}]}).success).toBe(false)
 })
 it('rejects wrong provider page shape and duplicate deal IDs',()=>{
  const d=SalesDefinition.parse(raw),deal={id:'1',pipeline:'p',time:'1000',amount:'60000',currency:'USD',contacts:['c','c']}
  expect(readPage(d,{results:[deal,deal],cursor:10})).toEqual({rows:[{id:'1',pipelineId:'p',createdAtMs:1000,amount:'60000',currency:'USD',eligibleContactIds:['c'],ownerId:null}],next:'10'})
  expect(()=>readPage(d,{results:[{id:'1'}]})).toThrow(/creation time/)
 })
 it('renders whole-value placeholders without executing strings or prototype accesses',()=>{
  expect(renderArguments({id:'$dealId',literal:'hello $dealId'},{dealId:'42'})).toEqual({id:'42',literal:'hello $dealId'})
  expect(()=>renderArguments({id:'$secret'},{})).toThrow(/Unresolved/)
  expect(()=>renderArguments(JSON.parse('{"__proto__":{"polluted":true}}'),{})).toThrow(/Invalid/)
 })
})

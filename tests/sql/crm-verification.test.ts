import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestDb, pgError, type Query, type TestDb } from './harness'
import { drainVerification } from '#/server/verification/service'
import { vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { ServerConfig } from '#/server/env'

const rpc = async (q: Query, fn: string, ...args: unknown[]) => (await q<{ r: any }>(`select public.${fn}(${args.map((_, i) => '$' + (i+1)).join(',')}) as r`, args))[0].r
const json = JSON.stringify

describe('durable CRM verification on Postgres', () => {
 let db: TestDb, alice: string, bob: string, ws: string
 const admin = (f: (q: Query) => Promise<any>) => db.as('service_role', f)
 const actor = (f: (q: Query) => Promise<any>) => db.as({user:alice}, f)
 const status = (recordId:string,fieldId='email',who=alice) => admin(q=>rpc(q,'crm_verification_status',ws,who,json([{recordId,fieldId}])))
 const write = (op:string,id:string,data:any=null) => actor(async q=>rpc(q,'crm_record_write',ws,op,id,'companies',data===null?null:json(data),null,op==='create'?null:(await rpc(q,'crm_get_record',ws,id)).version,null))
 const claim = (id:number|null=null) => admin(q=>q<any>('select * from public.crm_verification_claim(8,$1)',[id]))
 const enqueue = (record:string, field='email', provider:string|null=null) => admin(q=>rpc(q,'crm_verification_enqueue',ws,record,field,alice,provider,false))
 beforeAll(async()=>{
  db=await createTestDb()
  alice=await db.addUser('alice@example.com');bob=await db.addUser('bob@example.com')
  ws=await actor(q=>rpc(q,'crm_ensure_personal_workspace','ws_verify','Home'))
  await actor(q=>rpc(q,'crm_module_upsert',ws,json({id:'companies',name:'Companies',kind:'entity',fields:[{id:'name',label:'Name',type:'shortText'},{id:'email',label:'Email',type:'email'},{id:'url',label:'Website',type:'website'},{id:'private',label:'Internal email',type:'email',sensitive:true},{id:'linkedinId',label:'LinkedIn Organization ID',type:'shortText'},{id:'otherId',label:'Other ID',type:'shortText'}]}),null))
 },120000)
 afterAll(async()=>db?.close())
 it('automatically queues typed, nonsensitive values on real record write, without third-party opt-in',async()=>{
  await write('create','first',{name:'Example Inc',email:'a@example.com',url:'example.com',private:'secret@example.com'})
  const rows=await admin(q=>q<any>('select provider,kind,field_id from crm_verification_jobs order by field_id'))
  expect(rows).toEqual([{provider:'zedue',kind:'email',field_id:'email'},{provider:'zedue',kind:'company',field_id:'name'},{provider:'zedue',kind:'website',field_id:'url'}])
  expect(await status('first','private')).toEqual([])
  expect(await status('first','email',bob)).toEqual([])
  expect((await status('first'))[0].status).toBe('pending')
 })
 it('denies raw tables and service-only impersonation RPCs to authenticated users',async()=>{
  expect((await pgError(actor(q=>q('select * from crm_verification_jobs')))).code).toBe('42501')
  expect((await pgError(actor(q=>rpc(q,'crm_verification_status',ws,alice,'[]')))).code).toBe('42501')
 })
 it('deduplicates manual checks and commits only exact current claim token',async()=>{
  const id=await enqueue('first')
  expect(await enqueue('first')).toBe(id)
  const [j]=await claim(id)
  expect(await claim(id)).toEqual([])
  expect(await admin(q=>rpc(q,'crm_verification_current',id,j.claim_token))).toBe(true)
  expect(await admin(q=>rpc(q,'crm_verification_finish',id,'00000000-0000-4000-8000-000000000099',json({status:'verified',detail:'fake'})))).toBe(false)
  expect(await admin(q=>rpc(q,'crm_verification_finish',id,j.claim_token,json({status:'domain_valid',detail:'MX exists'})))).toBe(true)
  expect((await status('first'))[0]).toMatchObject({status:'domain_valid',value:'a@example.com'})
 })
 it('clears stale results and rejects stale in-flight writes on record edit',async()=>{
  await write('update','first',{email:'b@example.com'})
  const id=await enqueue('first');const [j]=await claim(id)
  await write('update','first',{email:'c@example.com'})
  expect(await admin(q=>rpc(q,'crm_verification_current',id,j.claim_token))).toBe(false)
  expect(await admin(q=>rpc(q,'crm_verification_finish',id,j.claim_token,json({status:'verified',detail:'stale'})))).toBe(false)
  expect((await status('first'))[0]).toMatchObject({status:'pending',value:'c@example.com'})
 })
 it('requires explicit external opt-in and never retries expired paid dispatch',async()=>{
  expect(await enqueue('first','email','hunter')).toBe(null)
  await admin(q=>q("insert into crm_verification_preferences(workspace_id,actor_id,kind,provider,automatic,account_id) values($1,$2,'email','hunter',false,'cp_fixture')",[ws,alice]))
  await write('create','manual',{email:'manual@example.com'})
  expect((await status('manual'))[0].provider).toBe('zedue')
  const id=await enqueue('manual','email','hunter')
  const [j]=await claim(id);expect(j.provider).toBe('hunter')
  await admin(q=>q("update crm_verification_jobs set lease_until=now()-interval '1 second' where id=$1",[id]))
  expect(await claim(id)).toEqual([])
  expect((await status('manual'))[0]).toMatchObject({status:'unknown',provider:'hunter'})
  expect(await enqueue('manual','email','hunter')).toBe(id)
  expect(await claim(id)).toEqual([])
 })
 it('automatically queues explicitly enabled providers with a hard user-wide daily budget',async()=>{
  await admin(q=>q("update crm_verification_preferences set automatic=true where workspace_id=$1 and actor_id=$2",[ws,alice]))
  await write('create','limited',{email:'limited@example.com'})
  const id=await enqueue('limited','email','hunter')
  await admin(q=>q("update crm_verification_quota set count=25 where actor_id=$1",[alice]))
  expect(await claim(id)).toEqual([])
  expect((await status('limited'))[0]).toMatchObject({status:'unknown',provider:'hunter',detail:'Daily provider verification limit reached.'})
 })
 it('does not dispatch an automatic paid check after opt-out or account replacement',async()=>{
  await write('create','optout',{email:'optout@example.com'})
  const [{id}]=await admin(q=>q<any>("select id from crm_verification_jobs where record_id='optout' and provider='hunter'"))
  await admin(q=>q("update crm_verification_preferences set automatic=false where workspace_id=$1 and actor_id=$2",[ws,alice]))
  expect(await claim(id)).toEqual([])
  const [row]=await admin(q=>q<any>('select state from crm_verification_jobs where id=$1',[id]))
  expect(row.state).toBe('cancelled')
  const manual=await enqueue('optout','email','hunter')
  await admin(q=>q("update crm_verification_preferences set account_id='cp_replacement' where workspace_id=$1 and actor_id=$2",[ws,alice]))
  expect(await claim(manual)).toEqual([])
 })
 it('uses the real worker entrypoint and preserves the whole bounded raster result',async()=>{
  await write('create','worker',{url:'example.com'})
  const id=await enqueue('worker','url','zedue')
  const uri='data:image/png;base64,'+'A'.repeat(4096)
  const native=vi.fn(async()=>({status:'verified' as const,detail:'Synthetic website response',faviconUrl:uri}))
  const external=vi.fn(async()=>({status:'unknown' as const,detail:'External must not be called'}))
  const fake={
   rpc: async(fn:string,args:Record<string,unknown>)=>{
    try {
     const keys=Object.keys(args)
     const params=keys.map(k=>typeof args[k]==='object'&&args[k]!==null?json(args[k]):args[k])
     const bindings=keys.map((k,i)=>k+' => $'+(i+1)).join(',')
     const rows=await admin(q=>q<any>(fn==='crm_verification_claim'?'select * from public.'+fn+'('+bindings+')':'select public.'+fn+'('+bindings+') as r',params))
     return {data:fn==='crm_verification_claim'?rows:rows[0]?.r,error:null}
    } catch(e) {return {data:null,error:e}}
   }
  } as unknown as SupabaseClient
  expect(await drainVerification(fake,{} as ServerConfig,id,undefined,{native,external})).toEqual({claimed:1,finished:1})
  expect(native).toHaveBeenCalledOnce()
  expect(external).not.toHaveBeenCalled()
  expect((await status('worker','url'))[0]).toMatchObject({status:'verified',faviconUrl:uri})
  expect(await drainVerification(fake,{} as ServerConfig,id,undefined,{native,external})).toEqual({claimed:0,finished:0})
 })
 it('binds only an exact explicitly identified LinkedIn company ID and invalidates on change',async()=>{
  await write('create','li',{name:'Company A',linkedinId:'urn:li:organization:1234',otherId:'9876'})
  expect(await admin(q=>rpc(q,'crm_verification_input',ws,'li','name',alice))).toMatchObject({companyUrl:'1234'})
  await write('update','li',{linkedinId:'5678'})
  expect(await admin(q=>rpc(q,'crm_verification_input',ws,'li','name',alice))).toMatchObject({companyUrl:'5678'})
  await write('update','li',{url:'https://www.linkedin.com/company/9999'})
  expect(await admin(q=>rpc(q,'crm_verification_input',ws,'li','name',alice))).toMatchObject({companyUrl:''})
 })
 it('revokes pending jobs on deletion',async()=>{
  await write('delete','limited')
  expect(await status('limited')).toEqual([])
 })
})

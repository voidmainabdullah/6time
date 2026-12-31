import {afterAll,beforeAll,describe,expect,it} from 'vitest'
import {createTestDb,rpcClient,type TestDb} from './harness'
import {CrmRepository} from '#/server/crm/repository'
const ws='summary_ws', digest1='a'.repeat(64),digest2='b'.repeat(64)
let db:TestDb,owner:string,other:string,outsider:string
let admin:ReturnType<typeof rpcClient>,repo:CrmRepository
const args=(user=owner,kind='dashboard',resource='local_dashboard',digest=digest1)=>({p_workspace:ws,p_user:user,p_kind:kind,p_resource:resource,p_digest:digest})
const claim=async(a=args())=>{const r=await admin.rpc('genius_summary_claim',a);expect(r.error).toBeNull();return r.data as {state:string;lease?:string;answer?:string}}
const settle=async(a:ReturnType<typeof args>,lease:string,p_answer:string|null)=>{const r=await admin.rpc('genius_summary_settle',{...a,p_lease:lease,p_answer});expect(r.error).toBeNull();return r.data}
describe('durable private summary cache with real embedded PostgreSQL',()=>{
 beforeAll(async()=>{db=await createTestDb();owner=await db.addUser('owner@fixture.local');other=await db.addUser('member@fixture.local');outsider=await db.addUser('other@fixture.local');admin=rpcClient(db,'service_role');repo=new CrmRepository(rpcClient(db,{user:owner}));await repo.ensurePersonalWorkspace(ws,'Summary');await repo.upsertModule(ws,{id:'m',name:'Deals',fields:[{id:'stage',label:'Stage',type:'shortText'}]},null);await db.q(`insert into public.workspace_members(workspace_id,user_id,role) values($1,$2,'viewer')`,[ws,other])},120000)
 afterAll(async()=>db?.close())
 it('single-flight claim, one stored result, identical exact data reuses it, changed data misses',async()=>{
   const a=args(),first=await claim(a);expect(first.state).toBe('claimed');expect((await claim(a)).state).toBe('busy')
   expect(await settle(a,first.lease!,'This dashboard has 3 deals.')).toBe(true)
   expect(await claim(a)).toMatchObject({state:'hit',answer:'This dashboard has 3 deals.'})
   const b=args(owner,'dashboard','local_dashboard',digest2),changed=await claim(b);expect(changed.state).toBe('claimed')
   expect(await settle(a,first.lease!,'outdated')).toBe(false)
   expect(await settle(b,changed.lease!,'This dashboard has 4 deals.')).toBe(true)
   expect(await claim(b)).toMatchObject({state:'hit',answer:'This dashboard has 4 deals.'})
 })
 it('same workspace other viewer gets separate claim; outsider cannot get answer',async()=>{
   expect((await claim(args(other))).state).toBe('claimed')
   expect((await claim(args(outsider))).state).toBe('denied')
   expect((await rpcClient(db,{user:other}).rpc('genius_summary_claim',args(owner))).error?.code).toBe('42501')
   await expect(db.as({user:other},q=>q('select * from public.genius_summary_cache'))).rejects.toThrow(/permission denied/i)
 })
 it('role or field-access revocation changes version, membership revocation denies; no old response leaks',async()=>{
   const a=args(other,'dashboard','private_dash'),c=await claim(a);expect(c.state).toBe('claimed');await settle(a,c.lease!,'Private viewer summary.')
   expect((await claim(a)).state).toBe('hit')
   await db.q(`update public.workspace_members set field_access='{"m":{"stage":"hidden"}}' where workspace_id=$1 and user_id=$2`,[ws,other])
   const x=await claim(a);expect(x.state).toBe('claimed');expect(x.answer).toBeUndefined()
   await db.q(`update public.workspace_members set status='suspended' where workspace_id=$1 and user_id=$2`,[ws,other])
   expect((await claim(a)).state).toBe('denied');expect(await settle(a,x.lease!,'Must not be saved')).toBe(false)
 })
 it('record summaries isolate by viewer and invalidate on record version or denied ownership',async()=>{
   await repo.createRecord(ws,{id:'rec_summary',moduleId:'m',data:{stage:'Open'}})
   const a=args(owner,'record','rec_summary'),first=await claim(a);expect(first.state).toBe('claimed');await settle(a,first.lease!,'The stage is Open.');expect((await claim(a)).answer).toBe('The stage is Open.')
   await db.q(`update public.crm_records set version=version+1 where workspace_id=$1 and id='rec_summary'`,[ws]);const updated=await claim(a);expect(updated.state).toBe('claimed');await settle(a,updated.lease!,'Record changed.')
   await db.q(`update public.workspace_members set status='active',field_access='{}' where workspace_id=$1 and user_id=$2`,[ws,other]);const b=args(other,'record','rec_summary'),viewer=await claim(b);expect(viewer.state).toBe('claimed');await settle(b,viewer.lease!,'Viewer summary.')
   await db.q(`update public.crm_modules set def=def||'{"recordScope":{"viewer":"own"}}'::jsonb,version=version+1 where workspace_id=$1 and id='m'`,[ws]);expect((await claim(b)).state).toBe('denied');expect((await claim(a)).state).toBe('claimed')
 })
 it('unsynced record does not persist; failed generation releases lease; schema changes invalidate cache',async()=>{
   expect((await claim(args(owner,'record','missing'))).state).toBe('uncached')
   const a=args(owner,'dashboard','error_board'),c=await claim(a);expect(c.state).toBe('claimed');await settle(a,c.lease!,null);const next=await claim(a);expect(next.state).toBe('claimed');await settle(a,next.lease!,'Saved summary.')
   await db.q(`update public.crm_modules set version=version+1 where workspace_id=$1 and id='m'`,[ws]);expect((await claim(a)).state).toBe('claimed')
 })
})

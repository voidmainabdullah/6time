import {beforeAll,afterAll,expect,it} from 'vitest'
import {createTestDb,type TestDb,pgError} from './harness'
let db:TestDb,owner:string,member:string,other:string,ws:string
const recipient='+12025550101'
const digest='a'.repeat(64)
beforeAll(async()=>{
 db=await createTestDb(); owner=await db.addUser('owner@example.com');member=await db.addUser('member@example.com');other=await db.addUser('other@example.com')
 ws=(await db.as({user:owner},q=>q<{r:string}>(`select crm_ensure_personal_workspace('receiptws','Receipt test') r`)))[0].r
 await db.as({user:owner},async q=>{
  await q('select crm_module_upsert($1,$2,null)',[ws,JSON.stringify({id:'contacts',name:'Contacts',recordScope:{role_member:'own'},fields:[{id:'phone',label:'Phone',name:'phone',type:'phone'}]})])
  await q('select crm_record_write($1,$2,$3,$4,$5,null,null,null)',[ws,'create','record1','contacts',JSON.stringify({phone:recipient})])
  await q('select crm_member_upsert($1,$2,$3,null,null)',[ws,member,'member'])
 })
},120000)
afterAll(async()=>db?.close())
const binding=(who:string,r=recipient)=>db.as({user:who},async q=>(await q<{r:boolean}>('select crm_provider_record_binding($1,$2,$3,$4,$5) r',[ws,'contacts','record1',r,'twilio']))[0].r)
const history=(who:string)=>db.as({user:who},async q=>(await q<{r:any[]}>('select crm_record_provider_activity($1,$2,$3) r',[ws,'contacts','record1']))[0].r)
it('verifies exact receipt scope, current recipient and write permission',async()=>{
 expect(await binding(owner)).toBe(true);expect(await binding(owner,'+12025550102')).toBe(false)
 expect(await binding(member)).toBe(false);expect(await binding(other)).toBe(false)
})
it('server-only writes; immutable approval ID, actor receipt read, cross workspace and record ACL',async()=>{
 await db.as('service_role',q=>q(`insert into genius_mcp_receipts(approval_digest,workspace_id,user_id,toolkit,tool,state,module_id,record_id) values($1,$2,$3,'twilio','TWILIO_SEND_SMS','dispatching','contacts','record1')`,[digest,ws,owner]))
 expect((await history(owner))[0].state).toBe('dispatching')
 expect((await pgError(history(member))).message).toContain('record_not_found')
 expect((await pgError(history(other))).message).toContain('record_not_found')
 expect((await pgError(db.as({user:owner},q=>q('select * from genius_mcp_receipts')))).code).toBe('42501')
 expect((await pgError(db.as({user:owner},q=>q(`insert into genius_mcp_receipts(approval_digest,workspace_id,user_id,toolkit,tool,state,module_id,record_id) values($1,$2,$3,'twilio','TWILIO_SEND_SMS','accepted','contacts','record1')`,['b'.repeat(64),ws,owner])))).code).toBe('42501')
 expect((await pgError(db.as({user:owner},q=>q(`update genius_mcp_receipts set state='accepted' where approval_digest=$1`,[digest])))).code).toBe('42501')
 expect((await pgError(db.as('service_role',q=>q(`insert into genius_mcp_receipts(approval_digest,workspace_id,user_id,toolkit,tool,state,module_id,record_id) values($1,$2,$3,'twilio','TWILIO_SEND_SMS','accepted','contacts','record1')`,[digest,ws,owner])))).code).toBe('23505')
 await db.as('service_role',q=>q(`update genius_mcp_receipts set state='unknown' where approval_digest=$1`,[digest]))
 expect((await history(owner))[0].state).toBe('unknown')

})

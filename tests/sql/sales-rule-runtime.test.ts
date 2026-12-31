import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestDb, type TestDb } from './harness'
describe('transactional sales rule runtime',()=>{
 let db:TestDb,user:string
 beforeAll(async()=>{db=await createTestDb();user=await db.addUser('rule@example.test')},120000)
 afterAll(async()=>{await db?.close()})
 it('atomically activates, claims, stores facts, fences leases and enforces caps',async()=>{
  const d={rule:{activatedAtMs:1000}},digest='a'.repeat(64)
  const [a]=await db.q<{r:{id:string}}>(`select genius_sales_activate('ws','lineage',$1,$2,$3,'portal','{"perRun":1,"perDay":2,"tools":["t"]}',now()+interval '1 day') as r`,[JSON.stringify(d),digest,user])
  const gid=a.r.id
  const [c]=await db.q<{r:{grant_id:string;lease:string;watermark_ms:number}[]}>(`select genius_sales_claim(array['ws'],1) as r`)
  expect(c.r[0].grant_id).toBe(gid)
  const lease=c.r[0].lease
  const now=Number(c.r[0].watermark_ms)+10000
  const args=[gid,lease,JSON.stringify([{id:'d',createdAtMs:now-1000}]),now,now+1]
  expect((await db.q<{ok:boolean}>('select genius_sales_store_poll($1,$2,$3,$4,$5) as ok',args))[0].ok).toBe(true)
  expect((await db.q<{ok:boolean}>('select genius_sales_store_poll($1,$2,$3,$4,$5) as ok',[gid,'00000000-0000-4000-8000-000000000000',args[2],3000,3001]))[0].ok).toBe(false)
  const reserve=async(key:string,run:string,ws='ws')=>(await db.q<{r:string}>('select genius_sales_reserve($1,$2,$3,$4,$5,$6,$7,$8) as r',[gid,lease,key,ws,'portal',digest,'t',run]))[0].r
  expect(await reserve('key1','run1')).toBe('ok')
  expect(await reserve('key1','run1')).toBe('already_reserved')
  expect(await reserve('key2','run1')).toBe('run_limit')
  expect(await reserve('key2','run2')).toBe('ok')
  expect(await reserve('key3','run3')).toBe('daily_limit')
  expect(await reserve('key3','run3','other')).toBe('not_active')
  await db.q("update genius_workflow_grants set status='revoked' where id=$1",[gid])
  expect(await reserve('key3','run3')).toBe('not_active')
 },30000)
 it('denies authenticated users direct access to rule storage',async()=>{
  await expect(db.as({user},q=>q('select * from genius_sales_runtime'))).rejects.toThrow()
 })
})

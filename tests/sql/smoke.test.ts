import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestDb, migrationFiles, type TestDb } from './harness'

let db: TestDb
beforeAll(async () => {
  db = await createTestDb()
}, 120_000)
afterAll(async () => db?.close())

describe('every migration applies on a real Postgres (PGlite)', () => {
  it('applies all files in order', async () => {
    const rows = await db.q<{ n: number }>(`select count(*)::int as n from pg_tables where schemaname = 'public'`)
    expect(rows[0].n).toBeGreaterThan(40)
    expect(migrationFiles().length).toBeGreaterThan(15)
  })
  it('reserves an approval once and keeps receipts private',async()=>{
    const id=await db.addUser('receipt@example.org')
    const insert="insert into public.genius_mcp_receipts(approval_digest,user_id,workspace_id,toolkit,tool,state) values(repeat('a',64),$1,'ws','hubspot','HUBSPOT_CREATE_TASK','dispatching')"
    await db.as('service_role',q=>q(insert,[id]))
    await expect(db.as('service_role',q=>q(insert,[id]))).rejects.toThrow()
    await expect(db.as({user:id},q=>q('select * from public.genius_mcp_receipts'))).rejects.toThrow()
    await expect(db.as('anon',q=>q(insert,[id]))).rejects.toThrow()
  })
  it('signed-in requests see auth.uid()', async () => {
    const id = await db.addUser('smoke@example.com')
    const r = await db.as({ user: id }, (q) => q<{ uid: string }>(`select auth.uid()::text as uid`))
    expect(r[0].uid).toBe(id)
  })
})

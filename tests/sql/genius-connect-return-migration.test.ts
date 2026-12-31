import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { createTestDb, pgError, rpcClient, type TestDb } from './harness'
import { CrmRepository } from '#/server/crm/repository'

describe('1110 connect-return persistence and rollback', () => {
  let db: TestDb, owner: string, stranger: string
  const ws = 'connect_return_ws'
  const hash = (c: string) => c.repeat(64)
  beforeAll(async () => {
    db = await createTestDb({upTo: '1110_genius_connect_returns.sql'})
    owner = await db.addUser('connect-owner@fixture.test')
    stranger = await db.addUser('connect-other@fixture.test')
    await new CrmRepository(rpcClient(db,{user:owner})).ensurePersonalWorkspace(ws, 'Connect return')
  }, 120_000)
  afterAll(async () => db?.close())
  const insert = (h: string, expires = '2099-01-01') => db.as('service_role', q => q(
    'insert into genius_connect_returns(ref_hash,workspace_id,user_id,thread_id,provider,message,expires_at) values($1,$2,$3,$4,$5,$6,$7) returning ref_hash',
    [h,ws,owner,'thread_1','gmail','Send a welcome note',expires]))
  it('service can save and inspect the row; anonymous and authenticated cannot read or modify it', async () => {
    expect(await insert(hash('a'))).toEqual([{ref_hash:hash('a')}])
    expect(await db.as('service_role',q=>q('select thread_id,provider from genius_connect_returns where ref_hash=$1',[hash('a')]))).toEqual([{thread_id:'thread_1',provider:'gmail'}])
    for(const who of ['anon',{user:owner},{user:stranger}] as const) {
      expect((await pgError(db.as(who,q=>q('select * from genius_connect_returns')))).code).toBe('42501')
      expect((await pgError(db.as(who,q=>q('update genius_connect_returns set claimed_at=now()')))).code).toBe('42501')
    }
  })
  it('rejects malformed references and supports a single atomic claim; cancelled and expired rows cannot be claimed',async()=>{
    expect((await pgError(insert('not-a-hash'))).code).toBe('23514')
    await insert(hash('b'));await insert(hash('c'),'2000-01-01')
    await db.as('service_role',q=>q('update genius_connect_returns set cancelled_at=now() where ref_hash=$1',[hash('b')]))
    const claim=(h:string)=>db.as('service_role',q=>q('update genius_connect_returns set claimed_at=now() where ref_hash=$1 and claimed_at is null and cancelled_at is null and expires_at>now() returning ref_hash',[h]))
    // The embedded PGlite connection serializes transactions; this is the exact server update predicate.
    expect((await claim(hash('a'))).length).toBe(1)
    expect((await claim(hash('a'))).length).toBe(0)
    expect((await claim(hash('b'))).length).toBe(0)
    expect((await claim(hash('c'))).length).toBe(0)
  })
  it('rollback removes only the additive table and reapply restores it',async()=>{
    await db.pg.exec(readFileSync('supabase/rollback/1110_genius_connect_returns.down.sql','utf8'))
    expect(await db.q("select to_regclass('public.genius_connect_returns') as name")).toEqual([{name:null}])
    expect(await db.q('select id from workspaces where id=$1',[ws])).toEqual([{id:ws}])
    await db.pg.exec(readFileSync('supabase/migrations/1110_genius_connect_returns.sql','utf8'))
    expect(await insert(hash('d'))).toEqual([{ref_hash:hash('d')}])
  })
})

import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync, cpSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Ctx } from '#/server/context'
import { rpcClient, type TestDb } from './harness'

/**
 * SIMULATED object storage: files in a local folder, plus the row in storage.objects that Supabase Storage keeps for each object. It has the
 * four calls the server uses and can be told to fail. It is not Supabase Storage: no HTTP, no signed links, no limits of its own.
 */
export class FakeStorage {
  /** what fails next: an outage, or an upload whose bytes arrive although the caller sees an error */
  broken: '' | 'down' | 'lost-answer' = ''
  constructor(readonly dir: string, private db: () => TestDb) { mkdirSync(dir, { recursive: true }) }
  private at = (bucket: string, path: string) => join(this.dir, bucket, path)
  has = (bucket: string, path: string) => existsSync(this.at(bucket, path))
  lose = async (bucket: string, path: string) => { rmSync(this.at(bucket, path)); await this.db().q('delete from storage.objects where bucket_id = $1 and name = $2', [bucket, path]) }
  spoil = (bucket: string, path: string) => writeFileSync(this.at(bucket, path), 'something else')
  copyTo = (dir: string) => cpSync(this.dir, dir, { recursive: true })
  from = (bucket: string) => ({
    upload: async (path: string, file: File) => {
      if (this.broken === 'down') return { data: null, error: { message: 'storage is down' } }
      const f = this.at(bucket, path)
      if (existsSync(f)) return { data: null, error: { message: 'exists' } }
      mkdirSync(dirname(f), { recursive: true })
      writeFileSync(f, Buffer.from(await file.arrayBuffer()))
      await this.db().q('insert into storage.objects (bucket_id, name) values ($1, $2)', [bucket, path])
      return this.broken === 'lost-answer' ? { data: null, error: { message: 'connection reset' } } : { data: { path }, error: null }
    },
    download: async (path: string) => {
      if (this.broken === 'down') return { data: null, error: { message: 'storage is down', status: 503 } }
      return this.has(bucket, path) ? { data: new Blob([readFileSync(this.at(bucket, path))]), error: null } : { data: null, error: { message: 'Object not found', status: 404 } }
    },
    remove: async (paths: string[]) => {
      if (this.broken === 'down') return { data: null, error: { message: 'storage is down' } }
      for (const p of paths) { rmSync(this.at(bucket, p), { force: true }); await this.db().q('delete from storage.objects where bucket_id = $1 and name = $2', [bucket, p]) }
      return { data: paths, error: null }
    },
  })
}

/** just enough of a PostgREST query for the server's own reads of plans, limits and the file registry, run as the service role */
function table(db: TestDb, name: string) {
  const where: string[] = [], params: unknown[] = []
  let order = '', limit = '', one = false, head = false, cols = '*'
  const q = {
    select: (c = '*', o?: { head?: boolean }) => { cols = /^[a-z_, ]+$/.test(c) ? c : '*'; head = !!o?.head; return q },
    eq: (c: string, v: unknown) => { params.push(String(v)); where.push(`${c}::text = $${params.length}`); return q },
    in: (c: string, v: unknown[]) => { params.push(v.map(String)); where.push(`${c}::text = any ($${params.length}::text[])`); return q },
    order: (c: string, o?: { ascending?: boolean }) => { order += `${order ? ', ' : ' order by '}${c}${o?.ascending === false ? ' desc' : ''}`; return q },
    limit: (n: number) => { limit = ` limit ${n}`; return q },
    range: (a: number, b: number) => { limit = ` limit ${b - a + 1} offset ${a}`; return q },
    maybeSingle: () => { one = true; return q },
    single: () => { one = true; return q },
    then: (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => db.as('service_role', (run) => run<Record<string, unknown>>(`select ${cols} from public.${name}${where.length ? ` where ${where.join(' and ')}` : ''}${order}${limit}`, params))
      .then((rows) => ({ data: head ? null : one ? rows[0] ?? null : rows, count: rows.length, error: null }), (e: Error) => ({ data: null, count: null, error: { message: e.message } })).then(ok, bad),
  }
  return q
}

/** the request context the real route builds: `db` acts as this person, `admin` as the server */
export function fileCtx(db: TestDb, storage: FakeStorage, user: string): Ctx {
  const admin = { ...rpcClient(db, 'service_role'), from: (t: string) => table(db, t), storage }
  return { config: { ownerEmails: [] }, userId: user, email: 'x@x.test', emailConfirmed: true, token: 't', admin, db: rpcClient(db, { user }) } as never
}

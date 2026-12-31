import type { TestDb } from './harness'

/**
 * The few PostgREST requests the AI memory makes, answered by the real tables and functions as the service role. Like the real one it never
 * returns more than 1,000 rows, whatever was asked for.
 */
export const restBridge = (db: TestDb, url: string): typeof fetch => (async (input: RequestInfo | URL, init?: RequestInit) => {
  const u = new URL(String(input)), path = u.pathname.replace('/rest/v1/', '')
  const reply = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status })
  if (u.origin !== new URL(url).origin) return reply({}, 404)
  const id = (s: string) => { if (!/^[a-z_]+$/.test(s)) throw new Error(`not a name: ${s}`); return s }
  try {
    if (path.startsWith('rpc/')) {
      const args = Object.entries(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
      const rows = await db.as('service_role', (q) => q<{ r: unknown }>(`select public.${id(path.slice(4))}(${args.map(([k], i) => `${id(k)} => $${i + 1}`).join(', ')}) as r`, args.map(([, v]) => v)))
      return reply(rows[0]?.r ?? null)
    }
    if ((init?.method ?? 'GET') !== 'GET') return reply({}, 405)
    const params: unknown[] = [], where: string[] = []
    for (const [k, v] of u.searchParams) {
      if (['select', 'order', 'limit'].includes(k)) continue
      const op = v.slice(0, v.indexOf('.')), val = v.slice(v.indexOf('.') + 1)
      if (op === 'is' && val === 'null') { where.push(`${id(k)} is null`); continue }
      const sign = { eq: '=', gt: '>', gte: '>=', lt: '<', lte: '<=' }[op]
      if (!sign) return reply({}, 400)
      params.push(val); where.push(`${id(k)} ${sign} $${params.length}`)
    }
    const order = (u.searchParams.get('order') ?? 'id.asc').split(',').map((o) => { const [c, d] = o.split('.'); return `${id(c)} ${d === 'desc' ? 'desc' : 'asc'}` }).join(', ')
    const cols = (u.searchParams.get('select') ?? 'id').split(',').map(id).join(', ')
    return reply(await db.as('service_role', (q) => q(`select ${cols} from public.${id(path)} where ${where.join(' and ') || 'true'} order by ${order} limit ${Math.min(1000, Number(u.searchParams.get('limit') ?? 1000))}`, params)))
  } catch (e) { return reply({ message: (e as Error).message, code: (e as { code?: string }).code }, (e as { code?: string }).code === '42883' ? 404 : 400) }
}) as typeof fetch

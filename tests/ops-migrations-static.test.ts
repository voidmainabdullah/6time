import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * Static consistency of supabase/migrations (no database): the files apply in a well-defined order, nothing is altered before it
 * exists, every RPC the server calls is defined by some migration, privileged functions pin their search_path, and the
 * all-migrations-review.txt bundle does not drift from the files it was made from.
 */
const DIR = join(process.cwd(), 'supabase/migrations')
const files = readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort()
const sql = new Map(files.map((f) => [f, readFileSync(join(DIR, f), 'utf8')]))
/** SQL with comments removed, so a commented-out statement does not count */
const code = (s: string) => s.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '')

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else if (/\.(ts|tsx)$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) out.push(p)
  }
  return out
}

describe('migrations: order and naming', () => {
  it('every file is NNNN_name.sql with a unique number, and lexical order is numeric order', () => {
    for (const f of files) expect(f).toMatch(/^\d{4}_[a-z0-9_]+\.sql$/)
    const nums = files.map((f) => Number(f.slice(0, 4)))
    expect(new Set(nums).size).toBe(nums.length)
    expect([...nums].sort((a, b) => a - b)).toEqual(nums)
  })
  it('no table is altered in a migration that runs before the one that creates it', () => {
    const created = new Map<string, string>()
    for (const [f, s] of sql) for (const m of code(s).matchAll(/create\s+table\s+(?:if\s+not\s+exists\s+)?public\.(\w+)/gi)) if (!created.has(m[1].toLowerCase())) created.set(m[1].toLowerCase(), f)
    const wrong: string[] = []
    for (const [f, s] of sql) {
      for (const m of code(s).matchAll(/alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?public\.(\w+)/gi)) {
        const at = created.get(m[1].toLowerCase())
        if (!at || at > f) wrong.push(`${f}: alters ${m[1]} (${at ? `created in ${at}` : 'never created'})`)
      }
    }
    expect(wrong).toEqual([])
  })
  it('every SECURITY DEFINER function pins its search_path', () => {
    const loose: string[] = []
    for (const [f, s] of sql) {
      const c = code(s)
      for (const m of c.matchAll(/create\s+(?:or\s+replace\s+)?function\s+public\.(\w+)([\s\S]*?)(\$\w*\$)[\s\S]*?\3([^;]*);/gi)) {
        const attrs = `${m[2]} ${m[4]}`.toLowerCase()
        if (attrs.includes('security definer') && !attrs.includes('search_path')) loose.push(`${f}: ${m[1]}`)
      }
    }
    expect(loose).toEqual([])
  })
})

describe('migrations: what the server relies on exists', () => {
  const defined = new Set<string>()
  for (const s of sql.values()) for (const m of code(s).matchAll(/function\s+public\.(\w+)/gi)) defined.add(m[1].toLowerCase())
  const called = new Set<string>()
  // mcp.ts speaks JSON-RPC to MCP servers (initialize, tools/call...), not to Postgres
  for (const f of walk(join(process.cwd(), 'src')).filter((p) => !p.endsWith(join('server', 'genius', 'mcp.ts')))) for (const m of readFileSync(f, 'utf8').matchAll(/\brpc(?:<[^>]*>)?\(\s*(?:[\w.]+\s*,\s*)?'([a-z_][a-z0-9_]*)'/g)) called.add(m[1])

  it('finds the server\'s RPC calls (sanity: the scan is not empty)', () => {
    expect(called.size).toBeGreaterThan(40)
    for (const op of ['zedue_exec_sweep', 'zedue_schedule_claim', 'crm_outbox_claim', 'crm_outbox_complete', 'zedue_dequeue', 'zedue_ack', 'zedue_dead_letter', 'zedue_ckpt_prune']) expect(called, op).toContain(op)
  })
  it('every RPC the server calls is defined by a migration', () => {
    expect([...called].filter((fn) => !defined.has(fn)).sort()).toEqual([])
  })
})

describe('all-migrations-review.txt', () => {
  const review = readFileSync(join(process.cwd(), 'all-migrations-review.txt'), 'utf8')
  const sections = review.replace(/\r\n/g,'\n').split(/\n-- =+\n-- MIGRATION: (\S+)\n-- =+\n/)
  const bundled = new Map<string, string>()
  for (let i = 1; i < sections.length; i += 2) bundled.set(sections[i], sections[i + 1])

  it('bundles a prefix of the migrations, in order, each identical to its file except checkout line endings (no drift)', () => {
    const names = [...bundled.keys()]
    expect(names).toEqual(files.slice(0, names.length))
    for (const n of names) expect(bundled.get(n)!.trim(), n).toBe(sql.get(n)!.replace(/\r\n/g,'\n').trim())
  })
  it('anything it lacks is only newer migrations (it is a review copy: never set up a database from it alone)', () => {
    const last = [...bundled.keys()].at(-1)!
    expect(files.filter((f) => !bundled.has(f)).every((f) => f > last)).toBe(true)
  })
})

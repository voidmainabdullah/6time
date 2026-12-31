// Prints the ADR-001 bypass-path count: code paths that run an AI task without passing through runTurn.
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs'
import { join, relative } from 'node:path'
const SRC = join(process.cwd(), 'src')
const walk = (d) => readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx)$/.test(f) ? [p] : [] })
const files = walk(SRC).filter((f) => !f.endsWith('routeTree.gen.ts'))
const rel = (f) => relative(SRC, f)
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
const EXEC = /#\/server\/genius\/(assistant|execute|http|generate|specialists|mcp)'|#\/genius\/server\/handlers'|#\/server\/ai\/gemini'|#\/genius\/ai\/gemini'|#\/server\/ai\/gateway'/
const found = []
// Named exceptions: allowed, listed, never allowed to grow. Each needs a reason and an exit.
const EXCEPTIONS = {
  'stores/studioStore.ts': 'local draft preview only when the server holds no draft for the open design and could not be given one (studio.refine otherwise). It never applies anything: applying goes through server approval. Exit: remove runGenius once drafts sync reliably (watch the no_draft rate).',
}
const excepted = []
for (const r of ['api.genius-execute', 'api.genius-data', 'api.genius-generate', 'api.genius-specialist', 'api.genius-mcp']) if (existsSync(join(SRC, `routes/${r}.ts`))) found.push(`legacy route: ${r}`)
for (const f of files) {
  const s = strip(readFileSync(f, 'utf8'))
  if (rel(f).startsWith('routes/api.') && EXEC.test(s)) found.push(`route reaches an AI executor: ${rel(f)}`)
  if (/\/api\/genius-(execute|data|generate|specialist|mcp)\b/.test(s)) found.push(`client calls a legacy endpoint: ${rel(f)}`)
  if (/import\s+\{[^}]*\b(runGenius|isDiscussion)\b[^}]*\}\s+from\s+'#\/genius\/service\/run'/.test(s)) (EXCEPTIONS[rel(f)] ? excepted : found).push(`local Studio pipeline import: ${rel(f)}`)
}
console.log(`bypass paths: ${found.length} (named exceptions: ${excepted.length})`)
for (const x of excepted) console.log(` ~ ${x}  [${EXCEPTIONS[x.split(': ')[1]]}]`)
for (const x of found) console.log(` - ${x}`)
process.exit(found.length ? 1 : 0)

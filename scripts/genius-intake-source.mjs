// Creates a webhook/schedule source for Genius intake. Prints the secret ONCE and the SQL to run on your Supabase project.
//   node scripts/genius-intake-source.mjs --workspace <workspace id> --owner <user id> --label "Zendesk" [--id zendesk]
import { createHash, randomBytes } from 'node:crypto'
const a = Object.fromEntries(process.argv.slice(2).reduce((acc, v, i, all) => (v.startsWith('--') ? [...acc, [v.slice(2), all[i + 1]]] : acc), []))
if (!a.workspace || !a.owner) { console.error('usage: --workspace <id> --owner <user id> [--label text] [--id source-id]'); process.exit(2) }
const id = (a.id ?? `src-${randomBytes(4).toString('hex')}`).toLowerCase()
if (!/^[a-z0-9_-]{3,40}$/.test(id)) { console.error('id must be 3-40 chars of a-z 0-9 _ -'); process.exit(2) }
const secret = `gis_${randomBytes(24).toString('hex')}`
const hash = createHash('sha256').update(secret).digest('hex')
const q = (s) => `'${String(s).replace(/'/g, "''")}'`
console.log(`Source id:  ${id}\nSecret:     ${secret}   <- shown once; store it in the sender, never in this repo\n`)
console.log(`insert into public.genius_intake_sources (id, workspace_id, owner_user_id, secret_hash, label) values (${q(id)}, ${q(a.workspace)}, ${q(a.owner)}, ${q(hash)}, ${q(a.label ?? '')});\n`)
console.log(`curl -X POST $APP_URL/api/genius/turn -H "x-genius-source: ${id}" -H "authorization: Bearer ${secret}" -H "x-delivery-id: <unique per delivery>" -H "content-type: application/json" -d '{"surface":"automation","workspaceId":"${a.workspace}","input":{"type":"capability","capability":"studio.propose","args":{"request":"Summarise new support tickets"}}}'`)

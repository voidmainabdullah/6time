// Deletes the workspaces a run made, also one that stopped half-way: LIVE_RUN=<run id> E2E_SCRIPT=tests/live/real/cleanup.mjs bash tests/live/real/run.sh
import { createClient } from '@supabase/supabase-js'

const e = process.env
const db = createClient(e.E2E_GUARD, e.SUPABASE_ANON_KEY.trim(), { auth: { persistSession: false, autoRefreshToken: false } })
const { error } = await db.auth.signInWithPassword({ email: e.LIVE_TEST_EMAIL, password: e.TEST_SUPABASE_PASSWORD.trim() })
if (error) { console.log(`clean-up: sign-in failed (${error.status})`); process.exit(1) }
const list = async () => ((await db.rpc('crm_list_workspaces')).data ?? []).filter((w) => String(w.name).startsWith('ZZ Test ') && String(w.name).includes(e.LIVE_RUN))
const found = await list()
for (const w of found) await db.rpc('crm_workspace_delete', { p_id: w.id, p_expected_version: null })
const left = await list()
console.log(`clean-up of ${e.LIVE_RUN}: ${found.length - left.length} of ${found.length} workspaces deleted; still listed: ${left.map((w) => w.id).join(', ') || 'none'}`)
process.exit(left.length ? 1 : 0)

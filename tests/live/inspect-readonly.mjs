// Read-only look at what the test account can see: counts and shapes only, never values. Run through scripts/with-live-secrets.mjs.
import { createClient } from '@supabase/supabase-js'

const e = process.env
const shape = (v) => (v === undefined ? 'missing' : { length: v.length, padded: v !== v.trim(), quoted: /^["'].*["']$/.test(v.trim()) })
console.log('email', { ...shape(e.TEST_SUPABASE_EMAIL), looksLikeEmail: /^\S+@\S+\.\S+$/.test((e.TEST_SUPABASE_EMAIL ?? '').trim()) })
console.log('password', shape(e.TEST_SUPABASE_PASSWORD), 'equals email:', e.TEST_SUPABASE_PASSWORD === e.TEST_SUPABASE_EMAIL)
console.log('same project in SUPABASE_URL and VITE_SUPABASE_URL:', e.SUPABASE_URL?.trim() === e.VITE_SUPABASE_URL?.trim(), '; same anon key:', e.SUPABASE_ANON_KEY?.trim() === e.VITE_SUPABASE_ANON_KEY?.trim())
const db = createClient(e.SUPABASE_URL.trim(), e.SUPABASE_ANON_KEY.trim(), { auth: { persistSession: false, autoRefreshToken: false } })
const health = await fetch(`${e.SUPABASE_URL.trim()}/auth/v1/settings`, { headers: { apikey: e.SUPABASE_ANON_KEY.trim() } }).then((r) => r.status, () => 'unreachable')
console.log('auth service answers with the anon key:', health)
const { data: s, error } = await db.auth.signInWithPassword({ email: e.TEST_SUPABASE_EMAIL.trim(), password: e.TEST_SUPABASE_PASSWORD.trim() })
if (error) { console.log('sign-in failed:', error.status, error.code, error.message); process.exit(1) }
console.log('signed in; confirmed:', !!s.user.email_confirmed_at)
const { data, error: bad } = await db.rpc('crm_list_workspaces')
if (bad) { console.log('list workspaces failed:', bad.code, bad.message); process.exit(1) }
console.log('workspaces:', data.length)
for (const [i, w] of data.entries()) console.log(`#${i}`, JSON.stringify({ role: w.role, kind: w.kind, personal: w.isPersonal, permissions: w.permissions?.length }))

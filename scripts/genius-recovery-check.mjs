// Live recovery check: run the recovery pass on your deployment and print what it found.
//   APP_URL=https://your-app CRON_SECRET=... node scripts/genius-recovery-check.mjs
// Exits 1 if anything is stuck: executions that failed because their worker was lost, deliveries that dead-lettered, or kinds with no resumer.
const url = (process.env.APP_URL ?? '').replace(/\/$/, ''), secret = process.env.CRON_SECRET
if (!url || !secret) { console.error('set APP_URL and CRON_SECRET'); process.exit(2) }
const res = await fetch(`${url}/api/queue-drain`, { method: 'POST', headers: { authorization: `Bearer ${secret}` } })
const body = await res.json().catch(() => ({}))
console.log(JSON.stringify({ status: res.status, recovery: body.recovery, intake: body.intake, agents: body.agents?.length ?? null }, null, 2))
const r = body.recovery
const bad = !res.ok || !r || r.failed > 0 || (r.unhandled?.length ?? 0) > 0 || (body.intake && body.intake.dead > 0)
console.log(bad ? 'NOT HEALTHY' : 'healthy: nothing stuck')
process.exit(bad ? 1 : 0)

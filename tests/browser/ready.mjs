/**
 * When a page can be used. Not "networkidle": the dev server sends over a thousand module requests for one page, the app reads the change feed
 * every 15 seconds, and a live connection stays open, so a quiet network says nothing about the app and can take longer than any limit.
 */
const attached = (sel) => { const e = document.querySelector(sel); return !!e && Object.keys(e).some((k) => k.startsWith('__reactProps')) }

export async function signIn(page, app, { email = 'browser@example.com', password = 'synthetic-pass-1' } = {}) {
  await page.goto(`${app}/login`, { waitUntil: 'load', timeout: 120_000 })
  await page.waitForFunction(attached, 'button[type=submit]', { timeout: 60_000 })
  await page.fill('input[type=email]', email)
  await page.fill('input[type=password]', password)
  await page.click('button[type=submit]')
  await page.waitForURL('**/genius', { timeout: 60_000 })
}

/** the message box works and everything in the database has been read */
export async function ready(page) {
  await page.waitForFunction(attached, 'textarea', { timeout: 60_000 })
  await online(page)
}

/** Asked again and again from here: `waitForFunction` takes the promise of an async function for "yes" and never waits for its answer. */
export async function online(page, ms = 60_000) {
  let s
  for (const end = Date.now() + ms; Date.now() < end; await page.waitForTimeout(150)) {
    s = await page.evaluate(async () => { const { useSyncStore } = await import('/src/crm/sync/engine.ts'); const { mode, reason, synced, lastSyncedAt } = useSyncStore.getState(); return { mode, reason, ok: mode === 'online' && synced.length > 0 && !!lastSyncedAt } }).catch(() => undefined)
    if (s?.ok) return
  }
  throw new Error(`sync did not come online: ${JSON.stringify(s)}`)
}

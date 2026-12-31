/**
 * How long after Enter the person SEES their message: from the key event to the first frame in which it is on the page and opaque enough to
 * read. Cold is the first message of a chat (the landing screen turns into the chat), warm is a later one. Started by run.sh with
 * SCRIPT=measure-ack.mjs. CPU=4 slows the processor down like a phone; NET=600 delays every request.
 */
import { createRequire } from 'node:module'
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM ?? '/usr/lib/node_modules/@playwright/mcp/package.json')('playwright')
const APP = `http://127.0.0.1:${process.env.APP_PORT ?? 5199}`
const browser = await chromium.launch()
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage()
await page.goto(`${APP}/login`, { waitUntil: 'load', timeout: 120_000 })
await page.waitForTimeout(3000)
await page.fill('input[type=email]', 'browser@example.com')
await page.fill('input[type=password]', 'synthetic-pass-1')
await page.click('button[type=submit]')
await page.waitForURL('**/genius', { timeout: 60_000 })
await page.waitForTimeout(6000)
if (process.env.CPU) await (await page.context().newCDPSession(page)).send('Emulation.setCPUThrottlingRate', { rate: Number(process.env.CPU) })
if (process.env.NET) await page.route('**/api/**', async (r) => { await new Promise((x) => setTimeout(x, Number(process.env.NET))); await r.continue().catch(() => {}) })
const one = async (text) => {
  const box = page.locator('textarea').first()
  await box.fill(text)
  await page.evaluate((want) => {
    window.__ack = new Promise((done) => {
      addEventListener('keydown', (e) => {
        if (e.key !== 'Enter') return
        const t = performance.now()
        let there = 0
        const look = () => {
          const el = [...document.querySelectorAll('[data-testid=user-message]')].find((x) => x.textContent.includes(want))
          if (el && !there) there = performance.now() - t
          let o = 1
          for (let n = el; n; n = n.parentElement) o *= Number(getComputedStyle(n).opacity)
          if (el && o >= 0.6) return done({ onPage: Math.round(there), readable: Math.round(performance.now() - t) })
          requestAnimationFrame(look)
        }
        requestAnimationFrame(look)
      }, { once: true, capture: true })
    })
  }, text)
  await box.press('Enter')
  return page.evaluate(() => window.__ack)
}
const out = { cold: [], warm: [] }
for (let i = 0; i < 5; i++) {
  if (i) { await page.getByRole('button', { name: 'New chat', exact: true }).first().click(); await page.waitForTimeout(1500) }
  out.cold.push(await one(`hello number ${i}`))
  await page.waitForTimeout(3500)
  out.warm.push(await one(`thanks number ${i}`))
  await page.waitForTimeout(3500)
}
console.log(`[ack] ${JSON.stringify(out)}`)
await browser.close()

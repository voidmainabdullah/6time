import { execFile, execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { reserve, sawLimit } from './live/meter'

/** The runner of the live evaluation: a limit no two processes can pass together, and one run at a time. No model and no key are involved. */
const dir = () => mkdtempSync(join(tmpdir(), 'runner-'))

describe('the call budget', () => {
  it('holds for several processes at once, and for the next run', async () => {
    const file = join(dir(), 'budget')
    const code = `import { reserve } from './tests/live/meter.ts'; let n = 0; for (let i = 0; i < 40; i++) if (reserve(${JSON.stringify(file)}, 50)) n++; console.log(n)`
    // The meter deliberately uses Node-compatible filesystem primitives. Use Bun when installed;
    // Node 22+ can import this TS fixture directly, so CI does not skip the concurrency invariant.
    let runtime=process.execPath,flags=['--experimental-strip-types','--input-type=module','-e']
    try{execFileSync('bun',['--version'],{stdio:'ignore'});runtime='bun';flags=['-e']}catch{/* CI may have Node only */}
    const runs = await Promise.all([1, 2, 3].map(() => new Promise<number>((ok, no) => execFile(runtime, [...flags, code], { env: { ...process.env, LIVE_DIR: dir() } }, (e, out) => (e ? no(e) : ok(Number(out)))))))
    const total = runs.reduce((a, b) => a + b, 0)
    expect(total).toBeLessThanOrEqual(50); expect(total).toBeGreaterThan(40)
    expect(reserve(file, 50)).toBe(false)
  }, 30_000)
  it('a daily quota answer ends it', () => {
    const file = join(dir(), 'budget')
    expect(reserve(file, 50)).toBe(true)
    sawLimit('Quota exceeded: GenerateRequestsPerDayPerProjectPerModel', file)
    expect(existsSync(`${file}.stopped`)).toBe(true); expect(reserve(file, 50)).toBe(false)
  })
})

describe('one run at a time', () => {
  const run = (port: number) => { try { execFileSync('bash', ['tests/live/run.sh'], { env: { ...process.env, E2E_FAKE_MODEL: '1', E2E_BACKEND_PORT: String(port), E2E_API_PORT: String(port + 1), E2E_APP_PORT: String(port + 2) }, stdio: 'pipe', timeout: 20_000 }); return '' } catch (e) { return String((e as { stdout: Buffer }).stdout) } }
  it('a second run is refused while the first holds the lock; a lock whose owner is gone does not count', async () => {
    const port = 56110
    mkdirSync('/tmp/live',{recursive:true})
    const holder = spawn('flock', [`/tmp/live/run-${port}.lock`, 'sleep', '20'], { detached: true })
    await new Promise((r) => setTimeout(r, 400))
    expect(run(port)).toContain('another run is active')
    process.kill(-holder.pid!)
    await new Promise((r) => setTimeout(r, 200))
    // the lock is free again; the run now stops at the port check, before it starts anything
    const taken = spawn('node', ['-e', `require('net').createServer().listen(${port}, '127.0.0.1')`])
    await new Promise((r) => setTimeout(r, 500))
    writeFileSync(`/tmp/live/run-${port}.lock`, '999999\n')
    expect(run(port)).toContain(`port ${port} is used by something else`)
    taken.kill()
  }, 40_000)
})

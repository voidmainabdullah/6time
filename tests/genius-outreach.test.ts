import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeDb } from './fakeSupabase'

/** Genius's email and meetings over the app's REAL integration and scheduling services; only the database and the network are fakes. */
const h = vi.hoisted(() => ({ db: null as unknown }))
vi.mock('#/server/context', async (orig) => ({ ...(await orig<typeof import('#/server/context')>()), adminClient: () => h.db }))
import { outreachFor } from '#/server/genius/outreach'

const ctx = { userId: 'u1', email: 'me@shop.com', config: { serviceRoleKey: 'k', supabaseUrl: 'https://db.test' } } as never
const MAIL = { to: 'ali@x.com', subject: 'Hi', body: 'Hello Ali' }
const start = new Date(Math.ceil(Date.now() / 60_000) * 60_000 + 86_400_000)
const MEET = { provider: 'google_meet' as const, title: 'Demo', description: '', start, durationMinutes: 30, timezone: 'Asia/Karachi', attendee: 'ali@x.com' }
let db: FakeDb
const net = (f: (url: string, init?: RequestInit) => Response | Promise<Response>) => { const m = vi.fn(async (u: string, i?: RequestInit) => f(u, i)); vi.stubGlobal('fetch', m); return m }

beforeEach(() => {
  db = new FakeDb(); h.db = db
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  for (const k of ['RESEND_API_KEY', 'EMAIL_FROM', 'SENDGRID_API_KEY', 'POSTMARK_SERVER_TOKEN', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'ZOOM_CLIENT_ID', 'ZOOM_CLIENT_SECRET']) vi.stubEnv(k, '')
})
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks() })
const google = () => { vi.stubEnv('GOOGLE_CLIENT_ID', 'id'); vi.stubEnv('GOOGLE_CLIENT_SECRET', 's'); db.tables.meeting_oauth_tokens = [{ user_id: 'u1', provider: 'google', access_token: 't', account_email: 'me@shop.com', expires_at: null }] }

describe('email', () => {
  it("uses the person's connected provider, replies go to them, and the sent email is logged", async () => {
    db.tables.integration_connections = [{ user_id: 'u1', provider: 'resend', status: 'connected' }]
    vi.stubEnv('RESEND_API_KEY', 're'); vi.stubEnv('EMAIL_FROM', 'Shop <hi@shop.com>')
    const f = net(() => Response.json({ id: 'em_9' }))
    const o = outreachFor(ctx)
    expect(await o.emailStatus()).toMatchObject({ ok: true, from: 'Shop <hi@shop.com>', via: 'Resend', provider: 'resend', connectionRef: expect.stringMatching(/^[a-f0-9]{64}$/) })
    expect(f).not.toHaveBeenCalled()
    expect(await o.sendEmail({ ...MAIL, recordId: 'r1' })).toMatchObject({ ok: true })
    expect(f).toHaveBeenCalledTimes(1)
    expect(JSON.parse(f.mock.calls[0][1]!.body as string)).toMatchObject({ to: ['ali@x.com'], text: 'Hello Ali', reply_to: 'me@shop.com' })
    expect(db.tables.email_messages[0]).toMatchObject({ status: 'sent', to_address: 'ali@x.com', record_ref: 'r1', source: 'genius' })
  })
  it('refuses to use a globally configured system mailer when no native provider is connected', async () => {
    vi.stubEnv('RESEND_API_KEY', 're'); vi.stubEnv('EMAIL_FROM', 'hi@shop.com')
    const f = net(() => Response.json({ id: 'must-not-send' }))
    const o = outreachFor(ctx)
    expect(await o.emailStatus()).toMatchObject({ ok: false, code: 'not_connected' })
    expect(await o.sendEmail(MAIL)).toMatchObject({ ok: false })
    expect(f).not.toHaveBeenCalled()
  })
  it('refuses an approved native connection that has been replaced or disconnected', async () => {
    db.tables.integration_connections = [{ id: 'old', user_id: 'u1', provider: 'resend', status: 'connected', connected_at: 'old' }]
    vi.stubEnv('RESEND_API_KEY', 're'); vi.stubEnv('EMAIL_FROM', 'hi@shop.com')
    const f = net(() => Response.json({ id: 'must-not-send' }))
    const o = outreachFor(ctx), status = await o.emailStatus()
    expect(status.ok).toBe(true)
    if (!status.ok) throw Error('fixture')
    db.tables.integration_connections[0].connected_at = 'new'
    expect(await o.sendEmail({ ...MAIL, provider: status.provider, connectionRef: status.connectionRef })).toMatchObject({ ok: false })
    db.tables.integration_connections[0].status = 'disconnected'
    expect(await o.sendEmail({ ...MAIL, provider: status.provider, connectionRef: status.connectionRef })).toMatchObject({ ok: false })
    expect(f).not.toHaveBeenCalled()
  })
  it('names the missing server setting when a provider is connected but not configured', async () => {
    db.tables.integration_connections = [{ user_id: 'u1', provider: 'resend', status: 'connected' }]
    expect(await outreachFor(ctx).emailStatus()).toMatchObject({ ok: false, code: 'setup_required', message: expect.stringContaining('RESEND_API_KEY') })
  })
  it.each([[403, false], [500, true]])('a %i answer: unsure = %s', async (status, unsure) => {
    db.tables.integration_connections = [{ user_id: 'u1', provider: 'resend', status: 'connected' }]
    vi.stubEnv('RESEND_API_KEY', 're'); vi.stubEnv('EMAIL_FROM', 'hi@shop.com')
    net(() => new Response('{}', { status }))
    const r = await outreachFor(ctx).sendEmail(MAIL)
    expect(r.ok).toBe(false)
    expect(!r.ok && !!r.unsure).toBe(unsure)
  })
})

describe('meetings', () => {
  it('books on the connected Google account, reads the saved meeting back and reports the link and the invitation', async () => {
    google()
    const f = net(() => Response.json({ id: 'ev1', hangoutLink: 'https://meet.google.com/abc' }))
    const o = outreachFor(ctx)
    expect(await o.meetingStatus()).toMatchObject({ ok: true, provider: 'google_meet' })
    expect(await o.meetingStatus('zoom')).toMatchObject({ ok: false, code: 'setup_required' })
    const r = await o.createMeeting(MEET)
    expect(r).toMatchObject({ ok: true, report: expect.stringMatching(/meet\.google\.com\/abc.*Google Calendar accepted/) })
    expect(f).toHaveBeenCalledTimes(1)
    expect(JSON.parse(f.mock.calls[0][1]!.body as string)).toMatchObject({ start: { dateTime: start.toISOString(), timeZone: 'Asia/Karachi' }, attendees: [{ email: 'ali@x.com' }] })
    expect(db.tables.video_meetings).toHaveLength(1)
  })
  it('refuses to use a different native Google account after the exact account was approved', async () => {
    google()
    const f = net(() => Response.json({ id: 'must-not-book' }))
    const o = outreachFor(ctx), status = await o.meetingStatus('google_meet')
    if (!status.ok) throw Error('fixture')
    db.tables.meeting_oauth_tokens[0].account_email = 'different@shop.com'
    expect(await o.createMeeting({ ...MEET, connectionRef: status.connectionRef })).toMatchObject({ ok: false, message: expect.stringContaining('changed after approval') })
    expect(f).not.toHaveBeenCalled()
  })
  it('says not connected when the server has the app keys but the person has not connected an account', async () => {
    vi.stubEnv('GOOGLE_CLIENT_ID', 'id'); vi.stubEnv('GOOGLE_CLIENT_SECRET', 's')
    expect(await outreachFor(ctx).meetingStatus()).toMatchObject({ ok: false, code: 'not_connected' })
  })
  it('a refusal is "not booked"; an event created without a Meet link is not called a failure', async () => {
    google()
    net(() => Response.json({ error: { message: 'bad time' } }, { status: 400 }))
    expect(await outreachFor(ctx).createMeeting(MEET)).toMatchObject({ ok: false, message: expect.stringMatching(/not booked.*bad time/) })
    net(() => Response.json({ id: 'ev2' }))
    expect(await outreachFor(ctx).createMeeting(MEET)).toMatchObject({ ok: false, unsure: true })
  })
})

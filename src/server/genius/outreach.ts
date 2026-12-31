import { formatInZone } from '#/scheduling/tz'
import { adminClient } from '#/server/context'
import type { CrmCtx } from '#/server/crm/context'
import { ApiError } from '#/server/http'
import { nativeEmailConnection, nativeEmailRef, missingForEmail, sendEmail, type EmailProviderId } from '#/server/integrations/email'
import { readIntegrationEnv } from '#/server/integrations/env'
import { providerStatus, nativeMeetingRef, providerOf } from '#/server/meetings/providers'
import { createVideoMeeting, parseMeetingRequest } from '#/server/meetings/service'

/**
 * Email and meetings for Genius, over the services the rest of the app already uses (the person's connected email provider or the
 * server's own mailer; their connected Google or Zoom account). It is only reached with an approved confirmation token (dataTools.ts).
 * Every answer says what is really known: accepted, refused, or `unsure` when the connection broke after the request went out.
 */
export type Ready<T> = ({ ok: true } & T) | { ok: false; code: 'not_connected' | 'setup_required'; message: string }
export type Sent = { ok: true; report: string } | { ok: false; unsure?: boolean; message: string }
export type MeetingProvider = 'google_meet' | 'zoom'

export interface Outreach {
  emailStatus(preferred?: EmailProviderId): Promise<Ready<{ from: string; via: string; provider?: EmailProviderId; connectionRef?: string }>>
  sendEmail(m: { to: string; subject: string; body: string; recordId?: string; moduleId?: string; provider?: EmailProviderId; connectionRef?: string }): Promise<Sent>
  meetingStatus(preferred?: MeetingProvider): Promise<Ready<{ provider: MeetingProvider; label: string; account?: string; connectionRef?: string }>>
  createMeeting(m: { provider: MeetingProvider; title: string; description: string; start: Date; durationMinutes: number; timezone: string; attendee?: string; link?: { moduleId?: string; recordId?: string; label?: string }; connectionRef?: string }): Promise<Sent>
}

const NAME: Record<string, string> = { google_meet: 'Google Meet', zoom: 'Zoom', resend: 'Resend', sendgrid: 'SendGrid', postmark: 'Postmark', mailgun: 'Mailgun' }
const nameOf = (id: string) => NAME[id] ?? id
const INVITES: Record<string, string> = {
  zoom_invite_requested: 'Attendees were included in the Zoom request; invitation delivery is not confirmed.',
  google_calendar: 'Google Calendar accepted the invitation.', email_sent: 'The invitation email was accepted for sending.', no_participants: 'Nobody was invited.',
  setup_required: 'No invitation was sent: email is not set up on this server. Share the link yourself.', email_failed: 'The invitation email could not be sent. Share the link yourself.',
}

/**
 * Only an answer that clearly refused the request means it did not happen. A broken connection, a server fault, or a meeting that came
 * back without its link (the guests may already be invited) leaves it open.
 */
function sendFailure(e: unknown, what: 'email' | 'meeting'): Sent {
  const msg = e instanceof Error ? e.message : 'unknown problem'
  const refused = /\b(?:answered|HTTP) 4\d\d\b|\(4\d\d\)/.test(msg) || (e instanceof ApiError && (e.status < 500 || e.code === 'setup_required' || e.code === 'provider_auth_failed'))
  if (refused) return { ok: false, message: `The ${what} was not ${what === 'email' ? 'sent' : 'booked'}: ${msg}` }
  return { ok: false, unsure: true, message: `The ${what} service did not confirm this, so the ${what} may or may not have been ${what === 'email' ? 'sent' : 'booked'}.${e instanceof ApiError ? ` ${msg}` : ''} Check ${what === 'email' ? 'your email service' : 'your calendar'} before trying again.` }
}

/** the service answered "ok" without the id it gives every email it takes: that proves nothing either way */
const noReceipt = (service: string, to: string): Sent => ({ ok: false, unsure: true, message: `${nameOf(service)} answered without a receipt, so the email to ${to} may or may not have been sent. Check your email service before trying again.` })

export function outreachFor(ctx: CrmCtx): Outreach {
  const admin = () => (ctx.config.serviceRoleKey ? adminClient(ctx.config) : null)

  /** Only the user's connected native provider. The server mailer is reserved for its original system-mail use. */
  const pickEmail = async (preferred?: EmailProviderId) => {
    const db = admin()
    const row = db ? await nativeEmailConnection({ admin: db, userId: ctx.userId }, preferred) : null
    const own = row?.provider as EmailProviderId | undefined
    const ie = readIntegrationEnv()
    return { db, row, ie, own, missing: own ? missingForEmail(own, ie) : [] }
  }

  return {
    async emailStatus(preferred) {
      const { own, row, missing, ie } = await pickEmail(preferred)
      if (own && row && !missing.length) return { ok: true, from: ie.email.from, via: nameOf(own), provider: own, connectionRef: nativeEmailRef(row, ie.email.from) }
      if (own) return { ok: false, code: 'setup_required', message: `${nameOf(own)} is connected, but the server still needs ${missing.join(' and ')} before it can send email. Nothing was sent.` }
      return { ok: false, code: 'not_connected', message: 'No native email provider is connected, so the email cannot be sent. Connect one under Integrations > Email providers. Nothing was sent.' }
    },

    async sendEmail(m) {
      try {
        const { db, row, own, missing, ie } = await pickEmail(m.provider)
        if (!db || !row || !own || missing.length) return { ok: false, message: 'The email was not sent: the requested native email service is not connected or not configured.' }
        const ref = nativeEmailRef(row, ie.email.from)
        if (m.connectionRef && m.connectionRef !== ref) return { ok: false, message: 'The native email connection changed after approval. Nothing was sent.' }
        const r = await sendEmail({ admin: db, userId: ctx.userId }, ie, { to: m.to, subject: m.subject, text: m.body, ...(ctx.email ? { replyTo: ctx.email } : {}) }, { source: 'genius', recordRef: m.recordId ?? null, moduleRef: m.moduleId ?? null, nativeBinding: { provider: own, ref } })
        if (!r.receipt) return noReceipt(own, m.to)
        return { ok: true, report: `${nameOf(own)} accepted the email to ${m.to} (id ${r.receipt}). That means it is on its way; delivery is not confirmed yet.` }
      } catch (e) { return sendFailure(e, 'email') }
    },

    async meetingStatus(preferred) {
      const db = admin()
      if (!db) return { ok: false, code: 'setup_required', message: 'Booking meetings is not available on this server yet (SUPABASE_SERVICE_ROLE_KEY is not set). Nothing was booked.' }
      const s = await providerStatus(db, ctx.userId)
      const state = { google_meet: s.google, zoom: s.zoom }
      const order: MeetingProvider[] = preferred ? [preferred] : ['google_meet', 'zoom']
      const ready = order.filter((p) => state[p].configured && state[p].connected)
      if (ready.length > 1) throw new ApiError(409, 'provider_ambiguous', 'More than one native meeting provider is connected. Name the one to use. Nothing was booked.')
      const hit = ready[0]
      if (hit) {
        const { data, error } = await db.from('meeting_oauth_tokens').select('account_id, account_email, created_at, updated_at').eq('user_id', ctx.userId).eq('provider', providerOf(hit)).maybeSingle()
        if (error) throw new ApiError(500, 'db_error', 'Could not verify the native meeting connection.')
        if (data && (data.account_email || data.account_id)) return { ok: true, provider: hit, label: nameOf(hit), account: String(data.account_email || `Account ${data.account_id}`), connectionRef: nativeMeetingRef(data, providerOf(hit)) }
        return { ok: false, code: 'not_connected', message: 'The native meeting account identity could not be verified. Reconnect it before booking. Nothing was booked.' }
      }
      const names = order.map(nameOf).join(' or ')
      if (order.some((p) => state[p].configured)) return { ok: false, code: 'not_connected', message: `${names} is not connected. Connect it under Meetings > Connections, then ask again. Nothing was booked.` }
      return { ok: false, code: 'setup_required', message: `${names} is not available yet: the server needs ${[...new Set(order.flatMap((p) => state[p].missing))].join(', ')}. Nothing was booked.` }
    },

    async createMeeting(m) {
      const db = admin()
      if (!db) return { ok: false, message: 'The meeting was not booked: this server cannot book meetings yet.' }
      try {
        const made = await createVideoMeeting(db, ctx.userId, { email: ctx.email }, parseMeetingRequest({
          provider: m.provider, title: m.title, description: m.description, start: m.start.toISOString(), durationMinutes: m.durationMinutes, timezone: m.timezone,
          participants: m.attendee ? [{ email: m.attendee }] : [], crmLink: m.link ?? {},
        }), fetch, { connectionRef: m.connectionRef, nativeOnly: true })
        const { data: row, error } = await db.from('video_meetings').select('start_at, timezone, join_url, invitation_status, status').eq('id', made.id).eq('user_id', ctx.userId).maybeSingle()
        if (error || !row) return { ok: false, unsure: true, message: `${nameOf(m.provider)} created the meeting, but it could not be read back here. Check your calendar and the Meetings page.` }
        const start = new Date(String(row.start_at))
        if (start.getTime() !== m.start.getTime()) return { ok: false, unsure: true, message: `The meeting was created, but it is stored for ${formatInZone(start, m.timezone)} (${m.timezone}), not the time you approved. Check it on the Meetings page.` }
        return { ok: true, report: `Booked on ${nameOf(m.provider)} for ${formatInZone(start, m.timezone)} (${m.timezone}) and checked by reading it back. ${row.join_url ? `Join link: ${row.join_url} . ` : ''}${INVITES[String(row.invitation_status)] ?? 'The invitation status is not known.'}` }
      } catch (e) { return sendFailure(e, 'meeting') }
    },
  }
}

import { DICTATION_MAX_BYTES, wavSeconds } from '#/genius/dictation/wav'
import { RateLimiter } from '#/genius/ai/cache'
import { readBaseServerEnv } from '#/genius/server/env'
import type { Ctx } from './context'
import { requireFeature } from './features'
import { ApiError } from './http'

const MAX_MULTIPART_BYTES = DICTATION_MAX_BYTES + 8192
const REQUEST_ID = /^[a-zA-Z0-9_-]{8,64}$/
const URL = 'https://api.deepgram.com/v1/listen?model=nova-3&language=multi&smart_format=true&mip_opt_out=true'
const RESULT_TTL = 5 * 60_000
type Result = { transcript: string }
type Receipt = { digest: string; expires: number; promise: Promise<Result> }

/** Strict bounded read. Content-Length is only a hint; count real body chunks before multipart parsing. */
export async function readDictation(request: Request): Promise<{ id: string; bytes: ArrayBuffer }> {
  const mime = request.headers.get('content-type') ?? ''
  if (!/^multipart\/form-data;\s*boundary=/i.test(mime) || mime.length > 300) throw new ApiError(415, 'unsupported_type', 'The voice recording could not be read.')
  if (Number(request.headers.get('content-length')) > MAX_MULTIPART_BYTES) throw new ApiError(413, 'too_large', 'The recording is too large.')
  const reader = request.body?.getReader()
  if (!reader) throw new ApiError(400, 'bad_request', 'No recording was received.')
  const parts: Uint8Array[] = []
  let length = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > MAX_MULTIPART_BYTES) {
        await reader.cancel().catch(() => undefined)
        throw new ApiError(413, 'too_large', 'Record no more than 60 seconds at a time.')
      }
      parts.push(value)
    }
  } catch (e) {
    if (e instanceof ApiError) throw e
    throw new ApiError(400, 'bad_request', 'The voice upload was interrupted.')
  } finally { reader.releaseLock() }
  const buffer = new Uint8Array(length)
  let offset = 0
  for (const p of parts) { buffer.set(p, offset); offset += p.length }
  let form: FormData
  try { form = await new Response(buffer.buffer, { headers: { 'content-type': mime } }).formData() }
  catch { throw new ApiError(400, 'bad_request', 'The voice upload could not be read.') }
  const id = form.get('requestId'), audio = form.get('audio')
  if (form.getAll('requestId').length !== 1 || form.getAll('audio').length !== 1 || Array.from(form.keys()).some((k) => k !== 'requestId' && k !== 'audio') || typeof id !== 'string' || !REQUEST_ID.test(id)
      || !audio || typeof audio === 'string' || audio.type !== 'audio/wav' || audio.size > DICTATION_MAX_BYTES) throw new ApiError(400, 'bad_request', 'This recording is not valid.')
  const bytes = await audio.arrayBuffer()
  if (wavSeconds(bytes) === null) throw new ApiError(422, 'invalid_audio', 'Record between 0.2 and 60 seconds and try again.')
  return { id, bytes }
}

export async function requestDeepgram(key: string, bytes: ArrayBuffer, f: typeof fetch = fetch, timeoutMs = 30_000): Promise<Result> {
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), timeoutMs)
  try {
    const r = await f(URL, { method: 'POST', body: bytes, headers: { authorization: `Token ${key}`, 'content-type': 'audio/wav', accept: 'application/json' }, signal: abort.signal, redirect: 'manual' })
    if (!r.ok) {
      // Refuse 3xx manually: this Worker runtime does not reliably support redirect:error. The key is never forwarded.
      // Credentials and provider response bodies never leave the server.
      if (r.status === 401 || r.status === 403) throw new ApiError(503, 'dictation_setup', 'Voice transcription is not configured correctly. Ask an administrator.', { safeRetry: false })
      if (r.status === 429) throw new ApiError(429, 'dictation_provider_busy', 'Voice transcription is busy. Wait a minute and try a new recording.', { safeRetry: false })
      throw new ApiError(502, 'dictation_provider', 'Voice transcription could not finish. Please make a new recording.', { safeRetry: false })
    }
    const data: unknown = await r.json()
    const transcript = (data as { results?: { channels?: { alternatives?: { transcript?: unknown }[] }[] } })?.results?.channels?.[0]?.alternatives?.[0]?.transcript
    if (typeof transcript !== 'string' || transcript.length > 40_000) throw new ApiError(502, 'dictation_provider', 'The transcription response was not usable. Make a new recording.', { safeRetry: false })
    return { transcript: transcript.trim() }
  } catch (e) {
    if (e instanceof ApiError) throw e
    throw new ApiError(abort.signal.aborted ? 504 : 502, 'dictation_interrupted', 'Could not confirm the transcription result. It was not automatically retried. Make a new recording if needed.', { safeRetry: false })
  } finally { clearTimeout(timer) }
}

/** Isolate-local abuse guard, concurrency and short-lived receipts. No automatic upstream retries.
 * This is NOT an account-wide quota or a durable exactly-once record across isolates. */
export function newDictationService(f: typeof fetch = fetch, now: () => number = Date.now) {
  const minute = new RateLimiter(6, 60_000, now), day = new RateLimiter(60, 86_400_000, now)
  const receipts = new Map<string, Receipt>()
  const pending = new Set<string>()
  return async (userId: string, id: string, bytes: ArrayBuffer, key: string): Promise<Result> => {
    if (!REQUEST_ID.test(id) || wavSeconds(bytes) === null) throw new ApiError(422, 'invalid_audio', 'This voice recording is not valid.')
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (b) => b.toString(16).padStart(2, '0')).join('')
    const k = `${userId}|${id}`
    for (const [receiptKey, receipt] of receipts) if (receipt.expires <= now()) receipts.delete(receiptKey)
    const old = receipts.get(k)
    if (old) {
      if (old.digest !== digest) throw new ApiError(409, 'dictation_conflict', 'This recording ID was already used. Record again.', { safeRetry: false })
      return old.promise
    }
    if (pending.has(userId)) throw new ApiError(409, 'dictation_busy', 'Another recording is being transcribed. Wait and try again.', { safeRetry: true })
    if (receipts.size >= 256 || !minute.take(userId) || !day.take(userId)) throw new ApiError(429, 'rate_limited', 'Voice transcription limit reached. Try again later.', { safeRetry: true })
    pending.add(userId)
    // Do not evict live receipts to make room, and register before awaiting the provider.
    const promise = requestDeepgram(key, bytes, f).finally(() => pending.delete(userId))
    receipts.set(k, { digest, expires: now() + RESULT_TTL, promise })
    return promise
  }
}
const service = newDictationService()

export async function handleDictation(ctx: Ctx, request: Request): Promise<Result> {
  await requireFeature(ctx, ctx.userId, 'geni')
  const key = readBaseServerEnv().DEEPGRAM_API_KEY?.trim()
  if (!key) throw new ApiError(503, 'dictation_setup', 'Voice transcription is not set up. Ask an administrator to configure Deepgram.', { safeRetry: true })
  const audio = await readDictation(request)
  if (request.signal.aborted) throw new ApiError(400, 'bad_request', 'Voice transcription was cancelled.', { safeRetry: true })
  return service(ctx.userId, audio.id, audio.bytes, key)
}

import { describe, expect, it, vi } from 'vitest'
import { pcmWav, wavSeconds, DICTATION_MAX_BYTES } from '#/genius/dictation/wav'
import { newDictationService, readDictation, requestDeepgram } from '#/server/dictation'

const audio = () => pcmWav(new Float32Array(16_000))
const response = () => new Response(JSON.stringify({ results: { channels: [{ alternatives: [{ transcript: 'Hello world.' }] }] } }), { status: 200 })

function upload(bytes: ArrayBuffer, id = 'req-test-01', extra = false) {
  const form = new FormData()
  form.append('requestId', id); form.append('audio', new Blob([bytes], { type: 'audio/wav' }), 'audio.wav')
  if (extra) form.append('extra', 'not allowed')
  return new Request('https://example.com/api/dictation', { method: 'POST', body: form })
}

describe('Deepgram dictation', () => {
  it('encodes exact PCM WAV duration and max duration', () => {
    expect(wavSeconds(audio())).toBe(1)
    expect(pcmWav(new Float32Array([ ...new Float32Array(3200) ])).byteLength).toBe(6444)
    expect(pcmWav(new Float32Array(960000)).byteLength).toBe(DICTATION_MAX_BYTES)
    expect(() => pcmWav(new Float32Array(960001))).toThrow()
  })
  it('rejects spoofed WAV headers and strict multipart extras', async () => {
    const bytes = audio(); new DataView(bytes).setUint32(24, 48000, true)
    expect(wavSeconds(bytes)).toBeNull()
    await expect(readDictation(upload(bytes))).rejects.toMatchObject({ code: 'invalid_audio' })
    await expect(readDictation(upload(audio(), 'req-test-01', true))).rejects.toMatchObject({ code: 'bad_request' })
    expect((await readDictation(upload(audio()))).bytes.byteLength).toBe(audio().byteLength)
  })
  it('sends only trusted canonical provider options and never exposes token', async () => {
    const f = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => response())
    expect(await requestDeepgram('server-only-test', audio(), f)).toEqual({ transcript: 'Hello world.' })
    expect(f.mock.calls[0][0]).toBe('https://api.deepgram.com/v1/listen?model=nova-3&language=multi&smart_format=true&mip_opt_out=true')
    expect(f.mock.calls[0][1]).toMatchObject({ headers: { authorization: 'Token server-only-test', 'content-type': 'audio/wav' }, redirect: 'manual' })
  })
  it('does not retry or return provider raw errors', async () => {
    const f = vi.fn(async () => new Response('private upstream content', { status: 401 }))
    await expect(requestDeepgram('server-only-test', audio(), f)).rejects.toMatchObject({ code: 'dictation_setup', extra: { safeRetry: false } })
    expect(f).toHaveBeenCalledTimes(1)
  })
  it('refuses a redirected provider response without forwarding the credential', async () => {
    const f=vi.fn(async ()=>new Response('', {status:307,headers:{location:'https://example.test/redirect'}}))
    await expect(requestDeepgram('server-only-test',audio(),f)).rejects.toMatchObject({code:'dictation_provider',extra:{safeRetry:false}})
    expect(f).toHaveBeenCalledTimes(1)
  })
  it('deduplicates simultaneous requests and rejects changed audio', async () => {
    const f = vi.fn(async () => response()), service = newDictationService(f)
    const args = ['user-test', 'req-test-01', audio(), 'key'] as const
    expect(await Promise.all([service(...args), service(...args)])).toEqual([{ transcript: 'Hello world.' }, { transcript: 'Hello world.' }])
    expect(f).toHaveBeenCalledTimes(1)
    const changed = audio(); new DataView(changed).setInt16(44, 1234, true)
    await expect(service('user-test', 'req-test-01', changed, 'key')).rejects.toMatchObject({ code: 'dictation_conflict' })
    expect(await service('user-other', 'req-test-01', changed, 'key')).toEqual({ transcript: 'Hello world.' })
    expect(f).toHaveBeenCalledTimes(2)
  })
  it('enforces per-user rate limit without dispatching seventh recording', async () => {
    const f = vi.fn(async () => response()), service = newDictationService(f)
    for (let i = 0; i < 6; i++) await service('user-test', 'req-test-' + i, audio(), 'key')
    await expect(service('user-test', 'req-test-6', audio(), 'key')).rejects.toMatchObject({ code: 'rate_limited', extra: { safeRetry: true } })
    expect(f).toHaveBeenCalledTimes(6)
  })
})

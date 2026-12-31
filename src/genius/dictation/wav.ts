/** Canonical PCM WAV shared by the browser encoder and server validator.
 * The server accepts no compressed audio or client-reported duration; both duration and bytes are exact. */
export const DICTATION_SAMPLE_RATE = 16_000
export const DICTATION_SECONDS = 60
export const DICTATION_MAX_BYTES = 44 + DICTATION_SAMPLE_RATE * DICTATION_SECONDS * 2
export const DICTATION_MIN_SAMPLES = 3_200

export function pcmWav(samples: Float32Array): ArrayBuffer {
  if (samples.length < DICTATION_MIN_SAMPLES || samples.length > DICTATION_SAMPLE_RATE * DICTATION_SECONDS) throw new Error('Record between 0.2 and 60 seconds.')
  const out = new ArrayBuffer(44 + samples.length * 2)
  const v = new DataView(out)
  const ascii = (at: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(at + i, s.charCodeAt(i)) }
  ascii(0, 'RIFF'); v.setUint32(4, out.byteLength - 8, true); ascii(8, 'WAVE'); ascii(12, 'fmt ')
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true)
  v.setUint32(24, DICTATION_SAMPLE_RATE, true); v.setUint32(28, DICTATION_SAMPLE_RATE * 2, true)
  v.setUint16(32, 2, true); v.setUint16(34, 16, true)
  ascii(36, 'data'); v.setUint32(40, samples.length * 2, true)
  for (let i = 0; i < samples.length; i++) {
    const n = Number.isFinite(samples[i]) ? Math.max(-1, Math.min(1, samples[i])) : 0
    v.setInt16(44 + i * 2, n < 0 ? n * 32768 : n * 32767, true)
  }
  return out
}

export function wavSeconds(bytes: ArrayBuffer): number | null {
  if (bytes.byteLength < 44 + DICTATION_MIN_SAMPLES * 2 || bytes.byteLength > DICTATION_MAX_BYTES || (bytes.byteLength - 44) % 2) return null
  const v = new DataView(bytes)
  const ascii = (at: number, s: string) => [...s].every((ch, i) => v.getUint8(at + i) === ch.charCodeAt(0))
  if (!ascii(0, 'RIFF') || !ascii(8, 'WAVE') || !ascii(12, 'fmt ') || !ascii(36, 'data')
      || v.getUint32(4, true) !== bytes.byteLength - 8 || v.getUint32(16, true) !== 16
      || v.getUint16(20, true) !== 1 || v.getUint16(22, true) !== 1 || v.getUint32(24, true) !== DICTATION_SAMPLE_RATE
      || v.getUint32(28, true) !== DICTATION_SAMPLE_RATE * 2 || v.getUint16(32, true) !== 2 || v.getUint16(34, true) !== 16
      || v.getUint32(40, true) !== bytes.byteLength - 44) return null
  return (bytes.byteLength - 44) / (DICTATION_SAMPLE_RATE * 2)
}

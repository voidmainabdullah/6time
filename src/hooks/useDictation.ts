import { useEffect, useRef, useState } from 'react'
import { api, ApiFailure } from '#/lib/api'
import { DICTATION_SAMPLE_RATE, DICTATION_SECONDS, pcmWav } from '#/genius/dictation/wav'

type Phase = 'idle' | 'starting' | 'recording' | 'preparing' | 'review' | 'transcribing' | 'error'
type Session = {
  scope: string
  stream?: MediaStream
  recorder?: MediaRecorder
  chunks: Blob[]
  bytes: number
  started?: number
  ticker?: ReturnType<typeof setInterval>
  timer?: ReturnType<typeof setTimeout>
  intent: 'review' | 'submit'
  controller?: AbortController
  audio?: Blob
  id: string
}

function dispose(s?: Session | null) {
  if (!s) return
  clearInterval(s.ticker); clearTimeout(s.timer)
  if (s.recorder) {
    s.recorder.ondataavailable = null; s.recorder.onstop = null; s.recorder.onerror = null
    if (s.recorder.state !== 'inactive') { try { s.recorder.stop() } catch { /* already stopped */ } }
  }
  s.stream?.getTracks().forEach(t => t.stop())
  s.controller?.abort(); s.chunks = []; s.audio = undefined
}

async function encode(chunks: Blob[], type: string): Promise<Blob> {
  const context = new AudioContext()
  try {
    const decoded = await context.decodeAudioData(await new Blob(chunks, { type }).arrayBuffer())
    if (decoded.duration > DICTATION_SECONDS + 0.1 || decoded.duration < 0.2) throw new Error('Record between 0.2 and 60 seconds.')
    const length = Math.min(DICTATION_SECONDS * DICTATION_SAMPLE_RATE, Math.floor(decoded.duration * DICTATION_SAMPLE_RATE))
    const down = new OfflineAudioContext(1, length, DICTATION_SAMPLE_RATE)
    const src = down.createBufferSource(); src.buffer = decoded; src.connect(down.destination); src.start()
    const result = await down.startRendering()
    return new Blob([pcmWav(result.getChannelData(0))], { type: 'audio/wav' })
  } finally { void context.close().catch(() => undefined) }
}

/** Recorded locally until the user explicitly requests transcription. Never submits a Genius message. */
export function useDictation(onText: (text: string) => void, scope = '') {
  const [supported, setSupported] = useState(false)
  const [phase, setPhase] = useState<Phase>('idle')
  const [seconds, setSeconds] = useState(0)
  const [error, setError] = useState('')
  const [canRetry, setCanRetry] = useState(false)
  const live = useRef<Session | null>(null)
  const cb = useRef(onText); cb.current = onText
  const currentScope = useRef(scope); currentScope.current = scope
  const active = (s: Session) => live.current === s && currentScope.current === s.scope
  useEffect(() => {
    setSupported(window.isSecureContext && !!navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== 'undefined' && typeof AudioContext !== 'undefined' && typeof OfflineAudioContext !== 'undefined')
  }, [])
  useEffect(() => {
    setPhase('idle'); setError(''); setCanRetry(false); setSeconds(0)
    return () => { const s = live.current; live.current = null; dispose(s) }
  }, [scope])

  function cancel() {
    const s = live.current; live.current = null; dispose(s)
    setPhase('idle'); setError(''); setCanRetry(false); setSeconds(0)
  }
  function fail(s: Session, message: string, retry = false) {
    if (!active(s)) return
    if (!retry) { live.current = null; dispose(s) }
    setError(message); setCanRetry(retry); setPhase('error')
  }
  async function transcribe(s = live.current) {
    if (!s || !s.audio || !active(s) || s.controller) return
    setPhase('transcribing'); setError(''); setCanRetry(false)
    const controller = new AbortController(); s.controller = controller
    const deadline = setTimeout(() => controller.abort(), 40_000)
    try {
      const form = new FormData()
      form.append('audio', s.audio, 'dictation.wav'); form.append('requestId', s.id)
      const result = await api<{ transcript: string }>('/api/dictation', { method: 'POST', form, signal: controller.signal })
      if (!active(s)) return
      if (!result.transcript?.trim()) { fail(s, 'No speech detected. Try recording again.'); return }
      cb.current(result.transcript.trim())
      cancel()
    } catch (e) {
      if (!active(s)) return
      if (e instanceof ApiFailure && e.data.safeRetry === true) {
        s.controller = undefined
        fail(s, e.message, true)
      } else {
        fail(s, e instanceof ApiFailure && e.status !== 0 ? e.message : 'Could not confirm transcription. It was not automatically retried. Record again if needed.')
      }
    } finally { clearTimeout(deadline) }
  }
  function stop(s: Session, intent: Session['intent']) {
    if (!active(s) || s.recorder?.state !== 'recording') return
    s.intent = intent
    clearInterval(s.ticker); clearTimeout(s.timer)
    setPhase('preparing')
    try { s.recorder.stop() } catch { fail(s, 'Could not finish the recording. Try again.') }
    s.stream?.getTracks().forEach(t => t.stop())
  }
  async function start() {
    if (!supported || live.current) return
    const s: Session = { scope, id: crypto.randomUUID(), chunks: [], bytes: 0, intent: 'review' }
    live.current = s
    setPhase('starting'); setError(''); setCanRetry(false); setSeconds(0)
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 }, video: false })
      if (!active(s)) { stream.getTracks().forEach(t => t.stop()); return }
      s.stream = stream
      const type = ['audio/webm;codecs=opus','audio/mp4','audio/ogg;codecs=opus'].find(t => MediaRecorder.isTypeSupported(t))
      const recorder = new MediaRecorder(stream, { ...(type ? { mimeType: type } : {}), audioBitsPerSecond: 64_000 })
      s.recorder = recorder
      recorder.ondataavailable = e => {
        if (!active(s) || !e.data.size) return
        s.bytes += e.data.size
        if (s.bytes > 4 * 1024 * 1024) { fail(s, 'Recording exceeded the allowed size. Try a shorter recording.'); return }
        s.chunks.push(e.data)
      }
      recorder.onerror = () => fail(s, 'Microphone recording failed. Try again.')
      recorder.onstop = async () => {
        s.stream?.getTracks().forEach(t => t.stop())
        clearInterval(s.ticker); clearTimeout(s.timer)
        if (!active(s)) return
        setPhase('preparing')
        try {
          s.audio = await encode(s.chunks, recorder.mimeType)
          if (!active(s)) return
          s.chunks = []
          if (s.intent === 'submit') await transcribe(s)
          else setPhase('review')
        } catch { fail(s, 'Could not read the recording. Try speaking for at least a second.') }
      }
      recorder.start(250)
      s.started = Date.now()
      s.ticker = setInterval(() => { if (active(s)) setSeconds(Math.min(60, Math.floor((Date.now() - s.started!) / 1000))) }, 250)
      s.timer = setTimeout(() => stop(s, 'review'), 59_000)
      setPhase('recording')
    } catch (e) {
      const denied = e instanceof DOMException && (e.name === 'NotAllowedError' || e.name === 'SecurityError')
      fail(s, denied ? 'Microphone access was denied. Allow microphone access in browser settings and try again.' : 'Microphone is unavailable. Check your device and browser settings.')
    }
  }
  function toggle() {
    if (phase === 'recording' && live.current) stop(live.current, 'submit')
    else if (phase === 'idle' || (phase === 'error' && !canRetry)) void start()
  }
  return { supported, phase, listening: phase === 'recording', busy: !['idle','error'].includes(phase) || canRetry, seconds, error, canRetry, toggle, cancel, transcribe: () => void transcribe() }
}

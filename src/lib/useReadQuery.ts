import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiFailure } from './api'

/** An initial read must eventually leave loading. No automatic retries are
 * performed here; the existing session renewal rule remains in api(). */
export const READ_TIMEOUT_MS = 30_000

interface Snapshot<T> {
  scope: string
  data?: T
  error?: Error
  loading: boolean
}

interface Flight {
  scope: string
  id: number
  controller: AbortController
  promise: Promise<void>
}

const normalizeError = (e: unknown) => e instanceof Error ? e : new Error('Could not load this information. Please try again.')
/** A refresh may keep last-known data ONLY for the exact same query/identity.
 * A session or permission refusal is authoritative, not a transient outage. */
export function canRetainRead(e: unknown) {
  return !(e instanceof ApiFailure && (e.status === 401 || e.status === 403 || e.status === 404 || e.setupRequired || e.code === 'unauthorized' || e.code === 'forbidden'))
}

/** Deadline helper also used by the existing shared account read. */
export async function readWithDeadline<T>(read: (signal: AbortSignal) => Promise<T>, controller = new AbortController()): Promise<T> {
  const signal = controller.signal
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    if (signal.aborted) throw new DOMException('Read cancelled', 'AbortError')
    return await Promise.race([
      Promise.resolve().then(() => { if (signal.aborted) throw new DOMException('Read cancelled', 'AbortError'); return read(signal) }),
      new Promise<never>((_, reject) => {
        onAbort = () => reject(new DOMException('Read cancelled', 'AbortError'))
        signal.addEventListener('abort', onAbort, { once: true })
        timer = setTimeout(() => {
          reject(new ApiFailure(408, 'read_timeout', 'This request took too long. Check your connection and try again.'))
          controller.abort()
        }, READ_TIMEOUT_MS)
      }),
    ])
  } finally {
    clearTimeout(timer)
    if (onAbort) signal.removeEventListener('abort', onAbort)
  }
}

export function useReadQuery<T>(scope: string, read: (signal: AbortSignal) => Promise<T>, enabled = true) {
  const [snapshot, setSnapshot] = useState<Snapshot<T>>({ scope, loading: enabled })
  const sequence = useRef(0)
  const active = useRef<Flight | null>(null)
  const currentScope = useRef(scope)

  const cancel = useCallback(() => {
    sequence.current++
    active.current?.controller.abort()
    active.current = null
  }, [])

  const reload = useCallback((): Promise<void> => {
    if (!enabled || currentScope.current !== scope) return Promise.resolve()
    if (active.current?.scope === scope) return active.current.promise
    cancel()
    const id = ++sequence.current
    const controller = new AbortController()
    setSnapshot((prev) => ({ scope, data: prev.scope === scope ? prev.data : undefined, loading: true }))
    const promise = (async () => {
      try {
        const data = await readWithDeadline(read, controller)
        if (sequence.current === id && currentScope.current === scope) setSnapshot({ scope, data, loading: false })
      } catch (e) {
        if (sequence.current !== id || currentScope.current !== scope) return
        const error = normalizeError(e)
        setSnapshot((prev) => ({
          scope,
          data: prev.scope === scope && canRetainRead(error) ? prev.data : undefined,
          error,
          loading: false,
        }))
      } finally {
        if (active.current?.id === id) active.current = null
      }
    })()
    active.current = { scope, id, controller, promise }
    return promise
  }, [scope, read, enabled, cancel])

  useEffect(() => {
    currentScope.current = scope
    if (enabled) void reload()
    else setSnapshot({ scope, loading: false })
    return cancel
  }, [scope, enabled, reload, cancel])

  const setData = useCallback((update: (previous: T | undefined) => T | undefined) => {
    if (!enabled || currentScope.current !== scope) return
    setSnapshot((prev) => prev.scope === scope ? { ...prev, data: update(prev.data) } : prev)
  }, [scope, enabled])

  // On a route / query / identity change, never render the previous query's
  // data while waiting for the effect which starts the next fetch.
  const visible: Snapshot<T> = enabled && snapshot.scope === scope ? snapshot : { scope, loading: enabled }
  return { data: visible.data, error: visible.error, loading: visible.loading, reload, setData }
}

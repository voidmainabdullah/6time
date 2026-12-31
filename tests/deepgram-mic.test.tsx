// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useDictation } from '#/hooks/useDictation'

const { api } = vi.hoisted(() => ({ api: vi.fn() }))
vi.mock('#/lib/api', () => ({ api, ApiFailure: class extends Error {} }))
let stopTrack: ReturnType<typeof vi.fn>
let requestMic: ReturnType<typeof vi.fn>
class FakeRecorder {
  static isTypeSupported() { return true }
  state = 'inactive'
  ondataavailable: unknown
  onstop: unknown
  onerror: unknown
  start() { this.state = 'recording' }
  stop() { this.state = 'inactive' }
}

beforeEach(() => {
  api.mockReset()
  stopTrack = vi.fn()
  requestMic = vi.fn(async () => ({ getTracks: () => [{ stop: stopTrack }] }))
  vi.stubGlobal('isSecureContext', true)
  vi.stubGlobal('MediaRecorder', FakeRecorder)
  vi.stubGlobal('AudioContext', class {})
  vi.stubGlobal('OfflineAudioContext', class {})
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: requestMic } })
})
afterEach(() => { vi.unstubAllGlobals(); Reflect.deleteProperty(navigator, "mediaDevices") })

it('requests permission on click only, never uploads during recording, cancels and releases the mic', async () => {
  const onText = vi.fn()
  const { result, unmount } = renderHook(() => useDictation(onText, 'user/workspace/chat'))
  expect(requestMic).not.toHaveBeenCalled()
  await act(async () => result.current.toggle())
  expect(result.current.phase).toBe('recording')
  expect(api).not.toHaveBeenCalled()
  act(() => result.current.cancel())
  expect(stopTrack).toHaveBeenCalled()
  expect(result.current.phase).toBe('idle')
  expect(api).not.toHaveBeenCalled(); expect(onText).not.toHaveBeenCalled()
  unmount()
})

it('uses useful error on microphone denial', async () => {
  requestMic.mockRejectedValueOnce(new DOMException('denied', 'NotAllowedError'))
  const { result } = renderHook(() => useDictation(vi.fn()))
  await act(async () => result.current.toggle())
  expect(result.current.error).toContain('Microphone access was denied')
  expect(api).not.toHaveBeenCalled()
})

it('a workspace switch cancels capture before any audio is sent', async () => {
  const { result, rerender } = renderHook(({ scope }) => useDictation(vi.fn(), scope), { initialProps: { scope: 'workspace1' } })
  await act(async () => result.current.toggle())
  expect(result.current.listening).toBe(true)
  rerender({ scope: 'workspace2' })
  expect(stopTrack).toHaveBeenCalled()
  expect(result.current.phase).toBe('idle')
  expect(api).not.toHaveBeenCalled()
})

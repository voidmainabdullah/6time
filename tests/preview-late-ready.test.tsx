// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { PreviewFrame } from '#/components/preview/PreviewFrame'
it('keeps the same iframe alive past the slow notice and accepts a late ready message only from its window', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  try {
    await act(async () =>
      root.render(
        <PreviewFrame
          world={null}
          page="overview"
          onPage={() => {}}
          device="desktop"
          selectMode={false}
          held={[]}
          onAsk={() => {}}
          startTimeoutMs={100}
        />,
      ),
    )
    const original = host.querySelector('iframe')!
    await act(async () => {
      vi.advanceTimersByTime(101)
    })
    expect(host.querySelector('[data-testid="preview-slow"]')).toBeTruthy()
    expect(host.querySelector('iframe')).toBe(original)
    const ready = (source: Window | null) =>
      window.dispatchEvent(
        new MessageEvent('message', { source, origin: window.location.origin, data: { t: 'geni:ready' } }),
      )
    await act(async () => {
      ready(window)
    })
    expect(host.querySelector('[data-ready="true"]')).toBeNull()
    await act(async () => {
      ready(original.contentWindow)
    })
    expect(host.querySelector('[data-ready="true"]')).toBeTruthy()
    expect(host.querySelector('[data-testid="preview-slow"]')).toBeNull()
    expect(host.querySelector('iframe')).toBe(original)
  } finally {
    await act(async () => root.unmount())
    host.remove()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

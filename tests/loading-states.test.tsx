// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiFailure } from '#/lib/api'
import { Loadable, useApiData } from '#/lib/useApiData'
import { READ_TIMEOUT_MS, useReadQuery } from '#/lib/useReadQuery'
import { PageSkeleton, Spinner } from '#/components/ui/misc'
import { FilesPage } from '#/pages/FilesPage'
import { useAuthStore } from '#/genius/auth/authStore'

const { api } = vi.hoisted(() => ({ api: vi.fn() }))
vi.mock('#/lib/api', async (original) => ({ ...await original<typeof import('#/lib/api')>(), api }))

const deferred = <T,>() => {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

beforeEach(() => {
  api.mockReset()
  useAuthStore.setState({ status: 'signedIn', userId: 'test-user' })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  useAuthStore.setState({ status: 'loading', userId: undefined })
})

describe('real query-backed pages represent loading, failure and successful emptiness', () => {
  it('Cloud files reserves a table skeleton until a genuine response says there are no files', async () => {
    const first = deferred<unknown>()
    api.mockReturnValueOnce(first.promise)
    render(<FilesPage />)
    expect(screen.getByTestId('page-skeleton')).toBeTruthy()
    expect(screen.getByRole('status').textContent).toContain('Loading cloud files')
    expect(screen.queryByText('No files yet')).toBeNull()
    await act(async () => { first.resolve({ files: [], storage: { used_bytes: 0, limit_bytes: 1000, remaining_bytes: 1000 } }) })
    expect(screen.getByText('No files yet')).toBeTruthy()
    expect(screen.queryByTestId('page-skeleton')).toBeNull()
  })

  it('shows partial upload results and does not retry uncertain writes or start remaining files', async () => {
    const storage = { used_bytes: 0, limit_bytes: 1000, remaining_bytes: 1000 }
    api.mockResolvedValueOnce({ files: [], storage })
      .mockResolvedValueOnce({ file: { id: 'f1', file_name: 'one.txt', mime_type: 'text/plain', size_bytes: 10, created_at: '2026-12-30T00:00:00Z' }, storage })
      .mockRejectedValueOnce(new Error('Connection lost'))
    const { container } = render(<FilesPage />)
    await screen.findByText('No files yet')
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [new File(['1'], 'one.txt'), new File(['2'], 'two.txt'), new File(['3'], 'three.txt')] } })
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('1 of 3 uploads completed'))
    expect(screen.getByRole('alert').textContent).toContain('1 remaining file was not uploaded')
    expect(screen.getByText('one.txt')).toBeTruthy()
    expect(api.mock.calls.filter((args) => args[1]?.form)).toHaveLength(2)
    expect(screen.getByRole('button', { name: 'Refresh files' })).toBeTruthy()
  })

  it('Cloud files failure has an explicit read retry and does not pretend the folder is empty', async () => {
    api.mockRejectedValueOnce(new ApiFailure(503, 'network', 'Connection unavailable')).mockResolvedValueOnce({ files: [], storage: { used_bytes: 0, limit_bytes: 1000, remaining_bytes: 1000 } })
    render(<FilesPage />)
    await screen.findByRole('alert')
    expect(screen.getByRole('alert').textContent).toContain('Connection unavailable')
    expect(screen.queryByText('No files yet')).toBeNull()
    expect(api).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('No files yet')).toBeTruthy()
    expect(api).toHaveBeenCalledTimes(2)
  })
})

function Probe({ path }: { path: string }) {
  const q = useApiData<{ name: string }>(path)
  return <><button onClick={q.reload}>Refresh test</button><Loadable q={q} loadingLabel="Fetching records…">{(d) => <p>{d.name}</p>}</Loadable></>
}

describe('retained results are safe and retries are bounded', () => {
  it('retains successful content only on same-query transient failure, and clears it on forbidden', async () => {
    const second = deferred<unknown>()
    api.mockResolvedValueOnce({ name: 'Current result' }).mockReturnValueOnce(second.promise).mockRejectedValueOnce(new ApiFailure(403, 'forbidden', 'Access revoked'))
    render(<Probe path="/api/test" />)
    expect(await screen.findByText('Current result')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Refresh test' }))
    expect(screen.getByText('Current result')).toBeTruthy()
    expect(screen.getByText('Refreshing information…')).toBeTruthy()
    await act(async () => { second.reject(new ApiFailure(502, 'temporary', 'Unavailable')) })
    expect(screen.getByText('Current result')).toBeTruthy()
    expect(screen.getByText('Could not refresh')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('You do not have access to this page')).toBeTruthy()
    expect(screen.queryByText('Current result')).toBeNull()
    expect(api).toHaveBeenCalledTimes(3)
  })

  it('changing path or signed-in identity hides old data and aborts outstanding reads', async () => {
    const pending = deferred<unknown>()
    const last = deferred<unknown>()
    api.mockResolvedValueOnce({ name: 'First account' }).mockReturnValueOnce(pending.promise).mockReturnValueOnce(last.promise)
    const { rerender } = render(<Probe path="/api/page1" />)
    expect(await screen.findByText('First account')).toBeTruthy()
    rerender(<Probe path="/api/page2" />)
    expect(screen.queryByText('First account')).toBeNull()
    await waitFor(() => expect(api).toHaveBeenCalledTimes(2))
    const signal = api.mock.calls[1][1].signal as AbortSignal
    act(() => useAuthStore.setState({ userId: 'next-user' }))
    expect(signal.aborted).toBe(true)
    await act(async () => { pending.resolve({ name: 'Stale private result' }) })
    expect(screen.queryByText('Stale private result')).toBeNull()
    await act(async () => { last.resolve({ name: 'New account result' }) })
    expect(await screen.findByText('New account result')).toBeTruthy()
  })

  it('times out a stalled read, aborts transport, and only retries by explicit request', async () => {
    vi.useFakeTimers()
    const stalled = deferred<string>()
    const read = vi.fn<(signal: AbortSignal) => Promise<string>>().mockReturnValueOnce(stalled.promise).mockResolvedValueOnce('Success')
    const { result } = renderHook(() => useReadQuery('fixture', read))
    await act(async () => {})
    expect(read).toHaveBeenCalledTimes(1)
    expect(result.current.loading).toBe(true)
    await act(async () => { await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS) })
    expect(result.current.loading).toBe(false)
    expect(result.current.error?.message).toContain('took too long')
    expect(read.mock.calls[0][0].aborted).toBe(true)
    expect(read).toHaveBeenCalledTimes(1)
    await act(async () => { await Promise.all([result.current.reload(), result.current.reload()]) })
    expect(result.current.data).toBe('Success')
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('signed-out read state is not an infinite loading screen', () => {
    useAuthStore.setState({ status: 'signedOut', userId: undefined })
    render(<Probe path="/api/private" />)
    expect(screen.getByText('Sign in to continue')).toBeTruthy()
    expect(screen.queryByTestId('page-skeleton')).toBeNull()
    expect(api).not.toHaveBeenCalled()
  })

  it('loading indicators reserve a stable decorative layout and respect reduced motion', () => {
    const { rerender, container } = render(<PageSkeleton variant="form" header={false} label="Loading settings…" />)
    expect(screen.getByRole('status').getAttribute('aria-atomic')).toBe('true')
    expect(container.querySelectorAll('.skeleton')).toHaveLength(10)
    expect(container.querySelector('.skeleton')?.getAttribute('aria-hidden')).toBe('true')
    expect(container.querySelector('.skeleton')?.className).toContain('motion-reduce:animate-none')
    rerender(<Spinner label="Loading items" />)
    expect(screen.getByRole('status').className).toContain('motion-reduce:animate-none')
  })
})

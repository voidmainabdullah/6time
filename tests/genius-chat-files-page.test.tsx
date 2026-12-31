// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** The page side of chat files: the real client service and the real chips, with a scripted server. */
const page = vi.hoisted(() => ({ thread: 'thread_a1' as string | undefined, on: true, shown: [] as string[] }))
vi.mock('#/genius/service/chatThreads', () => ({ threadOf: () => (page.thread ? { id: page.thread } : undefined), threadsOn: () => page.on }))
vi.mock('#/utils/toast', () => ({ toast: { error: (a: string, b: string) => page.shown.push(`${a}: ${b}`), success: (a: string) => page.shown.push(a), info: () => {} }, confirmDialog: async () => true }))
import { fetchChatFile, keepOriginals, listMyFiles } from '#/genius/service/chatFiles'
import { MessageFiles } from '#/components/studio/MessageFiles'
import { useAuthStore } from '#/genius/auth/authStore'
import { useWorkspaceStore } from '#/stores/workspaceStore'

const ID = '0a000000-0000-4000-8000-000000000001'
const ok = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } })
const stored = (name: string) => ({ available: true, file: { id: ID, name, kind: 'txt', size: 3, sha256: 'x', extra: 'not for the message' } })
const net = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>()
// jsdom's Blob has no text(); every browser's has
Blob.prototype.text ??= function (this: Blob) { return new Promise((done) => { const r = new FileReader(); r.onload = () => done(String(r.result)); r.readAsText(this) }) }
let root: Root | null = null, host: HTMLElement
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  Object.assign(page, { thread: 'thread_a1', on: true, shown: [] })
  net.mockReset(); vi.stubGlobal('fetch', net)
  useAuthStore.setState({ userId: 'u1' } as never); useWorkspaceStore.setState({ currentId: 'w1' } as never)
  host = document.body.appendChild(document.createElement('div'))
})
afterEach(async () => { await act(async () => root?.unmount()); root = null; host.remove(); vi.unstubAllGlobals() })
const file = (n = 'a.txt') => new File(['abc'], n, { type: 'text/plain' })

describe('storing the originals before sending', () => {
  it('sends the file with its chat, and returns the short reference only', async () => {
    net.mockImplementation(async (_u, init) => { const f = init!.body as FormData; expect([f.get('workspaceId'), f.get('threadId'), (f.get('file') as File).name]).toEqual(['w1', 'thread_a1', 'a.txt']); return ok(stored('a.txt')) })
    expect(await keepOriginals('w1', [file()])).toEqual({ files: [{ id: ID, name: 'a.txt', kind: 'txt', size: 3 }], failed: [], moved: false })
  })
  it('a lost connection is tried once more; a refusal is not, and the reason is passed on', async () => {
    net.mockRejectedValueOnce(new TypeError('offline')).mockResolvedValueOnce(ok(stored('a.txt')))
    expect((await keepOriginals('w1', [file()])).files).toHaveLength(1)
    net.mockReset(); net.mockResolvedValue(ok({ error: 'quota_exceeded', message: 'Your storage is full.' }, 413))
    expect(await keepOriginals('w1', [file()])).toMatchObject({ files: [], failed: [{ name: 'a.txt' }] })
    expect(net).toHaveBeenCalledTimes(1)
  })
  it.each(['account', 'chat'])('says when the %s changed meanwhile, so that nothing is sent to the wrong place', async (what) => {
    net.mockImplementation(async () => { if (what === 'chat') page.thread = 'thread_b2'; else useAuthStore.setState({ userId: 'u2' } as never); return ok(stored('a.txt')) })
    expect((await keepOriginals('w1', [file()])).moved).toBe(true)
  })
  it('without conversations or without migration 1040 the message goes as before, with no error', async () => {
    page.on = false
    expect(await keepOriginals('w1', [file()])).toEqual({ files: [], failed: [], moved: false }); expect(net).not.toHaveBeenCalled()
    page.on = true; net.mockResolvedValue(ok({ available: false }))
    expect(await keepOriginals('w1', [file(), file('b.txt')])).toEqual({ files: [], failed: [], moved: false }); expect(net).toHaveBeenCalledTimes(1)
  })
  it('the list goes on to the last page, and a failing page fails it', async () => {
    net.mockResolvedValueOnce(ok({ available: true, files: [{ id: '1' }], next: '1' })).mockResolvedValueOnce(ok({ available: true, files: [{ id: '2' }], next: null }))
    expect(await listMyFiles('w1')).toHaveLength(2); expect(net.mock.calls[1][0]).toContain('after=1')
    net.mockResolvedValueOnce(ok({ available: true, files: [{ id: '1' }], next: '1' })).mockResolvedValueOnce(ok({ message: 'no' }, 500))
    await expect(listMyFiles('w1')).rejects.toBeTruthy()
  })
})

describe('the files of a message', () => {
  const show = async (kind = 'txt', name = 'a.txt') => { root = createRoot(host); await act(async () => root!.render(<MessageFiles files={[{ id: ID, name, kind: kind as never, size: 3 }]} />)) }
  const press = async (label: string) => { await act(async () => { (document.querySelector(label) as HTMLButtonElement).click(); await new Promise((r) => setTimeout(r, 30)) }) }
  it('text is shown as text, never as markup', async () => {
    net.mockResolvedValue(new Response('<img src=x onerror=alert(1)>'))
    await show(); await press('button[title="Open a.txt"]')
    expect(page.shown).toEqual([])
    expect(document.querySelector('pre')!.textContent).toBe('<img src=x onerror=alert(1)>'); expect(document.querySelector('pre img')).toBeNull()
  })
  it('an answer that arrives after the account changed is not shown, and an open file closes with the account', async () => {
    net.mockImplementation(async () => { useAuthStore.setState({ userId: 'u2' } as never); return new Response('secret of u1') })
    await show(); await press('button[title="Open a.txt"]')
    expect(document.body.textContent).not.toContain('secret of u1')
    net.mockResolvedValue(new Response('mine')); await press('button[title="Open a.txt"]')
    expect(document.body.textContent).toContain('mine')
    await act(async () => useAuthStore.setState({ userId: 'u3' } as never))
    expect(document.body.textContent).not.toContain('mine')
  })
  it('says why when it is gone, and can be deleted', async () => {
    net.mockImplementation(async () => ok({ error: 'not_found', message: 'That file does not exist, or it was deleted.' }, 404))
    await expect(fetchChatFile('w1', ID)).rejects.toThrow('was deleted')
    await show(); await press('button[title="Open a.txt"]')
    expect(page.shown.join()).toContain('it was deleted')
    net.mockResolvedValue(ok({ deleted: true })); await press('button[aria-label="Delete a.txt"]')
    expect(host.textContent).toContain('a.txt was deleted')
  })
})

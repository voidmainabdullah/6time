import { api, ApiFailure } from '#/lib/api'
import { sessionToken, useAuthStore } from '#/genius/auth/authStore'
import type { ChatFile, ChatFileRef } from '#/genius/threads/files'
import { threadOf, threadsOn } from './chatThreads'

const currentUserId = () => useAuthStore.getState().userId
/** The original files of a chat, as the page uses them (server/genius/chatFiles.ts). Nothing of a file is kept in the browser. */
const url = (q: Record<string, string>) => `/api/chat-files?${new URLSearchParams(q)}`

export interface Kept { files: ChatFileRef[]; /** names of files whose original could not be stored, with the reason */ failed: { name: string; why: string }[]; /** the person, workspace or chat changed meanwhile */ moved: boolean }
/**
 * Stores the originals of the message that is about to be sent. It never throws: when one cannot be stored the message still goes, with the
 * text that was read, and the page says which original is missing. Without conversations or migration 1040 there is nothing to store them in.
 */
export async function keepOriginals(ws: string, files: readonly File[], timeoutMs = 60_000): Promise<Kept> {
  const out: Kept = { files: [], failed: [], moved: false }
  const thread = threadOf(ws)?.id, me = currentUserId()
  if (!files.length || !threadsOn() || !thread || !me) return out
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), timeoutMs)
  try {
    for (const f of files) {
      const form = new FormData()
      form.append('workspaceId', ws); form.append('threadId', thread); form.append('file', f, f.name)
      const send = () => api<{ available: boolean; file?: ChatFile }>('/api/chat-files', { form, signal: ctl.signal })
      try {
        // sending it a second time is harmless: a file that did arrive is found by its checksum and not stored again
        const r = await send().catch((e: unknown) => { if (e instanceof ApiFailure && (e.status === 0 || e.status >= 502) && !ctl.signal.aborted) return send(); throw e })
        if (r.available === false) break
        if (r.file) out.files.push({ id: r.file.id, name: r.file.name, kind: r.file.kind, size: r.file.size })
      } catch (e) { out.failed.push({ name: f.name, why: e instanceof ApiFailure ? e.message : 'The upload took too long.' }) }
    }
  } finally { clearTimeout(timer) }
  out.moved = currentUserId() !== me || threadOf(ws)?.id !== thread
  return out
}

/** the bytes, read again from the server each time: it checks that this person may still see them */
export async function fetchChatFile(ws: string, id: string): Promise<Blob> {
  const token = await sessionToken()
  let res: Response
  try { res = await fetch(url({ ws, id }), { headers: token ? { authorization: `Bearer ${token}` } : {}, cache: 'no-store' }) } catch { throw new Error('Could not reach the server. Check your connection and try again.') }
  if (!res.ok) { const d = (await res.json().catch(() => ({}))) as { message?: string }; throw new Error(d.message ?? 'The file could not be opened. Please try again.') }
  return res.blob()
}
export const deleteChatFile = (ws: string, id: string) => api<{ deleted: boolean }>(url({ ws, id }), { method: 'DELETE' })

/** what the export says about files: every original this person added here, with its checksum. Null when this database keeps none */
export async function listMyFiles(ws: string): Promise<ChatFile[] | null> {
  const out: ChatFile[] = []
  for (let after = ''; ;) {
    const r = await api<{ available: boolean; files: ChatFile[]; next: string | null }>(url({ ws, ...(after ? { after } : {}) }))
    if (!r.available) return null
    out.push(...r.files)
    if (!r.next) return out
    after = r.next
  }
}

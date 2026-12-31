import { useEffect, useState } from 'react'
import { Download, FileText, X } from 'lucide-react'
import { formatBytes } from '#/lib/storageQuota'
import { previewOf, type ChatFileRef } from '#/genius/threads/files'
import { useAuthStore } from '#/genius/auth/authStore'
import { useWorkspaceStore } from '#/stores/workspaceStore'
import { Modal } from '#/components/ui/Modal'
import { downloadBlob } from '#/utils/download'
import { confirmDialog, toast } from '#/utils/toast'

const MAX_SHOWN = 200_000
interface Shown { name: string; as: 'text' | 'image' | 'pdf'; url?: string; text?: string }

/** The original files a message came with: open the ones a browser can show, download all of them. Read from the server on every click. */
export function MessageFiles({ files }: { files: ChatFileRef[] }) {
  const ws = useWorkspaceStore((s) => s.currentId)
  const user = useAuthStore((s) => s.userId)
  const [busy, setBusy] = useState('')
  const [gone, setGone] = useState<string[]>([])
  const [shown, setShown] = useState<Shown | null>(null)
  useEffect(() => () => { if (shown?.url) URL.revokeObjectURL(shown.url) }, [shown])
  // another account or workspace: nothing of the one before stays open
  useEffect(() => { setShown(null) }, [ws, user])

  const get = async (f: ChatFileRef, how: 'open' | 'download') => {
    if (busy || !ws) return
    setBusy(f.id)
    try {
      const blob = await (await import('#/genius/service/chatFiles')).fetchChatFile(ws, f.id)
      if (useAuthStore.getState().userId !== user || useWorkspaceStore.getState().currentId !== ws) return
      const as = previewOf(f.kind)
      if (how === 'download' || !as) downloadBlob(blob, f.name)
      else if (as === 'text') { const t = await blob.text(); setShown({ name: f.name, as, text: t.length > MAX_SHOWN ? `${t.slice(0, MAX_SHOWN)}\n… (download the file to see the rest)` : t }) }
      else setShown({ name: f.name, as, url: URL.createObjectURL(blob) })
    } catch (e) { toast.error('Not opened', e instanceof Error ? e.message : 'Please try again.') } finally { setBusy('') }
  }
  const remove = async (f: ChatFileRef) => {
    if (busy || !ws || !(await confirmDialog({ title: `Delete “${f.name}”?`, message: 'The original file is removed for good. The message and the text that was read from it stay in the chat.', confirmLabel: 'Delete file', danger: true }))) return
    setBusy(f.id)
    try { await (await import('#/genius/service/chatFiles')).deleteChatFile(ws, f.id); setGone((p) => [...p, f.id]); toast.success('File deleted') } catch (e) { toast.error('Not deleted', e instanceof Error ? e.message : 'Please try again.') } finally { setBusy('') }
  }
  return (
    <>
      <ul className="mb-1.5 flex flex-wrap gap-1.5" aria-label="Files in this message">
        {files.map((f) => gone.includes(f.id) ? <li key={f.id} className="rounded-lg border border-line px-2 py-1.5 text-[12.5px] text-muted">{f.name} was deleted</li> : (
          <li key={f.id} className="flex max-w-full items-center rounded-lg border border-line bg-surface text-[12.5px]">
            <button type="button" disabled={!!busy} onClick={() => void get(f, 'open')} title={previewOf(f.kind) ? `Open ${f.name}` : `Download ${f.name}`} className="flex min-w-0 items-center gap-1.5 rounded-lg py-1.5 pl-2 pr-1.5 hover:bg-subtle disabled:opacity-60">
              <FileText size={13} className="shrink-0 text-muted" aria-hidden />
              <span className="truncate">{f.name}</span>
              <span className="shrink-0 text-[11px] text-muted-2">{busy === f.id ? 'Opening…' : formatBytes(f.size)}</span>
            </button>
            {previewOf(f.kind) && <button type="button" disabled={!!busy} aria-label={`Download ${f.name}`} onClick={() => void get(f, 'download')} className="grid size-7 shrink-0 place-items-center rounded-lg text-muted hover:bg-subtle hover:text-fg disabled:opacity-60"><Download size={13} /></button>}
            <button type="button" disabled={!!busy} aria-label={`Delete ${f.name}`} onClick={() => void remove(f)} className="grid size-7 shrink-0 place-items-center rounded-lg text-muted hover:bg-subtle hover:text-fg disabled:opacity-60"><X size={13} /></button>
          </li>
        ))}
      </ul>
      <Modal open={!!shown} onClose={() => setShown(null)} title={shown?.name ?? ''} size="lg">
        {shown?.as === 'text' && <pre className="max-h-[70vh] overflow-auto text-[12.5px] leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">{shown.text}</pre>}
        {shown?.as === 'image' && <img src={shown.url} alt={shown.name} className="mx-auto max-h-[70vh] max-w-full object-contain" />}
        {shown?.as === 'pdf' && <iframe src={shown.url} title={shown.name} className="h-[70vh] w-full rounded-lg border border-line" />}
      </Modal>
    </>
  )
}

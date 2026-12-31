import { useRef, useState } from 'react'
import { format } from 'date-fns'
import { Page } from '#/components/layout/Page'
import { StorageMeter } from '#/components/account/StorageMeter'
import { Button } from '#/components/ui/Button'
import { Dropzone } from '#/components/ui/controls'
import { Card, EmptyState, Notice, PageHeader } from '#/components/ui/misc'
import { api, errorMessage } from '#/lib/api'
import { formatBytes } from '#/lib/storageQuota'
import { Loadable, useApiData } from '#/lib/useApiData'
import { useAccountStore } from '#/stores/accountStore'
import { confirmDialog, toast } from '#/utils/toast'
import { useAuthStore } from '#/genius/auth/authStore'

interface FileRow { id: string; file_name: string; mime_type: string | null; size_bytes: number; created_at: string }
interface Storage { used_bytes: number; limit_bytes: number; remaining_bytes: number }
interface FilesData { files: FileRow[]; storage: Storage }

/** Private cloud files. Every upload is quota-checked in the database before any byte is stored; downloads use short-lived signed links. */
export function FilesPage() {
  const userId = useAuthStore(s => s.userId)
  const status = useAuthStore(s => s.status)
  return <AccountFiles key={JSON.stringify([status, userId])} userId={userId} />
}

function AccountFiles({ userId }: { userId?: string }) {
  const stillCurrent = () => useAuthStore.getState().status === 'signedIn' && useAuthStore.getState().userId === userId
  const q = useApiData<FilesData & { ok: true }>('/api/files')
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState<{ done: number; total: number }>()
  const uploadInFlight = useRef(false)
  const [error, setError] = useState<string>()
  const refreshAccount = useAccountStore((s) => s.refresh)

  async function upload(files: File[]) {
    if (!files.length || uploadInFlight.current || !stillCurrent()) return
    uploadInFlight.current = true
    setBusy(true)
    setError(undefined)
    let done = 0
    setProgress({ done, total: files.length })
    for (const file of files) {
      if (!stillCurrent()) return
      try {
        const form = new FormData()
        form.append('file', file)
        const res = await api<{ file: FileRow; storage: Storage }>('/api/files', { form })
        if (!stillCurrent()) return
        q.setData((p) => (p ? { ...p, files: [res.file, ...p.files], storage: res.storage } : p))
        done++
        setProgress({ done, total: files.length })
      } catch (e) {
        if (!stillCurrent()) return
        const remaining = files.length - done - 1
        setError(`${done} of ${files.length} uploads completed. Could not confirm ${file.name}: ${errorMessage(e)}.${remaining ? ` ${remaining} remaining file${remaining === 1 ? ' was' : 's were'} not uploaded.` : ''} Refresh your files before retrying.`)
        break
      }
    }
    uploadInFlight.current = false
    setBusy(false)
    setProgress(undefined)
    if (done === files.length) toast.success('Upload complete', `${done} file${done === 1 ? '' : 's'} uploaded.`)
    void refreshAccount()
  }

  async function open(f: FileRow) {
    if (!stillCurrent()) return
    try {
      const res = await api<{ url: string }>(`/api/files?id=${encodeURIComponent(f.id)}`)
      if (stillCurrent()) window.open(res.url, '_blank', 'noopener,noreferrer')
    } catch (e) {
      if (stillCurrent()) toast.error('Could not open the file', errorMessage(e))
    }
  }

  async function remove(f: FileRow) {
    if (!(await confirmDialog({ title: `Delete “${f.file_name}”?`, message: 'The file is removed and its space is freed.', confirmLabel: 'Delete file', danger: true }))) return
    if (!stillCurrent()) return
    try {
      const res = await api<{ storage: Storage }>(`/api/files?id=${encodeURIComponent(f.id)}`, { method: 'DELETE' })
      if (!stillCurrent()) return
      q.setData((p) => (p ? { ...p, files: p.files.filter((x) => x.id !== f.id), storage: res.storage } : p))
      void refreshAccount()
    } catch (e) {
      if (stillCurrent()) toast.error('Could not delete the file', errorMessage(e))
    }
  }

  return (
    <Page title="Cloud files">
      <PageHeader
        title="Cloud files"
        icon="HardDrive"
        description="Files you upload here are private to your account."
      />
      <Loadable q={q} variant="table" loadingLabel="Loading cloud files…">
        {(d) => (
          <div className="space-y-4">
            <Dropzone multiple compact disabled={busy} aria-label="Choose files to upload" title={busy && progress ? `Uploading (${progress.done}/${progress.total} complete)…` : 'Drop files here or click to upload'} hint="Private to your account" onFiles={(fs) => void upload(fs)} />
            <Card className="p-5"><StorageMeter used={d.storage.used_bytes} limit={d.storage.limit_bytes} /></Card>
            {busy && progress && <p role="status" aria-live="polite" className="text-sm text-muted">{progress.done} of {progress.total} files uploaded</p>}
            {error && <div role="alert" className="space-y-2"><Notice tone="danger">{error}</Notice><Button size="sm" icon="RefreshCw" onClick={() => { setError(undefined); q.reload() }}>Refresh files</Button></div>}
            {d.files.length === 0 ? (
              <EmptyState icon="HardDrive" title="No files yet" description="Upload a file to store it privately in your account."  />
            ) : (
              <Card>
                <ul className="divide-y divide-line">
                  {d.files.map((f) => (
                    <li key={f.id} className="flex items-center gap-3 px-4 py-3 text-[13px]">
                      <span className="min-w-0 flex-1"><span className="block truncate font-medium">{f.file_name}</span><span className="block text-xs text-muted">{formatBytes(f.size_bytes)} · {format(new Date(f.created_at), 'MMM d, yyyy HH:mm')}</span></span>
                      <Button size="xs" icon="ExternalLink" onClick={() => void open(f)}>Open</Button>
                      <Button size="xs" variant="ghost" icon="Trash2" aria-label={`Delete ${f.file_name}`} onClick={() => void remove(f)} />
                    </li>
                  ))}
                </ul>
              </Card>
            )}
          </div>
        )}
      </Loadable>
    </Page>
  )
}

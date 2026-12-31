import type { SupabaseClient } from '@supabase/supabase-js'
import { RateLimiter } from '#/genius/ai/cache'
import { MAX_UPLOAD_BYTES, sniffMismatch, validateUpload } from '#/files/kinds'
import { previewOf, type ChatFile } from '#/genius/threads/files'
import type { Ctx } from '#/server/context'
import { CrmRepository, type RpcClient } from '#/server/crm/repository'
import { ApiError } from '#/server/http'
import { storeObject } from '#/server/storage'

/**
 * The original files of a chat: kept in the private bucket with the quota of cloud storage (server/storage.ts), tied to their conversation by
 * migration 1040. Reading, listing and deleting run as the signed-in person; storing uses the server's key with the verified user id, and the
 * database checks that person's access before and after the bytes travelled. No link to a file is ever handed out: every download comes through
 * here, so access that was taken away ends at once.
 */
const WS = /^[A-Za-z0-9_-]{1,80}$/, THREAD = /^[A-Za-z0-9_-]{8,60}$/, UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const limiter = new RateLimiter(30, 60_000)
const repoOf = (ctx: Ctx) => new CrmRepository(ctx.db as unknown as RpcClient, ctx.userId)
const notReady = (e: unknown) => e instanceof ApiError && e.code === 'database_not_ready'
const sha256 = async (b: Uint8Array) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', b as BufferSource))].map((x) => x.toString(16).padStart(2, '0')).join('')
const field = (v: unknown, re: RegExp, what: string) => { if (typeof v !== 'string' || !re.test(v)) throw new ApiError(400, 'bad_request', `Invalid ${what}.`); return v }

const REFUSED: Record<string, [number, string]> = {
  not_found: [404, 'That chat does not exist, or you no longer have access to it.'],
  forbidden: [403, 'You can read this chat but not add files to it.'],
  thread_deleted: [404, 'This chat was deleted.'],
  upload_expired: [409, 'The upload took too long and was given up. Attach the file again.'],
}
const refuse = (code = 'failed'): never => { const [status, message] = REFUSED[code] ?? [500, 'The file could not be stored. Please try again.']; throw new ApiError(status, code, message) }
type Answer = { ok: boolean; code?: string; existing?: ChatFile | null; file?: ChatFile }

/** false: this database does not have migration 1040, so originals are not kept (the chat works as it did before) */
export async function uploadChatFile(ctx: Ctx, request: Request): Promise<{ available: false } | { available: true; file: ChatFile; duplicate: boolean }> {
  if (!limiter.take(ctx.userId, 'chat-file')) throw new ApiError(429, 'rate_limited', 'You are attaching files too quickly. Wait a few seconds and try again.')
  const declared = Number(request.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > MAX_UPLOAD_BYTES + 256 * 1024) throw new ApiError(413, 'file_too_large', 'That file is too large to attach.')
  let form: FormData
  // a connection that breaks off ends here: nothing was reserved or stored yet
  try { form = await request.formData() } catch { throw new ApiError(400, 'bad_request', 'The upload was cut off. Attach the file again.') }
  const ws = field(form.get('workspaceId'), WS, 'workspace'), thread = field(form.get('threadId'), THREAD, 'chat')
  const file = form.get('file')
  if (!(file instanceof File)) throw new ApiError(400, 'bad_request', 'No file was attached.')
  const name = [...file.name].filter((c) => c >= ' ' && c !== '\u007f').join('').replace(/^.*[\\/]/, '').trim().slice(-200)
  const v = validateUpload({ name, size: file.size })
  if (!v.ok) throw new ApiError(v.code === 'too_large' ? 413 : 415, v.code === 'too_large' ? 'file_too_large' : v.code === 'empty' ? 'empty_file' : 'unsupported_type', v.message)
  const bytes = new Uint8Array(await file.arrayBuffer())
  const wrong = sniffMismatch(v.kind, bytes)
  if (wrong) throw new ApiError(422, 'file_corrupt', wrong)
  const sum = await sha256(bytes)
  const at = { p_user: ctx.userId, p_workspace: ws, p_thread: thread, p_name: name, p_sha256: sum }
  const server = new CrmRepository(ctx.admin as unknown as RpcClient)
  let before: Answer
  try { before = await server.call<Answer>('genius_file_begin', at) } catch (e) { if (notReady(e)) return { available: false }; throw e }
  if (!before.ok) refuse(before.code)
  // sent again after an answer that got lost: the file is there, and is neither stored nor counted twice
  if (before.existing) return { available: true, file: before.existing, duplicate: true }
  let kept: Answer | undefined
  // the type is worked out here from the name and the content; what the browser called it is not used
  await storeObject(ctx, new File([bytes], name, { type: v.mime }), async (id) => {
    kept = await server.call<Answer>('genius_file_attach', { ...at, p_file: id, p_kind: v.kind })
    return kept.ok && !!kept.file
  })
  if (kept?.file) return { available: true, file: kept.file, duplicate: false }
  if (kept?.ok && kept.existing) return { available: true, file: kept.existing, duplicate: true }
  return refuse(kept?.code)
}

export async function readChatFile(ctx: Ctx, wsId: string | null, fileId: string | null): Promise<Response> {
  const f = await repoOf(ctx).call<ChatFile & { bucket: string; path: string }>('genius_file_open', { p_workspace: field(wsId, WS, 'workspace'), p_file: field(fileId, UUID, 'file') })
  const got = await ctx.admin.storage.from(f.bucket).download(f.path)
  if (got.error || !got.data) {
    const status = Number((got.error as { status?: number; statusCode?: string | number } | null)?.status ?? (got.error as { statusCode?: string } | null)?.statusCode)
    if (status === 404 || status === 400) throw new ApiError(410, 'file_missing', 'The original of this file is missing from storage. Its text is still in the chat.')
    throw new ApiError(502, 'storage_error', 'The file could not be read right now. Please try again.')
  }
  const bytes = new Uint8Array(await got.data.arrayBuffer())
  if ((await sha256(bytes)) !== f.sha256) throw new ApiError(502, 'file_damaged', 'The stored file is not the one that was uploaded, so it was not handed out.')
  // whatever opens this address shows nothing and runs nothing: text goes out as plain text, everything else only as a download
  const type = previewOf(f.kind) === 'text' ? 'text/plain; charset=utf-8' : f.mime
  return new Response(bytes, {
    headers: {
      'content-type': type, 'content-length': String(bytes.length), 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox",
      'content-disposition': `attachment; filename="${f.name.replace(/[^A-Za-z0-9._ -]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(f.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`,
    },
  })
}

export async function listChatFiles(ctx: Ctx, wsId: string | null, thread: string | null, after: string | null): Promise<{ available: boolean; files: ChatFile[]; next: string | null }> {
  const page = 500
  try {
    const files = await repoOf(ctx).call<ChatFile[]>('genius_files_list', { p_workspace: field(wsId, WS, 'workspace'), p_thread: thread ? field(thread, THREAD, 'chat') : null, p_after: after ? field(after, UUID, 'file') : null, p_limit: page })
    return { available: true, files, next: files.length === page ? files[files.length - 1].id : null }
  } catch (e) { if (notReady(e)) return { available: false, files: [], next: null }; throw e }
}

export async function deleteChatFile(ctx: Ctx, wsId: string | null, fileId: string | null): Promise<boolean> {
  const gone = await repoOf(ctx).call<boolean>('genius_file_delete', { p_workspace: field(wsId, WS, 'workspace'), p_file: field(fileId, UUID, 'file') })
  if (gone) await sweepFiles(ctx.admin).catch(() => null)
  return gone
}

/**
 * Removes the objects of deleted files from the bucket. The database keeps each one on its list until it is really gone, so this can stop or
 * fail at any point and be run again; removing an object that is not there any more is not an error. Null without migration 1040.
 */
export async function sweepFiles(admin: Pick<SupabaseClient, 'rpc' | 'storage'>, limit = 100): Promise<{ removed: number; failed: number; stale: number; orphans: number } | null> {
  const db = new CrmRepository(admin as unknown as RpcClient)
  let s: { stale: number; orphans: number; purge: { bucket: string; path: string }[] }
  try { s = await db.call('genius_files_sweep', { p_limit: limit }) } catch (e) { if (notReady(e)) return null; throw e }
  let removed = 0, failed = 0
  for (const bucket of new Set(s.purge.map((p) => p.bucket))) {
    const paths = s.purge.filter((p) => p.bucket === bucket).map((p) => p.path)
    const r = await admin.storage.from(bucket).remove(paths).catch((e: unknown) => ({ error: e }))
    if (r.error) { failed += paths.length; console.warn('[chat-files] objects could not be removed, they stay on the list:', paths.length); continue }
    await db.call('genius_purge_done', { p_bucket: bucket, p_paths: paths })
    removed += paths.length
  }
  return { removed, failed, stale: s.stale, orphans: s.orphans }
}

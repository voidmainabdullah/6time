import { isPlanRefusal, planRecovery, type PlanRecovery } from '#/genius/intelligence/recovery'
import { withoutPhantomApproval } from '#/genius/intelligence/claims'
import type { ChatRef, ChatSupport, OpenedThread, StoredItem, SyncResult, ThreadsBody } from '#/genius/threads/contracts'
import { fileRefsOf } from '#/genius/threads/files'
import { storable } from '#/genius/service/chatText'
import type { TurnEnvelope } from '#/genius/turn/contracts'
import type { CrmCtx } from '#/server/crm/context'
import type { CrmRepository } from '#/server/crm/repository'
import { readServerEnv } from '#/server/env'
import { ApiError } from '#/server/http'
import type { StreamEvent as TurnStreamEvent } from './fastPath'

/**
 * Saved conversations (migration 1010), spoken to as the signed-in person: every call goes through the same user-token client as the rest of
 * the CRM, so the database decides what may be seen. Nothing here uses the service role.
 *
 * GENIUS_THREADS: unset = used when the database has the migration, `off` = never, `compare` = used, and each open logs how it differs from
 * the old single document (counts only). While it is not used, the page keeps saving the way it always did.
 */
const mode = () => (readServerEnv().GENIUS_THREADS ?? '').trim().toLowerCase()
const RETRY_AFTER = 60_000
/** per isolate and database: when the functions were last found missing */
const missing = new Map<string, number>()
export const resetThreadsHealth = () => missing.clear()
const usable = (db: string) => mode() !== 'off' && Date.now() - (missing.get(db) ?? -Infinity) > RETRY_AFTER

/** runs it, or `undefined` when this deployment has no conversations (switched off, or not migrated yet) */
async function whenAvailable<T>(ctx: Pick<CrmCtx, 'config'>, fn: () => Promise<T>): Promise<T | undefined> {
  const db = ctx.config.supabaseUrl
  if (!usable(db)) return undefined
  try { return await fn() } catch (e) {
    if (e instanceof ApiError && e.code === 'database_not_ready') { missing.set(db, Date.now()); return undefined }
    throw e
  }
}

/**
 * Credentials never go into a stored message; everything else is kept exactly as it was written. Only the credential itself is taken out: a
 * list of phone numbers or a long link is the person's data, so the broader filter of the AI memory (which drops whole sentences) is not used here.
 */
const KEYS = [/\b(?:sk|pk|rk|whsec|ghp|gho|xox[abp])[-_][A-Za-z0-9_-]{16,}/g, /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)?/g]
const NAMED = /\b((?:my |the )?(?:password|passwd|passcode|pwd|api[\s_-]?key|secret key|private key|cvv|cvc)\s*(?:is|:|=)\s*)(\S{3,})/gi
const CARD = /\b\d(?:[ -]?\d){12,18}\b/g
const luhn = (s: string) => { const d = s.replace(/\D/g, ''); let n = 0; for (let i = 0; i < d.length; i++) { let x = +d[d.length - 1 - i]; if (i % 2) { x *= 2; if (x > 9) x -= 9 } n += x } return n % 10 === 0 }
const HIDDEN = '[redacted]'
export function withoutCredentials(s: string): string {
  let t = storable(s)
  for (const re of KEYS) t = t.replace(re, HIDDEN)
  return t.replace(NAMED, (_m, a: string) => `${a}${HIDDEN}`).replace(CARD, (m) => (/^[3-6]/.test(m) && luhn(m) ? HIDDEN : m))
}
const clean = (item: Record<string, unknown>): Record<string, unknown> => {
  const out = { ...item }
  for (const k of ['text', 'request', 'response']) if (typeof out[k] === 'string') out[k] = withoutCredentials(out[k])
  const retry = out.retry as { request?: unknown } | undefined
  if (retry && typeof retry.request === 'string') out.retry = { ...retry, request: withoutCredentials(retry.request) }
  const connect=out.appConnect as {resumeMessage?:unknown}|undefined
  if(connect&&typeof connect.resumeMessage==='string')out.appConnect={...connect,resumeMessage:withoutCredentials(connect.resumeMessage)}
  const wait=out.connectionWait as {request?:unknown}|undefined
  if(wait&&typeof wait.request==='string')out.connectionWait={...wait,request:withoutCredentials(wait.request)}
  const detail=out.awaitingDetail as {request?:unknown;question?:unknown}|undefined
  if(detail&&typeof detail.request==='string'&&typeof detail.question==='string')out.awaitingDetail={...detail,request:withoutCredentials(detail.request),question:withoutCredentials(detail.question)}
  // a confirmation token gives the right to run something once: it is never stored, whatever the page sent
  const approval = out.approval as { token?: unknown } | undefined
  if (approval && typeof approval === 'object' && approval.token) out.approval = { ...approval, token: '' }
  // originals are named here and nothing more: their bytes are never part of a message
  if ('files' in out) { const files = fileRefsOf(out.files); if (files.length) out.files = files; else delete out.files }
  return out
}

/**
 * What this database can do for saved chats, asked of the database itself. Two small calls that read nobody's data; a database that cannot
 * be reached is an error here, never "not set up".
 */
export async function chatSupport(repo: CrmRepository): Promise<ChatSupport> {
  const [privacy, threads] = await Promise.all([repo.chatPrivacyReady(), repo.chatThreadsReady()])
  const off = mode() === 'off'
  return { privacy, threads: privacy && threads && !off, ...(off ? { off } : {}) }
}

/**
 * A page of an older build still saves the whole chat as one document. Once there are conversations that document is only read once, so
 * what such a page adds afterwards is put into the conversation it became as well. The conversation goes first: when the person deleted it
 * meanwhile this is refused, and the document is not written back either.
 */
export async function writeLegacyChat<T>(repo: CrmRepository, ws: string, items: Record<string, unknown>[], write: () => Promise<T>): Promise<T> {
  if (mode() === 'off' || !(await repo.chatThreadsReady())) return write()
  const forward = async (thread: string) => {
    const send = (list: { item: Record<string, unknown>; base: number }[]) => repo.call<SyncResult>('genius_thread_sync', { p_workspace: ws, p_thread: thread, p_items: list, p_removed: [], p_title: null })
    const r = await send(items.map((i) => ({ item: clean(i), base: 0 })))
    // words that were still being written when they were copied; a card is never put back to an older state from here
    const again = r.conflicts.flatMap((c) => { const i = items.find((x) => x.id === c.id); return i && !c.deleted && ['user', 'assistant', 'steps'].includes(String(i.kind)) ? [{ item: clean(i), base: c.rev }] : [] })
    if (again.length) await send(again)
  }
  const before = await repo.call<{ threadId: string | null }>('genius_import_legacy', { p_workspace: ws })
  if (before.threadId && items.length) await forward(before.threadId)
  const out = await write()
  if (!before.threadId) await repo.call('genius_import_legacy', { p_workspace: ws })
  return out
}

const titleOf = (text: string) => { const t = withoutCredentials(text).replace(/\s+/g, ' ').trim(); const c = t.charCodeAt(79); return t.slice(0, c >= 0xd800 && c <= 0xdbff ? 79 : 80) }

export async function handleThreads(ctx: CrmCtx, b: ThreadsBody): Promise<Record<string, unknown>> {
  const { repo } = ctx
  if (b.action === 'ready') { const support = await chatSupport(repo); return { ok: true, available: support.threads, support } }
  const run = async (): Promise<Record<string, unknown>> => {
    if (b.action === 'memory') return b.off === undefined ? repo.call('genius_memory_prefs_get') : repo.call('genius_memory_prefs_set', { p_off: b.off })
    const w = { p_workspace: b.workspaceId }
    switch (b.action) {
      case 'open': {
        if (b.threadId) return { ...(await repo.call<OpenedThread>('genius_thread_open', { ...w, p_thread: b.threadId })) }
        const first = await repo.call<OpenedThread>('genius_thread_open', w)
        if (first.thread) { if (mode() === 'compare') await compare(repo, b.workspaceId, first); return { ...first } }
        // nothing yet: the chat this person had before conversations existed becomes the first one
        const r = await repo.call<{ imported: number; repeat?: boolean }>('genius_import_legacy', w)
        // `repeat`: another tab or device made it a moment ago, which is not the same as there being nothing
        return r.imported || r.repeat ? { ...(await repo.call<OpenedThread>('genius_thread_open', w)) } : { ...first }
      }
      case 'list': return { threads: await repo.call('genius_threads_list', { ...w, p_status: b.status ?? 'active', p_query: b.query ?? null, p_before: b.before?.at ?? null, p_before_id: b.before?.id ?? null }) }
      case 'page': return { messages: await repo.call('genius_thread_page', { ...w, p_thread: b.threadId, p_before: b.before, ...(b.limit ? { p_limit: b.limit } : {}) }) }
      case 'changes': return repo.call('genius_thread_changes', { ...w, p_thread: b.threadId, p_after: b.after })
      case 'search': {
        const older = (q: { p_from: string | null; p_to: string | null }) => repo.call('genius_messages_search', { ...w, p_query: b.query, ...q })
        if (b.from || b.to) return { hits: await older({ p_from: b.from ?? null, p_to: b.to ?? null }) }
        try { return { hits: await repo.call('genius_search', { ...w, p_query: b.query, p_before: b.after?.at ?? null, p_before_thread: b.after?.threadId ?? null, p_before_seq: b.after?.seq ?? null }) } } catch (e) {
          // before migration 1020: whole words only, and one page
          if (!(e instanceof ApiError && e.code === 'database_not_ready')) throw e
          return { hits: b.after ? [] : await older({ p_from: null, p_to: null }) }
        }
      }
      case 'prefs': {
        if (b.forget) await repo.call('genius_pref_forget', { ...w, p_key: b.forget })
        try { return { prefs: await repo.call('genius_prefs', w) } } catch (e) {
          if (!(e instanceof ApiError && e.code === 'database_not_ready')) throw e
          return { prefs: [] }
        }
      }
      case 'manifest': try { return { manifest: await repo.call('genius_export_manifest', w) } } catch (e) {
        if (!(e instanceof ApiError && e.code === 'database_not_ready')) throw e
        return { manifest: null }
      }
      case 'sync': return { ...(await repo.call<SyncResult>('genius_thread_sync', { ...w, p_thread: b.threadId, p_items: b.items.map((x) => ({ base: x.base, item: clean(x.item) })), p_removed: b.removed, p_title: b.title ? titleOf(b.title) : null })) }
      case 'state': return repo.call('genius_thread_state_put', { ...w, p_thread: b.threadId, p_state: b.state, p_through: b.through, p_version: b.version })
      case 'turn': return { turn: await repo.call('genius_turn_get', { ...w, p_thread: b.threadId, p_request: b.requestId }) }
      case 'update': return { thread: await repo.call('genius_thread_update', { ...w, p_thread: b.threadId, p_title: b.title ?? null, p_status: b.status ?? null }) }
      case 'share': return { thread: await repo.call('genius_thread_share', { ...w, p_thread: b.threadId, p_user: b.userId, p_role: b.role }) }
      case 'delete': return repo.call('genius_thread_delete', { ...w, p_thread: b.threadId })
      // null: this database cannot hand them over completely (before migration 1040), and the page says so instead of giving a part
      case 'exportDesigns': case 'exportPrefs': try {
        const until = b.until ?? new Date().toISOString()
        return b.action === 'exportPrefs' ? await repo.call('genius_prefs_export', { ...w, p_until: until, p_after: b.after })
          : await repo.call('genius_designs_export', { ...w, p_until: until, p_after_id: b.after?.id ?? null, p_after_revision: b.after?.revision ?? 0, p_limit: 10 })
      } catch (e) {
        if (!(e instanceof ApiError && e.code === 'database_not_ready')) throw e
        return { designs: null, preferences: null, next: null }
      }
      case 'export': return repo.call('genius_export_page', { ...w, p_after_thread: b.after?.thread ?? null, p_after_seq: b.after?.seq ?? 0 })
    }
  }
  const out = await whenAvailable(ctx, run)
  // "there are no conversations here" always comes with the reason, so the page can say what to do instead of showing an empty list
  return out ? { ok: true, available: true, ...out } : { ok: true, available: false, support: await chatSupport(repo) }
}

/** counts only: whether the conversation has everything the old document has */
async function compare(repo: CrmRepository, ws: string, now: OpenedThread) {
  try {
    const me = (repo as unknown as { userId?: string }).userId
    if (!me || now.thread?.source !== 'legacy') return
    const old = await repo.getObject(ws, 'studio', `chat_${me.replace(/-/g, '')}`).catch(() => null)
    const ids = ((old?.doc as { items?: { id: string }[] } | undefined)?.items ?? []).map((i) => i.id)
    const have = new Set((now.messages ?? []).map((m) => m.id))
    console.log('[genius-threads] compare', JSON.stringify({ old: ids.length, now: now.thread.lastSeq, missingFromLastPage: ids.slice(-have.size).filter((i) => !have.has(i)).length }))
  } catch { /* a comparison never gets in the way */ }
}

// ---------------------------------------------------------------- a streamed turn that is also stored
const sha256 = async (s: string) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, '0')).join('')
const within = <T>(p: Promise<T>, ms: number, late: T): Promise<T> => { let t: ReturnType<typeof setTimeout>; return Promise.race([p, new Promise<T>((r) => { t = setTimeout(() => r(late), ms) })]).finally(() => clearTimeout(t)) }

type Accepted = { state: 'pending' | 'done'; repeat: boolean; reply?: StoredItem | null; cursor: number }
export type SavedEvent = { t: 'saved'; what: 'message'; threadId: string; ok: boolean; cursor?: number }
export type PersistedEvent = TurnStreamEvent | SavedEvent
/** outcomes that are an answer in words, not a failure (the page shows them the same way) */
const ANSWERS = new Set(['needs_clarification', 'nothing_to_change'])

/** what the page would show for a finished work turn, kept for a device that was not there. The page replaces it with its own card */
function resultItem(id: string, request: string, d: Record<string, unknown>): Record<string, unknown> | null {
  const response = typeof d.response === 'string' ? d.response : typeof d.answer==='string'?d.answer:''
  if (Array.isArray(d.ops) && d.ops.length && typeof d.planHash === 'string') {
    return { id, kind: 'serverRun', request, ops: d.ops, planHash: d.planHash, lifecycle: d.lifecycle ?? 'planned', response, actions: Array.isArray(d.actions) ? d.actions : [], ...Object.fromEntries(['threadId', 'approval', 'plan', 'tally'].filter((k) => d[k] !== undefined).map((k) => [k, d[k]])) }
  }
  // A pending signed tool approval cannot be replayed from plain words. The client
  // saves its actual approval card; do not cache a card-less response as success.
  if(Array.isArray(d.approvals)&&d.approvals.length)return null
  const c=d.clarification as {question?:unknown;recipientRequest?:unknown;recipientContext?:unknown;candidates?:unknown[]} | undefined
  const detail=typeof c?.question==='string'&&c.question.length<=2000?{
    request:typeof c.recipientRequest==='string'&&c.recipientRequest.length<=40000?c.recipientRequest:request,
    question:c.question,
    ...(typeof c.recipientContext==='string'&&c.recipientContext.length<=20000?{recipientContext:c.recipientContext}:{}),
    ...(Array.isArray(c.candidates)?{candidates:c.candidates.slice(0,20).flatMap(v=>{const x=v as {id?:unknown;label?:unknown;module?:unknown};return typeof x?.id==='string'&&typeof x.label==='string'&&typeof x.module==='string'?[{id:x.id,text:`${x.label} (${x.module}, record ${x.id})`}]:[]})}:{})
  }:undefined
  return response ? { id, kind: 'assistant', text: withoutPhantomApproval(response, false), ...(detail?{awaitingDetail:detail}:{}), ...(d.recordSet ? { recordSet: d.recordSet } : {}), ...(d.recovery ? { recovery:{...(d.recovery as PlanRecovery),...(typeof (d.turn as {traceId?:unknown}|undefined)?.traceId==='string'?{traceId:(d.turn as {traceId:string}).traceId}:{}),...(typeof (d.turn as {id?:unknown}|undefined)?.id==='string'?{turnId:(d.turn as {id:string}).id}:{})} } : {}) } : null
}

/**
 * The same turn, with its message stored while it is being answered and its answer stored before the turn is called finished.
 *  - storing starts together with the turn and never holds up the first word: the only wait is at the very end, and it is bounded
 *  - "saved" is only said after the database confirmed it
 *  - a repeated request whose answer is already stored gets that answer, and the model is not asked again
 *  - nothing is ever started from here: a turn that was cut off stays cut off until the person sends it again
 * Without the migration (or the page's `chat` part) the turn passes through untouched.
 */
export async function* persistTurn(ctx: CrmCtx, e: TurnEnvelope, turn: () => AsyncGenerator<TurnStreamEvent>, o: { waitMs?: number } = {}): AsyncGenerator<PersistedEvent> {
  const chat: ChatRef | undefined = e.chat
  if (!chat || e.input.type !== 'text' || !e.requestId || !usable(ctx.config.supabaseUrl)) { yield* turn(); return }
  const wait = o.waitMs ?? 2500
  const input = e.input, text = withoutCredentials(input.text)
  const at = { p_workspace: e.workspaceId, p_thread: chat.threadId, p_request: e.requestId }
  const accept = (async () => whenAvailable(ctx, async () => ctx.repo.call<Accepted>('genius_turn_accept', {
    ...at, p_hash: await sha256(JSON.stringify([e.surface, text, !!input.discussOnly, !!input.fullAccess])), p_message: { id: chat.messageId, kind: 'user', text, ...(chat.files?.length ? { files: fileRefsOf(chat.files) } : {}) }, p_reply_id: chat.replyId, p_rail_id: chat.railId ?? null, p_title: titleOf(text),
  })))().then((r) => ({ r, conflict: false }), (err: unknown) => ({ r: undefined, conflict: err instanceof ApiError && err.code === 'request_conflict' }))
  const refused = (): TurnStreamEvent => ({ t: 'error', status: 409, code: 'request_conflict', message: 'This request was already sent with different words. Send it as a new message.', retryable: false })

  if (chat.retry) {
    const a = await within(accept, wait, { r: undefined, conflict: false })
    if (a.conflict) { yield refused(); return }
    const item = a.r?.state === 'done' ? a.r.reply?.item : undefined
    // only words are handed back from here. A plan is replayed by the turn itself, which checks that it can still be approved
    if (item?.kind === 'assistant' && typeof item.text === 'string' && item.text) {
      yield { t: 'route', intent: item.recovery||item.awaitingDetail?'MUTATE':'CHAT', ms: 0 }
      const safe=withoutPhantomApproval(item.text,false)
      if(item.recovery){
        yield {t:'done',data:{response:safe,recovery:item.recovery,route:'conversation',lifecycle:'needs_input',actions:[],saved:true,turn:{id:'',traceId:'',kind:'schema_change',capability:'studio.propose',replayed:true}}}
        return
      }
      if(item.awaitingDetail&&typeof item.awaitingDetail==='object'){
        const q=item.awaitingDetail as {question:string;request:string;recipientContext?:string}
        yield {t:'result',data:{answer:safe,clarification:{question:q.question,recipientRequest:q.request,...(q.recipientContext?{recipientContext:q.recipientContext}:{})},approvals:[],steps:[],saved:true,turn:{id:'',traceId:'',kind:'compound',capability:'crm.ask',replayed:true}}}
        return
      }
      yield { t: 'delta', text: safe }
      yield { t: 'done', data: { response: safe, saved: true, turn: { id: '', traceId: '', kind: 'converse', capability: 'chat.reply', replayed: true } } }
      return
    }
  }

  let known: Awaited<typeof accept> | undefined
  let told = false, ended = false, written = ''
  void accept.then((a) => { known = a })
  /** stores how it ended; true only when the database said so */
  const finish = async (state: 'done' | 'failed', item: Record<string, unknown> | null, error?: string): Promise<boolean> => {
    ended = true
    const save = accept.then(async (a) => {
      if (!a.r) return false
      await ctx.repo.call('genius_turn_finish', { ...at, p_state: state, p_item: item && clean(item), p_error: error ?? null })
      return true
    }).catch(() => false)
    return within(save, wait, false)
  }
  const partial = () => (written ? { id: chat.replyId, kind: 'assistant', text: written.slice(0, 40_000), incomplete: true } : null)
  try {
    for await (const ev of turn()) {
      if (known && !told) {
        told = true
        if (known.conflict) { yield refused(); return }
        yield { t: 'saved', what: 'message', threadId: chat.threadId, ok: !!known.r, ...(known.r ? { cursor: known.r.cursor } : {}) }
      }
      if (ev.t === 'delta') written += ev.text
      if (ev.t === 'done' || ev.t === 'result') {
        if ((await within(accept, wait, { r: undefined, conflict: false })).conflict) { yield refused(); return }
        const d = ev.data
        const structured = resultItem(chat.replyId, text, d)
        const item = structured ?? (written ? { id: chat.replyId, kind: 'assistant', text: String(d.response ?? written) } : null)
        const saved = await finish('done', item)
        yield { ...ev, data: { ...d, saved } }
      } else if (ev.t === 'error') {
        if(!written&&isPlanRefusal(ev.code,ev.status)){
          const r=planRecovery(ev.code,ev.status,ev.message)
          await finish('done',{id:chat.replyId,kind:'assistant',text:r.response,recovery:{...r.recovery,...(ev.traceId?{traceId:ev.traceId}:{}),requestId:e.requestId}},ev.code)
        }else await finish(ANSWERS.has(ev.code) ? 'done' : 'failed', ANSWERS.has(ev.code) ? { id: chat.replyId, kind: 'assistant', text: ev.message } : partial(), ev.code)
        yield ev
      } else yield ev
    }
  } finally {
    // the page went away, or the turn stopped without saying how: what was written is kept, and marked as not finished
    if (!ended) await finish('failed', partial(), 'interrupted')
  }
}

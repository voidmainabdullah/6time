import type { CrmChange, CrmMember, CrmModuleRow, CrmObjectKind, CrmObjectRow, CrmRecordRow, CrmSnapshot, CrmWorkspaceRow, RecordOp } from '#/lib/crm/types'
import { ApiError } from '#/server/http'
import { crmError, type PgErrorLike } from './errors'

/**
 * The one data access layer for CRM data. Every call is a database function executed AS THE SIGNED-IN USER (their JWT), so
 * auth.uid(), workspace membership, permissions, field access and row-level security are enforced by Postgres itself, inside
 * the same transaction as the write, its version bump, history row, domain events, outbox rows and audit row.
 *
 * Writes are verified by reading the row back before success is reported (read-after-write): the stored version must be at
 * least the one the write returned, and when it is the same version, every value that was written must be there.
 */
export interface RpcClient {
  rpc(fn: string, args?: Record<string, unknown>): PromiseLike<{ data: unknown; error: PgErrorLike | null }>
}

export interface RecordWrite {
  op: RecordOp
  id: string
  moduleId?: string
  data?: Record<string, unknown>
  meta?: Record<string, unknown>
  expectedVersion?: number | null
  mutationId?: string
}

export interface Verified<T> {
  value: T
  verified: true
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/** Order-insensitive for object keys, order-sensitive for arrays: the same comparison jsonb equality makes. */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => sameJson(x, b[i]))
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a)
    return ka.length === Object.keys(b).length && ka.every((k) => k in b && sameJson(a[k], b[k]))
  }
  return typeof a === 'number' && typeof b === 'number' ? Number(a) === Number(b) : false
}

const notVerified = (what: string, details: Record<string, unknown> = {}) =>
  new ApiError(500, 'write_not_verified', `The ${what} was sent, but reading it back did not show the change. Reload and check before trying again.`, { details })

/** a person's saved Genius chat: one `studio` object per person and workspace, under an id made from their user id */
export const isPrivateChat = (kind: string | null | undefined, id: string) => kind === 'studio' && id.startsWith('chat_')
export const privateChatId = (userId: string) => `chat_${userId.replace(/[^A-Za-z0-9]/g, '').slice(0, 60)}`

/** said to the person and, word for word, useful to whoever runs the database */
export const CHAT_SETUP = 'Chats are not being saved: this database does not have the update that keeps them private yet. The workspace owner needs to apply migration 1000_genius_private_chats.sql (then 1010_genius_threads.sql).'

export class CrmRepository {
  /**
   * @param userId the verified caller. Only used to hand a saved chat to its owner: without it no chat is handed out at all. Migration 1000
   * makes the database enforce the same; this check also protects a database that does not have that migration yet.
   */
  constructor(private readonly db: RpcClient, private readonly userId?: string) {}

  private ownChat(kind: string, id: string, createdBy?: string | null): boolean {
    if (!isPrivateChat(kind, id)) return true
    return !!this.userId && id === privateChatId(this.userId) && (createdBy === undefined || createdBy === null || createdBy === this.userId)
  }

  async call<T>(fn: string, args: Record<string, unknown> = {}): Promise<T> {
    const { data, error } = await this.db.rpc(fn, args)
    if (error) throw crmError(error)
    return data as T
  }

  // ---------------------------------------------------------------- workspaces and members
  ensurePersonalWorkspace(preferredId?: string | null, name?: string) {
    return this.call<string>('crm_ensure_personal_workspace', { p_preferred_id: preferredId ?? null, p_name: name ?? 'Home' })
  }
  listWorkspaces() {
    return this.call<CrmWorkspaceRow[]>('crm_list_workspaces')
  }
  async createWorkspace(w: { id: string; name: string; kind?: string; description?: string | null; icon?: string | null; color?: string | null; settings?: Record<string, unknown> }) {
    const row = await this.call<CrmWorkspaceRow>('crm_workspace_create', {
      p_id: w.id, p_name: w.name, p_kind: w.kind ?? 'project', p_description: w.description ?? null, p_icon: w.icon ?? null, p_color: w.color ?? null, p_settings: w.settings ?? {},
    })
    const back = (await this.listWorkspaces()).find((x) => x.id === w.id)
    if (!back) throw notVerified('new workspace', { id: w.id })
    return back ?? row
  }
  async updateWorkspace(id: string, patch: Record<string, unknown>, expectedVersion: number | null) {
    const row = await this.call<CrmWorkspaceRow>('crm_workspace_update', { p_id: id, p_patch: patch, p_expected_version: expectedVersion })
    const back = (await this.listWorkspaces()).find((x) => x.id === id)
    if (!back || back.version < row.version) throw notVerified('workspace change', { id })
    return back
  }
  async deleteWorkspace(id: string, expectedVersion: number | null) {
    const res = await this.call<{ id: string; deleted: boolean; version: number }>('crm_workspace_delete', { p_id: id, p_expected_version: expectedVersion })
    if ((await this.listWorkspaces()).some((x) => x.id === id)) throw notVerified('workspace deletion', { id })
    return res
  }
  listMembers(workspaceId: string) {
    return this.call<CrmMember[]>('crm_members_list', { p_workspace: workspaceId })
  }
  upsertMember(workspaceId: string, userId: string, role: string, permissions?: Record<string, unknown> | null, fieldAccess?: Record<string, unknown> | null) {
    return this.call<{ workspaceId: string; userId: string; role: string }>('crm_member_upsert', { p_workspace: workspaceId, p_user: userId, p_role: role, p_permissions: permissions ?? null, p_field_access: fieldAccess ?? null })
  }
  inviteMember(workspaceId: string, email: string, role: string) {
    return this.call<{ workspaceId: string; userId: string; role: string }>('crm_member_invite', { p_workspace: workspaceId, p_email: email, p_role: role })
  }
  removeMember(workspaceId: string, userId: string) {
    return this.call<{ removed: boolean }>('crm_member_remove', { p_workspace: workspaceId, p_user: userId })
  }

  // ---------------------------------------------------------------- reads
  async snapshot(workspaceId: string, after?: string | null, limit = 2000) {
    const snap = await this.call<CrmSnapshot>('crm_snapshot', { p_workspace: workspaceId, p_after: after ?? null, p_limit: limit })
    // saved chats are loaded on their own, by their owner; nothing that renders a workspace needs them
    return snap?.objects?.some((o) => isPrivateChat(o.kind, o.id)) ? { ...snap, objects: snap.objects.filter((o) => !isPrivateChat(o.kind, o.id)) } : snap
  }
  /** The signed-in caller's effective field access, from the database membership (not a model/client claim). */
  myFieldAccess(workspaceId: string, moduleId: string) {
    return this.call<Record<string, 'edit' | 'view' | 'hidden'> | null>('crm_field_access', { p_workspace: workspaceId, p_module: moduleId })
  }
  async changesSince(workspaceId: string, cursor: number, limit = 500) {
    const rows = await this.call<CrmChange[]>('crm_changes_since', { p_workspace: workspaceId, p_cursor: cursor, p_limit: limit })
    // the position in the feed still moves past them, what they were about is not said
    return rows?.map((c) => (c.entity === 'object' && isPrivateChat(c.kind, c.entityId) ? { ...c, entityId: 'chat', actorId: null } : c)) ?? rows
  }
  private async found<T>(p: Promise<T | null>, code: string, message: string, details: Record<string, unknown>): Promise<T> {
    const v = await p
    if (v === null || v === undefined) throw new ApiError(404, code, message, { details })
    return v
  }
  getRecord(workspaceId: string, id: string) {
    return this.found(this.call<CrmRecordRow | null>('crm_get_record', { p_workspace: workspaceId, p_id: id }), 'record_not_found', 'That record does not exist.', { id })
  }
  getModule(workspaceId: string, id: string) {
    return this.found(this.call<CrmModuleRow | null>('crm_get_module', { p_workspace: workspaceId, p_id: id }), 'module_not_found', 'That module does not exist.', { moduleId: id })
  }
  async getObject(workspaceId: string, kind: CrmObjectKind, id: string) {
    const mine = this.ownChat(kind, id)
    const row = mine ? await this.call<CrmObjectRow | null>('crm_get_object', { p_workspace: workspaceId, p_kind: kind, p_id: id }) : null
    return this.found(Promise.resolve(row && this.ownChat(kind, id, row.createdBy) ? row : null), 'not_found', 'Not found.', { kind, id })
  }
  queryRecords(workspaceId: string, moduleId: string | null, query: Record<string, unknown> = {}) {
    return this.call<{ total: number; records: CrmRecordRow[] }>('crm_records_query', { p_workspace: workspaceId, p_module: moduleId, p_query: query })
  }
  aggregate(workspaceId: string, moduleId: string, metric: string, field?: string | null, groupBy?: string | null, where: unknown[] = []) {
    return this.call<unknown>('crm_records_aggregate', { p_workspace: workspaceId, p_module: moduleId, p_metric: metric, p_field: field ?? null, p_group_by: groupBy ?? null, p_where: where })
  }
  related(workspaceId: string, id: string) {
    return this.call<unknown>('crm_related_records', { p_workspace: workspaceId, p_id: id })
  }
  history(workspaceId: string, id: string, limit = 50) {
    return this.call<unknown[]>('crm_record_history', { p_workspace: workspaceId, p_id: id, p_limit: limit })
  }

  // ---------------------------------------------------------------- writes (each verified by a read-back)
  /**
   * One new record of a large batch, without its own read-back: the caller reads the whole batch back (`readRecords`) before it calls
   * anything saved. Repeating it for the same id answers with the record that is there. The database checks everything it checks for `writeRecord`.
   */
  async createRecord(workspaceId: string, r: { id: string; moduleId: string; data: Record<string, unknown> }): Promise<{ created: boolean }> {
    try {
      await this.call('crm_record_write', { p_workspace: workspaceId, p_op: 'create', p_id: r.id, p_module: r.moduleId, p_data: r.data, p_meta: null, p_expected_version: null, p_mutation_id: null })
      return { created: true }
    } catch (e) {
      if (e instanceof ApiError && e.code === 'id_taken') return { created: false }
      throw e
    }
  }
  /** the current records behind these ids, read a page at a time; an id that is not there (or is in the trash) is left out */
  async readRecords(workspaceId: string, moduleId: string, ids: readonly string[]): Promise<Map<string, CrmRecordRow>> {
    const want = new Set(ids)
    const out = new Map<string, CrmRecordRow>()
    const page = 500
    // the newest first: a batch that was just written is on the first pages
    for (let offset = 0; out.size < want.size && offset < ids.length + 5 * page; offset += page) {
      const { records } = await this.queryRecords(workspaceId, moduleId, { limit: page, offset, orderBy: 'createdAt', desc: true })
      for (const r of records) if (want.has(r.id)) out.set(r.id, r)
      if (records.length < page) return out
    }
    for (const id of ids) {
      if (out.has(id)) continue
      const r = await this.getRecord(workspaceId, id).catch((e: unknown) => { if (e instanceof ApiError && e.status === 404) return null; throw e })
      if (r && !r.deletedAt && r.moduleId === moduleId) out.set(id, r)
    }
    return out
  }

  async writeRecord(workspaceId: string, w: RecordWrite): Promise<Verified<CrmRecordRow | { id: string; purged: true; version: number }>> {
    const res = await this.call<CrmRecordRow & { purged?: boolean }>('crm_record_write', {
      p_workspace: workspaceId, p_op: w.op, p_id: w.id, p_module: w.moduleId ?? null, p_data: w.data ?? null, p_meta: w.meta ?? null,
      p_expected_version: w.expectedVersion ?? null, p_mutation_id: w.mutationId ?? null,
    })
    if (w.op === 'purge') {
      try {
        await this.getRecord(workspaceId, w.id)
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) return { value: { id: w.id, purged: true, version: res.version }, verified: true }
        throw e
      }
      throw notVerified('permanent deletion', { id: w.id })
    }
    const back = await this.getRecord(workspaceId, w.id)
    if (back.version < res.version) throw notVerified('record change', { id: w.id, expected: res.version, found: back.version })
    if (back.version === res.version) {
      const deleted = w.op === 'delete' ? !!back.deletedAt : w.op === 'restore' ? !back.deletedAt : true
      const archived = w.op === 'archive' ? back.archived : w.op === 'unarchive' ? !back.archived : true
      const valuesLanded = w.op === 'create' || w.op === 'update' ? Object.entries(res.data ?? {}).every(([k, v]) => !(k in back.data) || sameJson(back.data[k], v)) : true
      if (!deleted || !archived || !valuesLanded) throw notVerified('record change', { id: w.id })
    }
    return { value: back, verified: true }
  }

  async upsertModule(workspaceId: string, module: Record<string, unknown>, expectedVersion: number | null): Promise<Verified<CrmModuleRow>> {
    const res = await this.call<CrmModuleRow>('crm_module_upsert', { p_workspace: workspaceId, p_module: module, p_expected_version: expectedVersion })
    const back = await this.getModule(workspaceId, res.id)
    if (back.version < res.version || (back.version === res.version && back.fields.length !== res.fields.length)) throw notVerified('module change', { id: res.id })
    return { value: back, verified: true }
  }
  async deleteModule(workspaceId: string, id: string, expectedVersion: number | null) {
    const res = await this.call<CrmModuleRow>('crm_module_delete', { p_workspace: workspaceId, p_id: id, p_expected_version: expectedVersion })
    return { value: res, verified: true as const }
  }
  async restoreModule(workspaceId: string, id: string) {
    await this.call<CrmModuleRow>('crm_module_restore', { p_workspace: workspaceId, p_id: id })
    return { value: await this.getModule(workspaceId, id), verified: true as const }
  }

  /** true when the database has this function; asking it costs nothing and reads nobody's data. Any other failure is not an answer */
  private async has(fn: string, args: Record<string, unknown>): Promise<boolean> {
    try { await this.call(fn, args); return true } catch (e) {
      if (e instanceof ApiError && e.code === 'database_not_ready') return false
      throw e
    }
  }
  /** does the DATABASE keep a saved chat private (migration 1000)? The rollback of 1000 removes this function first, so a rolled back database says no */
  async chatPrivacyReady(): Promise<boolean> {
    // migration 1020 looks at the guard and the policies themselves; before it, the function 1000 brings is the sign
    try { return (await this.call<{ privacy?: boolean }>('genius_schema_status'))?.privacy === true } catch (e) { if (!(e instanceof ApiError && e.code === 'database_not_ready')) throw e }
    return this.userId ? this.has('crm_private_chat_id', { p_user: this.userId }) : Promise.resolve(false)
  }
  /** can there be more than one saved chat (migration 1010)? */
  chatThreadsReady(): Promise<boolean> { return this.has('genius_memory_prefs_get', {}) }

  /**
   * The one saved chat document (before migration 1010, and pages of an older build after it). Refused rather than risked:
   *  - without migration 1000 other members could read it straight from the database, so nothing more is written into it
   *  - a write that has none of the saved messages is an old page's "New chat": it would throw the only saved chat away
   */
  async guardChatWrite(ws: string, o: { kind: CrmObjectKind; id: string; doc: Record<string, unknown>; expectedVersion?: number | null }): Promise<void> {
    if (!this.ownChat(o.kind, o.id)) throw new ApiError(404, 'not_found', 'Not found.', { details: { kind: o.kind } })
    if (!(await this.chatPrivacyReady())) throw new ApiError(409, 'chat_setup_required', CHAT_SETUP, { details: { missing: ['1000_genius_private_chats.sql'] } })
    const idsOf = (d: unknown) => (isPlainObject(d) && Array.isArray(d.items) ? d.items.flatMap((x) => (isPlainObject(x) && typeof x.id === 'string' ? [x.id] : [])) : [])
    const was = await this.call<CrmObjectRow | null>('crm_get_object', { p_workspace: ws, p_kind: o.kind, p_id: o.id })
    const had = was && !was.deletedAt && this.ownChat(o.kind, o.id, was.createdBy) ? idsOf(was.doc) : []
    const now = new Set(idsOf(o.doc))
    // a page that has not seen the saved version is told so by the database (version_conflict), reads it and puts both together
    if (had.length && o.expectedVersion === was?.version && !had.some((id) => now.has(id))) throw new ApiError(409, 'chat_would_be_lost', 'This would replace your saved chat, so it was not done. Reload the page.', { details: {} })
  }

  async upsertObject(workspaceId: string, o: { kind: CrmObjectKind; id: string; doc: Record<string, unknown>; expectedVersion?: number | null; moduleId?: string | null; parentId?: string | null; name?: string | null; position?: number | null }): Promise<Verified<CrmObjectRow>> {
    if (!this.ownChat(o.kind, o.id)) throw new ApiError(404, 'not_found', 'Not found.', { details: { kind: o.kind } })
    if (isPrivateChat(o.kind, o.id)) await this.guardChatWrite(workspaceId, o)
    const res = await this.call<CrmObjectRow>('crm_object_upsert', {
      p_workspace: workspaceId, p_kind: o.kind, p_id: o.id, p_doc: o.doc, p_expected_version: o.expectedVersion ?? null,
      p_module: o.moduleId ?? null, p_parent: o.parentId ?? null, p_name: o.name ?? null, p_position: o.position ?? null,
    })
    const back = await this.getObject(workspaceId, o.kind, o.id)
    if (back.version < res.version || (back.version === res.version && !sameJson(back.doc, res.doc))) throw notVerified('change', { kind: o.kind, id: o.id })
    return { value: back, verified: true }
  }
  async deleteObject(workspaceId: string, kind: CrmObjectKind, id: string, expectedVersion: number | null) {
    if (!this.ownChat(kind, id)) throw new ApiError(404, 'not_found', 'Not found.', { details: { kind } })
    const res = await this.call<{ id: string; deleted: boolean; version: number }>('crm_object_delete', { p_workspace: workspaceId, p_kind: kind, p_id: id, p_expected_version: expectedVersion })
    return { value: res, verified: true as const }
  }

  // ---------------------------------------------------------------- browser-storage migration
  migrationStart(source: string, sourceKey: string, deviceId: string, manifest: Record<string, unknown>) {
    return this.call<{ runId: string; status: string; batches: { kind: string; batchNo: number; checksum: string; status: string; result: Record<string, unknown> }[] }>('crm_migration_start', { p_source: source, p_source_key: sourceKey, p_device: deviceId, p_manifest: manifest })
  }
  migrationApplyBatch(runId: string, kind: string, batchNo: number, checksum: string, itemsText: string) {
    return this.call<Record<string, unknown>>('crm_migration_apply_batch', { p_run: runId, p_kind: kind, p_batch_no: batchNo, p_checksum: checksum, p_items_text: itemsText })
  }
  migrationVerify(runId: string, items: unknown[]) {
    return this.call<{ checked: number; present: number; missing: unknown[] }>('crm_migration_verify', { p_run: runId, p_items: items })
  }
  migrationFinish(runId: string, status: string, report: Record<string, unknown>) {
    return this.call<{ runId: string; status: string; recordsWithDanglingLinks?: number }>('crm_migration_finish', { p_run: runId, p_status: status, p_report: report })
  }
  migrationRuns() {
    return this.call<unknown[]>('crm_migration_runs_list')
  }
  quarantine(source: string, checksum: string, payload: string, summary: Record<string, unknown>) {
    return this.call<{ id: string; status: string }>('crm_migration_quarantine', { p_source: source, p_checksum: checksum, p_payload: payload, p_summary: summary })
  }
  recoveryList() {
    return this.call<unknown[]>('crm_migration_recovery_list')
  }
  recoveryGet(id: string) {
    return this.call<{ id: string; payload: string; checksum: string; summary: Record<string, unknown>; status: string }>('crm_migration_recovery_get', { p_id: id })
  }
  recoveryResolve(id: string, status: 'claimed' | 'discarded', workspaceId?: string | null) {
    return this.call<{ id: string; status: string }>('crm_migration_recovery_resolve', { p_id: id, p_status: status, p_workspace: workspaceId ?? null })
  }
}

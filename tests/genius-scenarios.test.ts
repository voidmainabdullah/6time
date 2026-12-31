import { afterAll, describe, expect, it } from 'vitest'
import { readRecordList } from '#/genius/build/recordList'
import { readSimpleFields } from '#/genius/build/simpleFields'
import { deniesDesign, correctCapability } from '#/genius/intelligence/capability'
import { CAPABILITY_SCENARIOS, COUNT_SCENARIOS, ENTITY_SCENARIOS, FIELD_SCENARIOS, LIST_SCENARIOS, NAME_SCENARIOS, PHASE_SCENARIOS, VAGUE_SCENARIOS, type EntityScenario } from './fixtures/genius-scenarios'
import { expectedChanges } from '#/genius/intelligence/expected'
import { likeness } from '#/genius/intelligence/names'
import { vagueGoal } from '#/genius/intelligence/vague'
import { STATE_MARK } from '#/genius/intelligence/workState'
import { FINISHED, runPhase } from '#/genius/present/phase'
import type { CrmModuleRow, CrmRecordRow } from '#/lib/crm/types'
import type { CrmRepository } from '#/server/crm/repository'
import { GeniusDataTools } from '#/server/genius/dataTools'
import { doubtAbout } from '#/server/genius/targets'
import { ApiError } from '#/server/http'

/** Offline operator evals: no model, no network. The live-model evals are separate and only run with a key. */
const score: Record<string, { pass: number; total: number }> = {}
const scored = (group: string, name: string, run: () => void | Promise<void>) => it(`${group}: ${name}`, async () => {
  const s = (score[group] ??= { pass: 0, total: 0 })
  s.total++
  await run()
  s.pass++
})
const short = (s: string) => s.replace(/\s+/g, ' ').slice(0, 70)

const f = (id: string, label: string, type = 'shortText') => ({ id, name: id, label, type })
const MODULES = [{ id: 'customers', name: 'Customers', fields: [f('name', 'Name'), f('email', 'Email', 'email'), f('city', 'City')] }, { id: 'vendors', name: 'Vendors', fields: [f('name', 'Name')] }].map((m) => ({ ...m, workspaceId: 'w', kind: 'custom', order: 0, version: 1, createdAt: '', updatedAt: '', deletedAt: null })) as unknown as CrmModuleRow[]
const NO_CITY = MODULES.map((m) => ({ id: m.id, name: m.name, fields: (m.fields as { id: string; label: string; type: string }[]).filter((x) => x.id === 'name') }))
const row = (id: string, data: Record<string, unknown>) => ({ id, workspaceId: 'w', moduleId: 'customers', data, meta: {}, archived: false, version: 1, createdBy: null, updatedBy: null, createdAt: '', updatedAt: '', deletedAt: null }) as unknown as CrmRecordRow
const ROWS = [row('sara', { name: 'Sara Malik', email: 'sara@x.com', city: 'Lahore' }), row('ali1', { name: 'Ali Khan', email: 'ali.k@x.com', city: 'Lahore' }), row('ali2', { name: 'Ali Raza', email: 'ali.r@x.com', city: 'Karachi' })]
const repo = {
  snapshot: async () => ({ modules: MODULES }),
  getRecord: async (_w: string, id: string) => { const r = ROWS.find((x) => x.id === id); if (!r) throw new ApiError(404, 'not_found', 'No such record'); return r },
  queryRecords: async (_w: string, m: string | null, q: { search?: string }) => { const hit = ROWS.filter((r) => (!m || r.moduleId === m) && Object.values(r.data).some((v) => String(v).toLowerCase().includes((q.search ?? '').toLowerCase()))); return { total: hit.length, records: hit } },
} as unknown as CrmRepository
const label = (id: string) => String(ROWS.find((r) => r.id === id)!.data.name)
const resolve = (s: EntityScenario) => {
  const state = s.recent ? [{ role: 'assistant' as const, content: [STATE_MARK, ...s.recent.map((g, i) => `${i + 1}. ${g.map((id) => `added “${label(id)}” in Customers (record ${id})`).join('; ')}`)].join('\n') }] : []
  return doubtAbout(new GeniusDataTools(repo, 'w'), { message: s.say, history: [...(s.history ?? []), ...state], searches: [] }, s.tool ?? 'delete_record', { recordId: s.chose, ...s.args })
}

describe('operator scenarios (no model)', () => {
  for (const s of FIELD_SCENARIOS) scored('fields', short(s.say), () => {
    const got = readSimpleFields(s.say, NO_CITY)
    expect(got?.map((x) => [x.moduleId, x.label, x.type, ...(x.options ? [x.options] : [])]) ?? null).toEqual(s.fields?.map((x) => [s.module ?? 'customers', ...x]) ?? null)
  })
  for (const s of LIST_SCENARIOS) scored('item accounting', short(s.say), () => {
    const got = readRecordList(s.say)
    if (!s.is) return expect(got).toBeNull()
    expect(got && { valid: got.entries.length, duplicate: got.duplicates.length, invalid: got.invalid.length, sum: got.requested }).toEqual({ valid: s.is.valid, duplicate: s.is.duplicate ?? 0, invalid: s.is.invalid ?? 0, sum: s.is.valid + (s.is.duplicate ?? 0) + (s.is.invalid ?? 0) })
    if (s.is.names) expect(got!.entries.map((e) => e.name)).toEqual(s.is.names)
  })
  for (const [say, n] of COUNT_SCENARIOS) scored('counting', short(say), () => expect(expectedChanges(say)).toBe(n))
  for (const [say, about] of VAGUE_SCENARIOS) scored('vague goals', short(say), () => expect(vagueGoal(say)?.about ?? null).toBe(about))
  for (const [said, name, is] of NAME_SCENARIOS) scored('names', `${said} / ${name}`, () => {
    const l = likeness(name, said)
    expect(l === 1 ? 'same' : l >= 0.7 ? 'close' : 'different').toBe(is)
  })
  for (const [reply, wrong] of CAPABILITY_SCENARIOS) scored('capability claims', short(reply), () => {
    expect(deniesDesign(reply)).toBe(wrong)
    if (wrong) { expect(correctCapability(reply, true)).toMatch(/can be changed here/); expect(correctCapability(reply, false)).toBe(reply) } else expect(correctCapability(reply, true)).toBe(reply)
  })
  for (const s of ENTITY_SCENARIOS) scored('entity resolution', `${s.name}: ${s.say}`, async () => {
    const d = await resolve(s)
    expect(d === null ? 'go' : 'ask', d?.question).toBe(s.is)
    if (s.which) expect(d!.candidates?.map((c) => c.id).sort()).toEqual([...s.which].sort())
  })
  for (const s of PHASE_SCENARIOS) scored('status truth', s.name, () => {
    const p = runPhase({ ...s.run, actions: s.run.actions.map((status) => ({ status })) })
    expect(p).toBe(s.is)
    if (['awaiting_approval', 'applying', 'needs_input'].includes(s.run.lifecycle)) expect(FINISHED.has(p)).toBe(false)
  })
  afterAll(() => console.log(`[eval] ${JSON.stringify(Object.fromEntries(Object.entries(score).map(([k, v]) => [k, `${v.pass}/${v.total}`])))} total ${Object.values(score).reduce((a, v) => a + v.total, 0)}`))
})

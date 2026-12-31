import { api } from '#/lib/api'
import { useAiMemoryStore } from '../state/aiMemoryStore'
import { memoryOff } from './chatThreads'

/**
 * What Genius remembers about the signed-in person on the server, for every device of theirs (server/ai/api.ts). The browser keeps its own
 * short list per workspace (state/aiMemoryStore.ts); the panel shows both as one, and forgetting or correcting goes to both.
 */
export interface AccountFact {
  id: string
  kind: string
  key: string
  text: string
  version: number
  /** conversation, studio, user_edit ... */
  source: string
  updated_at: string
  provenance?: { conversation?: string | null; surface?: string }
}
export interface AccountMemory {
  enabled: boolean
  /** memory can be switched off and single facts changed (migration 1020) */
  controls: boolean
  off: boolean
  facts: AccountFact[]
}
const post = <T>(body: object) => api<T>('/api/ai-memory', { body })

export async function readAccountMemory(): Promise<AccountMemory> {
  const r = await post<AccountMemory>({ action: 'list' })
  if (r.controls) useAiMemoryStore.getState().setOff(r.off)
  return { enabled: r.enabled, controls: r.controls === true, off: r.off === true, facts: Array.isArray(r.facts) ? r.facts : [] }
}
/** switches it for every device; the browser follows only what the server confirmed */
export async function switchMemory(off: boolean): Promise<boolean> {
  const now = await memoryOff(off)
  useAiMemoryStore.getState().setOff(now)
  return now
}
export const forgetAccountFact = (id: string) => post<{ ok: true }>({ action: 'forgetFact', id })
export const correctAccountFact = (id: string, text: string) => post<{ ok: true }>({ action: 'correct', id, text })
export const forgetAccountMemory = () => post<{ ok: true }>({ action: 'forget', confirm: true })
export const exportAccountMemory = () => post<{ data: Record<string, unknown>; exportedAt: string }>({ action: 'export' })

/** the chat a fact was learned in, when it is one of this workspace ("genius:<workspace>:<thread>") */
export const chatOfFact = (f: AccountFact, ws: string): string | undefined => {
  const m = /^[a-z]+:([^:]+):(.+)$/.exec(f.provenance?.conversation ?? '')
  return m && m[1] === ws ? m[2] : undefined
}

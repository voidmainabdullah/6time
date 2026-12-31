import { currencyAnswer, preferenceLines, preferenceReply, readCurrencyQuestion, readPreference, type Pref } from '#/genius/memory/preference'
import type { TurnEnvelope } from '#/genius/turn/contracts'
import type { CrmCtx } from '#/server/crm/context'
import type { StreamEvent } from './fastPath'

/** the person's dated preferences here, as lines of data. Best effort: without migration 1020, or with memory off, there are none */
export async function personalFacts(ctx: Pick<CrmCtx, 'repo'>, ws: string): Promise<string[]> {
  try { const p = await ctx.repo.call<Pref[]>('genius_prefs', { p_workspace: ws }); return Array.isArray(p) ? preferenceLines(p) : [] } catch { return [] }
}

/**
 * "Use GBP", "From 1 March use USD", "Which currency in February?": answered from the ledger, without a model and without touching a record.
 * Any other message, and any database that cannot keep it, goes on to the turn it always had.
 */
export async function* withPreferences(ctx: Pick<CrmCtx, 'repo'>, e: TurnEnvelope, turn: () => AsyncGenerator<StreamEvent>, now = Date.now()): AsyncGenerator<StreamEvent> {
  const text = e.input.type === 'text' ? e.input.text : ''
  const said = text && readPreference(text, now), asked = text && !said ? readCurrencyQuestion(text, now) : null
  let reply = ''
  try {
    if (said) {
      const r = await ctx.repo.call<{ saved: boolean; memoryOff?: boolean; prefs?: Pref[] }>('genius_pref_set', { p_workspace: e.workspaceId, p_key: 'currency', p_value: said.value ?? null, p_from: said.from ?? null, p_wrong: said.wrong ?? null, p_source: e.chat?.messageId ?? null })
      if (r.memoryOff) reply = 'Memory is off, so I will not keep that. Turn it on under AI memory, or say it again with the request it is for.'
      else if (r.saved) reply = preferenceReply(said, r.prefs ?? [])
    } else if (asked) {
      const prefs = await ctx.repo.call<Pref[]>('genius_prefs', { p_workspace: e.workspaceId })
      // nothing known: the CRM itself may still answer it
      if (Array.isArray(prefs) && prefs.some((p) => p.key === 'currency')) reply = currencyAnswer(asked, prefs)
    }
  } catch { /* not set up here, or not reachable: the ordinary turn answers */ }
  if (!reply) { yield* turn(); return }
  yield { t: 'route', intent: 'CHAT', ms: 0 }
  yield { t: 'delta', text: reply }
  yield { t: 'done', data: { response: reply, turn: { id: crypto.randomUUID(), traceId: '', kind: 'converse', capability: 'chat.reply', replayed: false } } }
}

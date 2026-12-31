import { EV } from './contracts'
import { Cancelled, Paused, Permanent, ProcessCrash, Yield, type RunCtx } from './manager'

/**
 * Saga: a dependency graph of steps that either all happen or are rolled back, and that survives a crash anywhere in it.
 *  - progress is checkpointed after every step, so a resumed run skips what is done and never repeats it;
 *  - a step that fails is retried with backoff; if it still fails, `replan` may offer replacement steps (bounded);
 *  - dependents of a failed step wait (blocked), and continue by themselves when the step recovers or is replanned;
 *  - if nothing can recover, completed steps are compensated in reverse order, each exactly once, and that too is checkpointed.
 */
export interface SagaStep<R = unknown> {
  id: string
  dependsOn?: string[]
  run(c: {
    results: Record<string, unknown>; signal: AbortSignal; attempt: number
    /** write-ahead note from an earlier attempt of THIS step (it may have died after its effect, before recording it) */
    intent: unknown
    /** record what must be known to finish or undo this step BEFORE its effect happens */
    remember(v: unknown): Promise<void>
  }): Promise<R>
  /** undo a completed step; must be idempotent */
  compensate?(result: R, c: { results: Record<string, unknown> }): Promise<void>
  /** extra tries after the first, default 0 */
  retries?: number
  /** a step that cannot succeed as planned may offer replacements (they take its place; its dependents then wait on them) */
  replan?(error: Error, results: Record<string, unknown>): Promise<SagaStep[] | null>
  /** JSON that fully describes this step; stored when it is a replacement, so a resumed run rebuilds it with `rebuild` instead of asking again */
  spec?: unknown
}
export interface SagaState { done: Record<string, unknown>; order: string[]; compensated: string[]; failed: { step: string; error: string } | null; replans: number; /** write-ahead notes by step id */ intents: Record<string, unknown>; /** original step -> the ids that replaced it, and the error that caused it (so a resumed run can rebuild the same replacements) */ replaced: Record<string, { ids: string[]; error: string; specs?: unknown[] }> }
export class SagaFailed extends Permanent { constructor(readonly step: string, message: string, readonly compensated: string[]) { super(`${step} failed: ${message}. Rolled back ${compensated.length} step(s).`) } }

const fresh = (): SagaState => ({ done: {}, order: [], compensated: [], failed: null, replans: 0, intents: {}, replaced: {} })
export interface SagaOptions {
  sleep?: (ms: number) => Promise<void>; backoffMs?: (attempt: number) => number; maxReplans?: number
  /** rebuild a replacement step from its stored `spec` (a model's answer is not repeatable, so it is stored, not recomputed) */
  rebuild?: (spec: unknown) => SagaStep
  /** time slice: after this many ms the saga checkpoints and yields, and the next scheduler tick continues (multi-hour work in short requests) */
  budgetMs?: number
  now?: () => number
}

export async function runSaga(ctx: RunCtx, input: SagaStep[], o: SagaOptions = {}): Promise<Record<string, unknown>> {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const backoff = o.backoffMs ?? ((n: number) => Math.min(250 * 2 ** n, 5000))
  const state: SagaState = { ...fresh(), ...((ctx.resume as Partial<SagaState> | null) ?? {}) }
  const steps = new Map(input.map((s) => [s.id, s]))
  const install = (orig: string, alt: SagaStep[]) => {
    steps.delete(orig)
    for (const a of alt) steps.set(a.id, a)
    // whatever waited on the replaced step now waits on its replacements
    for (const t of steps.values()) if (t.dependsOn?.includes(orig)) t.dependsOn = [...t.dependsOn.filter((d) => d !== orig), ...alt.map((a) => a.id)]
  }
  // a resumed run rebuilds the replacements an earlier attempt chose (replan must be deterministic), so their compensation is known too
  for (const [orig, r] of Object.entries(state.replaced)) {
    const alt = r.specs?.length && o.rebuild ? r.specs.map((sp) => o.rebuild!(sp)) : await input.find((x) => x.id === orig)?.replan?.(new Error(r.error), state.done).catch(() => null)
    if (alt?.length) install(orig, alt)
  }
  const clock = o.now ?? Date.now
  const t0 = clock()
  const save = () => ctx.checkpoint(structuredClone(state))

  const compensate = async (): Promise<void> => {
    for (const id of [...state.order].reverse()) {
      if (state.compensated.includes(id)) continue
      const s = steps.get(id)
      if (s?.compensate) await s.compensate(state.done[id], { results: state.done })
      state.compensated.push(id)
      await ctx.event(EV.compensated, { step: id })
      await save().catch((e) => { if (e instanceof Cancelled || e instanceof Paused) return; throw e })
    }
  }

  if (state.failed) { await compensate(); throw new SagaFailed(state.failed.step, state.failed.error, state.compensated) }

  try {
    for (;;) {
      const pending = [...steps.values()].filter((s) => !(s.id in state.done))
      if (!pending.length) return state.done
      const ready = pending.filter((s) => (s.dependsOn ?? []).every((d) => d in state.done))
      if (!ready.length) throw new Error(`steps are blocked by a missing dependency: ${pending.map((p) => p.id).join(', ')}`)
      const s = ready[0]
      await ctx.throwIfStopped()
      let lastErr: Error | null = null
      for (let n = 0; n <= (s.retries ?? 0); n++) {
        try {
          const result = await s.run({ results: state.done, signal: ctx.signal, attempt: n + 1, intent: state.intents[s.id], remember: async (v) => { state.intents[s.id] = v; await save() } })
          state.done[s.id] = result; state.order.push(s.id)
          await ctx.event(EV.step, { step: s.id })
          await save()
          lastErr = null
          break
        } catch (e) {
          if (e instanceof ProcessCrash || e instanceof Cancelled || e instanceof Paused || e instanceof Yield) throw e
          lastErr = e instanceof Error ? e : new Error(String(e))
          await ctx.event(EV.stepFailed, { step: s.id, error: lastErr.message.slice(0, 200), attempt: n + 1 })
          // an error marked permanent will fail the same way again: stop retrying it
          if ((lastErr as { permanent?: boolean }).permanent) break
          if (n < (s.retries ?? 0)) await sleep(backoff(n))
        }
      }
      if (!lastErr) {
        // time slice used up with work left: progress is already checkpointed, so give the worker back and continue on the next tick
        if (o.budgetMs !== undefined && clock() - t0 >= o.budgetMs && [...steps.values()].some((x) => !(x.id in state.done))) throw new Yield()
        continue
      }
      // recovery of a failed task: replacement steps take its place, and its blocked dependents carry on
      if (s.replan && (state.replans < (o.maxReplans ?? 1) || s.id in state.replaced)) {
        const alt = await s.replan(lastErr, state.done).catch(() => null)
        if (alt?.length) {
          state.replans++; state.replaced[s.id] = { ids: alt.map((a) => a.id), error: lastErr.message.slice(0, 200), ...(alt.every((a) => a.spec !== undefined) ? { specs: alt.map((a) => a.spec) } : {}) }
          install(s.id, alt)
          await ctx.event(EV.replan, { step: s.id, with: alt.map((a) => a.id) })
          await save()
          continue
        }
      }
      state.failed = { step: s.id, error: lastErr.message.slice(0, 200) }
      await save()
      await compensate()
      throw new SagaFailed(s.id, lastErr.message, state.compensated)
    }
  } catch (e) {
    // cancelling a saga rolls it back; pausing keeps its progress
    if (e instanceof Cancelled) { await compensate(); throw e }
    throw e
  }
}

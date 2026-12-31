import { humanFailureText } from '#/genius/intelligence/recovery'
import type { ChatItem } from '#/stores/studioStore'
import type { Presentation } from '#/genius/present/contract'
import { runPhase } from '#/genius/present/phase'
import { rowsOfRun } from '#/genius/present/planRows'
import { ChangeSummary } from './ChangeSummary'
import { PlanDetails } from './PlanDetails'
import { ExecutionResultCard } from './response/ExecutionResultCard'

type Item = Extract<ChatItem, { kind: 'serverRun' }>
const KNOWN = ['planned', 'awaiting_approval', 'draft_prepared', 'applying', 'applied', 'published', 'failed', 'blocked', 'cancelled'] as const
const STATUS = ['planned', 'running', 'done', 'failed', 'blocked', 'cancelled'] as const

/** what was found when every planned item was read back; anything that is not there is named with the reason */
function BuildResult({ report: r }: { report: NonNullable<Item['report']> }) {
  const bad = r.items.filter((i) => i.status !== 'built')
  return (
    <div data-testid="build-report" className="mt-2 text-[12.5px] text-muted">
      <p className="font-medium text-fg">Checked {r.counts.planned} planned items: {`${r.counts.built} built, ${r.counts.missing} missing, ${r.counts.failed} failed`}</p>
      {bad.length > 0 && (
        <ul className="mt-1 max-h-56 space-y-0.5 overflow-y-auto">
          {bad.map((i, n) => <li key={n}><span className="text-fg">{i.status === 'failed' ? 'Failed' : 'Missing'}: {i.kind} {i.name}</span>{i.reason ? ` (${humanFailureText(i.reason,'unknown')})` : ''}</li>)}
        </ul>
      )}
    </div>
  )
}

/** a pasted list, entry by entry: nothing that was sent is left unmentioned. What was done comes from the read-back, not from the plan */
function ListAccount({ item, t }: { item: Item; t: NonNullable<Item['tally']> }) {
  const r = item.report?.byKind.record
  const parts: [string, number][] = [['requested', t.requested], ['valid', t.valid], ['repeated', t.duplicate], ['not usable', t.invalid], ['already there', t.existing]]
  if (r) parts.push(['approved', t.approved], ['saved and checked', r.built], ['failed', r.failed], ['still missing', r.missing])
  else parts.push([item.lifecycle === 'awaiting_approval' ? 'waiting for approval' : item.lifecycle === 'cancelled' ? 'not added' : 'approved', t.approved])
  return <p data-testid="list-account" className="mt-2 text-[12.5px] text-muted">{parts.filter(([l, n]) => n > 0 || l === 'requested' || l === 'failed').map(([l, n]) => `${n} ${l}`).join(' · ')}</p>
}

/** The server run as a chat card: the shared execution card, fed from the run's real statuses. */
export function ServerRunCard({ item, busy, readOnly, onApprove, onCancel, onViewChanges }: { item: Item; busy?: boolean; readOnly?: boolean; onApprove: () => void; onCancel: () => void; onViewChanges?: () => void }) {
  const lifecycle = (KNOWN as readonly string[]).includes(item.lifecycle) ? (item.lifecycle as (typeof KNOWN)[number]) : 'failed'
  const actions = item.actions.map((a) => ({ ...a, status: ((STATUS as readonly string[]).includes(a.status) ? a.status : 'planned') as (typeof STATUS)[number] }))
  const p: Presentation = lifecycle === 'awaiting_approval'
    ? { type: 'execution_plan', lifecycle, summary: item.response, planHash: item.planHash, actions }
    : { type: 'execution_result', lifecycle, summary: item.response, runId: item.runId, verified: !item.unverified && (lifecycle === 'applied' || lifecycle === 'published'), published: lifecycle === 'published', actions }
  const a = item.approval
  const phase = runPhase(item)
  const rows = rowsOfRun(item, { modules: [] })
  const waiting = lifecycle === 'awaiting_approval'
  const t = item.tally
  return (
    <div id={`card-${item.id}`} tabIndex={-1} data-phase={phase} className="rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-link/40">
      <ExecutionResultCard p={p} busy={busy} readOnly={readOnly} onApprove={onApprove} onCancel={onCancel} phase={phase} hideSteps={waiting && rows.length > 0}>
        {waiting && a?.expectedOutcome.filter(x=>x.startsWith('Automation ')).map((x,i)=><p key={i} className="mb-2 font-medium">{x}</p>)}
        {waiting && <ChangeSummary rows={rows} skipped={t ? t.duplicate + t.invalid + t.existing : 0} onViewAll={onViewChanges} />}
        {!waiting && rows.length > 0 && onViewChanges && <button type="button" onClick={onViewChanges} data-testid="view-all-changes" className="mt-1.5 text-[12.5px] text-link hover:underline">View all changes</button>}
      </ExecutionResultCard>
      {t && <ListAccount item={item} t={t} />}
      {item.plan && waiting && (
        <div className="mt-2">
          <details open={!rows.length}>
            <summary className="mb-2 cursor-pointer text-[12.5px] text-muted">Plan details</summary>
            <PlanDetails plan={item.plan} />
          </details>
          <p className="mt-2.5 text-[12px] text-muted">To change something, say it in the chat. You get a new plan to approve.</p>
        </div>
      )}
      {item.report && <BuildResult report={item.report} />}
      {a && item.plan && lifecycle === 'awaiting_approval' && <p data-testid="approval-details" className="mt-1.5 text-[12.5px] text-muted">Risk: {a.risk}{a.planVersion > 1 ? ` · version ${a.planVersion}` : ''}</p>}
      {a && !item.plan && lifecycle === 'awaiting_approval' && (
        <dl data-testid="approval-details" className="mt-1.5 grid gap-0.5 text-[12.5px] text-muted">
          <div><dt className="inline font-medium text-fg">Risk: </dt><dd className="inline">{a.risk}{a.planVersion > 1 ? ` · version ${a.planVersion}` : ''}</dd></div>
          {a.modules.created.length > 0 && <div><dt className="inline font-medium text-fg">New modules: </dt><dd className="inline">{a.modules.created.join(', ')}</dd></div>}
          {a.modules.touched.length > 0 && <div><dt className="inline font-medium text-fg">Changed modules: </dt><dd className="inline">{a.modules.touched.join(', ')}</dd></div>}
          {a.fields.length > 0 && <div><dt className="inline font-medium text-fg">Fields: </dt><dd className="inline">{a.fields.slice(0, 12).join(', ')}{a.fields.length > 12 ? ` and ${a.fields.length - 12} more` : ''}</dd></div>}
          {a.relationships.length > 0 && <div><dt className="inline font-medium text-fg">Links: </dt><dd className="inline">{a.relationships.join(', ')}</dd></div>}
          {a.workflows.length > 0 && <div><dt className="inline font-medium text-fg">Automations: </dt><dd className="inline">{a.workflows.join(', ')}</dd></div>}
          {a.dataFlows.length > 0 && <div><dt className="inline font-medium text-fg">Data flows: </dt><dd className="inline">{a.dataFlows.join(', ')}</dd></div>}
          {a.expectedOutcome.map((x, n) => <div key={n}>{x}</div>)}
        </dl>
      )}
    </div>
  )
}

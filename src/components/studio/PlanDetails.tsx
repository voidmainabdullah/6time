import type { ReactNode } from 'react'
import type { PlanView } from '#/genius/build/planView'

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="border-t border-line pt-2.5">
      <h4 className="font-medium text-fg">{title}</h4>
      <ul className="mt-1 space-y-1 text-muted">{children}</ul>
    </section>
  )
}
const Lines = ({ title, items }: { title: string; items: string[] }) => (items.length ? <Part title={title}>{items.map((x, n) => <li key={n}>{x}</li>)}</Part> : null)

/** Everything a plan will do, in plain words, as the server computed it from the operations being approved. */
export function PlanDetails({ plan: p }: { plan: PlanView }) {
  return (
    <div className="grid gap-2.5 text-[12.5px]" data-testid="plan-details">
      {p.modules.length > 0 && (
        <Part title="Modules">
          {p.modules.map((m, i) => (
            <li key={`${m.name}${i}`}>
              <details open={p.modules.length <= 3}>
                <summary className="cursor-pointer text-fg">{m.name} <span className="text-muted">· {m.isNew ? '' : 'adds '}{m.fields.length} field{m.fields.length === 1 ? '' : 's'}</span></summary>
                <ul className="mt-1 space-y-0.5 pl-3.5">
                  {m.fields.map((f, n) => (
                    <li key={`${f.label}${n}`} className="flex flex-wrap justify-between gap-x-3"><span>{f.label}{f.required ? ' (required)' : ''}</span><span className="text-right">{f.type}{f.detail ? `: ${f.detail}` : ''}</span></li>
                  ))}
                </ul>
              </details>
            </li>
          ))}
        </Part>
      )}
      <Lines title="Pipelines" items={p.pipelines.map((x) => `${x.name} (${x.module}): ${x.stages.join(' → ') || 'no stages'}`)} />
      <Lines title="Forms" items={p.forms.map((x) => `${x.name} (${x.module}): ${x.fields.join(', ')}`)} />
      <Lines title="Views" items={p.views.map((x) => `${x.name} (${x.module}, ${x.type})`)} />
      <Lines title="Dashboards" items={p.dashboards.map((x) => `${x.name}: ${x.widgets.join(', ')}`)} />
      {p.workflows.length > 0 && (
        <Part title="Workflows">
          {p.workflows.map((w, i) => (
            <li key={`${w.name}${i}`}>
              <span className="text-fg">{w.name}</span>
              <span className="block">{w.trigger}{w.conditions.length ? `, if ${w.conditions.join(' and ')}` : ''}</span>
              {w.actions.map((a, n) => <span key={n} className="block pl-3.5">{a}</span>)}
            </li>
          ))}
        </Part>
      )}
      <Lines title="Data flows (created switched off)" items={p.dataFlows.map((x) => `${x.name}: ${x.from} to ${x.to}`)} />
      <Lines title="Other changes" items={p.changes} />
      {/* plans saved before this existed have no such list */}
      <Lines title="What I understood" items={p.confirmed ?? []} />
      <Lines title="What I assumed" items={p.assumptions} />
      <Lines title="Not possible here" items={p.limitations} />
      <Lines title="Good to know" items={p.edgeCases} />
    </div>
  )
}

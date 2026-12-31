import type { ReactNode } from 'react'
import { cn } from '#/utils/id'
import { Icon, iconColor } from './Icon'
import { Card as ShadcnCard } from './shadcn-card'
import { Button } from './Button'

export function Badge({ children, color, className }: { children: ReactNode; color?: string; className?: string }) {
  return (
    <span
      className={cn('inline-flex max-w-full items-center gap-1 truncate rounded-md px-1.5 py-0.5 text-[11px] font-medium', !color && 'bg-subtle text-muted', className)}
      style={color ? { background: `color-mix(in srgb, ${color} 16%, transparent)`, color } : undefined}
    >
      {children}
    </span>
  )
}

export function Avatar({ name, color = '#8ab4f8', size = 28 }: { name: string; color?: string; size?: number }) {
  const initials = name.split(/\s+/).filter(Boolean).slice(0, 2).map((s) => s[0]?.toUpperCase()).join('') || '?'
  return (
    <span className="inline-flex shrink-0 items-center justify-center rounded-full bg-subtle font-medium text-fg" style={{ width: size, height: size, fontSize: size * 0.4 }} title={name} data-color={color}>
      {initials}
    </span>
  )
}

export function Card({ children, className, onClick }: { children: ReactNode; className?: string; onClick?: () => void }) {
  return (
    <ShadcnCard onClick={onClick} className={cn(onClick && 'cursor-pointer transition-colors hover:border-line-strong', className)}>
      {children}
    </ShadcnCard>
  )
}

export function EmptyState({ icon = 'Inbox', title, description, action }: { icon?: string; title: string; description?: string; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-line px-6 py-14 text-center">
      <div className="mb-4 flex size-10 items-center justify-center rounded-lg bg-subtle text-muted">
        <Icon name={icon} size={18} />
      </div>
      <h3 className="text-sm font-medium">{title}</h3>
      {description && <p className="mt-1 max-w-sm text-[13px] text-muted">{description}</p>}
      {action && <div className="mt-4 flex flex-wrap justify-center gap-2">{action}</div>}
    </div>
  )
}

/** Decorative placeholder; the surrounding loading state announces progress once. */
export function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden="true" className={cn('skeleton h-4 motion-reduce:animate-none', className)} />
}

export function LoadingStatus({ label = 'Loading…', className }: { label?: string; className?: string }) {
  return <div role="status" aria-live="polite" aria-atomic="true" className={cn('flex min-w-0 items-center gap-2 text-[13px] text-muted', className)}><Spinner size={14} />{label}</div>
}

/** A single quiet status for discovery/initial loading. Label remains available to assistive tech. */
export function QuietLoading({label='Loading',className,shape='spinner'}:{label?:string;className?:string;shape?:'spinner'|'line'|'rows'}){
  return <div role="status" aria-live="polite" aria-atomic="true" className={cn('min-w-0',className)}>
    <span className="sr-only">{label}</span>
    {shape==='spinner'?<Spinner size={14}/>:shape==='line'?<Skeleton className="h-3 w-24 max-w-full"/>:<div className="space-y-2"><Skeleton className="h-4 w-4/5"/><Skeleton className="h-4 w-3/5"/><Skeleton className="h-4 w-2/3"/></div>}
  </div>
}
export type SkeletonVariant = 'cards' | 'table' | 'form'
/** Reserve the approximate final surface instead of a tiny spinner followed by a layout jump. */
export function PageSkeleton({ variant = 'cards', label = 'Loading page…', header = true }: { variant?: SkeletonVariant; label?: string; header?: boolean }) {
  return (
    <div className="space-y-4" data-testid="page-skeleton">
      <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">{label}</div>
      <div aria-busy="true" aria-hidden="true" className="space-y-5">
        {header && <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-2">
            <Skeleton className="h-6 w-40 max-w-full sm:w-48" />
            <Skeleton className="h-3.5 w-64 max-w-full sm:w-72" />
          </div>
          <Skeleton className="h-9 w-28" />
        </div>}
        {variant === 'cards' && (
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {Array.from({ length: 6 }, (_, i) => (
              <div key={i} className="space-y-3 rounded-xl border border-line bg-surface p-4">
                <Skeleton className="size-9 rounded-lg" />
                <Skeleton className="h-4 w-2/3" />
                <Skeleton className="h-3 w-full" />
                <Skeleton className="h-3 w-3/4" />
              </div>
            ))}
          </div>
        )}
        {variant === 'table' && (
          <div className="rounded-xl border border-line bg-surface">
            <div className="flex gap-3 border-b border-line px-3 py-3">
              <Skeleton className="size-4" /><Skeleton className="h-4 w-32 max-w-[40%]" /><Skeleton className="ml-auto h-4 w-20 max-w-[25%]" />
            </div>
            {Array.from({ length: 7 }, (_, i) => (
              <div key={i} className="flex items-center gap-3 border-b border-line px-3 py-3 last:border-b-0">
                <Skeleton className="size-4 shrink-0" /><Skeleton className="h-3.5 w-36 max-w-[40%]" /><Skeleton className="hidden h-3.5 w-24 sm:block" /><Skeleton className="ml-auto h-3.5 w-16 max-w-[20%]" />
              </div>
            ))}
          </div>
        )}
        {variant === 'form' && (
          <div className="space-y-4 rounded-xl border border-line bg-surface p-5">
            {Array.from({ length: 5 }, (_, i) => (
              <div key={i} className="space-y-2">
                <Skeleton className="h-3 w-24" />
                <Skeleton className="h-9 w-full" />
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

/** A real failed read, distinct from an empty successful result. Retrying is
 * explicit and never replays the mutation that may have preceded the read. */
export function ReadError({ title = 'Could not load this information', message, onRetry, compact = false }: { title?: string; message?: ReactNode; onRetry?: () => void; compact?: boolean }) {
  return (
    <div role="alert" className={cn('flex flex-wrap items-start gap-3 rounded-xl border border-line bg-surface', compact ? 'p-3' : 'p-5')}>
      <Icon name="AlertTriangle" size={18} className="mt-0.5 shrink-0 text-danger" />
      <div className="min-w-[10rem] flex-1">
        <p className="text-[13px] font-semibold text-fg">{title}</p>
        {message && <p className="mt-1 break-words text-xs text-muted">{message}</p>}
      </div>
      {onRetry && <Button type="button" icon="RefreshCw" onClick={onRetry}>Try again</Button>}
    </div>
  )
}

export function PageHeader({ title, description, actions, icon }: { title: string; description?: string; actions?: ReactNode; icon?: string }) {
  return (
    <div className="mb-5 flex flex-wrap items-start justify-between gap-3">
      <div className="flex min-w-0 items-start gap-3">
        {icon && (
          <div className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-line bg-surface text-muted">
            <Icon name={icon} size={16} />
          </div>
        )}
        <div className="min-w-0">
          <h1 className="truncate text-xl font-semibold tracking-tight">{title}</h1>
          {description && <p className="mt-0.5 max-w-2xl text-[13px] text-muted">{description}</p>}
        </div>
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  )
}

export function Tabs<T extends string>({ tabs, value, onChange, className, colorful }: { tabs: { id: T; label: string; icon?: string; count?: number }[]; value: T; onChange: (v: T) => void; className?: string; colorful?: boolean }) {
  return (
    <div className={cn('scroll-thin flex gap-1 overflow-x-auto border-b border-line', className)} role="tablist">
      {tabs.map((t, index) => (
        <button
          key={t.id}
          role="tab"
          aria-selected={value === t.id}
          tabIndex={value === t.id ? 0 : -1}
          onKeyDown={(e) => {
            const offset = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0
            const next = e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : offset ? (index + offset + tabs.length) % tabs.length : -1
            if (next < 0) return
            e.preventDefault(); onChange(tabs[next].id)
            const trigger=e.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]
            trigger?.focus()
          }}
          type="button"
          onClick={() => onChange(t.id)}
          className={cn(
            '-mb-px flex shrink-0 items-center gap-1.5 border-b-2 px-3 py-2 text-[13px] font-medium transition',
            value === t.id ? 'border-primary text-fg' : 'border-transparent text-muted hover:text-fg',
          )}
        >
          {t.icon && <Icon name={t.icon} size={14} colorful={colorful} />}
          {t.label}
          {t.count !== undefined && (colorful ? <span className="rounded-full px-1.5 text-[10px] font-semibold" style={{ color: iconColor(t.icon), background: `color-mix(in srgb, ${iconColor(t.icon)} 18%, transparent)` }}>{t.count}</span> : <span className="rounded-full bg-subtle px-1.5 text-[10px]">{t.count}</span>)}
        </button>
      ))}
    </div>
  )
}

export function Segmented<T extends string>({ options, value, onChange }: { options: { id: T; label: string; icon?: string }[]; value: T; onChange: (v: T) => void }) {
  return (
    <div className="inline-flex rounded-lg border border-line bg-subtle p-0.5">
      {options.map((o) => (
        <button
          key={o.id}
          type="button"
          onClick={() => onChange(o.id)}
          className={cn('flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[13px] font-medium transition', value === o.id ? 'bg-surface text-fg' : 'text-muted hover:text-fg')}
        >
          {o.icon && <Icon name={o.icon} size={13} />}
          {o.label}
        </button>
      ))}
    </div>
  )
}

export function Spinner({ size = 16, label }: { size?: number; label?: string }) {
  return <span role={label ? 'status' : undefined} aria-label={label} aria-hidden={label ? undefined : true} className="inline-block shrink-0 animate-spin rounded-full border-2 border-line-strong border-t-primary motion-reduce:animate-none" style={{ width: size, height: size }} />
}

export function Notice({ children, tone = 'info', icon }: { children: ReactNode; tone?: 'info' | 'warning' | 'danger' | 'success'; icon?: string }) {
  // flat and quiet: every tone is the same raised panel, only the small icon changes colour
  const iconTone = { info: 'text-muted', warning: 'text-muted', danger: 'text-danger', success: 'text-success' }
  const ic = icon ?? { info: 'Info', warning: 'Info', danger: 'AlertTriangle', success: 'BadgeCheck' }[tone]
  return (
    <div className="flex items-start gap-2.5 rounded-lg border border-line bg-surface px-3 py-2.5 text-[13px] text-fg">
      <Icon name={ic} size={16} className={cn('mt-0.5 shrink-0', iconTone[tone])} />
      <div className="min-w-0">{children}</div>
    </div>
  )
}

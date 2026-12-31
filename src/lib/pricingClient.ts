import { useReadQuery } from './useReadQuery'
import { api, ApiFailure, publicApi } from './api'
import type { PricingCard, PricingSnapshot } from './pricingConfig'
import type { Interval } from './pricingDisplay'
import type { CardAction } from '#/components/pricing/PricingCards'

export interface PublicPricing {
  pricing: PricingSnapshot
  billingConfigured: boolean
  purchasable: Record<string, { monthly: boolean; yearly: boolean }>
}

type State = ({ status: 'loading' } | { status: 'ready'; data: PublicPricing; refreshing: boolean; refreshError?: string } | { status: 'error'; message: string; missing?: string[]; setup: boolean }) & { reload: () => void }

const readPricing = (signal: AbortSignal) => publicApi<PublicPricing & { ok: true }>('/api/pricing', { signal })

/** Loads published pricing with an explicit retry and a bounded public read. */
export function usePublicPricing(): State {
  const q = useReadQuery('public-pricing', readPricing)
  if (q.data) return { status: 'ready', data: q.data, refreshing: q.loading, refreshError: q.error?.message, reload: q.reload }
  if (q.error && !q.loading) return { status: 'error', message: q.error.message, setup: q.error instanceof ApiFailure && q.error.setupRequired, missing: q.error instanceof ApiFailure ? q.error.data.missing : undefined, reload: q.reload }
  return { status: 'loading', reload: q.reload }
}

/** Asks the server to start a checkout and returns the provider's hosted URL. Nothing is activated until the signed webhook arrives. */
export async function startCheckout(planId: string, interval: Interval): Promise<string> {
  const res = await api<{ url: string }>('/api/billing/checkout', { body: { planId, interval } })
  return res.url
}

export interface ActionContext {
  signedIn: boolean
  billingConfigured: boolean
  purchasable: PublicPricing['purchasable']
  currentPlanId?: string
  busyPlanId?: string | null
  onCheckout: (card: PricingCard, interval: Interval) => void
}

/** The one rule set for what a plan card's button does, shared by /pricing, /billing and the owner preview. */
export function planAction(card: PricingCard, interval: Interval, c: ActionContext): CardAction | null {
  if (c.currentPlanId === card.planId) return { label: 'Current plan', disabled: true }
  if (card.isFree) return c.signedIn ? null : { label: card.ctaText, href: '/signup' }
  if (card.isEnterprise) {
    const target = /^(https?:\/\/\S+|\S+@\S+\.\S+)$/.exec(card.customInfo.trim())?.[0]
    return target ? { label: card.ctaText, href: target.includes('@') && !target.startsWith('http') ? `mailto:${target}` : target } : null
  }
  if (!c.billingConfigured) return { label: 'Billing not configured', disabled: true }
  if (!card.subscribable) return { label: 'Not available', disabled: true }
  if (!c.purchasable[card.planId]?.[interval]) return { label: 'Billing not configured', disabled: true, note: `The ${interval} ${card.name} plan is not linked to the payment provider yet.` }
  if (!c.signedIn) return { label: card.ctaText, href: '/signup' }
  return { label: card.ctaText, busy: c.busyPlanId === card.planId, onClick: () => c.onCheckout(card, interval) }
}

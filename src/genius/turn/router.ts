import { nativeSchemaDirective } from '#/genius/intelligence/schemaIntent'
import { RECIPIENT_CONTEXT_MARK } from '#/genius/intelligence/recipientReply'
import { requestsWorkflowDefinition } from '#/genius/intelligence/workflowIntent'
import {mentionsIntegration,pickedApps} from '#/genius/integrations'
import { classifyTurn, type TurnKind as GateKind } from '#/genius/intelligence/conversationGate'
import { isChatAction } from '#/genius/intelligence/chatAction'
import { isCrmBuild } from '#/genius/build/discovery'
import { MAX_CAPABILITIES_PER_ROUTE, type Capability, type Principal, type TurnEnvelope, type TurnKind } from './contracts'
import type { CapabilityRegistry } from './registry'

/**
 * Deterministic routing, rules first: the obvious cases cost no model call. The existing conversation gate (speech acts in
 * English, Urdu script, Roman Urdu, Hinglish) is the rule set; this maps its twelve labels onto the six kinds of ADR-001.
 */
const KIND_OF: Record<GateKind, TurnKind> = {
  conversation: 'converse', question: 'converse', brainstorm: 'converse', ambiguous: 'converse', followup: 'converse',
  read: 'read', analysis: 'read',
  modify: 'schema_change', build: 'build', automation: 'automate',
  external: 'compound', compound: 'compound',
}

export interface Routed { kind: TurnKind; capability: Capability<any, any>; visible: string[]; reply?: string; signals: string[] }

export class RouteError extends Error { constructor(readonly code: 'unknown_capability' | 'no_text_entry' | 'capability_not_on_surface', message: string) { super(message) } }

/** the kind of a text message, with no model call */
export function classifyText(text: string, o: { discussOnly?: boolean; history?: string[] } = {}): { kind: TurnKind; mutating: boolean; reply?: string; signals: string[] } {
  const t = classifyTurn(text, { discussOnly: o.discussOnly, history: o.history, hasModules: true })
  return { kind: KIND_OF[t.kind] ?? 'converse', mutating: t.mutating, reply: t.reply, signals: t.signals }
}

/** the capability that proposes record, email and meeting actions for approval */
const ACTIONS = 'crm.ask'

export function route(registry: CapabilityRegistry, env: TurnEnvelope, principal: Principal['kind'] = 'user'): Routed {
  if (env.input.type === 'capability') {
    const c = registry.get(env.input.capability)
    if (!c) throw new RouteError('unknown_capability', `No capability called ${env.input.capability}.`)
    if (!c.surfaces.includes(env.surface)) throw new RouteError('capability_not_on_surface', `${c.id} is not available from the ${env.surface} surface.`)
    return { kind: c.kinds[0], capability: c, visible: [c.id], signals: ['explicit_capability'] }
  }
  // Structured recurring-rule requests stay in the approval-aware CRM lane on all supported chat surfaces.
  if(principal==='user'&&/^\s*(simulate\s+)?sales rule:/i.test(env.input.text)){
    const c=registry.get(ACTIONS)
    if(c?.surfaces.includes(env.surface))return {kind:'automate',capability:c,visible:[c.id],signals:['sales_rule']}
  }
  if (env.input.text.includes(RECIPIENT_CONTEXT_MARK)) {
    const c = registry.get(ACTIONS)
    if (c?.surfaces.includes(env.surface)) return { kind: 'compound', capability: c, visible: [c.id], signals: ['recipient_clarification'] }
    throw new RouteError('no_text_entry', 'The verified recipient context needs the CRM assistant.')
  }
  const k = classifyText(env.input.text, { discussOnly: env.input.discussOnly, history: env.input.history })
  // "move Ali to Won", "email Ali", "book a meeting": an action on data, not a change to the CRM's design. Only a person can approve one
  // (a brief for a whole CRM may mention emails and meetings: it is still a build)
  const picked = pickedApps(env.input.text).length > 0 // chosen with @: always the connected-app lane, whatever the pasted data looks like
  const builder = nativeSchemaDirective(env.input.text) && !picked && registry.get('studio.propose')
  if (builder && builder.surfaces.includes(env.surface)) return { kind: k.mutating ? k.kind : 'schema_change', capability: builder, visible: [builder.id], signals: [...k.signals, 'native_schema'] }
  const act = principal === 'user' && !requestsWorkflowDefinition(env.input.text) && (picked || !isCrmBuild(env.input.text)) && (mentionsIntegration(env.input.text)||isChatAction(env.input.text, { discussOnly: env.input.discussOnly })) ? registry.get(ACTIONS) : undefined
  if (act?.surfaces.includes(env.surface)) return { kind: k.kind === 'converse' ? 'compound' : k.kind, capability: act, visible: [act.id], signals: [...k.signals, 'record_action'] }
  const visible = registry.visible(env.surface, k.kind)
  // a read-only turn is only ever offered read capabilities (Shopify/monday.com: narrow the set by kind)
  const entry = visible.find((c) => c.textEntry && (c.textSurfaces ?? c.surfaces).includes(env.surface))
  if (!entry) throw new RouteError('no_text_entry', `The ${env.surface} surface has no text entry for ${k.kind} turns.`)
  if (visible.length > MAX_CAPABILITIES_PER_ROUTE) throw new Error('too many capabilities visible')
  return { kind: k.kind, capability: entry, visible: visible.map((c) => c.id), reply: k.reply, signals: k.signals }
}

import { claimsPendingApproval, withoutPhantomApproval } from '#/genius/intelligence/claims'
import { requestsWorkflowDefinition } from '#/genius/intelligence/workflowIntent'
import { z } from 'zod'
import { RateLimiter } from '#/genius/ai/cache'
import { readServerEnv } from '#/genius/server/env'
import type { Capability } from '#/genius/turn/contracts'
import { CapabilityRegistry } from '#/genius/turn/registry'
import { classifyTurn } from '#/genius/intelligence/conversationGate'
import { normalizeMessage } from '#/genius/intelligence/speechAct'
import { streamChat } from '#/server/ai/fast'
import type { CrmCtx } from '#/server/crm/context'
import { missingForAi } from '#/server/env'
import { ApiError, setupRequired } from '#/server/http'

/**
 * The CHAT lane, kept apart from the execution binding (turn.ts): it imports nothing that plans, executes, journals or reads the
 * workspace, so a greeting or a general question never waits on loading them.
 */
const chatLimiter = new RateLimiter(60, 60_000)
const Chat = z.object({ message: z.string().trim().min(1).max(40000), history: z.array(z.string().max(6000)).max(10).optional() }).strict()
type ChatIn = z.infer<typeof Chat>

export interface ChatLaneOptions {
  /** the message may be about the person's own data, so the model may hand it to the full path (see mayNeedWorkspace) */
  mayDefer?: boolean
  onRetry?: (attempt: number) => void
}

export function chatReplyCapability(ctx: CrmCtx, o: ChatLaneOptions = {}): Capability<ChatIn, Record<string, unknown>> {
  return {
    id: 'chat.reply',
    description: 'Answer a conversational message (greetings, thanks, general questions, ideas, advice) straight from the fast model, streaming as it is written. It never reads or changes the workspace and offers no tools.',
    input: Chat, surfaces: ['studio', 'chat', 'crm'], kinds: ['converse'], effect: 'read', approval: 'none',
    run: async (tc, i) => {
      const missing = missingForAi(ctx.config)
      if (missing.length) throw setupRequired(missing)
      if (!chatLimiter.take(ctx.userId, 'chat')) throw new ApiError(429, 'rate_limited', 'You are sending requests too quickly. Wait a few seconds and try again.', { details: {} })
      tc.emit({t:'intent.understood',mode:'question',goals:['conversation']})
      const fast = (readServerEnv().GENIUS_MODEL_FAST ?? '').trim() || undefined
      // Workspace-like messages can be misclassified by either model. Hold the small reply until
      // it proves it is normal text; a phantom approval is rerouted, never flashed to the user.
      const hold=o.mayDefer===true
      const out = await streamChat(ctx.config.ai, i, (d) => { if(!hold)tc.delta?.(d) }, { model: fast, mayDefer: o.mayDefer, onRetry: o.onRetry })
      // the model saw that it cannot answer this without the workspace: the turn takes the full path instead (fastPath.ts)
      if (out.needsWorkspace || hold&&claimsPendingApproval(out.text)) return { ok: true, route: 'conversation', needsWorkspace: true, response: '', actions: [] }
      const response=withoutPhantomApproval(out.text,false)
      if(hold)tc.delta?.(response)
      return { ok: true, route: 'conversation', lifecycle: 'applied', response, actions: [], fast: true, model: out.model, firstTokenMs: out.firstTokenMs }
    },
    idempotencyKey: (_i, req) => req.turnId,
  }
}

/** the registry a CHAT turn runs against: chat.reply and nothing else, so no other capability can be reached from it */
export function chatRegistry(ctx: CrmCtx, o: ChatLaneOptions = {}): CapabilityRegistry {
  const r = new CapabilityRegistry()
  r.register(chatReplyCapability(ctx, o))
  return r
}

const CONVERSE = new Set(['conversation', 'question', 'brainstorm'])
/** asking for ideas or advice is conversation even when it opens with "give me" (which the gate reads as a read verb) */
const IDEATION = /\b(ideas?|brainstorm\w*|suggest\w*|advice|tips?|inspiration)\b/i
/** a reference to the person's own workspace or its data: only the full path can answer those */
const OWN = /\b(my|our|mine|ours)\b/i
const DATA_REF = /\b(the|this|these|those|which|any|on|in|from|of|my|our)\s+(?:[\w-]+\s+){0,2}?(modules?|fields?|records?|rows?|deals?|leads?|contacts?|compan(?:y|ies)|customers?|clients?|tasks?|dashboards?|workflows?|automations?|views?|reports?|pipelines?|stages?|data|workspace|members?|invoices?|tickets?|builds?|runs?|plans?|versions?|changes?)\b/i
/**
 * "CRM" is also a general subject ("types of CRM", "categories of best crm"), so on its own it does not point at theirs. It does when it is
 * the CRM, this/that/my/our CRM, or an earlier one.
 */
const CRM_REF = /\bthe\s+crm\b|\b(?:this|that|these|my|our|previous|last|current|existing|old|earlier|same|pich\w+)\s+(?:[\w-]+\s+){0,2}?crms?\b/i
/** picking earlier work up again: only the workspace path knows what that was */
const RESUME = /^\s*(?:please\s+|ok\s+|now\s+)?(?:continue|resume|carry on|go on|go ahead|keep going|proceed|jari rakh\w*)\b/i
/** a person or company by name, inside the sentence or as an owner ("Ali's", "tell me about Ahmed Traders") */
const NAMED = /[A-Za-z]['’]s\s+\w|\S\s+[A-Z][a-z]+(?:\s|[?.!,]|$)/
/** a follow-up that leans on what was said before ("and the city?") */
const FOLLOW_UP = /^\s*(?:and|aur|or|also|phir|what about|how about)\b/i

/**
 * Words that ask for something to be done or worked out, or that point at a record already talked about ("uski city", "her email"). The gate
 * reads some of these as conversation; the tool-less lane would then offer to do it, or make a figure up. They are never decided by rule.
 */
const ACT = /^\s*(?:(?:please|pls|now|ok|also|and|(?:can|could|would) you)\s+)*(?:call|phone|text|whatsapp|sms|message|charge|refund|cancel|invite|remind|publish|pay)\b|\b(cancel the|cancel my|whatsapp (?:kar|bhej)|call kar|send|add|also need|needs? (?:an?|to have)|set|change|update|delete|remove|create|connect|import|export|assign|mark|move|merge|book|schedule|link|sync|block|average|avg|total|sum|count|how many|how much|highest|lowest|kitn\w*|kar ?(?:do|dein|den|dijiye)|karo|krdo|kr do|bana ?(?:do|dein)|banao|hata ?(?:do|dein)|daal ?do|bhej\w*|us(?:ka|ki|ke|ko)|is(?:ka|ki|ke|ko)|w[ou]h? k(?:is|ya|ahan)|his|her|their|he|she)\b/i

/**
 * A statement that names a kind of record ("lead two shud be won"), or a "which / who" question with a number in it ("which clients spent more
 * than 600?"), is not surely general talk: the model router is asked. Questions and advice ("what is a lead?") stay conversation.
 */
const RECORD_WORD = /\b(?:leads?|deals?|customers?|clients?|contacts?|invoices?|tickets?|tasks?|orders?)\b/i
const PICKS = /^\s*(?:which|who|kaun|kon|konsa|konsi|konse|kaunsa|kaunsi|kaunse)\b.*\d/i
const maybeRecords = (text: string, kind: string) => { const t = normalizeMessage(text); return PICKS.test(t) || (kind === 'conversation' && RECORD_WORD.test(t)) }

export interface LaneInput { text: string; history?: string[]; discussOnly?: boolean }

const pointsAtData = (t: string) => DATA_REF.test(t) || CRM_REF.test(t) || RESUME.test(t)

/**
 * May a message on the CHAT lane turn out to need the workspace? Only when something in it points there: their own things, stored data, an
 * action, a name, or a follow-up on something said earlier. Only then is the model given the way out to the full path. For anything
 * else the reply is final: one model call, and no second analysis can follow it.
 */
export function mayNeedWorkspace(i: LaneInput): boolean {
  const k = gate(i)
  return k.mutating || k.signals.includes('data-question') || pointsAtData(i.text) || OWN.test(i.text) || ACT.test(i.text) || NAMED.test(i.text) || maybeRecords(i.text, k.kind) || (!!i.history?.length && FOLLOW_UP.test(i.text))
}

/**
 * The deterministic first pass, run before any model call. CHAT only when the gate is sure the message is conversation and it
 * points at nothing in the workspace; null means "not decided here" and the model router (then the full path) decides.
 * It never routes anything to MUTATE: being wrong here can only make a turn slower, never let it change data.
 */
export function ruleLane(i: LaneInput): 'CHAT' | null {
  const k = gate(i)
  if (k.mutating || k.signals.includes('data-question') || pointsAtData(i.text)) return null
  if (OWN.test(i.text) || ACT.test(i.text) || maybeRecords(i.text, k.kind)) return null
  if (CONVERSE.has(k.kind)) return 'CHAT'
  if (k.kind === 'read' && IDEATION.test(i.text)) return 'CHAT'
  return null
}

const APP_PART = /\b(?:modules?|fields?|columns?|forms?|views?|dashboards?|pipelines?|workflows?|automations?|data ?flows?|widgets?|charts?|dropdowns?)\b/i
/**
 * A plain command about a part of the CRM, or a plain question about its records, needs no model call to be told apart from conversation:
 * it takes the full path, which reads the message again itself. Anything less plain is still asked. Being wrong only makes a turn slower.
 */
export function workLane(i: LaneInput): 'MUTATE' | 'READ' | null {
  if (i.discussOnly) return null
  const k = gate(i)
  if (k.mutating) return APP_PART.test(i.text) || requestsWorkflowDefinition(i.text) ? 'MUTATE' : null
  const plain = k.kind === 'read' && !IDEATION.test(i.text)
  if (plain && k.signals.includes('picked-records')) return 'READ'
  return (k.signals.includes('data-question') || (plain && k.signals.includes('read-verb') && DATA_REF.test(i.text))) && /^\s*(?:how many|count|list|show)\b/i.test(i.text) ? 'READ' : null
}

/**
 * When the model router could not answer: conversation (even about "my" business, e.g. naming a company) still gets the fast
 * reply; a data question, a data reference or anything that writes takes the full path.
 */
export function fallbackLane(i: LaneInput): 'CHAT' | null {
  if (ruleLane(i)) return 'CHAT'
  const k = gate(i)
  return !k.mutating && !k.signals.includes('data-question') && !pointsAtData(i.text) && !ACT.test(i.text) && CONVERSE.has(k.kind) ? 'CHAT' : null
}

const gate = (i: LaneInput) => classifyTurn(i.text, { discussOnly: i.discussOnly, history: i.history, hasModules: true })

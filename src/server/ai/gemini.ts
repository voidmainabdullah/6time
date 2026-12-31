import { GEMINI_BASE, readGeminiResponse } from '#/genius/ai/gemini'
import { joinContinuation } from '#/genius/ai/json-utils'
import type { ServerConfig } from '#/server/env'
import { ApiError } from '#/server/http'

/**
 * Server-side Gemini client for Genius (tool-calling and text jobs such as summarizing file parts): the same key and the same
 * `generateContent` endpoint the Studio adapter uses (src/genius/ai/gemini.ts). Tools are sent as native function declarations
 * (mode AUTO) and the model's `functionCall` parts come back as `toolCalls`, which callers validate against the Genius tool
 * registry. The key is read from GEMINI_API_KEY, sent only in the `x-goog-api-key` header, and never put in a body, a log or
 * an error message.
 */
export interface InlinePart {
  mimeType: string
  /** base64 */
  data: string
}
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
  /** files the model reads natively (PDF, images), sent as inlineData parts after the text of a user turn */
  inline?: InlinePart[]
}
export interface ModelReply {
  content: string
  toolCalls: { name: string; arguments: string }[]
}
export interface FunctionDeclaration {
  name: string
  description: string
  parametersJsonSchema: unknown
}

const GEMINI_TOOL_KEYS = new Set(['type', 'properties', 'required', 'description', 'items', 'enum', 'anyOf', 'additionalProperties', 'minimum', 'maximum'])

/** JSON-Schema -> the subset Gemini's `parametersJsonSchema` accepts: a `type` list becomes `anyOf`, unknown keywords are dropped. */
export function toGeminiSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(toGeminiSchema)
  if (!node || typeof node !== 'object') return node
  const o = node as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(o)) {
    if (!GEMINI_TOOL_KEYS.has(k)) continue
    if (k === 'type' && Array.isArray(v)) out.anyOf = v.map((t) => ({ type: t }))
    else if (k === 'properties' && v && typeof v === 'object') out.properties = Object.fromEntries(Object.entries(v).map(([pk, pv]) => [pk, toGeminiSchema(pv)]))
    else out[k] = toGeminiSchema(v)
  }
  return out
}

/** nested objects below `depth` become a plain object, so a huge provider schema stays inside what Gemini accepts */
function shallow(node: unknown, depth: number): unknown {
  if (Array.isArray(node)) return node.map((n) => shallow(n, depth))
  if (!node || typeof node !== 'object') return node
  const o = node as Record<string, unknown>
  if (depth <= 0 && (o.type === 'object' || o.properties || o.type === 'array')) {
    return { type: o.type === 'array' ? 'array' : 'object', ...(typeof o.description === 'string' ? { description: o.description.slice(0, 200) } : {}), ...(o.type === 'array' ? { items: {} } : {}) }
  }
  return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, k === 'properties' && v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([pk, pv]) => [pk, shallow(pv, depth - 1)])) : k === 'items' ? shallow(v, depth - 1) : v]))
}
/** the Gemini form of a tool's input schema, simplified until it is small enough; undefined when no simplification fits (the tool is then not offered) */
export function fitGeminiSchema(schema: unknown, maxBytes = 30_000): unknown | undefined {
  for (const depth of [8, 4, 3, 2, 1]) {
    const s = toGeminiSchema(shallow(schema, depth))
    if (JSON.stringify(s).length <= maxBytes) return s
  }
  return undefined
}

type GeminiPart = { text: string } | { inlineData: { mimeType: string; data: string } }
interface GeminiContent {
  role: 'user' | 'model'
  parts: GeminiPart[]
}

/** Gemini wants alternating user/model turns that start with the user: merge neighbours, drop a leading model turn. */
export function toGeminiContents(messages: ChatMessage[]): { system: string; contents: GeminiContent[] } {
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n')
  const contents: GeminiContent[] = []
  for (const m of messages) {
    if (m.role === 'system' || !m.content.trim()) continue
    const role = m.role === 'assistant' ? 'model' : 'user'
    const last = contents[contents.length - 1]
    const inline: GeminiPart[] = role === 'user' ? (m.inline ?? []).map((i) => ({ inlineData: { mimeType: i.mimeType, data: i.data } })) : []
    if (last && last.role === role) {
      ;(last.parts[0] as { text: string }).text += `\n\n${m.content}`
      last.parts.push(...inline)
    } else contents.push({ role, parts: [{ text: m.content }, ...inline] })
  }
  while (contents.length && contents[0].role === 'model') contents.shift()
  return { system, contents }
}

interface GeminiReply {
  candidates?: { finishReason?: string; content?: { parts?: { text?: string; thought?: boolean; functionCall?: { name?: string; args?: unknown } }[] } }[]
  promptFeedback?: { blockReason?: string }
}

export interface CallOptions {
  /** injectable for tests */
  sleep?: (ms: number) => Promise<void>
  /** tries per request for transient failures (429, 5xx, network, timeout, empty answer); default 3 */
  maxAttempts?: number
  baseDelayMs?: number
  /** one HTTP attempt */
  attemptTimeoutMs?: number
  /** everything the call may spend, retries and continuations included */
  totalTimeoutMs?: number
  /** extra requests that finish a reply cut off by the output limit; default 3 */
  maxContinuations?: number
  /** read the answer as a server-sent-event stream so bytes keep flowing while the model works (the same answer) */
  stream?: boolean
  /** streamed answers only: give up when nothing at all has arrived by then */
  firstByteMs?: number
  /** the tools offered to the model; none for plain text jobs such as summarizing a file part */
  functions?: readonly FunctionDeclaration[]
}

/** Room for the answer AND the thought tokens that count against it; doubled once when a thinking model used it all. */
const MAX_OUTPUT = 8192
const MAX_OUTPUT_CAP = 32_768
/** tool calls kept from one reply. It was 8, dropped without a word: a message with 51 people came back as 8 */
export const MAX_CALLS = 128
/** a streamed answer that has not even started by now is an overloaded model: the next one in the chain is faster than waiting */
const FIRST_BYTE_MS = 12_000
const CONTINUE = 'Your reply was cut off by the output limit. Continue from exactly where it stopped, without repeating anything.'

const sleepFor = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

async function callModelOnce(ai: ServerConfig['ai'], messages: ChatMessage[], f: typeof fetch = fetch, o: CallOptions = {}): Promise<ModelReply> {
  const { system, contents: base } = toGeminiContents(messages)
  if (!base.length) throw new ApiError(400, 'bad_request', 'There is nothing to ask the AI.')
  const url = `${GEMINI_BASE}/v1beta/models/${encodeURIComponent(ai.model)}:${o.stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`
  const sleep = o.sleep ?? sleepFor
  const maxAttempts = o.maxAttempts ?? 3
  const baseDelay = o.baseDelayMs ?? 800
  const attemptTimeout = o.attemptTimeoutMs ?? ai.timeoutMs ?? 60_000
  const maxContinuations = o.maxContinuations ?? 3
  const deadline = Date.now() + (o.totalTimeoutMs ?? 110_000)
  // thinking models count thought tokens inside maxOutputTokens: drop the thinking hint once if the model refuses it
  let thinking = true
  let maxOut = ai.maxOutputTokens ?? MAX_OUTPUT
  let enlarged = false
  let failures = 0
  let continuations = 0
  let text = ''

  const timedOut = (tries: number) => new ApiError(504, 'ai_timeout', `The AI took too long to answer${tries > 1 ? ` (I tried ${tries} times)` : ''}. Nothing was changed and no credits were used. Try again, or ask for less in one message.`)
  /** Is another try allowed (attempts left and time left for the wait plus a useful request)? Sleeps first when it is. */
  const again = async (retryAfterMs?: number) => {
    failures += 1
    if (failures >= maxAttempts) return false
    const wait = Math.min(15_000, Math.max(retryAfterMs ?? 0, baseDelay * 2 ** (failures - 1) * (0.75 + Math.random() * 0.5)))
    if (Date.now() + wait + 3000 > deadline) return false
    await sleep(wait)
    return true
  }

  for (;;) {
    const left = deadline - Date.now()
    if (left < 1500) throw timedOut(failures + 1)
    const contents = continuations ? [...base, { role: 'model' as const, parts: [{ text }] }, { role: 'user' as const, parts: [{ text: CONTINUE }] }] : base
    const generationConfig: Record<string, unknown> = { temperature: ai.temperature ?? 0.2, maxOutputTokens: maxOut }
    if (thinking) generationConfig.thinkingConfig = { thinkingLevel: continuations ? 'minimal' : 'low' }
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), Math.min(attemptTimeout, left))
    const first = o.stream && o.firstByteMs ? setTimeout(() => ctl.abort(), Math.min(o.firstByteMs, left)) : undefined
    let res: Response
    try {
      res = await f(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': ai.apiKey },
        body: JSON.stringify({
          ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
          contents,
          ...(o.functions?.length ? { tools: [{ functionDeclarations: o.functions }], toolConfig: { functionCallingConfig: { mode: 'AUTO' } } } : {}),
          generationConfig,
        }),
        signal: ctl.signal,
      })
      clearTimeout(first)
    } catch (e) {
      clearTimeout(timer)
      clearTimeout(first)
      const aborted = ctl.signal.aborted || (e instanceof Error && e.name === 'AbortError')
      if (await again()) continue
      throw aborted ? timedOut(failures) : new ApiError(502, 'ai_unavailable', `Could not reach the AI service${failures > 1 ? ` (I tried ${failures} times)` : ''}. Nothing was changed. Please try again in a moment.`)
    }

    if (!res.ok) {
      clearTimeout(timer)
      const detail = await errorText(res)
      if (res.status === 400 && thinking && /thinking|thought/i.test(detail)) {
        thinking = false
        continue
      }
      if (res.status === 401 || res.status === 403 || (res.status === 400 && /API key not valid|API_KEY_INVALID/i.test(detail))) throw new ApiError(502, 'ai_rejected', 'The AI provider rejected the server key. The owner needs to check GEMINI_API_KEY.')
      if (res.status === 429) {
        if (/per ?day|daily/i.test(detail)) throw new ApiError(503, 'ai_busy', 'The daily Gemini quota is used up. It resets at midnight Pacific time; try again later.', { details: { daily: true } })
        const ra = Number(res.headers.get('retry-after'))
        if (await again(Number.isFinite(ra) && ra > 0 ? ra * 1000 : undefined)) continue
        throw new ApiError(503, 'ai_busy', `The AI service is busy (rate limited)${failures > 1 ? ` and still was after ${failures} tries` : ''}. Please try again in a minute.`)
      }
      if (res.status === 408 || res.status === 504 || res.status >= 500) {
        if (await again()) continue
        throw res.status === 408 || res.status === 504 ? timedOut(failures) : new ApiError(502, 'ai_unavailable', `The AI service had a temporary problem (HTTP ${res.status})${failures > 1 ? ` and did not recover after ${failures} tries` : ''}. Nothing was changed. Please try again.`)
      }
      if (res.status === 400 && /token count|too long|exceeds the maximum|input.*too large|request.*too large/i.test(detail)) throw new ApiError(400, 'ai_too_large', 'That conversation is too long for the AI to read. Start a new chat and try again.')
      throw new ApiError(502, 'ai_unavailable', `The AI service could not process that request (HTTP ${res.status}). Please try again.`)
    }

    let body: GeminiReply
    try {
      body = (await readGeminiResponse(res)) as GeminiReply
      clearTimeout(timer)
    } catch {
      clearTimeout(timer)
      if (await again()) continue
      throw new ApiError(502, 'ai_unavailable', 'The AI service sent an answer that could not be read. Please try again.')
    }
    if (body.promptFeedback?.blockReason) throw new ApiError(502, 'ai_unavailable', 'The AI service declined that message. Try rephrasing it.')
    const cand = body.candidates?.[0]
    const parts = cand?.content?.parts
    if (!parts) {
      if (cand?.finishReason === 'MAX_TOKENS' && !enlarged && maxOut < MAX_OUTPUT_CAP) {
        enlarged = true
        maxOut = Math.min(MAX_OUTPUT_CAP, maxOut * 2)
        continue
      }
      if (await again()) continue
      throw new ApiError(502, 'ai_unavailable', 'The AI service returned an empty answer. Please try again.')
    }
    const piece = parts.filter((p) => !p.thought && typeof p.text === 'string').map((p) => p.text).join('')
    const calls = parts.filter((p) => p.functionCall).map((p) => ({ name: p.functionCall?.name ?? '', arguments: JSON.stringify(p.functionCall?.args ?? {}) })).slice(0, MAX_CALLS)
    const joined = continuations ? joinContinuation(text, piece) : piece

    if (cand?.finishReason === 'MAX_TOKENS' && !calls.length) {
      // all of the budget went on thinking: give the model more room once
      if (!joined.trim() && !enlarged && maxOut < MAX_OUTPUT_CAP) {
        enlarged = true
        maxOut = Math.min(MAX_OUTPUT_CAP, maxOut * 2)
        continue
      }
      if (!joined.trim()) throw new ApiError(502, 'ai_truncated', 'The AI ran out of room before it could answer. Ask for a smaller task, or split it into steps.')
      text = joined
      if (continuations < maxContinuations) {
        continuations += 1
        continue
      }
      // still cut off after continuing: a partial reply is better than none, and it says so
      return { content: `${text.trim()}\n\n(This reply was cut off. Ask me to continue and I will.)`, toolCalls: [] }
    }

    const content = joined.trim()
    if (!content && !calls.length) {
      if (await again()) continue
      throw new ApiError(502, 'ai_unavailable', 'The AI service returned an empty answer. Please try again.')
    }
    return { content, toolCalls: calls }
  }
}

async function errorText(res: Response): Promise<string> {
  try {
    const j = (await res.json()) as { error?: { message?: string; details?: { reason?: string; violations?: { quotaId?: string }[] }[] } }
    const details = j.error?.details ?? []
    // only the quota's id says whether a minute or the whole day is spent ("GenerateRequestsPerDayPerProjectPerModel-FreeTier"); the message does not
    const quotas = details.flatMap((d) => d.violations ?? []).map((v) => v.quotaId ?? '').join(' ')
    return `${quotas} ${details.map((d) => d.reason ?? '').join(' ')} ${j.error?.message ?? ''}`.trim().slice(0, 400)
  } catch {
    return ''
  }
}

/** How much of the conversation the model sees: recent turns, within a character budget, each turn bounded. */
export const HISTORY_MESSAGES = 30
const HISTORY_CHARS = 16_000
const TURN_CHARS = 3_500
export function pastTurns(newestFirst: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = []
  let used = 0
  for (const m of newestFirst) {
    if (m.role !== 'user' && m.role !== 'assistant') continue
    const content = m.content.length > TURN_CHARS ? `${m.content.slice(0, TURN_CHARS)}…` : m.content
    // always keep the newest turn (it is the question); older ones only while they fit
    if (out.length && used + content.length > HISTORY_CHARS) break
    used += content.length
    out.push({ role: m.role, content })
  }
  return out.reverse()
}

/** The workspace structure as JSON that is ALWAYS valid and complete enough to name things: detail is shed, never cut mid-way. */
export function compactContext(ctx: unknown, max = 6000): string {
  const full = JSON.stringify(ctx)
  if (full.length <= max) return full
  const c = ctx as { workspaceName?: string; modules?: { id: string; name: string; recordCount?: number; fields: { name: string; label: string; type: string }[] }[] }
  const mods = c.modules ?? []
  const steps: ((m: NonNullable<typeof c.modules>[number]) => unknown)[] = [
    (m) => ({ ...m, fields: m.fields.slice(0, 25).map((f) => ({ name: f.name, label: f.label })) }),
    (m) => ({ id: m.id, name: m.name, fields: m.fields.slice(0, 12).map((f) => f.name) }),
    (m) => ({ id: m.id, name: m.name }),
  ]
  for (const shape of steps) {
    const out = JSON.stringify({ workspaceName: c.workspaceName, modules: mods.map(shape) })
    if (out.length <= max) return out
  }
  return JSON.stringify({ workspaceName: c.workspaceName, modules: mods.slice(0, 40).map((m) => m.name.slice(0, 60)), note: 'module list shortened' })
}

/** Models tried in order when one is overloaded, rate limited, slow or unknown. All exist on the Gemini Developer API. */
export const GENIUS_MODEL_CHAIN = ['gemini-3.1-flash-lite', 'gemini-3-flash-preview', 'gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-flash-latest']
/** models that just failed with an overload: skipped for a short while by every request in this isolate */
const coolUntil = new Map<string, number>()
const FAILOVER = new Set(['ai_unavailable', 'ai_busy', 'ai_timeout', 'ai_truncated'])

/**
 * Asks the model with automatic failover. An overloaded or slow model costs one short try, then the next model in the chain
 * answers; a model that just failed is skipped for 60 seconds. Only when every model failed does the caller see an error.
 */
export async function callModel(ai: ServerConfig['ai'], messages: ChatMessage[], f: typeof fetch = fetch, o: CallOptions = {}): Promise<ModelReply> {
  const total = Date.now() + (o.totalTimeoutMs ?? 110_000)
  const chain = [...new Set([ai.model, ...GENIUS_MODEL_CHAIN])]
  const now = Date.now()
  const ready = chain.filter((m) => (coolUntil.get(m) ?? 0) <= now)
  const order = ready.length ? ready : chain
  let last: unknown
  for (const model of order) {
    const left = total - Date.now()
    if (left < 4000) break
    try {
      return await callModelOnce({ ...ai, model }, messages, f, { firstByteMs: FIRST_BYTE_MS, ...o, stream: o.stream ?? true, maxAttempts: 1, attemptTimeoutMs: Math.min(o.attemptTimeoutMs ?? 45_000, left), totalTimeoutMs: left })
    } catch (e) {
      last = e
      const code = e instanceof ApiError ? (e as { code?: string }).code : undefined
      if (!code || !FAILOVER.has(code)) throw e
      // a spent daily quota does not come back in a minute: every message would pay for asking again
      coolUntil.set(model, Date.now() + ((e as { extra?: { details?: { daily?: boolean } } }).extra?.details?.daily ? 30 * 60_000 : 60_000))
    }
  }
  throw last ?? new ApiError(504, 'ai_timeout', 'The AI took too long to answer. Nothing was changed and no credits were used. Try again, or ask for less in one message.')
}

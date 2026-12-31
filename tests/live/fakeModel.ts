/**
 * A stand-in for Gemini at the network edge: the real endpoint, prompts, validation, approval and database run, only the model's words are
 * scripted. `script({ ops })` says which operations the planner "thinks of" next; every other question (is this a change, which agent, does
 * the plan do it) gets the plain answer a good model gives. Used by tests/browser/ops.mjs; never together with a real key.
 */
import { FAKE_MCP, fakeMcp } from './fakeMcp'

type Op = { op: string; id: string }
/** a conversational reply, streamed word by word after `firstMs`; `cutAfter` words the connection breaks. `defer`: hands over to the workspace whenever it is allowed to */
interface Chat { text: string; firstMs: number; wordMs: number; cutAfter?: number; defer?: boolean }
const state = { chat: { text: 'A CRM keeps every customer, deal and task in one place so nothing gets lost.', firstMs: 0, wordMs: 0 } as Chat, classify: 'MUTATE', /** the answer to "is this a change?" */ wantsChange: true, ops: [] as Op[], /** tool calls the model makes, one per question that offers tools, before it says `say` */ tools: [] as { name: string; args: object }[], say: 'Done looking.', asked: [] as { what: string; at: number; ms: number; chars: number }[], delayMs: 0, /** the next calls answer with a server error */ fail: 0, /** a fixed time for every database call; they are listed too when it is set (latency.sh) */ dbDelayMs: 0 }
export const script = (s: Partial<typeof state>) => { Object.assign(state, s); state.asked = [] }
export const asked = () => state.asked

const text = (c: unknown) => ((c as { parts?: { text?: string }[] } | undefined)?.parts ?? []).map((p) => p.text ?? '').join('\n')
function answer(system: string): [string, string] {
  if (/Classify the user message/.test(system)) return ['classify', state.classify]
  if (/^You are Genius, the assistant inside a CRM builder/.test(system)) return ['chat', state.chat.defer && /NEEDS_WORKSPACE/.test(system) ? 'NEEDS_WORKSPACE' : state.chat.text]
  if (/into JSON operations for a CRM configuration/.test(system)) {
    const only = /Return ONLY these operations: ([^.]*(?:\.[a-z]+[^.]*)*)\. Other parts/.exec(system)?.[1].split(', ')
    return ['plan', JSON.stringify(state.ops.filter((o) => !only || only.includes(o.op)))]
  }
  if (/which specialist agents a CRM request needs/.test(system)) {
    const all = [...system.matchAll(/^- (\w+): .* ops=\[([^\]]*)\]$/gm)].map((m) => ({ agent: m[1], ops: m[2].split(', ') }))
    return ['route', JSON.stringify([...new Set(state.ops.map((o) => all.find((a) => a.ops.includes(o.op))?.agent).filter(Boolean))].map((agent) => ({ agent })))]
  }
  if (/what a person's latest message to a CRM assistant is/.test(system)) return ['intent', JSON.stringify(state.wantsChange ? { speechAct: 'instruction', wantsChange: true, confidence: 0.99, reason: 'asks for a change' } : { speechAct: 'discussion', wantsChange: false, confidence: 0.99, reason: 'asks for nothing to be changed' })]
  if (/You review a plan made for a CRM request/.test(system)) return ['judge', JSON.stringify({ requirements: [{ text: 'what was asked', satisfied: true, severity: 'high' }], contradictions: [], unexpected: [] })]
  return ['other', state.say]
}

export function installFakeModel() {
  const real = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url === FAKE_MCP) return fakeMcp(init)
    if (!url.includes('generativelanguage.googleapis.com')) {
      if (!state.dbDelayMs) return real(input, init)
      const at = Date.now()
      await new Promise((r) => setTimeout(r, state.dbDelayMs))
      const res = await real(input, init)
      state.asked.push({ what: `db:${new URL(url).pathname.split('/').pop()}`, at, ms: Date.now() - at, chars: Number(res.headers.get('content-length') ?? 0) })
      return res
    }
    const body = JSON.parse(String(init?.body ?? '{}')) as { systemInstruction?: unknown; tools?: unknown[] }
    const t = Date.now()
    if (state.delayMs) await new Promise((r) => setTimeout(r, state.delayMs))
    const [what, reply] = answer(text(body.systemInstruction))
    state.asked.push({ what, at: t, ms: Date.now() - t, chars: String(init?.body ?? '').length })
    if (state.fail > 0) { state.fail--; return new Response(JSON.stringify({ error: { code: 500, message: 'synthetic failure', status: 'INTERNAL' } }), { status: 500, headers: { 'content-type': 'application/json' } }) }
    if (what === 'chat' && url.includes('alt=sse')) {
      const { firstMs, wordMs, cutAfter } = state.chat, enc = new TextEncoder(), words = reply.match(/\S+\s*/g) ?? []
      await new Promise((r) => setTimeout(r, firstMs))
      return new Response(new ReadableStream<Uint8Array>({
        async start(c) {
          for (const [n, w] of words.entries()) {
            if (n === cutAfter) return c.error(new Error('synthetic reset'))
            if (n) await new Promise((r) => setTimeout(r, wordMs))
            c.enqueue(enc.encode(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: w }] }, ...(n === words.length - 1 ? { finishReason: 'STOP' } : {}) }] })}\n\n`))
          }
          c.close()
        },
      }), { headers: { 'content-type': 'text/event-stream' } })
    }
    const tool = what === 'other' && body.tools?.length ? state.tools.shift() : undefined
    // '$RESULTS': the answer is what the tools really returned (the last thing the model was sent), so a test can check it against the rows
    const words = what === 'other' && reply === '$RESULTS' ? text((body as { contents?: unknown[] }).contents?.at(-1)) : reply
    const out = JSON.stringify({ candidates: [{ content: { parts: [tool ? { functionCall: tool } : { text: words }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10 } })
    return url.includes('alt=sse') ? new Response(`data: ${out}\n\n`, { headers: { 'content-type': 'text/event-stream' } }) : new Response(out, { headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
}

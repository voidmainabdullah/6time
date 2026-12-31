import { beforeAll, describe, expect, it } from 'vitest'
import { classifyTurn } from '#/genius/intelligence/conversationGate'
import { geminiIntentModel, needsArbitration } from '#/server/genius/intent'
import { ai, calls, installTracer, LIVE, record, setLabel, usageSince } from './harness'

/** [message, does it ask for a change?, earlier chat]. The expectations are written from what a person means, not from what the code does. */
const HIST = ['user: Add a Region field to Leads', 'assistant: I can add a Region dropdown to Leads. Want me to?']
const CASES: [string, boolean, string[]?][] = [
  ['How can I create an automation?', false], ["Let's discuss an automation for emails", false], ['What would happen if I deleted the Deals module?', false],
  ['maan lo main Deals module delete kar dun to kya hoga', false], ['I was thinking maybe a pipeline for renewals?', false], ['shayad hum ek form bana sakte hain', false],
  ['sales ko behtar karna hai', false], ['kya hum email automation ke baare mein baat kar sakte hain?', false], ['automation kaise banate hain?', false],
  ['Show analytics aur report banao', false], ['Leads analyze karo aur companies ke duplicate records find karo.', false],
  ['Check all existing relationships and fix broken field mappings.', true], ['Fix broken field mappings', true],
  ['agar deal won ho jaye to company ka status customer kar do', true], ['If a deal is won, update the company status to customer', true],
  ['Can you add a phone field to Leads?', true], ['kya aap Leads mein phone field add kar sakte ho?', true],
  ['Leads module bana do', true], ['مجھے لیڈز کا ایک ماڈیول بنا دو', true], ['Create a Sales CRM', true],
  ['actually make that field required', true, HIST], ['nahi rehne do', false, HIST],
]

describe.skipIf(!LIVE)('LIVE Gemini: intent (speech acts, four languages)', () => {
  beforeAll(() => installTracer())
  it('decides correctly whether a message asks for a change', async () => {
    const intent = geminiIntentModel(ai())
    const rows: unknown[] = []
    let wrong = 0, falseChange = 0, asked = 0
    for (const [msg, expected, history] of CASES) {
      setLabel(`intent: ${msg.slice(0, 30)}`)
      const n = calls.length
      const gate = classifyTurn(msg, { hasModules: true, history })
      let final = gate.mutating
      let verdict: unknown
      if (needsArbitration(msg, gate)) {
        asked++
        const v = await intent({ request: msg, history: history ?? [], gate })
        verdict = v
        if (v?.wantsChange && v.confidence >= 0.7) final = true
      }
      const ok = final === expected
      if (!ok) { wrong++; if (final && !expected) falseChange++ }
      rows.push({ msg, expected, gate: `${gate.kind}/${gate.mutating}`, arbitrated: !!verdict, verdict, final, ok, usage: usageSince(n) })
    }
    record('intent', { total: CASES.length, wrong, falseChange, modelAsked: asked, rows })
    expect(falseChange).toBe(0) // a question, a hypothetical or a brainstorm must never become a change
    expect(wrong).toBeLessThanOrEqual(2)
  }, 600_000)
})

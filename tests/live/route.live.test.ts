import { beforeAll, describe, expect, it } from 'vitest'
import { decompose } from '#/genius/core/decompose'
import { profileRequest, selectStrategy, specialistContracts, verifyRoute } from '#/genius/core/strategy'
import { geminiRouteModel } from '#/server/genius/propose'
import { ai, calls, installTracer, LIVE, record, setLabel, usageSince } from './harness'

const REQUESTS = [
  'Create a CRM and add its forms and workflows.',
  'Show analytics aur report banao.',
  'Leads analyze karo aur companies ke duplicate records find karo.',
  'Create a Deal pipeline, connect it with Companies, and configure its stage rules.',
  'Check all existing relationships and fix broken field mappings.',
  'Add a Phone field to Students',
  'Students mein Phone field add kar do',
  'Make it better',
]
const PERMS = ['schema.manage', 'workflows.manage', 'records.create', 'records.read']

describe.skipIf(!LIVE)('LIVE Gemini: semantic routing and decomposition', () => {
  beforeAll(() => installTracer())
  it.each(REQUESTS)('%s', async (request) => {
    setLabel(`route: ${request.slice(0, 40)}`)
    const n = calls.length
    const route = geminiRouteModel(ai())
    const answer = await route({ request, specialists: specialistContracts() })
    const verified = verifyRoute(request, answer, PERMS)
    const plain = decompose(request)
    const p = profileRequest(request, plain, { hasModules: true })
    record(`route/${request}`, { plainAgents: plain.map((t) => t.agent), plainConfidence: p.confidence, plainStrategy: selectStrategy(p).strategy, geminiAnswer: answer, verified: verified?.map((t) => ({ agent: t.agent, dependsOn: t.dependsOn, instruction: t.instruction })), usage: usageSince(n) })
    expect(Array.isArray(answer)).toBe(true)
  }, 120_000)
})

import { describe, expect, it } from 'vitest'
import { approvedPlanText, classifyTurn } from '#/genius/intelligence/conversationGate'

const PLAN = 'This is a solid foundation. Proposed Implementation Plan. Phase 1: Core Data Architecture. Configure the modules (Companies, Contacts, Leads, Deals, Services, Projects, Invoices). Phase 2: Workflow Automation. Next Steps: Does this structure align with your vision? If you approve this plan, I can begin building.'
const history = [`user: design a white label CRM`, `assistant: ${PLAN}`]

describe('approving a proposed plan builds it', () => {
  it('turns "yes aligned and i approved the plan" into a build that carries the plan', () => {
    const msg = 'yes aligned and i approved the plan'
    expect(approvedPlanText(msg, history)).toContain('Phase 1')
    const t = classifyTurn(msg, { history, hasModules: true })
    expect(t.route).toBe('write')
    expect(t.mutating).toBe(true)
  })
  it('does not build on a question, a refusal or an unrelated assistant message', () => {
    expect(approvedPlanText('is this plan ok?', history)).toBeNull()
    expect(approvedPlanText('no, not yet', history)).toBeNull()
    expect(approvedPlanText('yes', ['assistant: Hello! How can I help you today with your CRM and data?'])).toBeNull()
  })
  it('Discuss Only never builds', () => {
    expect(classifyTurn('yes approved', { history, discussOnly: true, hasModules: true }).mutating).toBe(false)
  })
})

import { describe, expect, it } from 'vitest'
import { EARLIER_MARK, STATE_MARK } from '#/genius/intelligence/workState'
import { contextForPropose } from '#/server/genius/contextual'
import { recentOf } from '#/server/genius/fastPath'
import { PROPOSE_PROMPT } from '#/server/genius/propose'
import { DATA_SYSTEM_PROMPT } from '#/server/genius/assistant'

/** What each model call is given to read. */
const state = `assistant: ${STATE_MARK}\n1. ${'added “Sara” in Leads (record rec_1); '.repeat(50)}\n${EARLIER_MARK}\n- all amounts in PKR`
const env = (text: string, history: string[]) => ({ surface: 'studio', workspaceId: 'w', input: { type: 'text', text, history } }) as never

describe('context given to the models', () => {
  it('the router reads the last two things said, not the record of what was done', () => {
    expect(recentOf(env('uski city?', ['user: add Sara', 'assistant: Added.', 'user: uski city?', state]))).toEqual(['user: add Sara', 'assistant: Added.'])
    expect(recentOf(env('and Ali?', ['user: who is Sara', 'assistant: A lead.', state]))).toEqual(['user: who is Sara', 'assistant: A lead.'])
  })
  it('the planner gets the requirements at the end of the record, uncut', async () => {
    expect(state.length).toBeGreaterThan(1900)
    const c = await contextForPropose({ request: 'add a price field to cars', shape: { modules: [{ id: 'cars', name: 'Cars', fields: [] }] }, history: ['user: hello', 'assistant: hi', state] }, { workspaceId: 'w', taskId: 't' })
    expect(c.history.at(-1)).toContain('all amounts in PKR')
  })
  it('both prompts say how to read it', () => {
    for (const p of [PROPOSE_PROMPT, DATA_SYSTEM_PROMPT]) { expect(p).toContain(STATE_MARK); expect(p).toMatch(/earlier/) }
  })
})

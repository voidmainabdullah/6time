import { describe, expect, it } from 'vitest'
import { zCases, zPrompt } from './zcases-fixtures'
import { route } from '#/genius/turn/router'
import { buildRegistry } from '#/server/genius/turn'
import { integrationNames, stickyApps } from '#/genius/integrations'
import { isChatAction } from '#/genius/intelligence/chatAction'
import { routeProviders } from '#/server/genius/providerRouting'

/** Z01–Z45 through the real router and capability registry (stub adapters: routing never runs one). */
const boom = new Proxy({}, { get: () => () => { throw new Error('the adapter must not run') } }) as never
const reg = buildRegistry({ ctx: { repo: boom, userId: 'u', config: {} } as never, workspaceId: 'ws1', snapshot: { modules: [] } })
const capOf = (text: string, discussOnly = false) => route(reg, { surface: 'studio', workspaceId: 'ws1', input: { type: 'text', text, discussOnly } } as never).capability.id

// schema/design cases must reach the planner; app and record actions the approval-aware assistant
const PLANNER = ['Z01', 'Z02', 'Z03', 'Z04', 'Z05', 'Z06', 'Z07', 'Z08', 'Z09', 'Z10', 'Z11', 'Z12', 'Z14', 'Z24', 'Z25', 'Z26', 'Z27', 'Z29', 'Z30', 'Z35', 'Z36', 'Z37', 'Z38', 'Z43', 'Z45']
const ASSISTANT = ['Z13', 'Z15', 'Z16', 'Z17', 'Z18', 'Z19', 'Z21', 'Z28', 'Z31', 'Z32', 'Z33', 'Z34', 'Z39', 'Z40', 'Z41', 'Z44']
const NO_APP = ['Z01', 'Z02', 'Z03', 'Z04', 'Z05', 'Z06', 'Z07', 'Z08', 'Z09', 'Z10', 'Z11', 'Z12', 'Z14', 'Z22', 'Z23', 'Z24', 'Z25', 'Z26', 'Z27', 'Z29', 'Z30', 'Z35', 'Z36', 'Z37', 'Z38', 'Z43', 'Z45']

describe('Z cases: route of the first turn', () => {
  it('covers all 45 cases from the CSV', () => expect(zCases.length).toBe(45))
  for (const id of PLANNER) it(`${id} reaches the schema planner (studio.propose)`, () => expect(capOf(zPrompt(id))).toBe('studio.propose'))
  for (const id of ASSISTANT) it(`${id} reaches the approval-aware assistant (crm.ask)`, () => expect(capOf(zPrompt(id))).toBe('crm.ask'))
  for (const id of NO_APP) it(`${id} names no connected app`, () => expect(integrationNames(zPrompt(id))).toEqual([]))
  it('Z22 / Z23 questions and comparisons start no connection', () => {
    expect(capOf(zPrompt('Z22'))).toBe('studio.propose')
    expect(integrationNames(zPrompt('Z23'))).toEqual([])
  })
  it('"Email field" and "inki emails do" never mean send; a record edit stays a record edit', () => {
    expect(isChatAction('Add an Email field to Leads')).toBe(false)
    expect(isChatAction("Set Ali's phone to 123")).toBe(true)
  })
  it('Discuss Only: a design request is never routed to a record write', () => {
    expect(isChatAction(zPrompt('Z05'), { discussOnly: true })).toBe(false)
  })
})

describe('apps chosen from normal language', () => {
  const none = undefined
  it('Z26: a Google Sheets URL field is local schema, no Sheets connection asked', async () => {
    await expect(routeProviders(zPrompt('Z26'), none, async () => [])).resolves.toBeUndefined()
  })
  it('Z27: a module called Monday is not monday.com', () => expect(integrationNames(zPrompt('Z27'))).toEqual([]))
  it('Z21: one connected spreadsheet app is used; two ask for one; none offers a connection', async () => {
    await expect(routeProviders(zPrompt('Z21'), none, async () => ['googlesheets', 'gmail'])).resolves.toMatchObject({ mcp: ['googlesheets'] })
    await expect(routeProviders(zPrompt('Z21'), none, async () => ['googlesheets', 'airtable'])).rejects.toMatchObject({ code: 'provider_ambiguous' })
    await expect(routeProviders(zPrompt('Z21'), none, async () => [])).rejects.toMatchObject({ code: 'not_connected', extra: { connectSlugs: ['googlesheets'] } })
  })
  it('"sales channel pe ye report bhej do" and Z42 pick team chat, never a mail provider', async () => {
    await expect(routeProviders('sales channel pe ye report bhej do', none, async () => ['slack', 'gmail'])).resolves.toMatchObject({ mcp: ['slack'] })
    await expect(routeProviders(zPrompt('Z42'), none, async () => ['slack', 'microsoft_teams'])).rejects.toMatchObject({ code: 'provider_ambiguous' })
  })
  it('"kal ki meetings dikhao" reads the one connected calendar', async () => {
    await expect(routeProviders('kal ki meetings dikhao', none, async () => ['googlecalendar', 'slack'])).resolves.toMatchObject({ mcp: ['googlecalendar'] })
    await expect(routeProviders('kal ki meetings dikhao', none, async () => [])).rejects.toMatchObject({ code: 'not_connected', extra: { connectSlugs: ['googlecalendar'] } })
  })
  it('Z16: HubSpot without @ and not connected asks for the HubSpot connection only', async () => {
    await expect(routeProviders(zPrompt('Z16'), none, async () => [])).rejects.toMatchObject({ code: 'not_connected', extra: { connectSlugs: ['hubspot'] } })
  })
})

describe('sticky provider binding: narrow and short-lived', () => {
  it('"find Ali in HubSpot" binds the next follow-up about him', () => {
    expect(stickyApps('ab uska phone change karo', ['user: find Ali in HubSpot', 'assistant: Found Ali'])).toBe('ab uska phone change karo @hubspot')
    expect(stickyApps('change his email', ['user: HubSpot mein Ali ko dhundo'])).toMatch(/@hubspot$/)
  })
  it('is never appended to a new task, a design request, or after a task switch', () => {
    expect(stickyApps('create a Leads module', ['user: find Ali in HubSpot'])).toBe('create a Leads module')
    expect(stickyApps('add a Phone field to it', ['user: find Ali in HubSpot'])).toBe('add a Phone field to it')
    expect(stickyApps('change his email', ['user: find Ali in HubSpot', 'assistant: ok', 'user: what is a pipeline?'])).toBe('change his email')
  })
})

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { routeProviders } from '#/server/genius/providerRouting'
import { ROLE_PERMISSIONS } from '#/lib/crm/permissions'
import type { Outreach, MeetingProvider } from '#/server/genius/outreach'
import type { EmailProviderId } from '#/server/integrations/email'
import { ask } from '#/server/genius/assistant'
import type { CrmRepository } from '#/server/crm/repository'
const not = { ok:false as const, code:'not_connected' as const, message:'Not connected' }
const outreach = (mail?: EmailProviderId, meeting?: MeetingProvider) => ({
  emailStatus: vi.fn(async (p?: EmailProviderId) => mail && (!p || mail === p) ? { ok:true as const, from:'native@mybusiness.com', via:mail, provider:mail } : not),
  meetingStatus: vi.fn(async (p?: MeetingProvider) => meeting && (!p || meeting === p) ? { ok:true as const, provider:meeting, label:meeting } : not),
  sendEmail: vi.fn(), createMeeting: vi.fn(),
}) satisfies Outreach
const available = (names: string[]) => vi.fn(async () => names)

// No provider network calls here: both readiness and provider account enumeration are fixture-only.
describe('connection-specific routing', () => {
  it.each(['@gmail send an email to Ali','send an email to Ali using Gmail MCP','send an email to Ali via Gmail'])('never exposes native email for %s', async message => {
    const o=outreach('resend'), m=available(['gmail'])
    const r=await routeProviders(message,o,m)
    expect(r).toEqual({mcp:['gmail'],nativeMail:null,nativeMeeting:null})
    expect(o.emailStatus).not.toHaveBeenCalled()
  })
  it.each(['@googlemeet book a meeting with Ali tomorrow 3pm','book a meeting with Ali tomorrow 3pm in Google Meet MCP','book a meeting with Ali tomorrow 3pm in Google Calendar MCP'])('explicit MCP choice does not consult the native Google account: %s', async message => {
    const o=outreach(undefined,'google_meet')
    const r=await routeProviders(message,o,available(['googlemeet','googlecalendar']))
    expect(r?.mcp).toHaveLength(1)
    expect(r?.nativeMeeting).toBeNull()
    expect(o.meetingStatus).not.toHaveBeenCalled()
  })
  it('chooses native only when real readiness reports connected, and otherwise uses sole compatible MCP', async () => {
    const m=available(['gmail','slack'])
    expect(await routeProviders('email Ali a follow up',outreach('resend'),m)).toEqual({mcp:[],nativeMail:'resend',nativeMeeting:null})
    expect(m).not.toHaveBeenCalled()
    expect(await routeProviders('email Ali a follow up',outreach(),m)).toEqual({mcp:['gmail'],nativeMail:null,nativeMeeting:null})
    expect(await routeProviders('book a meeting with Ali tomorrow 3pm',outreach(),available(['googlemeet']))).toEqual({mcp:['googlemeet'],nativeMail:null,nativeMeeting:null})
  })
  it('refuses disconnected explicit MCP rather than selecting native or another connected app', async () => {
    const o=outreach('resend','google_meet')
    await expect(routeProviders('@gmail send an email to Ali',o,available(['outlook']))).rejects.toMatchObject({code:'not_connected'})
    await expect(routeProviders('@googlemeet book a meeting with Ali',o,available(['googlecalendar']))).rejects.toMatchObject({code:'not_connected'})
    expect(o.emailStatus).not.toHaveBeenCalled();expect(o.meetingStatus).not.toHaveBeenCalled()
  })
  it('refuses disconnected explicit native; neutral Calendar events cannot be converted to native Meet bookings', async () => {
    const o=outreach()
    await expect(routeProviders('book a meeting with Ali tomorrow 3pm using native Google Meet',o,available(['googlemeet']))).rejects.toMatchObject({code:'not_connected'})
    expect(await routeProviders('create a Google Calendar event tomorrow',outreach(undefined,'google_meet'),available(['googlecalendar']))).toMatchObject({mcp:['googlecalendar'],nativeMeeting:null})
    await expect(routeProviders('list native Google Calendar events',outreach(undefined,'google_meet'),available(['googlecalendar']))).rejects.toMatchObject({code:'not_connected'})
  })
  it('asks rather than silently sending through an arbitrary MCP mailbox when more than one is connected', async () => {
    await expect(routeProviders('email Ali a follow up',outreach(),available(['gmail','outlook']))).rejects.toMatchObject({code:'provider_ambiguous'})
  })
  it('routes only when the request is about sending, not changing a CRM email field', async () => {
    const m=available(['gmail'])
    expect(await routeProviders('change Ali’s email address to new@company.com',outreach(),m)).toBeUndefined()
    expect(m).not.toHaveBeenCalled()
  })
})

const repo={listWorkspaces:async()=>[{id:'ws',permissions:ROLE_PERMISSIONS.owner}],snapshot:async()=>({modules:[]})} as unknown as CrmRepository
const external={fn:'cg0_GMAIL_SEND_EMAIL', server:'cp_gmail', tool:'GMAIL_SEND_EMAIL', write:true, description:'Send requested email', inputSchema:{type:'object',properties:{to:{type:'string'}},required:['to']}}
const noSend=()=>{throw Error('native send must never be called')}
beforeEach(()=>{vi.stubEnv('COMPOSIO_API_KEY','')})
afterEach(()=>vi.unstubAllEnvs())
describe('actual data-assistant entry point',()=>{
  it('rejects a model attempt to call native send even when the model fabricates that function call, then prepares only MCP',async()=>{
    const o=outreach('resend');o.sendEmail.mockImplementation(noSend)
    const route=await routeProviders('@gmail send an email to person@business.com',o,available(['gmail']))
    const propose=vi.fn(async()=>({capability:'mcp.call',args:{},token:'fixture',expiresAt:'',preview:{title:'Gmail',items:[]}}))
    let n=0
    const out=await ask({repo,userId:'u1',ai:{} as never,outreach:o,providerRoute:route,mcp:{tools:[external],scoped:true,call:vi.fn()},proposeExternal:propose,model:async(_msgs,functions)=>{
      expect(functions.some(f=>f.name==='send_email')).toBe(false)
      expect(functions.some(f=>f.name===external.fn)).toBe(true)
      n++
      return {content:'',toolCalls:[{name:n===1?'send_email':external.fn,arguments:JSON.stringify(n===1?{to:'person@business.com',subject:'Hi',body:'Hello'}:{to:'person@business.com'})}]}
    }},{op:'ask',workspaceId:'ws',message:'@gmail send an email to person@business.com'})
    expect(out.pending).toBe(true);expect(propose).toHaveBeenCalledWith('cp_gmail','GMAIL_SEND_EMAIL',{to:'person@business.com'})
    expect(o.sendEmail).not.toHaveBeenCalled();expect(o.emailStatus).not.toHaveBeenCalled()
  })
})

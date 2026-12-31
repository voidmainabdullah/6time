import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { apps } from '#/genius/integrations'
import { useAuthStore } from '#/genius/auth/authStore'
import { useWsId } from '#/hooks/useData'
import { api } from '#/lib/api'
import { AppLink } from '#/components/layout/AppLink'
import { Button } from '#/components/ui/Button'
import { Card, Notice, PageSkeleton, QuietLoading } from '#/components/ui/misc'
import { BrandLogo } from './BrandLogo'
import { SearchInput } from '#/components/ui/controls'
import { confirmDialog } from '#/utils/toast'
type Info = {
  configured: boolean
  enabled: string[]
  accounts: { server: string; slug: string; status: string }[]
  availability: Record<string, 'ready' | 'needs_setup' | 'unavailable'> | null
  returned: { slug: string; status: string } | null
}
const statusText: Record<string, string> = {
  ACTIVE: 'Connected',
  INITIALIZING: 'Authorization not finished',
  INITIATED: 'Authorization not finished',
  EXPIRED: 'Expired, reconnect',
  FAILED: 'Authorization failed, reconnect',
  INACTIVE: 'Inactive, reconnect',
  DISABLED: 'Disabled in Composio',
}
/** what Composio appended to the callback address, if this page load is the return from it */
const callbackAccount = () => {
  if (typeof window === 'undefined') return undefined
  const q = new URLSearchParams(window.location.search)
  const id = q.get('connected_account_id') ?? q.get('connectedAccountId')
  return id && /^[A-Za-z0-9_-]{1,120}$/.test(id) ? id : undefined
}
type Tool = { name: string; read: boolean; status?: 'read'|'approval'|'restricted'|'unsupported_schema'|'blocked'; description?: string; restriction?:string }
type ToolStatus = NonNullable<Tool['status']>
const toolStatus=(t:Tool):ToolStatus=>t.status??(t.read?'read':'approval')
const toolLabels:Record<ToolStatus,string>={read:'Read',approval:'Needs approval',restricted:'Requires additional permission',unsupported_schema:'Unavailable in Genius (tool schema)',blocked:'Blocked by safety policy'}

const call = <T,>(workspaceId: string, body: Record<string, unknown>) =>
  api<T>('/api/integrations/genius', { method: 'POST', body: { workspaceId, ...body } })
const problem = (e: unknown) => (e instanceof Error ? e.message : 'Refresh to retry.')
const descriptions: Record<string, string> = {
  salesforce: 'Bring your Salesforce CRM into your Genius conversation.', hubspot: 'Work with your HubSpot sales and customer relationship data.',
  gmail: 'Work with Gmail email and contact-related information through Genius.', outlook: 'Bring your Microsoft Outlook email and calendar context into Genius.',
  googlecalendar: 'Use Google Calendar scheduling context in your Genius workspace.', calendly: 'Bring Calendly scheduling information into your workflow.',
  googlemeet: 'Connect Google Meet for meeting-related workflows.', zoom: 'Connect Zoom for meeting-related workflows.',
  slack: 'Bring Slack team communication into your Genius conversations.', microsoft_teams: 'Bring Microsoft Teams collaboration context into Genius.',
  googlesheets: 'Connect Google Sheets for spreadsheet-related work.', excel: 'Connect Microsoft Excel for spreadsheet-related work.',
  googledrive: 'Connect Google Drive for file and document workflows.', one_drive: 'Connect OneDrive for file and document workflows.',
  whatsapp: 'Connect WhatsApp Business for messaging workflows.',
}
// Provider documentation verified for these legal/compliance candidates; availability still comes from the live account response.
const legalDetails: Record<string,{description:string;auth:string;docs:string}> = {
  adobe_acrobat_sign:{description:'Inspect existing agreement status and metadata, or prepare a copy as a draft for approval. Signing and agreement sends are not supported here.',auth:'Requires an administrator-created custom Adobe OAuth configuration and your Acrobat Sign account shard/region (choose the actual region in the hosted Connect Link). No agreement is sent merely by connecting.',docs:'https://docs.composio.dev/toolkits/adobe_acrobat_sign'},
  otter_ai_mcp:{description:'Search your authorized meeting conversations and retrieve a specific transcript. No recording initiation or automatic sharing.',auth:'Composio’s hosted Dynamic Client Registration OAuth flow; availability depends on provider-supported DCR and your Otter account permissions.',docs:'https://docs.composio.dev/toolkits/otter_ai_mcp'},
  gainsight_mcp:{description:'Resolve one named customer company and inspect current tenant schema or assigned portfolio metadata.',auth:'Administrator-created OAuth configuration must use credentials from the matching Gainsight CS tenant and its exact subdomain/instance prefix. No connection or access is implied by listing.',docs:'https://docs.composio.dev/toolkits/gainsight_mcp'},
  gmail:{description:'Search and read Gmail messages, conversations and labels; prepare drafts, replies and sends for approval.',auth:'Gmail OAuth scopes determine access. Attachment transfers and mailbox settings require additional compatible scopes and provider support.',docs:'https://docs.composio.dev/toolkits/gmail'},
  outlook:{description:'Search Outlook messages and folders; prepare draft, reply and send actions for approval.',auth:'Microsoft Graph delegated permissions and tenant consent policies determine access. A send accepted by Outlook is not a delivery confirmation.',docs:'https://docs.composio.dev/toolkits/outlook'},
  googlecontacts:{description:'Find Google Contacts and contact groups, and prepare contact edits for approval.',auth:'Requires a custom Google OAuth app with People API and relevant contact scopes; this is a contacts connector, not a mail sender.',docs:'https://docs.composio.dev/toolkits/googlecontacts'},
  zoho_mail:{description:'Read Zoho mailbox messages, folders and labels; prepare drafts, replies and sends for approval.',auth:'Use your account’s Zoho region and grant the case-sensitive read/create message scopes as needed.',docs:'https://docs.composio.dev/toolkits/zoho_mail'},
  front:{description:'Find shared inbox conversations, messages and contacts; prepare conversation replies and message drafts for approval.',auth:'Front requires configured OAuth or API-key authorization. Access depends on inbox permissions.',docs:'https://docs.composio.dev/toolkits/front'},
  googlecalendar:{description:'Read calendar events and actual free/busy results, then prepare event changes for explicit approval.',auth:'Google Calendar API OAuth scopes determine access. Event creation can overlap other events; review actual availability rather than assuming it.',docs:'https://docs.composio.dev/toolkits/googlecalendar'},
  calendly:{description:'Inspect event types, available times, scheduled events and invitees, then prepare scheduling links or invitees for approval.',auth:'Calendly OAuth app scopes and account capabilities determine access. A scheduling link is not a confirmed booking.',docs:'https://docs.composio.dev/toolkits/calendly'},
  cal:{description:'Read Cal.com event types, booking details and available slots, and prepare booking changes for approval.',auth:'OAuth or API-key authorization. Confirm the actual destination event type, availability and timezone before booking.',docs:'https://docs.composio.dev/toolkits/cal'},
  microsoft_bookings:{description:'Read Bookings businesses, appointments, staff, customers and services, and prepare appointment changes for approval.',auth:'Microsoft work or school account and relevant Graph Bookings permissions are required; tenant consent may be needed. The toolkit does not advertise a standalone free-slot read.',docs:'https://docs.composio.dev/toolkits/microsoft_bookings'},
  savvycal:{description:'Read scheduling links, time zones, actual time slots and events, and prepare booking changes for approval.',auth:'Custom OAuth or API key authorization. Availability depends on the connected account and scheduling link.',docs:'https://docs.composio.dev/toolkits/savvycal'},
  acuity_scheduling:{description:'Read appointment types, calendars, available dates/times and existing appointments, and prepare appointment changes for approval.',auth:'OAuth or Basic authorization configured through Composio. Availability and appointment type restrictions are checked by Acuity.',docs:'https://docs.composio.dev/toolkits/acuity_scheduling'},
  googlemeet:{description:'Read meeting spaces and available conference records; prepare a Meet link or supported space update for approval. A Meet link does not send a calendar invitation.',auth:'Google OAuth or configured service account authorization; conference artifacts require appropriate scopes and supported workspace editions.',docs:'https://docs.composio.dev/toolkits/googlemeet'},
  zoom:{description:'Read meetings, available past meeting records and permitted artifacts; prepare meeting creation, updates and registration for approval.',auth:'Zoom OAuth with granular meeting scopes; recording and summary access depend on account plan and permissions. Provider acceptance does not prove attendance.',docs:'https://docs.composio.dev/toolkits/zoom'},
  webex:{description:'Read Webex rooms, teams and messages; prepare supported messages and room changes for approval. This toolkit does not currently expose meeting scheduling.',auth:'Webex OAuth authorization and connected membership scopes determine access.',docs:'https://docs.composio.dev/toolkits/webex'},
  googlesheets:{description:'Read spreadsheet values, sheets and accessible tables; prepare bounded edits and appends for approval.',auth:'Google API OAuth scopes; spreadsheet access depends on connected account. No arbitrary binary import.',docs:'https://docs.composio.dev/toolkits/googlesheets'},
  excel:{description:'Read accessible workbooks, worksheets, tables and cells, and prepare bounded worksheet edits for approval.',auth:'Microsoft Graph delegated or configured app-only permission; workbook operations require Files.ReadWrite even for reads. Tenant and file permissions apply.',docs:'https://docs.composio.dev/toolkits/excel'},
  airtable:{description:'Read bases, schemas and records; prepare specific record changes and comments for approval.',auth:'Airtable OAuth or configured API authorization and granted bases/scopes.',docs:'https://docs.composio.dev/toolkits/airtable'},
  zoho_sheet:{description:'Read workbooks, cells, ranges and records; prepare supported cell and sheet edits for approval.',auth:'Zoho OAuth and the connected workbook permissions determine access.',docs:'https://docs.composio.dev/toolkits/zoho_sheet'},
  googledrive:{description:'Search and read permitted Drive file or folder metadata; prepare supported creation and metadata edits for approval. Binary transfers and sharing changes are outside this connector flow.',auth:'Google OAuth scopes and file permissions determine access.',docs:'https://docs.composio.dev/toolkits/googledrive'},
  one_drive:{description:'Browse permitted OneDrive items and metadata; prepare supported folder or metadata changes for approval.',auth:'Microsoft OAuth scopes and drive access determine availability.',docs:'https://docs.composio.dev/toolkits/one_drive'},
  googledocs:{description:'Read accessible documents and prepare structured text changes for approval.',auth:'Google Docs OAuth and file access are required. No unrestricted document batch requests.',docs:'https://docs.composio.dev/toolkits/googledocs'},
  sharepoint_graph:{description:'Read accessible SharePoint sites, lists and file metadata; prepare supported scoped changes for approval.',auth:'Custom Microsoft OAuth configuration is required; managed OAuth is not available. Tenant, site and item permissions apply.',docs:'https://docs.composio.dev/toolkits/sharepoint_graph'},
  dropbox:{description:'Find and inspect connected Dropbox items and metadata; prepare supported folder or metadata changes for approval.',auth:'Dropbox OAuth and scoped folder access apply.',docs:'https://docs.composio.dev/toolkits/dropbox'},
  box:{description:'Read connected Box folders, documents and metadata; prepare supported scoped folder or metadata changes for approval.',auth:'Box OAuth and account or enterprise policy determine access.',docs:'https://docs.composio.dev/toolkits/box'},
  googleslides:{description:'Read connected presentations and prepare bounded structured slide edits for approval.',auth:'Google OAuth and presentation permissions determine access.',docs:'https://docs.composio.dev/toolkits/googleslides'},
  microsoft_word:{description:'Read accessible Word document content and prepare supported structured text edits for approval.',auth:'Microsoft OAuth and existing document permissions apply.',docs:'https://docs.composio.dev/toolkits/microsoft_word'},
  microsoft_powerpoint:{description:'Read accessible presentation information and prepare supported structured presentation changes for approval.',auth:'Microsoft OAuth and presentation permissions apply; concurrent-edit safeguards may require a current ETag.',docs:'https://docs.composio.dev/toolkits/microsoft_powerpoint'},
  aircall:{description:'Read calls, contact and assigned number information; prepare one outbound call, tag or comment for approval.',auth:'Aircall OAuth or Basic authorization, actual available user and assigned outbound number; dialing requires a supported active client.',docs:'https://docs.composio.dev/toolkits/aircall'},
  dialpad:{description:'Read supported call and contact records; prepare one direct call or text message for approval.',auth:'Dialpad OAuth or configured API authorization and an eligible active device/sender; group campaigns and media excluded.',docs:'https://docs.composio.dev/toolkits/dialpad'},
  ring_central:{description:'Read RingEX call history and RingOut status; prepare one RingOut call or SMS for approval.',auth:'RingCentral OAuth with appropriate RingEX scopes; RingOut may ring the calling phone first.',docs:'https://docs.composio.dev/toolkits/ring_central'},
  zoom_phone:{description:'Read accessible call history and message records; prepare client-code annotation of a user call. Outbound dialing and ordinary SMS sending are not verified toolkit actions.',auth:'Zoom Phone configured OAuth and plan/scopes apply; WhatsApp dispatch is not enabled in this checkpoint.',docs:'https://docs.composio.dev/toolkits/zoom_phone'},
  callrail:{description:'Read tracked calls and text conversations; prepare one outbound call or text for approval.',auth:'Configured CallRail API key and assigned company tracking/caller numbers; outbound calling connects the business leg first.',docs:'https://docs.composio.dev/toolkits/callrail'},
  whatsapp:{description:'Read permitted WhatsApp Business information and prepare approved single-recipient business messages under provider messaging-window rules.',auth:'Managed Business OAuth or configured API authorization; not personal WhatsApp account automation.',docs:'https://docs.composio.dev/toolkits/whatsapp'},
  twilio:{description:'Read permitted messaging status and prepare individual SMS for approval; no campaign or bulk sending.',auth:'Custom configured Twilio API-key/Basic or service OAuth authorization, eligible sender and destination consent.',docs:'https://docs.composio.dev/toolkits/twilio'},
  facebook:{description:'Read permitted Facebook Pages and Messenger data and prepare response messages within the supported messaging window.',auth:'Facebook Page OAuth, Messenger permissions and prior inbound conversation required.',docs:'https://docs.composio.dev/toolkits/facebook'},
  instagram:{description:'Read permitted Instagram Business conversations and prepare replies to existing direct-message conversations.',auth:'Instagram Business OAuth and messaging scopes; provider window and eligible conversations apply.',docs:'https://docs.composio.dev/toolkits/instagram'},
  telegram:{description:'Read permitted bot chat information and prepare a message to one existing bot chat for approval.',auth:'Configured Telegram bot token; not personal Telegram account access.',docs:'https://docs.composio.dev/toolkits/telegram'},
  clicksend:{description:'Read supported SMS records/status and prepare one SMS for approval; no bulk campaigns.',auth:'Configured ClickSend Basic authorization and eligible sender; provider validates recipient and deliverability.',docs:'https://docs.composio.dev/toolkits/clicksend'},
  fathom:{description:'Read existing permitted meeting summaries and notes. No automatic recording or live participant controls.',auth:'Connected account and accessible meeting records required.',docs:'https://docs.composio.dev/toolkits/fathom'},
  fireflies:{description:'Read accessible completed meeting notes and transcripts; prepare supported meeting-title updates for approval.',auth:'Connected Fireflies account and provider team-admin permission for title updates.',docs:'https://docs.composio.dev/toolkits/fireflies'},
  gong:{description:'Read accessible Gong call summaries, notes and coaching records; no recording or live call control.',auth:'Configured Gong authorization and team/account visibility determine access.',docs:'https://docs.composio.dev/toolkits/gong'},
  avoma:{description:'Read accessible Avoma meeting information, notes and summaries; no bot joining or live recording.',auth:'Configured provider authorization and meeting visibility apply.',docs:'https://docs.composio.dev/toolkits/avoma'},
  tldv:{description:'Read accessible completed meeting notes and transcripts; no live recording or meeting control.',auth:'Configured tl;dv authorization and account visibility apply.',docs:'https://docs.composio.dev/toolkits/tldv'},
  meetgeek:{description:'Read accessible existing meeting records and notes; no automatic recording or live control.',auth:'Configured MeetGeek authorization and meeting visibility apply.',docs:'https://docs.composio.dev/toolkits/meetgeek'},
  apollo:{description:'Read existing permitted Apollo records and prepare a single company or professional enrichment lookup for approval; lookups may consume credits.',auth:'Custom Apollo API key access and plan entitlement; no sequence or bulk outreach.',docs:'https://docs.composio.dev/toolkits/apollo'},
  clay:{description:'Prepare one precisely targeted business search for approval where the provider offers an explicit one-result limit. No bulk routines.',auth:'Configured Clay API key and credit balance apply.',docs:'https://docs.composio.dev/toolkits/clay'},
  zoominfo:{description:'Prepare one exact company or professional contact enrichment for approval; no intent tracking or bulk searches.',auth:'Custom OAuth and plan entitlement; managed OAuth is not available.',docs:'https://docs.composio.dev/toolkits/zoominfo'},
  hunter:{description:'Prepare single professional-email finder/verification or company enrichment for approval. No email enumeration or campaigns.',auth:'Configured Hunter API key and available credits.',docs:'https://docs.composio.dev/toolkits/hunter'},
  lusha:{description:'Prepare a single professional or company enrichment lookup for explicit approval, valid business identity required.',auth:'Configured Lusha API key and plan/credits apply.',docs:'https://docs.composio.dev/toolkits/lusha'},
  linkedin:{description:'Read company information or authorized existing profile IDs available under account scopes. No arbitrary people scraping or messaging.',auth:'LinkedIn OAuth, verified app permissions and account access apply.',docs:'https://docs.composio.dev/toolkits/linkedin'},
  leadiq:{description:'Prepare one exact professional/company lookup using a provider-supported one-result bound.',auth:'Configured LeadIQ API key and plan/credit availability.',docs:'https://docs.composio.dev/toolkits/leadiq'},
  crunchbase:{description:'Prepare exact organization lookup for approval; no arbitrary people search.',auth:'Configured Crunchbase API key and Enterprise package entitlement.',docs:'https://docs.composio.dev/toolkits/crunchbase'},
  fullenrich:{description:'Prepare one exact professional or company lookup for approval, without bulk enrichment or reverse email identity searching.',auth:'Configured FullEnrich API key and applicable credits.',docs:'https://docs.composio.dev/toolkits/fullenrich'},
  zerobounce:{description:'Prepare a single email validation against the provider for approval and inspect permitted credit information.',auth:'Custom API key; paid verification may consume credits.',docs:'https://docs.composio.dev/toolkits/zerobounce'},
  kickbox:{description:'Prepare one email validation or supported disposable-email check for approval. No bulk verification.',auth:'Custom API key/provider plan and credit availability.',docs:'https://docs.composio.dev/toolkits/kickbox'},
  dropcontact:{description:'Prepare one contact-quality/enrichment check for approval with exact business details; asynchronous provider results must be checked.',auth:'Custom API key; provider credits apply.',docs:'https://docs.composio.dev/toolkits/dropcontact'},
  google_address_validation:{description:'Prepare one exact business address validation for approval.',auth:'Custom API key and enabled Google Address Validation API billing/permissions.',docs:'https://docs.composio.dev/toolkits/google_address_validation'},
  realphonevalidation:{description:'Prepare one phone validation for approval, with an explicit normalized recipient number.',auth:'Custom API key; paid check and provider entitlements apply.',docs:'https://docs.composio.dev/toolkits/realphonevalidation'},
  stripe:{description:'Read permitted payment data and prepare an exact single-item hosted payment link for approval. No direct charge.',auth:'Configured Stripe authorization and account permissions; live payment remains with the customer.',docs:'https://docs.composio.dev/toolkits/stripe'},
  paypal:{description:'Read permitted payment/invoice records and prepare a single-recipient draft invoice for approval; no sending or capture.',auth:'Configured PayPal server-to-server OAuth and merchant permissions.',docs:'https://docs.composio.dev/toolkits/paypal'},
  square:{description:'Read permitted payment records and locations; no verified supported checkout-link or payment-charge creation in this connector scope.',auth:'Square OAuth and merchant-account access apply.',docs:'https://docs.composio.dev/toolkits/square'},
  razorpay:{description:'Read permitted payment records and prepare an explicit hosted payment link without automatic notifications for approval.',auth:'Custom Razorpay authorization; merchant eligibility and currency rules apply.',docs:'https://docs.composio.dev/toolkits/razorpay'},
  whop:{description:'Read permitted business payment records; the current supported toolkit inventory does not expose hosted checkout-link creation.',auth:'Configured Whop OAuth or API key and seller account permissions; no automated charge.',docs:'https://docs.composio.dev/toolkits/whop'},
  docusign:{description:'Send, sign, track and manage digital agreements through DocuSign.',auth:'Custom OAuth 2.0 configuration. Composio-managed OAuth is not available; an administrator must configure a DocuSign integration key and secret.',docs:'https://docs.composio.dev/toolkits/docusign'},
  enigma:{description:'Prepare one explicit U.S. business verification, matching or screening check for approval; no individual identity investigation.',auth:'API key authorization through Composio. Availability depends on your provider account and configuration.',docs:'https://docs.composio.dev/toolkits/enigma'},
  conveyor:{description:'Manage security review questionnaires, trust-center documentation and compliance workflows.',auth:'API key authorization through Composio. Availability depends on your provider account and configuration.',docs:'https://docs.composio.dev/toolkits/conveyor'},
  _21risk:{description:'Work with audit checklists, compliance reports and risk management data from 21RISK.',auth:'API key authorization through Composio. Availability depends on your provider account and configuration.',docs:'https://docs.composio.dev/toolkits/_21risk'},
  identitycheck:{description:'Check provider health or request status for an exact authorized existing onboarding UID with approval. Identity documents and raw analysis are withheld.',auth:'API key authorization through Composio. Availability depends on your provider account and configuration.',docs:'https://docs.composio.dev/toolkits/identitycheck'},
}
const describe = (a: (typeof apps)[number]) => legalDetails[a.slug]?.description ?? descriptions[a.slug] ?? `Connect ${a.name} for ${a.category.toLowerCase()} workflows in Genius.`
export function GeniusConnections({ appId }: { appId?: string | null }) {
  const ws = useWsId()
  const user=useAuthStore(s=>s.userId)
  return ws ? <Panel key={JSON.stringify([ws,user])} ws={ws} appId={appId} /> : <p>Select a workspace first.</p>
}
function Panel({ ws, appId }: { ws: string; appId?: string | null }) {
  const [data, setData] = useState<Info>()
  const [search, setSearch] = useState('')
  const [group, setGroup] = useState('All apps')
  const [limit, setLimit] = useState(24)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [tested, setTested] = useState<{ server: string; tools: Tool[] }>()
  const [toolQuery,setToolQuery]=useState('')
  const [toolFilter,setToolFilter]=useState<'all'|ToolStatus>('all')
  const [toolLimit,setToolLimit]=useState(50)
  const totals=useMemo(()=>{const n:Record<ToolStatus,number>={read:0,approval:0,restricted:0,unsupported_schema:0,blocked:0};for(const t of tested?.tools??[])n[toolStatus(t)]++;return n},[tested])
  const matchingTools=useMemo(()=>(tested?.tools??[]).filter(t=>(toolFilter==='all'||toolStatus(t)===toolFilter)&&(t.name+' '+(t.description??'')).toLowerCase().includes(toolQuery.toLowerCase().trim())),[tested,toolFilter,toolQuery])
  const seq = useRef(0)
  const [returned] = useState(callbackAccount)
  const refresh = useCallback(async () => {
    const ticket = ++seq.current
    try {
      const result = await call<Info>(ws, { op: 'list', ...(returned ? { returned } : {}) })
      if (ticket === seq.current) {
        setData(result)
        setError('')
        setTested(undefined)
      }
    } catch (e) {
      if (ticket === seq.current) {
        setError(problem(e))
        setData(undefined)
      }
    }
  }, [ws, returned])
  useEffect(() => {
    void refresh()
    const focus = () => {
      if (!document.hidden) void refresh()
    }
    document.addEventListener('visibilitychange', focus)
    return () => {
      ++seq.current
      document.removeEventListener('visibilitychange', focus)
    }
  }, [refresh])
  async function act(op: 'connect' | 'disconnect' | 'test', slug: string, server?: string) {
    if (busy) return
    if (
      op === 'disconnect' &&
      !(await confirmDialog({
        title: 'Disconnect this account?',
        message: 'Genius will lose access to this account in this workspace. Your CRM records stay here.',
        danger: true,
        confirmLabel: 'Disconnect',
      }))
    )
      return
    setBusy(server ?? slug)
    setError('')
    setTested(undefined)
    setToolQuery('');setToolFilter('all');setToolLimit(50)
    try {
      if (op === 'connect') {
        if (!data?.configured || !data.enabled.includes(slug) || data.availability?.[slug] !== 'ready') throw new Error('This connector is not ready to authorize. Refresh to check availability.')
        const { redirect } = await call<{ redirect: string }>(ws, { op, slug })
        window.location.assign(redirect)
      } else if (op === 'test' && server) {
        const { tools } = await call<{ tools: Tool[] }>(ws, { op:'inventory', server })
        if(!Array.isArray(tools))throw Error('Provider inventory response is unavailable. Refresh the connection.')
        setTested({ server, tools })
      } else {
        await call(ws, { op, server })
        await refresh()
      }
    } catch (e) {
      setError(problem(e))
    } finally {
      setBusy('')
    }
  }
  // active accounts, or else the latest attempt so its state is visible
  const linked = (slug: string) => {
    const all = data?.accounts.filter((x) => x.slug === slug) ?? []
    const active = all.filter((x) => x.status === 'ACTIVE')
    return active.length ? active : all.slice(0, 1)
  }
  const connected = (slug: string) => !!data?.accounts.some((x) => x.slug === slug && x.status === 'ACTIVE')
  const nameOf = (slug: string) => apps.find((a) => a.slug === slug)?.name ?? slug
  const visible = apps
    .filter(
      (a) =>
        (group === 'All apps' || (group === 'Connected' ? connected(a.slug) : a.category === group)) &&
        [a.name, a.slug, a.category, describe(a)].join(' ').toLowerCase().includes(search.toLowerCase().trim()),
    )
    .sort((a, b) => Number(connected(b.slug)) - Number(connected(a.slug)))
  const selected = apps.find(a => a.slug === appId)
  const status = (slug: string) => !data ? 'Checking availability' : !data.enabled.includes(slug) ? 'Disabled by administrator' : connected(slug) ? 'Connected' : !data.configured ? 'Setup required' : data.availability?.[slug] === 'ready' ? 'Not connected' : data.availability?.[slug] === 'unavailable' ? 'Unavailable' : data.availability?.[slug] === 'needs_setup' ? 'Setup required' : 'Availability unknown'
  const ready = (slug: string) => !!data?.configured && data.enabled.includes(slug) && data.availability?.[slug] === 'ready'
  const connectButton = (slug: string, label: string) => (
    <Button variant="primary" disabled={!!busy || !ready(slug)} onClick={() => void act('connect', slug)}>{busy === slug ? 'Opening…' : label}</Button>
  )
  const directoryUrl = '/integrations?tab=genius'
  const detailUrl = (slug: string) => `${directoryUrl}&app=${encodeURIComponent(slug)}`
  return (
    <div className="space-y-4" data-testid="genius-connections">
      {appId ? <AppLink to={directoryUrl} className="inline-flex items-center gap-2 text-sm font-medium text-link hover:underline">← All Genius apps</AppLink> : <section className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold tracking-tight">Discover Genius connections</h2>
          <p className="mt-1 max-w-2xl text-sm text-muted">Connect the tools your team uses. Browse connectors and review their availability before authorizing access.</p>
        </div>
        <Button onClick={() => void refresh()} disabled={!!busy}>Refresh</Button>
      </section>}
      {error && <div role="alert"><Notice tone="danger">{error}</Notice></div>}
      {returned && data && <p role="status" className="rounded-lg bg-subtle p-3 text-sm">
        {data.returned?.status === 'ACTIVE' ? <><span>{nameOf(data.returned.slug)} is connected to your workspace. </span><AppLink to={detailUrl(data.returned.slug)} className="font-medium text-link hover:underline">View connection</AppLink></> : data.returned ? nameOf(data.returned.slug) + ': ' + (statusText[data.returned.status] ?? data.returned.status) + '.' : 'That authorization is not linked to your login in this workspace. Try connecting again.'}
      </p>}
      {data?.configured && !data.availability && <p className="text-sm text-muted">Could not check which apps Composio can connect. Refresh to retry.</p>}
      {data && !data.configured && <Notice>An administrator needs to set COMPOSIO_API_KEY and SITE_URL on the server before connecting apps.</Notice>}
      {!data ? (!error ? <PageSkeleton variant={appId?"form":"cards"} header={false} label="Loading connections"/> : <Button onClick={()=>void refresh()}>Retry</Button>) : appId ? selected ? <Card className="mx-auto max-w-3xl space-y-6 p-5 sm:p-8" key={selected.slug}>
        <header className="flex flex-wrap items-start gap-4">
          <BrandLogo brand={selected.slug} size={64} />
          <div className="min-w-0 flex-1">
            <h1 className="text-2xl font-semibold tracking-tight">{selected.name}</h1>
            <p className="mt-1 text-sm text-muted">{selected.category}</p>
            <p className="mt-2 text-sm font-medium">{status(selected.slug)}</p>
          </div>
          <div className="flex gap-2">{!connected(selected.slug) && connectButton(selected.slug, linked(selected.slug).length ? 'Reconnect' : 'Connect')}<Button disabled={!!busy} onClick={() => void refresh()}>Refresh</Button></div>
        </header>
        <section className="space-y-2 border-t border-line pt-5"><h2 className="font-semibold">Overview</h2><p className="text-sm leading-relaxed text-muted">{describe(selected)} Actual capabilities depend on the toolkit, available tools, and the access you grant.</p></section>
        <section className="space-y-2 border-t border-line pt-5"><h2 className="font-semibold">Access and permissions</h2><p className="text-sm leading-relaxed text-muted">Authorize through the provider before Genius can access the account. Genius may read permitted information and asks for approval before making changes. Connections are private to your workspace and login. Review the requested access during authorization. {legalDetails[selected.slug]?.auth}</p><p className="text-sm text-muted">Connect first, then test the connection to see the tools and whether each can read data or needs approval.</p></section>
        {linked(selected.slug).length > 0 && <section className="space-y-3 border-t border-line pt-5"><h2 className="font-semibold">Your connections</h2>
          {linked(selected.slug).map(x => <div key={x.server} className="rounded-lg border border-line p-3 space-y-2">
            <p className="text-sm font-medium">{data?.enabled.includes(selected.slug) ? (statusText[x.status] ?? x.status) : 'Disabled by administrator'} · {x.server.slice(-6)}</p>
            <div className="flex flex-wrap gap-2">{x.status === 'ACTIVE' && <Button disabled={!!busy || !data?.enabled.includes(selected.slug)} onClick={() => void act('test', selected.slug, x.server)}>{busy === x.server ? <QuietLoading label="Checking tools"/> : 'Test tools'}</Button>}<Button variant="ghost" disabled={!!busy} onClick={() => void act('disconnect', selected.slug, x.server)}>Disconnect</Button></div>
            {tested?.server === x.server && <section className="mt-3 space-y-3 rounded-lg border border-line bg-background p-3" aria-label="Discovered tool capabilities">
              <div>
                <p className="text-sm font-medium">{tested.tools.length} provider tools discovered</p>
                <p className="mt-1 text-xs text-muted">Inventory check only. No external action was executed. Changes need Full Access, the right account permissions, and your approval.</p>
              </div>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 text-xs">
                {(['read','approval','restricted','unsupported_schema','blocked'] as const).map(k=><button key={k} type="button" aria-pressed={toolFilter===k} onClick={()=>{setToolFilter(toolFilter===k?'all':k);setToolLimit(50)}} className={'rounded-md border p-2 text-left hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring/25 '+(toolFilter===k?'border-link':'border-line')}><span className="block text-base font-semibold tabular-nums">{totals[k]}</span><span className="text-muted">{k==='read'?'Read only':k==='approval'?'Approval-based actions':toolLabels[k]}</span></button>)}
              </div>
              <div className="flex flex-wrap gap-2">
                <SearchInput className="min-w-0 flex-1" value={toolQuery} onChange={v=>{setToolQuery(v);setToolLimit(50)}} placeholder="Search discovered tools" />
                <select aria-label="Tool access" value={toolFilter} onChange={e=>{setToolFilter(e.target.value as 'all'|ToolStatus);setToolLimit(50)}} className="h-9 rounded-md border border-input bg-surface px-2 text-xs"><option value="all">All tools</option>{(Object.keys(toolLabels) as ToolStatus[]).map(k=><option key={k} value={k}>{toolLabels[k]}</option>)}</select>
              </div>
              <p role="status" className="text-xs text-muted">Showing {Math.min(toolLimit,matchingTools.length)} of {matchingTools.length} matching tools</p>
              <div className="max-h-72 space-y-2 overflow-auto text-xs">
                {matchingTools.slice(0,toolLimit).map(t => <div key={t.name} className="border-b border-line py-2 last:border-b-0">
                  {t.status?<><div className="break-all font-medium">{t.name}</div><span className="text-muted">{t.restriction??toolLabels[toolStatus(t)]}</span></>:<div className="break-all">{t.name} · {toolLabels[toolStatus(t)]}</div>}
                  {t.description&&<p className="mt-1 break-words text-muted">{t.description}</p>}
                </div>)}
                {matchingTools.length===0&&<p className="py-3 text-center text-muted">No matching tools.</p>}
              </div>
              {matchingTools.length>toolLimit&&<Button variant="ghost" onClick={()=>setToolLimit(n=>n+50)}>Show more tools ({matchingTools.length-toolLimit})</Button>}
            </section>}
          </div>)}
        </section>}
        <section className="space-y-3 border-t border-line pt-5"><h2 className="font-semibold">Resources</h2><dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-3 text-sm"><dt className="text-muted">Provider</dt><dd><a className="font-medium text-link hover:underline" href="https://composio.dev/toolkits" target="_blank" rel="noreferrer">Composio</a></dd><dt className="text-muted">Documentation</dt><dd><a className="font-medium text-link hover:underline" href={legalDetails[selected.slug]?.docs??"https://docs.composio.dev/toolkits"} target="_blank" rel="noreferrer">Toolkit documentation</a></dd><dt className="text-muted">Support</dt><dd><AppLink to="/support" className="font-medium text-link hover:underline">Zedue Help</AppLink></dd></dl></section>
      </Card> : <Card className="p-6 text-sm"><h1 className="font-semibold">App not found</h1><p className="mt-2 text-muted">This connector is not in the directory.</p></Card> : <>
        <div className="flex flex-wrap gap-2">
          <SearchInput className="min-w-0 flex-1" placeholder="Search apps" value={search} onChange={v => { setSearch(v); setLimit(24) }} />
          <select value={group} aria-label="App category" onChange={e => {setGroup(e.target.value); setLimit(24)}} className="h-9 max-w-full rounded-md border border-input bg-surface px-3 text-sm focus-visible:ring-2 focus-visible:ring-ring/25">{['All apps', 'Connected', ...new Set(apps.map(a => a.category))].map(x => <option key={x}>{x}</option>)}</select>
        </div>
        <p role="status" className="text-xs text-muted">Showing {Math.min(limit, visible.length)} of {visible.length} apps</p>
        {visible.length === 0 ? <Card className="p-6 text-center text-sm text-muted">No matching apps. Try another search or category.</Card> : <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {visible.slice(0, limit).map(a => <AppLink key={a.slug} to={detailUrl(a.slug)} className="group flex min-w-0 flex-col gap-3 rounded-xl border border-line bg-surface p-4 transition-colors hover:border-line-strong hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring/25">
            <div className="flex items-start gap-3"><BrandLogo brand={a.slug} size={44}/><div className="min-w-0 flex-1"><h3 className="truncate font-semibold text-sm">{a.name}</h3><p className="text-xs text-muted">{a.category}</p></div></div>
            <p className="line-clamp-2 text-[13px] text-muted">{describe(a)}</p><div className="mt-auto flex items-center justify-between gap-2 text-xs"><span className={connected(a.slug) ? 'text-success' : 'text-muted'}>{status(a.slug)}</span><span className="font-medium text-link">View details →</span></div>
          </AppLink>)}
        </div>}
        {limit < visible.length && <div className="flex justify-center pt-2"><Button onClick={() => setLimit(n => n + 24)}>Load more apps</Button></div>}
      </>}
    </div>
  )
}

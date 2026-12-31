import { useEffect } from 'react'
import { useNavigate, useRouterState } from '@tanstack/react-router'
import { getConnector } from '#/lib/integrations'
import { toast } from '#/utils/toast'
import { Page } from '#/components/layout/Page'
import { PageHeader, Tabs } from '#/components/ui/misc'
import { GeniusConnections } from '#/components/integrations/GeniusConnections'
import { ConnectorsPanel } from '#/components/integrations/ConnectorsPanel'
import { EmailPanel, WhatsAppPanel } from '#/components/integrations/ChannelPanels'
import { FormAutomationPanel } from '#/components/integrations/FormAutomationPanel'
import { WebhooksPanel } from '#/components/integrations/WebhooksPanel'
import { ModuleAutoReplyPanel } from '#/components/integrations/ModuleAutoReplyPanel'

type Tab = 'genius'|'connectors' | 'email' | 'whatsapp' | 'auto-replies' | 'forms' | 'webhooks'
const TABS: { id: Tab; label: string; icon: string }[] = [
  { id: 'connectors', label: 'Apps', icon: 'LayoutGrid' },
  { id:'genius',label:'Genius MCP',icon:'Plug' },
  { id: 'email', label: 'Email', icon: 'Mail' },
  { id: 'whatsapp', label: 'WhatsApp', icon: 'MessageSquare' },
  { id: 'auto-replies', label: 'Module auto-replies', icon: 'Reply' },
  { id: 'forms', label: 'Form automation', icon: 'FormInput' },
  { id: 'webhooks', label: 'Webhooks', icon: 'Webhook' },
]
const OAUTH_ERRORS: Record<string, string> = {
  denied: 'The authorization was cancelled.',
  expired: 'The connection attempt expired. Start it again.',
  exchange_failed: 'The provider did not accept the authorization. See the connector’s activity for details.',
  setup_required: 'The server is not configured for this integration yet.',
  unknown_provider: 'Unknown integration.',
}

export function IntegrationsPage() {
  const navigate = useNavigate()
  const search = useRouterState({ select: (state) => state.location.searchStr })
  const params = new URLSearchParams(search)
  const requested = params.get('tab') as Tab | null
  const tab: Tab = requested && TABS.some((x) => x.id === requested) ? requested : 'connectors'
  const connectedId = params.get('connected')
  const app = (tab === 'connectors' || tab === 'genius') ? params.get('app') ?? (tab === 'connectors' && connectedId && getConnector(connectedId) ? connectedId : null) : null

  useEffect(() => {
    const sp = new URLSearchParams(window.location.search)
    const t = sp.get('tab') as Tab | null
    const connected = sp.get('connected')
    const err = sp.get('oauth_error')
    // the personal meetings OAuth (/api/meetings/oauth) returns here with connected=zoom|google or connect_error
    const meetingErr = sp.get('connect_error')
    if (connected) toast.success(`${connected === 'google' ? 'Google account' : getConnector(connected)?.name ?? 'Integration'} connected`)
    if (err) toast.error(`${getConnector(sp.get('provider') ?? '')?.name ?? 'The integration'} was not connected`, OAUTH_ERRORS[err] ?? err)
    if (meetingErr) toast.error('The account was not connected', OAUTH_ERRORS[meetingErr] ?? meetingErr.replace(/_/g, ' '))
    if (connected || err || meetingErr) {
      const keep = new URLSearchParams()
      if (t) keep.set('tab', t)
      const app = sp.get('app') ?? (connected && getConnector(connected) ? connected : null)
      if (app) keep.set('app', app)
      void navigate({ to: '/integrations', search: Object.fromEntries(keep) as never, replace: true })
    }
  }, [])

  const select = (t: Tab) => {
    void navigate({ to: '/integrations', search: { tab: t } as never })
  }

  return (
    <Page title="Integrations">
      {!app && <PageHeader title="Integrations" icon="Plug" description="Connect the apps your team already uses: email, WhatsApp, calendars, video meetings, support and payments. Disconnecting an app never deletes your CRM data." />}
      <Tabs tabs={TABS} value={tab} onChange={select} className="mb-5" />
      {tab === 'connectors' && <ConnectorsPanel appId={app} />}
      {tab==='genius'&&<GeniusConnections appId={app}/>}
      {tab === 'email' && <EmailPanel />}
      {tab === 'whatsapp' && <WhatsAppPanel />}
      {tab === 'auto-replies' && <ModuleAutoReplyPanel />}
      {tab === 'forms' && <FormAutomationPanel />}
      {tab === 'webhooks' && <WebhooksPanel />}
    </Page>
  )
}

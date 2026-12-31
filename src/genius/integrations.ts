import { extractRequirements, normalizeBuildText } from './build/requirements'

// Catalog candidates. The account's discovery response is authoritative.
export const apps = [
  ['salesforce', 'Salesforce', 'Core CRM', 'P0'],
  ['hubspot', 'HubSpot', 'Core CRM', 'P0'],
  ['gmail', 'Gmail', 'Email and contacts', 'P0'],
  ['outlook', 'Microsoft Outlook', 'Email and contacts', 'P0'],
  ['googlecalendar', 'Google Calendar', 'Calendars and scheduling', 'P0'],
  ['calendly', 'Calendly', 'Calendars and scheduling', 'P0'],
  ['googlemeet', 'Google Meet', 'Video meetings', 'P0'],
  ['zoom', 'Zoom', 'Video meetings', 'P0'],
  ['slack', 'Slack', 'Team collaboration', 'P0'],
  ['microsoft_teams', 'Microsoft Teams', 'Team collaboration', 'P0'],
  ['googlesheets', 'Google Sheets', 'Spreadsheets and imports', 'P0'],
  ['excel', 'Microsoft Excel', 'Spreadsheets and imports', 'P0'],
  ['googledrive', 'Google Drive', 'Files and documents', 'P0'],
  ['one_drive', 'OneDrive', 'Files and documents', 'P0'],
  ['whatsapp', 'WhatsApp Business', 'Business messaging', 'P0'],
  ['googlecontacts', 'Google Contacts', 'Email and contacts', 'P1'],
  ['cal', 'Cal.com', 'Calendars and scheduling', 'P1'],
  ['airtable', 'Airtable', 'Spreadsheets and imports', 'P1'],
  ['googledocs', 'Google Docs', 'Files and documents', 'P1'],
  ['sharepoint_graph', 'SharePoint', 'Files and documents', 'P1'],
  ['dropbox', 'Dropbox', 'Files and documents', 'P1'],
  ['twilio', 'Twilio', 'Business messaging', 'P1'],
  ['facebook', 'Facebook Pages and Messenger', 'Business messaging', 'P1'],
  ['instagram', 'Instagram Business', 'Business messaging', 'P1'],
  ['aircall', 'Aircall', 'Calling and dialers', 'P1'],
  ['dialpad', 'Dialpad', 'Calling and dialers', 'P1'],
  ['ring_central', 'RingCentral', 'Calling and dialers', 'P1'],
  ['fathom', 'Fathom', 'Meeting notes and coaching', 'P1'],
  ['fireflies', 'Fireflies.ai', 'Meeting notes and coaching', 'P1'],
  ['gong', 'Gong', 'Meeting notes and coaching', 'P1'],
  ['apollo', 'Apollo.io', 'Prospecting and enrichment', 'P1'],
  ['clay', 'Clay', 'Prospecting and enrichment', 'P1'],
  ['zoominfo', 'ZoomInfo', 'Prospecting and enrichment', 'P1'],
  ['hunter', 'Hunter', 'Prospecting and enrichment', 'P1'],
  ['lusha', 'Lusha', 'Prospecting and enrichment', 'P1'],
  ['linkedin', 'LinkedIn', 'Prospecting and enrichment', 'P1'],
  ['zerobounce', 'ZeroBounce', 'Data quality and verification', 'P1'],
  ['kickbox', 'Kickbox', 'Data quality and verification', 'P1'],
  ['leadfeeder', 'Leadfeeder', 'Intent and account research', 'P1'],
  ['instantly', 'Instantly', 'Sales sequences', 'P1'],
  ['smartlead', 'Smartlead', 'Sales sequences', 'P1'],
  ['lemlist', 'lemlist', 'Sales sequences', 'P1'],
  ['typeform', 'Typeform', 'Forms and websites', 'P1'],
  ['googleforms', 'Google Forms', 'Forms and websites', 'P1'],
  ['jotform', 'Jotform', 'Forms and websites', 'P1'],
  ['tally', 'Tally', 'Forms and websites', 'P1'],
  ['webflow', 'Webflow', 'Forms and websites', 'P1'],
  ['metaads', 'Meta Lead Ads', 'Ads and attribution', 'P1'],
  ['googleads', 'Google Ads', 'Ads and attribution', 'P1'],
  ['linkedin_ads', 'LinkedIn Ads', 'Ads and attribution', 'P1'],
  ['google_analytics', 'Google Analytics', 'Ads and attribution', 'P1'],
  ['eventbrite', 'Eventbrite', 'Webinars and events', 'P1'],
  ['intercom', 'Intercom', 'Live chat and support', 'P1'],
  ['zendesk', 'Zendesk', 'Live chat and support', 'P1'],
  ['freshdesk', 'Freshdesk', 'Live chat and support', 'P1'],
  ['mailchimp', 'Mailchimp', 'Marketing and nurture', 'P1'],
  ['active_campaign', 'ActiveCampaign', 'Marketing and nurture', 'P1'],
  ['brevo', 'Brevo', 'Marketing and nurture', 'P1'],
  ['resend', 'Resend', 'Transactional email', 'P1'],
  ['adobe_acrobat_sign', 'Adobe Acrobat Sign', 'Quotes, proposals and signatures', 'P2'],
  ['docusign', 'DocuSign', 'Quotes, proposals and signatures', 'P1'],
  ['enigma', 'Enigma', 'Legal and compliance', 'P1'],
  ['conveyor', 'Conveyor', 'Legal and compliance', 'P1'],
  ['_21risk', '21RISK', 'Legal and compliance', 'P1'],
  ['identitycheck', 'IdentityCheck', 'Legal and compliance', 'P1'],
  ['pandadoc', 'PandaDoc', 'Quotes, proposals and signatures', 'P1'],
  ['dropbox_sign', 'Dropbox Sign', 'Quotes, proposals and signatures', 'P1'],
  ['stripe', 'Stripe', 'Payments and subscriptions', 'P1'],
  ['paypal', 'PayPal', 'Payments and subscriptions', 'P1'],
  ['quickbooks', 'QuickBooks', 'Accounting and ERP', 'P1'],
  ['xero', 'Xero', 'Accounting and ERP', 'P1'],
  ['shopify', 'Shopify', 'Commerce and orders', 'P1'],
  ['asana', 'Asana', 'Tasks and handoffs', 'P1'],
  ['clickup', 'ClickUp', 'Tasks and handoffs', 'P1'],
  ['monday', 'monday.com', 'Tasks and handoffs', 'P1'],
  ['notion', 'Notion', 'Tasks and handoffs', 'P1'],
  ['jira', 'Jira', 'Tasks and handoffs', 'P1'],
  ['posthog', 'PostHog', 'Retention and expansion', 'P1'],
  ['microsoft_power_bi', 'Power BI', 'Forecasting and reporting', 'P1'],
  ['tableau', 'Tableau', 'Forecasting and reporting', 'P1'],
  ['pipedrive', 'Pipedrive', 'Other sales CRMs', 'P1'],
  ['zoho', 'Zoho CRM', 'Other sales CRMs', 'P1'],
  ['dynamics365', 'Dynamics 365 Sales', 'Other sales CRMs', 'P1'],
  ['close', 'Close', 'Other sales CRMs', 'P1'],
  ['attio', 'Attio', 'Other sales CRMs', 'P1'],
  ['make', 'Make', 'Automation and custom connections', 'P1'],
  ['zoho_mail', 'Zoho Mail', 'Email and contacts', 'P2'],
  ['front', 'Front', 'Email and contacts', 'P2'],
  ['microsoft_bookings', 'Microsoft Bookings', 'Calendars and scheduling', 'P2'],
  ['savvycal', 'SavvyCal', 'Calendars and scheduling', 'P2'],
  ['acuity_scheduling', 'Acuity Scheduling', 'Calendars and scheduling', 'P2'],
  ['webex', 'Webex', 'Video meetings', 'P2'],
  ['google_chat', 'Google Chat', 'Team collaboration', 'P2'],
  ['zoho_sheet', 'Zoho Sheet', 'Spreadsheets and imports', 'P2'],
  ['box', 'Box', 'Files and documents', 'P2'],
  ['googleslides', 'Google Slides', 'Files and documents', 'P2'],
  ['microsoft_word', 'Microsoft Word', 'Files and documents', 'P2'],
  ['microsoft_powerpoint', 'PowerPoint', 'Files and documents', 'P2'],
  ['telegram', 'Telegram', 'Business messaging', 'P2'],
  ['clicksend', 'ClickSend', 'Business messaging', 'P2'],
  ['zoom_phone', 'Zoom Phone', 'Calling and dialers', 'P2'],
  ['callrail', 'CallRail', 'Calling and dialers', 'P2'],
  ['otter_ai_mcp', 'Otter.ai', 'Meeting notes and coaching', 'P2'],
  ['avoma', 'Avoma', 'Meeting notes and coaching', 'P2'],
  ['tldv', 'tl;dv', 'Meeting notes and coaching', 'P2'],
  ['meetgeek', 'MeetGeek', 'Meeting notes and coaching', 'P2'],
  ['leadiq', 'LeadIQ', 'Prospecting and enrichment', 'P2'],
  ['crunchbase', 'Crunchbase', 'Prospecting and enrichment', 'P2'],
  ['fullenrich', 'FullEnrich', 'Prospecting and enrichment', 'P2'],
  ['dropcontact', 'Dropcontact', 'Data quality and verification', 'P2'],
  ['google_address_validation', 'Google Address Validation', 'Data quality and verification', 'P2'],
  ['realphonevalidation', 'RealPhoneValidation', 'Data quality and verification', 'P2'],
  ['predict_leads', 'PredictLeads', 'Intent and account research', 'P2'],
  ['crustdata', 'Crustdata', 'Intent and account research', 'P2'],
  ['reply_io', 'Reply.io', 'Sales sequences', 'P2'],
  ['woodpecker_co', 'Woodpecker', 'Sales sequences', 'P2'],
  ['fillout_forms', 'Fillout', 'Forms and websites', 'P2'],
  ['wordpress_com', 'WordPress.com', 'Forms and websites', 'P2'],
  ['wix', 'Wix', 'Forms and websites', 'P2'],
  ['clickfunnels', 'ClickFunnels', 'Forms and websites', 'P2'],
  ['tiktok_ads', 'TikTok Ads', 'Ads and attribution', 'P2'],
  ['microsoft_advertising', 'Microsoft Advertising', 'Ads and attribution', 'P2'],
  ['callpage', 'CallPage', 'Ads and attribution', 'P2'],
  ['demio', 'Demio', 'Webinars and events', 'P2'],
  ['clickmeeting', 'ClickMeeting', 'Webinars and events', 'P2'],
  ['salesforce_service_cloud', 'Salesforce Service Cloud', 'Live chat and support', 'P2'],
  ['crisp', 'Crisp', 'Live chat and support', 'P2'],
  ['livechat', 'LiveChat', 'Live chat and support', 'P2'],
  ['zoho_desk', 'Zoho Desk', 'Live chat and support', 'P2'],
  ['klaviyo', 'Klaviyo', 'Marketing and nurture', 'P2'],
  ['customerio', 'Customer.io', 'Marketing and nurture', 'P2'],
  ['constant_contact', 'Constant Contact', 'Marketing and nurture', 'P2'],
  ['sendgrid', 'SendGrid', 'Transactional email', 'P2'],
  ['postmark', 'Postmark', 'Transactional email', 'P2'],
  ['sign_now', 'airSlate SignNow', 'Quotes, proposals and signatures', 'P2'],
  ['zoho_sign', 'Zoho Sign', 'Quotes, proposals and signatures', 'P2'],
  ['better_proposals', 'Better Proposals', 'Quotes, proposals and signatures', 'P2'],
  ['square', 'Square', 'Payments and subscriptions', 'P2'],
  ['razorpay', 'Razorpay', 'Payments and subscriptions', 'P2'],
  ['whop', 'Whop', 'Payments and subscriptions', 'P2'],
  ['zoho_books', 'Zoho Books', 'Accounting and ERP', 'P2'],
  ['freshbooks', 'FreshBooks', 'Accounting and ERP', 'P2'],
  ['netsuite', 'NetSuite', 'Accounting and ERP', 'P2'],
  ['sap_s4hana', 'SAP S/4HANA', 'Accounting and ERP', 'P2'],
  ['microsoft_dynamics_365_business_central', 'Dynamics 365 Business Central', 'Accounting and ERP', 'P2'],
  ['bigcommerce', 'BigCommerce', 'Commerce and orders', 'P2'],
  ['trello', 'Trello', 'Tasks and handoffs', 'P2'],
  ['linear', 'Linear', 'Tasks and handoffs', 'P2'],
  ['googletasks', 'Google Tasks', 'Tasks and handoffs', 'P2'],
  ['microsoft_todo', 'Microsoft To Do', 'Tasks and handoffs', 'P2'],
  ['microsoft_planner', 'Microsoft Planner', 'Tasks and handoffs', 'P2'],
  ['gainsight_mcp', 'Gainsight', 'Retention and expansion', 'P2'],
  ['mixpanel', 'Mixpanel', 'Retention and expansion', 'P2'],
  ['amplitude', 'Amplitude', 'Retention and expansion', 'P2'],
  ['chartmogul', 'ChartMogul', 'Retention and expansion', 'P2'],
  ['metabase', 'Metabase', 'Forecasting and reporting', 'P2'],
  ['googlebigquery', 'BigQuery', 'Data platforms', 'P2'],
  ['snowflake', 'Snowflake', 'Data platforms', 'P2'],
  ['segment', 'Segment', 'Data platforms', 'P2'],
  ['databricks', 'Databricks', 'Data platforms', 'P2'],
  ['salesforce_data_360', 'Salesforce Data 360', 'Data platforms', 'P2'],
  ['freshsales', 'Freshsales', 'Other sales CRMs', 'P2'],
  ['highlevel_location', 'GoHighLevel', 'Other sales CRMs', 'P2'],
  ['copper', 'Copper', 'Other sales CRMs', 'P2'],
  ['folk', 'folk', 'Other sales CRMs', 'P2'],
  ['zoho_bigin', 'Bigin', 'Other sales CRMs', 'P2'],
].map(([slug, name, category, priority]) => ({ slug, name, category, priority }))
const aliases: Record<string, string[]> = {
  microsoft_teams: ['ms teams'],
  one_drive: ['one drive','microsoft onedrive'],
  excel: ['microsoft excel','ms excel'],
  googlesheets: ['google sheet'],
  googledocs: ['google doc'],
  googleslides: ['google slide'],
  microsoft_word: ['ms word'],
  microsoft_powerpoint: ['microsoft powerpoint','ms powerpoint','power point'],
  whatsapp: ['whats app'],
  dynamics365: ['dynamics 365'],
  googlecalendar: ['gcal','google cal'],
  googlemeet: ['google meet','gmeet'],
  webex: ['cisco webex'],
  ring_central: ['ring central','ringex'],
  zoom_phone: ['zoom phone'],
  callrail: ['call rail'],
  tldv: ['tl dv'],
  clicksend: ['click send'],
  apollo: ['apollo io'],
  zoominfo: ['zoom info'],
  leadiq: ['lead iq'],
  fullenrich: ['full enrich'],
  zerobounce: ['zero bounce'],
  dropcontact: ['drop contact'],
  realphonevalidation: ['real phone validation'],
  microsoft_bookings: ['ms bookings'],
  savvycal: ['savvy cal'],
  acuity_scheduling: ['acuity'],
  salesforce: ['sales force'],
  hubspot: ['hub spot'],
  cal: ['cal.com'],
  zoho: ['zoho crm'],
  gmail: ['g mail'],
  outlook: ['ms outlook'],
  zoho_mail: ['zoho email'],
  front: ['front app', 'front inbox'],
  _21risk: ['21 risk'],
  identitycheck: ['identity check'],
}
const ambiguous = new Set(
  'make close box front linear clay gong cal zoom whop resend segment square monday copper tally folk hunter crisp stripe notion slack zoom_phone enigma conveyor'.split(
    ' ',
  ),
)
const words = (s: string) =>
  ' ' +
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim() +
  ' '
const names = apps.map((a) => ({ ...a, terms: [...new Set([a.name, a.slug, ...(aliases[a.slug] ?? [])].map(words))] }))
/** apps the person picked with @slug: an explicit choice, so no guessing from the wording */
export function pickedApps(message: string): string[] {
  const out: string[] = []
  for (const m of message.matchAll(/(?:^|\s)@([a-z0-9_]+)\b/gi)) {
    const slug = m[1].toLowerCase()
    if (apps.some((a) => a.slug === slug) && !out.includes(slug)) out.push(slug)
  }
  return out
}
export function integrationNames(message: string): string[] {
  const picked = pickedApps(message)
  // An explicit mention can coexist with natural names in a multi-app action. A preceding question is not a request to connect its app.
  // an app name inside a field label ("a Google Sheets URL field") is data, not the provider to act in
  const req = extractRequirements(message)
  const labels = [...req.fieldAdds.flatMap((f) => f.fields), ...req.modules.flatMap((m) => [m.name ?? '', ...m.fields])]
  const unlabelled = labels.filter((l) => l.length > 1).reduce((s, l) => s.replace(new RegExp(`\\b${l.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'gi'), ' '), message)
  const text = words(unlabelled.replace(/\S+@\S+\.\S+|https?:\/\/\S+/gi, ' '))
  if (
    /^\s*(what (is|are)|explain|compare|how (do|can) i|tell me about)\b/i.test(message) &&
    !/\b(my|our|mere|meri)\b/i.test(message)
  )
    return picked
  const chosen = names.filter((a) =>
    a.terms.some(
      (t) =>
        text.includes(t) &&
        (!ambiguous.has(a.slug) ||
          t.trim().includes(' ') ||
          'in from on via to using my our check open use mcp'.split(' ').some((w) => text.includes(' ' + w + t)) ||
          'mein me se par pr ka ki ke ko app account channel channels messages customers payments files tasks invoices api workspace mcp'
            .split(' ')
            .some((w) => text.includes(t + w + ' '))),
    ),
  )
  const natural = chosen
    .filter(
      (a) =>
        !chosen.some(
          (b) => b !== a && b.terms.some((t) => text.includes(t) && a.terms.some((q) => t !== q && t.includes(q))),
        ),
    )
    .map((a) => a.slug)
  return [...new Set([...picked,...natural])].slice(0,8)
}
export const mentionsIntegration = (message: string) => integrationNames(message).length > 0

/** a follow-up with no @app keeps using the app picked a moment ago ("change his name to ..." after "@hubspot find Abdullah") */
export function stickyApps(text: string, history: string[] = []): string {
  if (pickedApps(text).length || integrationNames(text).length) return text
  if (!refersBack(text)) return text
  const recent = history.slice(-10)
  let userTurns = 0
  for (let i = recent.length - 1; i >= 0; i--) {
    if (/^\s*assistant\s*:/i.test(recent[i])) continue
    const said = recent[i].replace(/^\s*user\s*:\s*/i, '')
    const picked = pickedApps(said)
    if (picked.length && userTurns===0) return text + ' ' + picked.map((p) => '@' + p).join(' ')
    // a natural name ("find Ali in HubSpot") binds only the very next follow-up about the same entity; any other turn in between ends it
    const natural = userTurns === 0 && refersBack(text) ? integrationNames(said) : []
    if (natural.length === 1) return text + ' @' + natural[0]
    userTurns++
  }
  return text
}
/** "ab uska phone change karo", "change his email": a follow-up about the entity just found, not a new request */
const refersBack = (text: string) => text.length <= 200 && !/\b(?:fields?|modules?|columns?|dashboards?|workflows?|automations?)\b/i.test(normalizeBuildText(text)) && /\b(?:uska|uski|uske|iska|iski|iske|unka|unki|us|is|his|her|him|their|them|its|it|that (?:one|contact|deal|record)|this (?:one|contact|deal|record)|same)\b/i.test(text)

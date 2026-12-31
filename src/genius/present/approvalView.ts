import type { ActionItem, ActionPreview } from '#/genius/turn/contracts'

/** Presentation only. Never use these rows as execution arguments or as a signing payload. */
const EMAIL_TOOLS: Record<string, string> = {
  send_email: '',
  GMAIL_SEND_EMAIL: 'Gmail',
  OUTLOOK_SEND_EMAIL: 'Microsoft Outlook',
  ZOHO_MAIL_MESSAGES_SEND_EMAIL: 'Zoho Mail',
  RESEND_SEND_EMAIL: 'Resend',
  FRONT_SEND_MESSAGE: 'Front',
}
type Row = ActionItem['changes'][number]
const accountId = /^(?:cp_|ca_|ac_)[A-Za-z0-9_-]+$/
const key = (v: string) => v.replace(/[^A-Za-z0-9]/g, '').toLowerCase()
const LABELS: Record<string, string> = {
  to: 'To', toemail: 'To', toaddress: 'To', toaddresses: 'To', torecipients: 'To',
  recipient: 'To', recipients: 'To', recipientemail: 'To', recipientemails: 'To',
  recipientaddress: 'To', recipientaddresses: 'To', toemails: 'To', toemailaddress: 'To',
  subject: 'Subject', emailsubject: 'Subject',
  message: 'Body', body: 'Body', emailbody: 'Body', messagebody: 'Body',
  content: 'Body', bodycontent: 'Body', text: 'Body (plain text)', html: 'Body (HTML)',
  cc: 'Cc', ccrecipients: 'Cc', bcc: 'Bcc', bccrecipients: 'Bcc',
  from: 'From', fromaddress: 'From', fromemail: 'From', replyto: 'Reply to',
  ishtml: 'HTML formatting', bodyformat: 'Body format', contenttype: 'Content type',
  userid: 'Sender account', savetosentitems: 'Save to Sent',
  requestreceipt: 'Request receipt',
}
const knownLabel = (name: string): string | undefined => Object.hasOwn(LABELS, name) ? LABELS[name] : undefined
const rank = (label: string) => label === 'To' ? 0 : label === 'Subject' ? 1 : label === 'Body' ? 2 : 3


/** Some mail APIs wrap fields in an object. Expand that object for readability
 * only when it contains known email fields. Preserve every extra reviewed key. */
function expandMailMessage(row: Row, reviewedMessage: unknown): Row[] {
  if (key(row.label) !== 'message' || row.before || !reviewedMessage || typeof reviewedMessage !== 'object' || JSON.stringify(reviewedMessage) !== row.after || !row.after.trim().startsWith('{')) return [row]
  try {
    const obj: unknown = JSON.parse(row.after)
    if (!obj || typeof obj !== 'object' || Array.isArray(obj) || !Object.keys(obj).some(k => ['To', 'Subject', 'Body'].includes(knownLabel(key(k)) ?? ''))) return [row]
    const valueText = (v: unknown) => typeof v === 'string' ? v : JSON.stringify(v)
    return Object.entries(obj).flatMap(([k, v]): Row[] => {
      const label = knownLabel(key(k)) ?? k
      if (label === 'Body' && v && typeof v === 'object' && !Array.isArray(v) && typeof (v as Record<string, unknown>).content === 'string') {
        return Object.entries(v).map(([part, value]) => ({ before: '', label: part === 'content' ? 'Body' : part === 'contentType' ? 'Content type' : `Body · ${part}`, after: valueText(value) }))
      }
      return [{ before: '', label, after: valueText(v) }]
    })
  } catch { return [row] }
}

function emailProvider(i: ActionItem): string | undefined {
  if (!i.external) return
  const name = i.tool.split('.').at(-1) ?? ''
  if (!Object.hasOwn(EMAIL_TOOLS, name)) return
  const provider = i.changes.find(c => c.label === 'Provider')?.after
  return provider && !accountId.test(provider) ? provider.replace(/\s*·\s*MCP$/, '') : EMAIL_TOOLS[name]
}

/** Exact user-facing preview for known send-email tools. Keep meaningful sender, recipients, CC/BCC,
 * format, attachments, and any additional reviewed value; suppress only internal binding IDs.
 * The provider receipt/connection and signed preview remain on the original approval object. */
export function approvalItemView(i: ActionItem, args?: Record<string, unknown>): { title: string; rows: Row[]; service?: string; email: boolean } {
  const service = emailProvider(i)
  if (service === undefined) {
    const name=i.tool.split('.').at(-1) ?? ''
    const supported:Record<string,string>={HUBSPOT_CREATE_CONTACTS:'Create contacts',HUBSPOT_CREATE_PROPERTY_FOR_SPECIFIED_OBJECT_TYPE:'Create property'}
    const provider=i.changes.find(c=>c.label==='Provider')?.after
    if(i.external&&Object.hasOwn(supported,name)&&provider?.replace(/\s*·\s*MCP$/,'')==='HubSpot'){
      const rows=i.changes.flatMap(c=>{
        if(key(c.label)==='connection'&&accountId.test(c.after))return []
        if(key(c.label)==='provider')return []
        if(key(c.label)==='inputs'&&!c.before){
          try{
            const data=JSON.parse(c.after)
            if(Array.isArray(data)&&data.every(x=>x&&typeof x==='object'&&!Array.isArray(x)))return data.map((x,n)=>({label:`Contact ${n+1}`,before:'',after:Object.entries(x).map(([k,v])=>`${k}: ${typeof v==='string'?v:JSON.stringify(v)}`).join('\n')}))
          }catch{/* Keep exact original row. */}
        }
        return [c]
      })
      return {title:`${supported[name]} · HubSpot`,rows,email:false,service:'HubSpot'}
    }
    return { title: i.summary, rows: i.changes, email: false }
  }
  const reviewedMessage = (args?.arguments as Record<string, unknown> | undefined)?.message
  const original = i.changes.flatMap(c => expandMailMessage(c, reviewedMessage))
  const rows = original.flatMap(c => {
    const k = key(c.label)
    if (k === 'provider') return []
    if (k === 'userid' && c.after === 'me') return []
    if (k === 'connection' && accountId.test(c.after)) return []
    if (k === 'crmrecord' && /^[\w-]+\/[\w-]+$/.test(c.after)) return [{ ...c, label: 'CRM record', after: 'Linked record' }]
    if (k === 'verifiedrecipient' && original.some(x => (knownLabel(key(x.label)) ?? x.label) === 'To' && x.after === c.after)) return []
    const label = knownLabel(k) ?? c.label
    // Native sender, CC, BCC, formatting, attachments and other options remain visible.
    return [{ ...c, label }]
  }).sort((a, b) => rank(a.label) - rank(b.label))
  return { title: service ? `Send email · ${service}` : 'Send email', rows, service: i.changes.find(c => c.label === 'Provider')?.after || service || i.changes.find(c => c.label === 'Sent with')?.after, email: true }
}

export function approvalTitle(preview: ActionPreview): string {
  if (preview.items.length === 1) {
    const view = approvalItemView(preview.items[0])
    return view.email || view.service ? view.title : preview.title
  }
  return preview.items.length && preview.items.every(i => approvalItemView(i).email) ? 'Send emails' : preview.title
}

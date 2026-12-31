import {prepareToolQuery,toolRelevance,rankTools,initialToolLimit,exactToolId} from './toolRetrieval'
import {ROADMAP_TOOLKITS,roadmapInputErrors,roadmapToolGuidance} from './roadmapToolPolicy'
import { RecordProviderBinding,validateRecordProviderBinding,recordProviderAccepted } from './recordProviderBinding'
import {composioServers,hasComposio,validEndpoint} from './composio'
import {PROSPECTING_TOOLKITS,prospectingInputErrors,prospectingToolGuidance} from './prospectingToolPolicy'
import {QUALITY_TOOLKITS,qualityInputErrors,qualityToolGuidance} from './qualityToolPolicy'
import {LEGAL_TOOLKITS,legalInputErrors,legalToolGuidance,identityCheckStatusResult} from './legalToolPolicy'
import {PAYMENT_TOOLKITS,documentedPaymentWrites,paymentInputErrors,paymentToolGuidance,paymentWriteAccepted} from './paymentToolPolicy'
import {CALLING_TOOLKITS,callingInputErrors,callingToolGuidance} from './callingToolPolicy'
import {MESSAGING_TOOLKITS,messagingInputErrors,messagingToolGuidance} from './messagingToolPolicy'
import {COACHING_TOOLKITS,coachingInputErrors,coachingToolGuidance} from './coachingToolPolicy'
import {SPREADSHEET_TOOLKITS,spreadsheetInputErrors,spreadsheetToolGuidance} from './spreadsheetToolPolicy'
import {FILE_TOOLKITS,fileInputErrors,fileToolGuidance} from './fileToolPolicy'
import {removalContract,removalInputErrors,removalPreview} from './removalContracts'
import {directTool,providerToolId,gmailInputErrors,safeRead,checkArguments,protectedCredentialField,explainFailure,VALIDATED_TOOLKITS,CALENDAR_TOOLKITS,VIDEO_TOOLKITS} from './externalPolicy'
import {mailToolErrors,mailModelSchema} from './mailToolSchema'
import {schedulingInputErrors} from './schedulingToolSchema'
import {fitGeminiSchema} from '#/server/ai/gemini'
import {sha256Hex,canonicalJson} from '#/genius/service/sha256'
import {apps,integrationNames,pickedApps} from '#/genius/integrations'
import {claimWrite} from './mcpReceipts'
import {hubspotContactsAccepted} from './crossAppContinuation'
import { z } from 'zod'
import type { McpToolDescriptor } from '#/genius/agent/patterns'
import type { PreviewResult } from '#/genius/turn/contracts'
import type { CrmCtx } from '#/server/crm/context'
import { readServerEnv } from '#/genius/server/env'
import { ApiError } from '#/server/http'
import { RateLimiter } from '#/genius/ai/cache'

/**
 * MCP client (Model Context Protocol, Streamable HTTP transport, JSON-RPC 2.0 over fetch: works in the Worker, no extra runtime).
 * Servers are configured by the deployment owner only, in the GENIUS_MCP_SERVERS secret:
 *   [{ "id": "crm-tools", "url": "https://mcp.example.com/mcp", "token": "...", "allow": ["search_docs"] }]
 * `readOnlyTools` lets the owner vouch for tools whose server does not mark them read-only (DeepWiki marks none); only the owner can set it.
 * A user can never point Genius at a URL. Authority stays with Genius: tools must be https and listed by the server, a tool that
 * is not marked read-only is a write (blocked under Discuss Only, needs the person's confirmation and schema.manage), results
 * are clipped and treated as untrusted data, and every call is rate limited and bounded by a timeout.
 */
const ServerCfg = z.object({ id: z.string().regex(/^[a-z0-9_-]{1,30}$/), url: z.string().url(), token: z.string().max(2000).optional(), allow: z.array(z.string().max(80)).max(200).optional(), readOnlyTools: z.array(z.string().max(80)).max(200).optional() }).strict()
export type McpServerCfg = z.infer<typeof ServerCfg> & {toolkit?:string}

const PRIVATE = /^(localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.|\[?::1\]?$|\[?f[cd][0-9a-f]{2}:)/i
/**
 * Credentials never live in GENIUS_MCP_SERVERS or in the browser. A server that needs one is named here by id; the secret value is read from
 * the server environment at request time and sent only to that server's allow-listed hosts. Any other server (for example the
 * Cloudflare docs server) is called without credentials.
 */
const SERVER_AUTH: Record<string, { header: string; env: string; hosts: RegExp }> = {
  composio: { header: 'x-consumer-api-key', env: 'COMPOSIO_CONSUMER_API_KEY', hosts: /(^|\.)composio\.dev$/i },
}
const authFor = (cfg: McpServerCfg) => SERVER_AUTH[cfg.id]
/** the credential header for one server, or an error that never contains the value */
function authHeaders(cfg: McpServerCfg): Record<string, string> {
  if(cfg.toolkit){
    const key=readServerEnv().COMPOSIO_API_KEY?.trim()
    if(!key||!validEndpoint(cfg.url))throw new McpError('Untrusted or unconfigured Composio endpoint.')
    return {'x-api-key':key}
  }
  const a = authFor(cfg)
  if (!a) return {}
  if (!a.hosts.test(new URL(cfg.url).hostname)) throw new McpError(`${cfg.id}: the url host is not allowed to receive this server's credentials`)
  const v = (readServerEnv()[a.env] ?? '').trim()
  if (!v) throw new McpError(`${cfg.id}: ${a.env} is not set on the server`)
  return { [a.header]: v }
}

/** the servers in the secret, and why anything was left out (so a bad secret is visible, not silent) */
export function parseServersDetailed(raw: string | undefined): { servers: McpServerCfg[]; errors: string[] } {
  if (!raw?.trim()) return { servers: [], errors: ['GENIUS_MCP_SERVERS is not set'] }
  let json: unknown
  try { json = JSON.parse(raw) } catch { return { servers: [], errors: ['GENIUS_MCP_SERVERS is not valid JSON'] } }
  if (!Array.isArray(json)) return { servers: [], errors: ['GENIUS_MCP_SERVERS must be a JSON array of servers'] }
  const servers: McpServerCfg[] = []
  const errors: string[] = []
  json.slice(0, 10).forEach((item, i) => {
    const r = ServerCfg.safeParse(item)
    if (!r.success) {
      const unknown = r.error.issues.flatMap((x) => (x.code === 'unrecognized_keys' ? x.keys : []))
      const hint = unknown.some((k) => /^(headers?|authorization|apikey|api_key|key)$/i.test(k)) ? ' (credentials are not accepted in this secret; a server that needs one gets it from a server-side environment variable, e.g. COMPOSIO_CONSUMER_API_KEY for id "composio")' : ''
      errors.push(`server #${i + 1}: ${r.error.issues.slice(0, 2).map((x) => `${x.path.join('.') || 'entry'} ${x.message}`).join('; ')}${hint}`)
      return
    }
    const bad = authFor(r.data) && !authFor(r.data)!.hosts.test(new URL(r.data.url).hostname)
    if (bad) { errors.push(`${r.data.id}: the url host is not on the allow-list for this server's credentials`); return }
    const u = new URL(r.data.url)
    if (u.protocol !== 'https:') { errors.push(`${r.data.id}: the URL must be https`); return }
    if (PRIVATE.test(u.hostname)) { errors.push(`${r.data.id}: private or local addresses are not allowed`); return }
    servers.push(r.data)
  })
  return { servers, errors }
}
export const parseServers = (raw: string | undefined): McpServerCfg[] => parseServersDetailed(raw).servers
export const configuredServers = (): McpServerCfg[] => parseServers(readServerEnv().GENIUS_MCP_SERVERS)
export const configuredServersDetailed = () => parseServersDetailed(readServerEnv().GENIUS_MCP_SERVERS)

const PROTOCOL = '2025-03-26'
const TIMEOUT_MS = 10_000
// Provider writes may take longer than a catalog page. One attempt only: a timeout remains unknown.
const TOOL_CALL_TIMEOUT_MS = 30_000
const MAX_RESULT = 20_000

type Rpc = { jsonrpc: '2.0'; id?: number; result?: unknown; error?: { code: number; message: string } }
export class McpError extends Error {
  /** the request went out and no usable answer came back: whatever it does may or may not have happened */
  constructor(message: string, readonly unsure = false) { super(message) }
}
/** what another server said is data: it cannot close the block it is put in and go on as an instruction */
const asData = (where: string, text: string) => `<<<DATA mcp ${where}>>>\n${text.replace(/<<<|>>>/g, (m) => (m === '<<<' ? '‹‹‹' : '›››'))}\n<<<END DATA>>>`
/** what the tool itself says it cannot do without; checked here so an incomplete call is never sent or put up for approval */
function missingArgs(schema: unknown, args: Record<string, unknown>): string[] {
  const need = (schema as { required?: unknown } | undefined)?.required
  return Array.isArray(need) ? need.filter((k): k is string => typeof k === 'string' && (args[k] === undefined || args[k] === null)) : []
}

/** one JSON-RPC request; the server may answer with JSON or a one-event SSE stream */
async function rpc(cfg: McpServerCfg, method: string, params: unknown, session: { id?: string }, fetchImpl: typeof fetch, notify = false): Promise<unknown> {
  const ctl = new AbortController()
  const timeout = method === 'tools/call' ? TOOL_CALL_TIMEOUT_MS : TIMEOUT_MS
  const timer = setTimeout(() => ctl.abort(), timeout)
  try {
    const res = await fetchImpl(cfg.url, {
      method: 'POST', redirect: 'manual', signal: ctl.signal,
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': PROTOCOL, ...(cfg.token ? { authorization: `Bearer ${cfg.token}` } : {}), ...authHeaders(cfg), ...(session.id ? { 'mcp-session-id': session.id } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', ...(notify ? {} : { id: 1 }), method, params }),
    })
    const sid = res.headers.get('mcp-session-id'); if (sid) session.id = sid
    // a redirect is never followed (it could lead anywhere); say where it points so the URL in the secret can be fixed
    if (res.status >= 300 && res.status < 400) throw new McpError(`${cfg.id}: HTTP ${res.status} redirect to ${(res.headers.get('location') ?? 'another address').slice(0, 120)}; use that address as the server url`)
    if (notify) { if (!res.ok) throw new McpError(`${cfg.id}: HTTP ${res.status} on ${method}`); return undefined }
    if (!res.ok) throw new McpError(`${cfg.id}: HTTP ${res.status}${res.status === 404 ? ' (this URL is not an MCP endpoint)' : res.status === 406 ? ' (server rejected the Accept header)' : res.status === 401 || res.status === 403 ? ' (check the token)' : ''}`, res.status >= 500)
    const sse=(res.headers.get('content-type')??'').includes('text/event-stream')
    let body: Rpc|undefined
    const text=sse?'':(await res.text()).slice(0,2_000_000)
    if(sse)body=await readSse(res)
    else { try { body = JSON.parse(text) as Rpc } catch { throw new McpError(`${cfg.id}: the server answered with ${(res.headers.get('content-type') ?? 'unknown type').split(';')[0]}, not JSON-RPC (is the URL an MCP endpoint such as .../mcp?)`, true) } }
    if (!body) throw new McpError(`${cfg.id}: empty answer`, true)
    // only these codes say the request was turned away before anything ran; any other error may have come half way
    if (body.error) throw new McpError(scopedValidated(cfg)?`${cfg.toolkit}: ${explainFailure(body.error.message)}`:`${cfg.id}: ${body.error.message}`.slice(0, 300), ![-32700, -32600, -32601, -32602].includes(body.error.code))
    return body.result
  } catch (e) {
    if (e instanceof McpError) throw e
    throw new McpError(`${cfg.id}: ${e instanceof Error && e.name === 'AbortError' ? `timed out after ${timeout / 1000}s` : `could not be reached (${(e instanceof Error ? e.message : String(e)).slice(0, 120)})`}`, true)
  } finally { clearTimeout(timer) }
}

async function connect(cfg: McpServerCfg, fetchImpl: typeof fetch) {
  const session: { id?: string } = {}
  await rpc(cfg, 'initialize', { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'genius', version: '1.0.0' } }, session, fetchImpl)
  await rpc(cfg, 'notifications/initialized', {}, session, fetchImpl, true)
  return session
}

/**
 * tools/list result per the MCP spec: { tools: Tool[], nextCursor? } (plus fields we do not use, e.g. resultType). Each tool is checked on
 * its own: a tool with a missing name is skipped and reported, a very long description is shortened, and an unusual inputSchema is kept
 * as is. One odd tool never hides the others, and an error response is never mistaken for an empty list.
 */
const ToolDef = z.object({
  name: z.string().min(1).max(200),
  description: z.string().optional(),
  inputSchema: z.record(z.string(), z.unknown()).optional(),
  annotations: z.object({ readOnlyHint: z.boolean().optional() }).passthrough().nullish(),
}).passthrough()
const MAX_PAGES = 50
const MAX_TOOLS = 500
// one Composio app can list more tools than that (Salesforce has over 500)
const MAX_APP_TOOLS = 3000
const scopedValidated = (cfg: McpServerCfg) => !!cfg.toolkit
const contractOf = (cfg: McpServerCfg, t: McpToolDescriptor) => sha256Hex(canonicalJson([cfg.id,cfg.toolkit,t.name,t.version??null,t.inputSchema,t.annotations?.readOnlyHint === true]))
export const modelCompatibleTool = (t: McpToolDescriptor) => { const schema=mailModelSchema(t.inputSchema); return schema!==undefined&&fitGeminiSchema(schema)!==undefined }
// Meeting recordings and organizer controls are deliberately outside this integration scope.
function videoInputErrors(args:unknown):string[] {
  const issues:string[]=[]
  const walk=(v:unknown)=>{
    if(!v||typeof v!=='object'||issues.length>=8)return
    for(const [k,x] of Object.entries(v)){
      const key=k.toLowerCase().replace(/[_-]/g,'')
      if(/^(autorecording|recordingconfig|recording|artifactconfig|hostkey|starturl|joinbeforehost|alternativehosts|alternativehostsemailnotification)$/.test(key))issues.push(k+': recording or privileged host settings are not supported by Genius')
      else walk(x)
    }
  }
  walk(args)
  return issues
}
function validateToolInput(cfg: McpServerCfg,t: McpToolDescriptor,args:unknown) {
  if (!scopedValidated(cfg)) return
  const video=!!cfg.toolkit&&VIDEO_TOOLKITS.has(cfg.toolkit)
  const calendar=!!cfg.toolkit&&(CALENDAR_TOOLKITS.has(cfg.toolkit)||video)
  const issues = [...removalInputErrors(t.name,args),...mailToolErrors(t.inputSchema,args,calendar),...(cfg.toolkit==='gmail'?gmailInputErrors(t.name,args):[]),...(calendar?schedulingInputErrors(cfg.toolkit!,args):[]),...(video?videoInputErrors(args):[]),...(cfg.toolkit&&SPREADSHEET_TOOLKITS.has(cfg.toolkit)?spreadsheetInputErrors(t.name,args):[]),...(cfg.toolkit&&FILE_TOOLKITS.has(cfg.toolkit)?fileInputErrors(t.name,args):[]),...(cfg.toolkit&&CALLING_TOOLKITS.has(cfg.toolkit)?callingInputErrors(t.name,args):[]),...(cfg.toolkit&&MESSAGING_TOOLKITS.has(cfg.toolkit)?messagingInputErrors(t.name,args):[]),...(cfg.toolkit&&COACHING_TOOLKITS.has(cfg.toolkit)?coachingInputErrors(t.name,args):[]),...(cfg.toolkit&&PROSPECTING_TOOLKITS.has(cfg.toolkit)?prospectingInputErrors(t.name,args):[]),...(cfg.toolkit&&QUALITY_TOOLKITS.has(cfg.toolkit)?qualityInputErrors(t.name,args):[]),...(cfg.toolkit&&LEGAL_TOOLKITS.has(cfg.toolkit)?legalInputErrors(t.name,args):[]),...(cfg.toolkit&&PAYMENT_TOOLKITS.has(cfg.toolkit)?paymentInputErrors(t.name,args):[]),...(cfg.toolkit&&ROADMAP_TOOLKITS.has(cfg.toolkit)?roadmapInputErrors(t.name,args):[])].slice(0,8)
  if(cfg.toolkit&&!VALIDATED_TOOLKITS.has(cfg.toolkit)){
    // Unknown provider actions must be individually reviewable; no credentials, bulk dispatch or raw transport.
    const blockedKeys=/^(?:password|secret|clientsecret|token|credentials?|apikey|authorization|webhookurl|callbackurl|proxyurl|rawhttp|rawrequest|sql|soql|shell|script|roleassignment|permissionoverride|bypass|riskcheck)$/i
    const visit=(value:unknown,depth=0)=>{
      if(depth>12||!value||typeof value!=='object')return
      for(const [key,v] of Object.entries(value)){
        if(protectedCredentialField(key)||blockedKeys.test(key.replace(/[_-]/g,'')))issues.push(key+': unsupported credential, privilege or raw execution field')
        if(Array.isArray(v)&&v.length>100)issues.push(key+': too many entries for a reviewed action')
        if(issues.length>=8)return
        visit(v,depth+1)
      }
    }
    visit(args)
  }
  if (issues.length) throw new ApiError(422,'needs_clarification',`“${t.name}” needs valid input: ${issues.join('; ')}. Nothing was run.`,{details:{issues}})
}

const cache = new Map<string, { at: number; tools: McpToolDescriptor[] }>()
export async function listServerTools(cfg: McpServerCfg, fetchImpl: typeof fetch = fetch, now = Date.now(),force=false,inventory=false): Promise<McpToolDescriptor[]> {
  const key=JSON.stringify([cfg.id,cfg.allow,cfg.readOnlyTools,cfg.toolkit??null,cfg.toolkit?sha256Hex(readServerEnv().COMPOSIO_API_KEY??''):sha256Hex((cfg.token??'')+'\u0000'+cfg.url),inventory])
  const hit=cache.get(key)
  if (!force && hit && now - hit.at < 60_000) return hit.tools
  const session = await connect(cfg, fetchImpl)
  const found: McpToolDescriptor[] = []
  const skipped: string[] = []
  let cursor: string | undefined
  const max = cfg.toolkit ? MAX_APP_TOOLS : MAX_TOOLS
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await rpc(cfg, 'tools/list', cursor ? { cursor } : {}, session, fetchImpl)
    if (!result || typeof result !== 'object' || !Array.isArray((result as { tools?: unknown }).tools)) throw new McpError(`${cfg.id}: tools/list returned no "tools" array (got ${result === undefined || result === null ? 'nothing' : `keys: ${Object.keys(result as object).slice(0, 6).join(', ') || 'none'}`})`)
    const r = result as { tools: unknown[]; nextCursor?: unknown }
    for (const raw of r.tools) {
      const t = ToolDef.safeParse(raw)
      if (!t.success) { skipped.push(`${(raw as { name?: unknown })?.name ?? '#' + found.length}: ${t.error.issues[0]?.path.join('.') || 'tool'} ${t.error.issues[0]?.message ?? 'invalid'}`); continue }
      if(cfg.toolkit&&!(inventory?providerToolId(cfg.toolkit,t.data.name):directTool(cfg.toolkit,t.data.name)))continue
      if (cfg.allow && !cfg.allow.includes(t.data.name)) continue
      if (found.length >= max) { if(cfg.toolkit)throw new McpError('Provider tool catalog exceeds the supported limit.'); break }
      const descriptor = { name: t.data.name, ...(typeof t.data.version==='string'?{version:t.data.version.slice(0,100)}:{}), description: t.data.description?.slice(0, 4000), inputSchema: t.data.inputSchema ?? (cfg.toolkit?{type:'object',$ref:'unavailable-provider-schema'}:{type:'object'}), annotations: { readOnlyHint: cfg.toolkit?safeRead(cfg.toolkit,t.data.name,t.data.annotations?.readOnlyHint):t.data.annotations?.readOnlyHint === true || !!cfg.readOnlyTools?.includes(t.data.name) } }
      const old = found.find(x => x.name === descriptor.name)
      if (old) {
        if (scopedValidated(cfg) && contractOf(cfg,old) !== contractOf(cfg,descriptor)) throw new McpError('Conflicting provider tool metadata. Refresh the connection.')
        continue
      }
      found.push(descriptor)
    }
    if (typeof r.nextCursor === 'string' && r.nextCursor && found.length < max) {
      if (scopedValidated(cfg) && (page === MAX_PAGES-1 || r.nextCursor === cursor)) throw new McpError('Provider tool catalog is incomplete. Refresh the connection.')
      cursor = r.nextCursor; continue
    }
    if (scopedValidated(cfg) && typeof r.nextCursor === 'string' && r.nextCursor && found.length >= max) throw new McpError('Provider tool catalog exceeds the supported limit.')
    cursor = undefined
    break
  }
  if (!found.length && skipped.length) throw new McpError(`${cfg.id}: no usable tools (${skipped.slice(0, 2).join('; ')})`)
  if(cache.size>=96)cache.delete(cache.keys().next().value!)
  cache.set(key, { at: now, tools: found })
  return found
}
export const clearMcpCache = () => cache.clear()

/** MCP tool results are untrusted: text only, clipped, and wrapped as data for the caller */
export async function callServerTool(cfg: McpServerCfg, tool: string, args: unknown, fetchImpl: typeof fetch = fetch, expectedContract?:string): Promise<{ text: string; isError: boolean }> {
  if(cfg.toolkit)checkArguments(args)
  // until the call itself goes out nothing can have happened there
  const notSent = (e: unknown): never => { throw new McpError(e instanceof Error ? e.message : 'could not connect') }
  const listed = await listServerTools(cfg, fetchImpl).catch(notSent)
  const selected = listed.find(t=>t.name===tool)
  if (!selected) throw new McpError(`${cfg.id}: unknown tool "${tool}"`)
  if(expectedContract && contractOf(cfg,selected)!==expectedContract) throw new McpError('The provider tool changed after review. Approve the updated action.')
  if (scopedValidated(cfg)) validateToolInput(cfg,selected,args)
  else if(expectedContract&&mailToolErrors(selected.inputSchema,args).length)throw new McpError('The reviewed provider arguments no longer match the tool schema. Nothing was sent.')
  const session = await connect(cfg, fetchImpl).catch(notSent)
  const r = (await rpc(cfg, 'tools/call', { name: tool, arguments: args ?? {} }, session, fetchImpl)) as { content?: { type: string; text?: string; uri?: string; mimeType?: string; resource?: { text?: string; uri?: string } }[]; structuredContent?: unknown; isError?: boolean }
  const parts = (r?.content ?? []).map((c) => (c.type === 'text' && c.text ? c.text : c.type === 'resource' && c.resource?.text ? c.resource.text : c.type === 'resource_link' && c.uri ? `[resource: ${c.uri}]` : c.type === 'image' || c.type === 'audio' ? `[${c.type} ${c.mimeType ?? ''} omitted]` : '')).filter(Boolean)
  // structured results are used when the server gave no text, so the model still sees the data
  if (!parts.length && r?.structuredContent !== undefined) parts.push(JSON.stringify(r.structuredContent))
  // Scoped results sometimes contain a human explanation alongside a real structured provider receipt.
  // Prefer that receipt for subsequent verification, while checking every original part for failures.
  const providerParts = [...parts]
  if (cfg.toolkit && r?.structuredContent && typeof r.structuredContent === 'object') {
    const structured = JSON.stringify(r.structuredContent)
    const v = r.structuredContent as Record<string, unknown>
    if (Object.hasOwn(v,'data') || Object.hasOwn(v,'result')) parts.splice(0,parts.length,structured)
  }
  // Host/start URLs and organizer tokens must not enter chat or its logs. Keep attendee join links.
  const publicPart=(part:string)=>{
    const toolkit=cfg.toolkit
    if(!toolkit)return part
    if(tool==='IDENTITYCHECK_RETRIEVE_ONBOARDING_STATUS')return identityCheckStatusResult(part)
    const media=VIDEO_TOOLKITS.has(toolkit)||CALLING_TOOLKITS.has(toolkit)||COACHING_TOOLKITS.has(toolkit)||toolkit==='otter_ai_mcp'
    const privateData=PROSPECTING_TOOLKITS.has(toolkit)||QUALITY_TOOLKITS.has(toolkit)||LEGAL_TOOLKITS.has(toolkit)||PAYMENT_TOOLKITS.has(toolkit)||toolkit==='adobe_acrobat_sign'||toolkit==='gainsight_mcp'
    const strip=(key:string,val:unknown)=>{
      const k=key.replace(/[_-]/g,'')
      if(protectedCredentialField(k)||media&&/^(starturl|hosturl|hostkey|zak)$/i.test(k))return '[redacted protected credential]'
      if(media&&/^(recordingurl|recordingdownloadurl|recordingcontenturi|recording|voicemailurl|voicemaildownloadurl|audiourl|videourl|mediaurl|signedurl|downloadurl)$/i.test(k))return '[redacted protected artifact]'
      if(toolkit==='adobe_acrobat_sign'&&/^(signingurl|signingurls|signatureurl|esignurl|signurl|viewurl|documenturl|downloadurl|combineddocumenturl|accessurl|url|link|password)$/i.test(k))return '[redacted protected signature or document link]'
      if(privateData&&/^(personalemails?|personalphones?|personalphonenumber|homeaddress|residentialaddress|homephone|privateemail|privatenumber|birthdate|dateofbirth|dob|age|gender|race|ethnicity|religion|politicalaffiliation|sexualorientation|health|medical|disability|ssn|nationalid|passport|biometric|criminalhistory|governmentid|identitydocument|documentimage|cardnumber|cvv|cvc|bankaccountnumber|routingnumber|paymentmethodtoken|nationalinsurancenumber|socialsecuritynumber|driverlicense|cardsecuritycode)$/i.test(k))return '[redacted sensitive personal field]'
      if(PAYMENT_TOOLKITS.has(toolkit)&&/^(token|paymentmethod|paymentsource|paymentmethoddetails|card|bankaccount|cardholdername|accountnumber|cardfingerprint|bankroutingnumber)$/i.test(k))return '[redacted payment credential details]'
      if(PROSPECTING_TOOLKITS.has(toolkit)&&/^(mobilephone|mobilephonenumber|personalemailaddress)$/i.test(k))return '[redacted non-business contact]'
      if(PROSPECTING_TOOLKITS.has(toolkit)&&/email/i.test(k)&&typeof val==='string'&&/@(?:gmail|googlemail|hotmail|outlook|live|yahoo|icloud|aol|protonmail|proton|gmx)\./i.test(val))return '[redacted personal email]'
      return val
    }
    try{return JSON.stringify(JSON.parse(part),strip)}catch{
      // A provider response that cannot be parsed as JSON cannot be safely field-redacted.
      // Do not invent a result or leak unstructured private business/payment records to chat.
      if(privateData)return '[Provider returned unstructured data; details withheld because sensitive fields cannot be safely classified. Check actual provider record/status.]'
      return part.replace(/https?:\/\/[^\s"'<>]+[?&]zak=[^\s"'<>]+/gi,'[redacted organizer credential]')
    }
  }
  const text = parts.map(publicPart).join('\n').slice(0, MAX_RESULT)
  if(cfg.toolkit&&!text&&!r?.isError)throw new McpError('The app returned no receipt.',true)
  let failed=r?.isError===true
  if(cfg.toolkit){
    const bad=(v:unknown)=>!!v&&typeof v==='object'&&('successful' in v&&v.successful===false||'success' in v&&v.success===false||'error' in v&&!!v.error)
    const providerFailure=(v:unknown):boolean=>bad(v)||(scopedValidated(cfg)&&!!v&&typeof v==='object'&&'data' in v&&bad(v.data))
    failed=failed||providerFailure(r?.structuredContent)||providerParts.some(p=>{try{return providerFailure(JSON.parse(p))}catch{return false}})
  }
  return {text,isError:failed}
}

export const McpBody = z.discriminatedUnion('op', [
  z.object({ op: z.literal('tools'),toolkit:z.string().regex(/^[a-z0-9_]{1,70}$/).optional(), workspaceId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/) }).strict(),
  z.object({ op: z.literal('call'), workspaceId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/), server: z.string().max(30), tool: z.string().max(200), arguments: z.record(z.string(), z.unknown()).default({}), discussOnly: z.boolean().optional(), recordBinding:RecordProviderBinding.optional() }).strict(),
])
export type McpBody = z.infer<typeof McpBody>

const limiter = new RateLimiter(30, 60_000)
interface McpOptions { servers?: McpServerCfg[]; fetchImpl?: typeof fetch; configErrors?: string[]; requireReceipt?:(r:{text:string;isError:boolean})=>boolean }

/** what an external call would send, for the person to approve; a read-only tool needs no approval. Never calls the tool. */
export async function previewMcp(ctx: CrmCtx, body: Extract<McpBody, { op: 'call' }>, o: McpOptions = {}): Promise<PreviewResult<Record<string, unknown>>> {
  const r = await handleMcp(ctx, body, { ...o, previewOnly: true })
  if (!r.needsConfirmation) return { kind: 'free' }
  const toolkit = typeof r.toolkit === 'string' ? r.toolkit : undefined
  const provider = toolkit ? (apps.find(a=>a.slug===toolkit)?.name ?? toolkit) : body.server
  const removal = toolkit ? removalPreview(body.tool) : undefined
  const summary = removal ? `${removal.rows[0].after} on ${provider}: ${body.tool}` : `Run “${body.tool}” on ${provider} (${toolkit ? 'MCP connected account' : 'configured MCP server'})`
  return { kind: 'approve', preview: { title: summary, ...(typeof r.toolContract==='string'?{toolContract:r.toolContract}:{}), items: [{ id: 's1', tool: `${body.server}.${body.tool}`, summary, destructive: !!removal, external: true, ...(body.recordBinding?{recordId:body.recordBinding.recordId}:{}), changes: [...(removal?.rows ?? []),{label:'Provider',before:'',after:`${provider} · MCP`},{label:'Connection',before:'',after:body.server},...(body.recordBinding?[{label:'CRM record',before:'',after:body.recordBinding.moduleId+'/'+body.recordBinding.recordId},{label:'Verified recipient',before:'',after:body.recordBinding.recipient}]:[]),...Object.entries(body.arguments).map(([label, v]) => ({ label, before: '', after: typeof v === 'string' ? v : JSON.stringify(v) }))] }] } }
}

/** `approved` is set only by the turn, after it verified the person's token for exactly this call */
export async function handleMcp(ctx: CrmCtx, body: McpBody, o: McpOptions & { approved?: boolean; previewOnly?: boolean; approvalId?:string; approvedContract?:string } = {}): Promise<Record<string, unknown>> {
  if (!limiter.take(ctx.userId, `genius-mcp:${body.op}`)) throw new ApiError(429, 'rate_limited', 'You are sending requests too quickly. Wait a few seconds and try again.', { details: {} })
  const ws = (await ctx.repo.listWorkspaces()).find((w) => w.id === body.workspaceId)
  if (!ws) throw new ApiError(404, 'workspace_not_found', 'That workspace does not exist or you are not a member.', { details: {} })
  const perms = ws.permissions ?? []
  const detailed = o.servers ? { servers: o.servers, errors: o.configErrors ?? [] } : configuredServersDetailed()
  const servers = detailed.servers
  const f = o.fetchImpl ?? fetch
  if (body.op === 'tools') {
    if (!perms.includes('records.read')) return { ok: true, servers: [], tools: [], errors: ['you do not have permission to use external tools in this workspace'], configured: servers.length }
    if(body.toolkit&&!o.servers)servers.splice(0,servers.length,...await composioServers(ctx,ws.id,f,[body.toolkit]))
    const out = await Promise.all(servers.map(async (s) => { try { return { server: s.id, tools: await listServerTools(s, f) } } catch (e) { return { server: s.id, tools: [] as McpToolDescriptor[], error: e instanceof Error ? e.message : 'failed' } } }))
    // one list for DevTools: every tool, and every reason something is missing (bad secret, unreachable server, bad tool list)
    const errors = [...detailed.errors.filter((e) => !((servers.length||hasComposio()) && e.includes('is not set'))), ...out.flatMap((x) => ('error' in x && x.error ? [x.error] : []))]
    const tools = out.flatMap((x) => x.tools.map((t) => ({ server: x.server, name: t.name, readOnly: t.annotations?.readOnlyHint === true, description: t.description ?? '' })))
    return { ok: true, servers: out, tools, errors, configured: servers.length }
  }
  if(!o.servers && body.server.startsWith('cp_')){
    if(!perms.includes('records.read'))throw new ApiError(403,'forbidden','Workspace access required.')
    checkArguments(body.arguments)
    servers.splice(0,servers.length,...await composioServers(ctx,ws.id,f,[],body.server))
  }
  const cfg = servers.find((s) => s.id === body.server)
  if (!cfg) throw new ApiError(404, 'mcp_server_unknown', 'That tool server is not configured.', { details: {} })
  if(o.requireReceipt&&!cfg.toolkit)throw new ApiError(403,'chain_not_allowed','Connected-app continuation requires a verified connected account. Nothing was sent.')
  const strictContract=scopedValidated(cfg)||!!o.requireReceipt
  if(!scopedValidated(cfg)&&body.tool.length>80)throw new ApiError(400,'unsupported_tool','This tool name exceeds the supported limit.')
  const listed = (await listServerTools(cfg, f, Date.now(), strictContract && (o.previewOnly === true || o.approved === true))).find((t) => t.name === body.tool)
  if (!listed) throw new ApiError(404, 'mcp_tool_unknown', 'That tool does not exist on the server.', { details: {} })
  const write = listed.annotations?.readOnlyHint !== true
  if(body.recordBinding) await validateRecordProviderBinding(ctx,ws.id,scopedValidated(cfg)?cfg.toolkit:undefined,body.tool,body.arguments,body.recordBinding,write)
  const toolContract = strictContract ? contractOf(cfg,listed) : undefined
  if (scopedValidated(cfg)) {
    if (!modelCompatibleTool(listed)) throw new ApiError(409,'unsupported_tool_schema','This tool is found in the provider catalog but its schema cannot be offered to Genius.')
    validateToolInput(cfg,listed,body.arguments)
  }else if(o.requireReceipt){const errors=mailToolErrors(listed.inputSchema,body.arguments);if(errors.length)throw new ApiError(422,'needs_clarification','The provider input does not match the reviewed schema. Nothing was sent.',{details:{errors}})}
  if (write) {
    if (body.discussOnly) throw new ApiError(403, 'discuss_only', 'Discuss Only is on: external actions are blocked. Nothing was run.', { details: {} })
    if (!perms.includes('schema.manage')) throw new ApiError(403, 'forbidden', 'You do not have permission to run external actions. Nothing was run.', { details: {} })
    // removing (or restoring) in an app also needs the matching record right, checked at preview and again at dispatch
    const removal = cfg.toolkit ? removalContract(body.tool) : undefined
    if (removal && !perms.includes(removal.permission)) throw new ApiError(403, 'forbidden', `You do not have permission to ${removal.effect === 'restore' ? 'restore' : removal.effect === 'permanent_delete' ? 'permanently delete' : 'remove'} items in connected apps (${removal.permission}). Nothing was run.`, { details: {} })
    if (removal) { const errors = removalInputErrors(body.tool, body.arguments); if (errors.length) throw new ApiError(422, 'needs_clarification', `${errors.join(' ')} Nothing was run.`, { details: { errors } }) }
    const missing = scopedValidated(cfg)?[]:missingArgs(listed.inputSchema, body.arguments)
    if (missing.length) throw new ApiError(422, 'needs_clarification', `“${body.tool}” also needs: ${missing.join(', ')}. Nothing was run.`, { details: { missing } })
    if (!o.approved || o.previewOnly) return { ok: false, needsConfirmation: true, ...(cfg.toolkit ? {toolkit:cfg.toolkit}:{}), ...(toolContract ? {toolContract}:{}), message: `${body.server}.${body.tool} can change things outside Genius. Confirm to run it.` }
  } else if (!perms.includes('records.read')) throw new ApiError(403, 'forbidden', 'You do not have permission to use this tool.', { details: {} })
  if (o.previewOnly) return { ok: true, write }
  if (write && toolContract && o.approvedContract!==toolContract) throw new ApiError(409,'approval_stale','The tool contract changed or was not reviewed. Approve a new preview. Nothing was sent.')
  const failed = (error: string, unsure = false) => ({ steps: [{ id: 's1', status: 'failed', error, ...(unsure ? { unsure: true } : {}) }] })
  const paymentWrite=write&&!!cfg.toolkit&&PAYMENT_TOOLKITS.has(cfg.toolkit)&&documentedPaymentWrites.has(body.tool)
  const contactBatch=write&&cfg.toolkit==='hubspot'&&body.tool==='HUBSPOT_CREATE_CONTACTS'
  const finish=write&&cfg.toolkit?await claimWrite(ctx,ws.id,cfg.toolkit,body.tool,o.approvalId,body.recordBinding,!!o.requireReceipt||paymentWrite||contactBatch):undefined
  let r: { text: string; isError: boolean }
  try { r = await callServerTool(cfg, body.tool, body.arguments, f, toolContract) } catch (e) {
    await finish?.(e instanceof McpError&&!e.unsure?'failed':'unknown')
    if (!(e instanceof McpError)) throw e
    const unsure = write && e.unsure
    const message = unsure ? `${e.message}. The outside service did not confirm this, so it may or may not have happened. Check there before you ask for it again.` : `${e.message}. Nothing was run.`
    return { ok: false, write, isError: true, message, ...failed(message, unsure) }
  }
  let batchAccepted=false
  if(contactBatch)try{batchAccepted=hubspotContactsAccepted(body.arguments,JSON.parse(r.text))}catch{}
  const state=contactBatch&&(r.isError||!batchAccepted)?'unknown':r.isError?'failed':(body.recordBinding&&!recordProviderAccepted(body.tool,r.text,body.arguments)||paymentWrite&&!paymentWriteAccepted(body.tool,body.arguments,r.text)||o.requireReceipt&&!o.requireReceipt(r))?'unknown':'accepted'
  const persisted=await finish?.(state)
  if((body.recordBinding||o.requireReceipt||paymentWrite||contactBatch)&&(state==='unknown'||!persisted)) {const message=contactBatch?'HubSpot did not confirm every requested contact in this batch. Some records may have been created. Check Contacts before retrying; I did not submit the batch again.':paymentWrite?'The payment app did not return a verifiable creation receipt or the receipt could not be saved. Check the provider before retrying; no payment or invoice delivery is confirmed.':'The provider did not return a verifiable acceptance or the receipt could not be saved. Check the connected app before retrying; delivery is not confirmed.';return {ok:false,write,isError:true,message,...failed(message,true)}}
  if (r.isError && scopedValidated(cfg)) {
    const reason = explainFailure(r.text)
    return {ok:false,write,isError:true,message:reason,...failed(reason)}
  }
  return { ok: !r.isError, write, result: asData(`${body.server}.${body.tool}`, r.text), isError: r.isError, ...(r.isError ? failed(`${body.server} reported an error: ${r.text.slice(0, 300) || 'no reason given'}`) : {}) }
}


// Streamable HTTP can leave the connection open after its first result.
async function readSse(response:Response):Promise<Rpc|undefined>{
 const r=response.body?.getReader()
 if(!r)return
 let rest='',bytes=0
 const decoder=new TextDecoder()
 try{
 while(true){
 const {value,done}=await r.read()
 bytes+=value?.length??0
 if(bytes>2000000)throw new McpError('Response too large',true)
 rest+=decoder.decode(value,{stream:!done})
 const events=rest.split(/\r?\n\r?\n/)
 rest=done?'':events.pop()??''
 for(const event of events){
 const lines=event.split(/\r?\n/).filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trim())
 for(const data of [lines.join('\n'),...lines]){
 try{const msg=JSON.parse(data) as Rpc;if(msg?.id===1)return msg}catch{}
 }
 }
 if(done)return
 }
 }finally{void r.cancel().catch(()=>{})}
}

/** Keep schedule-specific guidance next to discovered tools, without altering Genius's general router or approval gate. */
function toolDescription(cfg:McpServerCfg,t:McpToolDescriptor):string {
  const base=t.description??t.name
  if(cfg.toolkit&&PROSPECTING_TOOLKITS.has(cfg.toolkit))return base+prospectingToolGuidance(cfg.toolkit)+(t.annotations?.readOnlyHint===true?' Read only.':' Explicit approval required.')
  if(cfg.toolkit&&QUALITY_TOOLKITS.has(cfg.toolkit))return base+qualityToolGuidance(cfg.toolkit)+(t.annotations?.readOnlyHint===true?' Read only.':' Explicit approval required.')
  if(cfg.toolkit&&ROADMAP_TOOLKITS.has(cfg.toolkit))return base+roadmapToolGuidance(cfg.toolkit)+(t.annotations?.readOnlyHint===true?' Read only.':' Explicit approval required.')
  if(cfg.toolkit&&LEGAL_TOOLKITS.has(cfg.toolkit))return base+legalToolGuidance(cfg.toolkit)+(t.annotations?.readOnlyHint===true?' Read only.':' Explicit approval required.')
  if(cfg.toolkit&&PAYMENT_TOOLKITS.has(cfg.toolkit))return base+paymentToolGuidance(cfg.toolkit)+(t.annotations?.readOnlyHint===true?' Read only.':' Explicit approval required.')
  if(cfg.toolkit&&CALLING_TOOLKITS.has(cfg.toolkit))return base+callingToolGuidance(cfg.toolkit)+(t.annotations?.readOnlyHint===true?' Read only.':' Explicit approval required.')
  if(cfg.toolkit&&MESSAGING_TOOLKITS.has(cfg.toolkit))return base+messagingToolGuidance(cfg.toolkit)+(t.annotations?.readOnlyHint===true?' Read only.':' Explicit approval required.')
  if(cfg.toolkit&&COACHING_TOOLKITS.has(cfg.toolkit))return base+coachingToolGuidance(cfg.toolkit)+(t.annotations?.readOnlyHint===true?' Read only.':' Explicit approval required.')
  if(cfg.toolkit&&SPREADSHEET_TOOLKITS.has(cfg.toolkit))return base+spreadsheetToolGuidance(cfg.toolkit)+(t.annotations?.readOnlyHint===true?' Read only.':' Prepare exact changes for explicit approval.')
  if(cfg.toolkit&&FILE_TOOLKITS.has(cfg.toolkit))return base+fileToolGuidance(cfg.toolkit)+(t.annotations?.readOnlyHint===true?' Read only.':' Prepare exact changes for explicit approval.')
  if(cfg.toolkit&&VIDEO_TOOLKITS.has(cfg.toolkit)){
    const note=cfg.toolkit==='googlemeet'?' A Meet space URI is not a calendar invitation or a joined meeting.':cfg.toolkit==='webex'?' This toolkit supports messaging and rooms, not meeting scheduling. Never imply a room or message creates a meeting.':' Provider acceptance and a join URL do not establish that attendees joined or invitations were delivered.'
    return base+(t.annotations?.readOnlyHint===true?' Use actual provider records and account scopes; no inferred availability.':' Prepare the exact requested action for explicit approval; give precise time and zone when required. No automatic joins, recording changes or duplicate retries.')+note
  }
  if(!cfg.toolkit||!CALENDAR_TOOLKITS.has(cfg.toolkit))return base
  return t.annotations?.readOnlyHint===true
    ? base+' Use only the actual provider response for availability or booking status; absence of a result is not proof a slot is free.'
    : base+' Prepare only the user-requested booking/change for explicit approval. For availability-dependent actions, first read the relevant actual provider slots or event records when supported. Use exact identifiers, date/time and timezone; ask when ambiguous. Never say a booking is confirmed before the provider accepts the approved action.'
}

export async function mcpForAsk(ctx:CrmCtx,workspaceId:string,o:McpOptions & {message?:string;proposeWrites?:boolean;wanted?:string[]}={}):Promise<import('./assistant').AskMcp|undefined>{
 const message=o.message??''
 const named=o.wanted??integrationNames(message)
 const wanted=hasComposio()?named:[]
 const configured=o.servers??(o.wanted===undefined?configuredServers():[])
 if(o.wanted?.length&&!hasComposio()&&!o.servers)throw new ApiError(409,'not_connected','The selected MCP account is not configured. Nothing was changed.')
 if(!wanted.length&&!configured.length){
 if(!o.servers&&named.some(n=>!['zoom','googlemeet','resend','whatsapp','whop'].includes(n)))throw new ApiError(409,'not_connected','Connect the requested app in Integrations → Genius MCP first. Nothing was changed.')
 return undefined
 }
 const ws=(await ctx.repo.listWorkspaces()).find(w=>w.id===workspaceId)
 if(!ws?.permissions?.includes('records.read'))return undefined
 const f=o.fetchImpl??fetch
 const servers=wanted.length?await composioServers(ctx,workspaceId,f,wanted):configured
 const tools:import('./assistant').AskMcp['tools']=[]
 const pool:{s:McpServerCfg;t:McpToolDescriptor}[]=[]
 for(const s of servers){
 try{
 const listed=(await listServerTools(s,f)).filter(t=>(t.annotations?.readOnlyHint===true||(o.proposeWrites&&ws.permissions?.includes('schema.manage')&&(!removalContract(t.name)||ws.permissions.includes(removalContract(t.name)!.permission)))) && (!scopedValidated(s)||modelCompatibleTool(t)))

 if(s.toolkit)for(const t of listed)pool.push({s,t})
 const relevant=s.toolkit?rankTools(listed,message).filter(r=>r.score>0).slice(0,initialToolLimit(servers.length)).map(r=>r.tool):listed
 if(s.toolkit&&!listed.length)throw new ApiError(409,'no_tools','No permitted tools for '+s.toolkit+'. Test the connection in Integrations → Genius MCP.')
 for(const t of relevant){
 const fn=(s.toolkit?'cp'+tools.length+'_'+t.name:'mcp_'+s.id+'_'+t.name).replace(/[^A-Za-z0-9_]/g,'_').slice(0,64)
 if(tools.some(t=>t.fn===fn))continue
 tools.push({fn,server:s.id,tool:t.name,description:toolDescription(s,t),inputSchema:scopedValidated(s)?mailModelSchema(t.inputSchema)??t.inputSchema:t.inputSchema,...(t.annotations?.readOnlyHint===true?{}:{write:true})})
 }
 }catch(e){if(s.toolkit)throw e instanceof ApiError?e:new ApiError(502,'mcp_unavailable','Could not load tools for '+s.toolkit+'. Test the connection in Integrations.')}
 }
 if(!tools.length&&!pool.length)return undefined
 return {tools,scoped:!!wanted.length,
 // the person's words only pick the first 40 tools; this lets the model look through the app's whole list by what it wants to do
 search:pool.length?async(query:string)=>{
  const prepared=prepareToolQuery(query)
  const explicit=pickedApps(query)
  const named=explicit.length?explicit:integrationNames(query)
  const exact=pool.filter(p=>prepared.exact.has(p.t.name.toUpperCase()))
  const requestedExact=exact.length>0||exactToolId(query)
  // Never answer a specific but unavailable tool ID or app with a different action/account.
  const scope=requestedExact?explicit:named
  const scopedPool=(requestedExact?exact:pool).filter(p=>!scope.length||scope.includes(p.s.toolkit??''))
  const ranked=scopedPool.map(p=>({p,score:toolRelevance(p.t,prepared)})).filter(r=>r.score>0).sort((a,b)=>b.score-a.score||a.p.t.name.localeCompare(b.p.t.name)).slice(0,12)
  const added:import('./assistant').AskMcp['tools']=[]
  for(const {p} of ranked){
   const existing=tools.find(t=>t.server===p.s.id&&t.tool===p.t.name)
   if(existing){added.push(existing);continue}
   const fn=('cp'+tools.length+'_'+p.t.name).replace(/[^A-Za-z0-9_]/g,'_').slice(0,64)
   const entry={fn,server:p.s.id,tool:p.t.name,description:toolDescription(p.s,p.t),inputSchema:scopedValidated(p.s)?mailModelSchema(p.t.inputSchema)??p.t.inputSchema:p.t.inputSchema,...(p.t.annotations?.readOnlyHint===true?{}:{write:true})}
   tools.push(entry);added.push(entry)
  }
  return added
 }:undefined,
 call:async(server,tool,args)=>{
 const cfg=servers.find(s=>s.id===server)
 if(!cfg||!tools.some(t=>t.server===server&&t.tool===tool&&!t.write))throw new McpError('This action requires approval.')
 const descriptor=(await listServerTools(cfg,f)).find(t=>t.name===tool)
 if(!descriptor||descriptor.annotations?.readOnlyHint!==true)throw new McpError('The provider tool requires approval or is no longer available.')
 const r=await callServerTool(cfg,tool,args,f,scopedValidated(cfg)?contractOf(cfg,descriptor):undefined)
 if(r.isError)throw new McpError((cfg.toolkit??server)+'.'+tool+' failed: '+explainFailure(r.text))
 return asData(server+'.'+tool,r.text)
 }}
}

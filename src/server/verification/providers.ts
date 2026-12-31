import type { CrmCtx } from '#/server/crm/context'
import { composioServers, enabledApps, hasComposio, privateAccounts } from '#/server/genius/composio'
import { callServerTool, listServerTools } from '#/server/genius/mcp'
import { mailToolErrors } from '#/server/genius/mailToolSchema'
import { prospectingInputErrors } from '#/server/genius/prospectingToolPolicy'
import { qualityInputErrors } from '#/server/genius/qualityToolPolicy'
import { canonicalJson, sha256Hex } from '#/genius/service/sha256'

export type ConnectedVerificationProvider = 'hunter' | 'zerobounce' | 'apollo' | 'linkedin'
export type ProviderVerificationInput = { kind: 'email' | 'website' | 'company'; value: string; provider: ConnectedVerificationProvider; companyUrl?: string; accountId?: string }
export type ProviderVerificationResult = {
  status: 'verified' | 'domain_valid' | 'invalid' | 'unreachable' | 'unknown' | 'mismatch' | 'error'
  detail: string
  faviconUrl?: string
  canonicalName?: string
}

type Obj = Record<string, unknown>
const obj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)
const unknown = (detail: string): ProviderVerificationResult => ({ status: 'unknown', detail })
// Official contracts: https://docs.composio.dev/toolkits/{hunter,zerobounce,apollo,linkedin}
// Results: https://hunter.io/api-documentation
// https://www.zerobounce.net/docs/email-validation-api-quickstart/v2-validate-emails/response
// https://docs.apollo.io/reference/people-enrichment
// https://learn.microsoft.com/en-us/linkedin/marketing/community-management/organizations/organization-lookup-api
const toolIds: Readonly<Record<ConnectedVerificationProvider, string>> = {
  hunter: 'HUNTER_EMAIL_VERIFIER',
  zerobounce: 'ZEROBOUNCE_VALIDATE_EMAIL',
  apollo: 'APOLLO_PEOPLE_ENRICHMENT',
  linkedin: 'LINKEDIN_GET_COMPANY_INFO',
}

const emailLike = (s: string) => s.length <= 254 && /^[^\s@]+@(?:[a-z\d-]+\.)+[a-z\d-]+$/i.test(s)
const canonicalEmail = (s: string) => { const at = s.lastIndexOf('@'); return s.slice(0, at) + s.slice(at).toLowerCase() }
const sameEmail = (returned: unknown, expected: string) => typeof returned === 'string' && canonicalEmail(returned.trim()) === canonicalEmail(expected)
const normalizedName = (name: string) => name.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()

// Only exact provider identities, never fuzzy company search or name-only enrichment.
function linkedinIdentity(url: string | undefined): string | undefined {
  if (!url || url.length > 300) return
  const exact = /^(?:urn:li:organization:)?([1-9][0-9]{0,14})$/.exec(url)
  if (exact) return exact[1]
  try {
    const u = new URL(url)
    if (u.protocol !== 'https:' || !['linkedin.com', 'www.linkedin.com'].includes(u.hostname) || u.username || u.password || u.port || u.search || u.hash) return
    return /^\/company\/([1-9][0-9]{0,14})\/?$/.exec(u.pathname)?.[1]
  } catch { return }
}

// Composio's response is untrusted. Unwrap only known JSON envelopes, never
// recursively search for a "verified" string or accept success as verification.
function resultData(text: string): Obj | undefined {
  try {
    const parsed: unknown = JSON.parse(text)
    if (!obj(parsed) || parsed.success === false || parsed.successful === false || parsed.error || parsed.errors) return
    const data = obj(parsed.data) ? parsed.data : parsed
    if (data.success === false || data.successful === false || data.error || data.errors) return
    return data
  } catch { return }
}

function emailResult(text: string, provider: ConnectedVerificationProvider, email: string): ProviderVerificationResult {
  const wrapped = resultData(text)
  if (!wrapped) return unknown('The verifier returned no usable result.')
  const data = provider === 'hunter' && obj(wrapped.data) ? wrapped.data : wrapped
  if (data.success === false || data.successful === false || data.error || data.errors) return unknown('The verifier returned an incomplete result.')
  if (provider === 'apollo') {
    const person = obj(data.person) ? data.person : undefined
    if (!person || !sameEmail(person.email, email)) return unknown('Apollo did not return an exact matching email.')
    return person.email_status === 'verified'
      ? { status: 'verified', detail: 'Apollo explicitly reports this exact business email as verified.' }
      : unknown('Apollo enrichment does not establish a verified mailbox.')
  }
  if (!sameEmail(provider === 'hunter' ? data.email : data.address, email)) return unknown('The verifier did not return the exact requested email.')
  if (provider === 'hunter') {
    if (data.status === 'valid' && (data.result === undefined || data.result === 'deliverable') && data.accept_all !== true && data.disposable !== true && data.block !== true)
      return { status: 'verified', detail: 'Hunter explicitly reports this exact address as valid.' }
    if (data.status === 'invalid') return { status: 'invalid', detail: 'Hunter reports this exact address as invalid.' }
    return unknown('Hunter did not confirm a deliverable mailbox.')
  }
  if (data.status === 'valid' && !data.sub_status)
    return { status: 'verified', detail: 'ZeroBounce explicitly reports this exact address as valid.' }
  if (data.status === 'invalid') return { status: 'invalid', detail: 'ZeroBounce reports this exact address as invalid.' }
  return unknown('ZeroBounce did not confirm a deliverable mailbox.')
}

function companyResult(text: string, id: string, expected: string): ProviderVerificationResult {
  const data = resultData(text)
  if (!data) return unknown('LinkedIn returned no usable organization.')
  const org = obj(data.organization) ? data.organization : data
  if (String(org.id ?? '') !== id) return unknown('LinkedIn did not return the exact requested organization.')
  const name = typeof org.localizedName === 'string' ? org.localizedName : typeof org.localized_name === 'string' ? org.localized_name : undefined
  if (!name || name.length > 250 || !name.trim() || /[\x00-\x1f\x7f]/.test(name)) return unknown('LinkedIn did not return a usable organization name.')
  const canonicalName = name.trim()
  return normalizedName(canonicalName) === normalizedName(expected)
    ? { status: 'verified', detail: 'The exact LinkedIn organization ID and company name match.', canonicalName }
    : { status: 'mismatch', detail: 'The LinkedIn organization name does not match this CRM record.', canonicalName }
}

// Settings display only currently connected, individually scoped, unambiguous accounts.
// The server ID is already an opaque, actor/workspace/connection-bound hash; no raw
// Composio account ID is exposed. Persist it with the opt-in to detect reconnects.
export async function connectedVerificationAccounts(ctx: CrmCtx, workspaceId: string, opts?: { fetchImpl?: typeof fetch }): Promise<Array<{ provider: ConnectedVerificationProvider; accountId: string }>> {
  if (!ctx.userId || !workspaceId || !hasComposio()) return []
  try {
    const ws = (await ctx.repo.listWorkspaces()).find(w => w.id === workspaceId)
    if (!ws?.permissions?.includes('records.read')) return []
    const accounts = await privateAccounts(ctx, workspaceId, opts?.fetchImpl ?? fetch)
    const enabled = enabledApps()
    return (Object.keys(toolIds) as ConnectedVerificationProvider[]).flatMap(provider => {
      const matches = accounts.filter(a => a.slug === provider)
      return enabled.includes(provider) && matches.length === 1 ? [{ provider, accountId: matches[0].server }] : []
    })
  } catch { return [] }
}

export async function connectedVerificationProviders(ctx: CrmCtx, workspaceId: string, opts?: { fetchImpl?: typeof fetch }): Promise<ConnectedVerificationProvider[]> {
  return (await connectedVerificationAccounts(ctx, workspaceId, opts)).map(a => a.provider)
}

/**
 * Internal, narrow verification capability only. Caller must first persist user
 * authorization and reserve one provider check in the workspace budget.
 * No generic tool selection, fallback, discovery by person, writes or retries.
 */
export async function providerVerify(ctx: CrmCtx, workspaceId: string, input: ProviderVerificationInput, opts?: { fetchImpl?: typeof fetch }): Promise<ProviderVerificationResult> {
  try {
    if (!ctx.userId || !workspaceId || !Object.hasOwn(toolIds, input.provider)) return unknown('This verifier is unavailable.')
    const workspace = (await ctx.repo.listWorkspaces()).find(w => w.id === workspaceId)
    if (!workspace?.permissions?.includes('records.read')) return { status: 'error', detail: 'Workspace access is required.' }
    const f = opts?.fetchImpl ?? fetch
    const tool = toolIds[input.provider]
    const isCompany = input.provider === 'linkedin'
    let args: Obj
    let id: string | undefined
    if (isCompany) {
      if (input.kind !== 'company' || !input.value.trim() || input.value.length > 250) return unknown('A company name is required.')
      id = linkedinIdentity(input.companyUrl)
      if (!id) return unknown('LinkedIn requires a numeric company page ID or numeric company URL in the LinkedIn field. Keep the actual company name in Company Name; a vanity URL or name alone cannot be verified safely.')
      args = { organization_id: id }
    } else {
      if (input.kind !== 'email' || !emailLike(input.value)) return unknown('A valid email address is required for this verifier.')
      args = { email: input.value }
      // Never request personal or mobile contact data from Apollo.
      if (input.provider === 'apollo') {
        if (input.value.toLowerCase() === 'email_not_unlocked@domain.com') return unknown('Apollo placeholder addresses cannot be verified.')
        Object.assign(args, { reveal_personal_emails: false, reveal_phone_number: false })
      }
    }

    // Recheck the current API contract and existing provider-specific restrictions.
    const errors = input.provider === 'zerobounce' ? qualityInputErrors(tool, args) : prospectingInputErrors(tool, args)
    if (errors.length) return unknown('This target is outside the permitted verification scope.')
    if (input.accountId !== undefined) {
      const accounts = await connectedVerificationAccounts(ctx, workspaceId, { fetchImpl: f })
      if (!accounts.some(a => a.provider === input.provider && a.accountId === input.accountId))
        return unknown('The opted-in verification account changed. Reconfirm your provider.')
    }
    const servers = await composioServers(ctx, workspaceId, f, [input.provider])
    if (servers.length !== 1 || servers[0].toolkit !== input.provider) return unknown('Connect exactly one account for this verification provider.')
    if (input.accountId !== undefined && servers[0].id !== input.accountId)
      return unknown('The opted-in verification account changed. Reconfirm your provider.')
    const server = { ...servers[0], allow: [tool] }
    const descriptor = (await listServerTools(server, f, Date.now(), true)).find(t => t.name === tool)
    if (!descriptor) return unknown('The connected account does not provide this verification action.')
    if (!obj(descriptor.inputSchema) || !obj(descriptor.inputSchema.properties)) return unknown('The provider verification schema is unavailable.')
    const props = descriptor.inputSchema.properties
    // Older Apollo contracts omit the two optional reveal switches; omission defaults
    // to false in the documented match endpoint. Never send unsupported keys.
    if (input.provider === 'apollo') {
      if (!Object.hasOwn(props, 'reveal_personal_emails')) delete args.reveal_personal_emails
      if (!Object.hasOwn(props, 'reveal_phone_number')) delete args.reveal_phone_number
    }
    if (isCompany && id && obj(props.organization_id) && ['number', 'integer'].includes(String(props.organization_id.type)))
      args.organization_id = Number(id)
    if (!Object.keys(args).every(k => Object.hasOwn(props, k)) || mailToolErrors(descriptor.inputSchema, args).length)
      return unknown('The current provider schema cannot verify this exact target safely.')
    const contract = sha256Hex(canonicalJson([server.id, server.toolkit, descriptor.name, descriptor.version ?? null, descriptor.inputSchema, descriptor.annotations?.readOnlyHint === true]))
    const result = await callServerTool(server, tool, args, f, contract)
    if (result.isError) return { status: 'error', detail: 'The connected provider rejected the verification. Check account permissions or credits.' }
    return isCompany && id ? companyResult(result.text, id, input.value) : emailResult(result.text, input.provider, input.value)
  } catch {
    // Do not return account identifiers, credentials, provider payloads, or
    // remote error strings to the CRM UI.
    return { status: 'error', detail: 'The connected verification provider is unavailable or its account is ambiguous.' }
  }
}

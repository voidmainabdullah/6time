import { describe, it, expect, vi } from 'vitest'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { gunzipSync, gzipSync } from 'node:zlib'
import { resolve } from 'node:path'
import type { CrmCtx } from '#/server/crm/context'
import { ROLE_PERMISSIONS } from '#/lib/crm/permissions'
import { apps } from '#/genius/integrations'
import { connections, fingerprint, ownerId } from '#/server/genius/composio'
import { directTool, providerToolId, safeRead } from '#/server/genius/externalPolicy'
import { clearMcpCache, handleMcp, mcpForAsk, modelCompatibleTool, previewMcp } from '#/server/genius/mcp'
import { mailToolErrors } from '#/server/genius/mailToolSchema'
import { ConfirmationAuthority, previewHash } from '#/genius/turn/confirmation'
import { MemoryIdempotency } from '#/genius/turn/idempotency'
import { FakeDb } from './fakeSupabase'
import { reviewedExample } from './tools/composioAuditArgs'

// Opt-in exhaustive synthetic audit over a pinned public documentation snapshot. Never contact any provider.
// COMPOSIO_DOC_AUDIT=1 ./node_modules/.bin/vitest run tests/genius-composio-manifest-audit.test.ts
// Set COMPOSIO_DOC_AUDIT_OUT to save a gzipped machine-readable per-ID report. No credentials or actual accounts are needed.
const dbFixture = vi.hoisted(() => ({ dbs: new WeakMap<object,unknown>() }))
vi.mock('#/server/context', async (orig) => ({ ...(await orig<typeof import('#/server/context')>()), adminClient: (config:object) => dbFixture.dbs.get(config) }))

type ObjectValue = Record<string, unknown>
interface DocTool { slug: string; name?: string; description?: string; input_parameters?: unknown; tags?: unknown; is_deprecated?: unknown }
interface ProviderFile { provenance?: { slug?: string; status?: string; reconciliation?: { compactToolIds?: string[] } }; tools: DocTool[] }
interface Manifest { catalogCount?: number; providers: { slug: string; status: string; actualCount?: number; toolIds?: string[] }[] }
function normalizeManifest(value: unknown): Manifest {
  if(!obj(value))throw Error('Invalid manifest')
  if(Array.isArray(value.providers))return value as unknown as Manifest
  const rows=Array.isArray(value.records)?value.records.filter((r):r is ObjectValue=>obj(r)&&typeof r.slug==='string'&&Array.isArray(r.toolIds)):[]
  return {catalogCount:rows.length,providers:rows.map(r=>({slug:String(r.slug),status:String(r.status),actualCount:Number(r.count),toolIds:(r.toolIds as unknown[]).map(String)}))}
}
interface Descriptor { name: string; description?: string; inputSchema: ObjectValue; annotations?: { readOnlyHint?: boolean }; version: string }
const obj = (v: unknown): v is ObjectValue => !!v && typeof v === 'object' && !Array.isArray(v)
const present = (v: unknown) => v !== undefined && v !== '$undefined'
const typeSet = new Set(['string','boolean','number','integer','null','object','array'])
const docsDir = resolve(process.env.COMPOSIO_DOC_AUDIT_DIR || 'docs/composio-audit')
const schemaFixture: ObjectValue = { type:'object', properties:{ audit_value:{type:'string'} }, required:['audit_value'], additionalProperties:false }
const unavailableSchema: ObjectValue = { type:'object', $ref:'not-published-in-public-docs' }
const ws = 'composio-official-doc-audit'
function makeCtx(userId: string): CrmCtx { return {userId,config:{supabaseUrl:'https://audit-fixture.invalid',serviceRoleKey:'synthetic-fixture-only'},repo:{listWorkspaces:async()=>[{id:ws,permissions:ROLE_PERMISSIONS.owner}]}} as unknown as CrmCtx }

/** Public documentation field metadata is not live MCP JSON Schema. Convert only published structure; preserve unknowns as such. */
function documentedSchema(input: unknown): { schema: ObjectValue; coverage: 'mapped'|'partial'|'not_published' } {
  if (!obj(input)) return {schema:unavailableSchema,coverage:'not_published'}
  let partial=false, visits=0
  function descriptor(d: unknown, depth=0): ObjectValue {
    if (++visits>4000 || depth>24 || !obj(d)) { partial=true; return {} }
    const s: ObjectValue={}
    const t=d.type
    if(typeof t==='string'&&typeSet.has(t))s.type=t
    else if(Array.isArray(t)&&t.length&&t.every(x=>typeof x==='string'&&typeSet.has(x)))s.type=t
    else if(obj(d.properties))s.type='object'
    else if(obj(d.items))s.type='array'
    else if(!Array.isArray(d.enum)||!d.enum.length)partial=true
    if(typeof d.description==='string'&&present(d.description))s.description=d.description.slice(0,1000)
    if(Array.isArray(d.enum)&&d.enum.length&&d.enum.length<=200)s.enum=d.enum
    if(present(d.default))s.default=d.default
    if(present(d.example))s.examples=[d.example]
    if(obj(d.properties)) {
      const out: ObjectValue={}; const required=new Set<string>()
      for(const [k,v] of Object.entries(d.properties)) {out[k]=descriptor(v,depth+1);if(obj(v)&&v.required===true)required.add(k)}
      if(Array.isArray(d.requiredFields))for(const k of d.requiredFields)if(typeof k==='string')required.add(k)
      s.properties=out
      if(required.size)s.required=[...required]
    }
    if(obj(d.items))s.items=descriptor(d.items,depth+1)
    else if(s.type==='array') {partial=true;s.items={}}
    if(typeof d.additionalProperties==='boolean')s.additionalProperties=d.additionalProperties
    else if(obj(d.additionalProperties))s.additionalProperties=descriptor(d.additionalProperties,depth+1)
    for(const k of ['minLength','maxLength','minItems','maxItems','minimum','maximum','exclusiveMinimum','exclusiveMaximum','format','nullable'] as const)
      if(present(d[k]) && (typeof d[k]==='string'||typeof d[k]==='number'||typeof d[k]==='boolean')) s[k]=d[k]
    return s
  }
  const properties: ObjectValue={},required:string[]=[]
  for(const [k,v] of Object.entries(input)) { properties[k]=descriptor(v); if(obj(v)&&v.required===true)required.push(k) }
  return {schema:{type:'object',properties,required,additionalProperties:false},coverage:partial?'partial':'mapped'}
}

/** Pick fictional values consistent with published shape, not a provider business-data test. Optional values are omitted. */
function exampleValue(schema: unknown, key='', depth=0): unknown {
  if (!obj(schema) || depth>20) return 'audit-fixture'
  const t=Array.isArray(schema.type) ? schema.type.find(x=>x!=='null') : schema.type
  if (Array.isArray(schema.enum)&&schema.enum.length) return schema.enum.find(x=>x!==null&&!mailToolErrors(schema,x).length) ?? schema.enum[0]
  if (present(schema.default)&&schema.default!==null&&schema.default!==''&&schema.default!==false&&!mailToolErrors(schema,schema.default).length) return schema.default
  const k=key.toLowerCase().replace(/[^a-z0-9]/g,'')
  if(t==='object'){
    const properties = obj(schema.properties)?schema.properties:{}
    return Object.fromEntries((Array.isArray(schema.required)?schema.required:[]).filter((x):x is string=>typeof x==='string').map(x=>[x,exampleValue(properties[x],x,depth+1)]))
  }
  if(t==='array')return Array.from({length:Math.min(5,Math.max(1,typeof schema.minItems==='number'?schema.minItems:1))},(_,i)=>exampleValue(schema.items,`${key}${i}`,depth+1))
  if(t==='boolean')return false
  if(t==='integer'||t==='number')return Math.min(typeof schema.maximum==='number'?schema.maximum:100,Math.max(typeof schema.minimum==='number'?schema.minimum:1, typeof schema.exclusiveMinimum==='number'?schema.exclusiveMinimum+1:1))
  if(t==='null')return null
  const description=typeof schema.description==='string'?schema.description:''
  if(/phone|mobile/.test(k)||/^(?:to|from|recipient|recipientid)$/.test(k)&&/phone number|E\.164/i.test(description))return /^(?:from|caller|business|sender)/.test(k)?'+12025550102':'+12025550101'
  if(schema.format==='email'||/email|mailaddress/.test(k))return 'audit@fixture.example.org'
  if(/(?:domain|website)$/.test(k))return 'fixture.example'
  if(/^(?:range|address)$/.test(k)&&/spreadsheet|cell|A1|range/i.test(description))return 'A1'
  if(schema.format==='uri'||/url|uri/.test(k))return 'https://fixture.example.org/test'
  if(/timezone|time(?!stamp)zone/.test(k))return 'UTC'
  if(schema.format==='date-time'||/timestamp|datetime|starttime|endtime/.test(k))return /end|to(?:date|time)|until/.test(k)?'2035-01-03T12:00:00Z':'2035-01-02T12:00:00Z'
  if(schema.format==='time')return '12:00:00'
  if(schema.format==='date'||/date$/.test(k))return /end|todate|until/.test(k)?'2035-01-03':'2035-01-02'
  if(/phone|mobile/.test(k))return '+12025550123'
  if(/currency/.test(k))return 'USD'
  if(k==='userid'||k==='useremail')return 'me'
  if(k==='calendarid')return 'primary'
  if(/labelid/.test(k))return 'Label_12'
  if(/messageid|threadid/.test(k))return '1a2b3c4d5e6f7890'
  if(/regioncode|countrycode/.test(k))return 'US'
  if(k==='output')return 'json'
  const sample='audit-fixture'
  return sample.padEnd(Math.min(2000,typeof schema.minLength==='number'?schema.minLength:sample.length),'x').slice(0,typeof schema.maxLength==='number'?schema.maxLength:2000)
}
function docHint(tool:DocTool) {
  const tags=new Set(Array.isArray(tool.tags)?tool.tags.filter(t=>typeof t==='string').map(t=>t.toLowerCase()):[])
  if(tags.has('readonlyhint')&&!tags.has('destructivehint')&&!tags.has('createhint')&&!tags.has('updatehint'))return true
  if(tags.has('destructivehint')||tags.has('createhint')||tags.has('updatehint'))return false
  return undefined
}
const descriptor=(t:DocTool,schema:ObjectValue):Descriptor=>({name:t.slug,description:t.description??t.name??'',inputSchema:schema,annotations:{readOnlyHint:docHint(t)},version:'public-doc-synthetic-v1'})

/** Every fetch goes through this closed fake; it asserts the real tool-router account pin and never forwards traffic. */
async function fakeSession(ctx:CrmCtx, slug:string, descriptors:Descriptor[]) {
  const owner=await ownerId(ctx,ws), account='ca_audit_'+slug, auth='ac_audit_'+slug
  const server='cp_'+(await fingerprint(JSON.stringify([owner,slug,account]))).slice(0,26)
  let dispatches=0, pages=0, sessions=0
  const names = new Set(descriptors.map(t=>t.name))
  const fake:typeof fetch=async(input,init)=>{
    const url=new URL(String(input)),raw=init?.body?JSON.parse(String(init.body)):{}
    if(url.hostname==='backend.composio.dev'&&url.pathname.endsWith('/connected_accounts')){
      if(url.searchParams.get('user_ids')!==owner||url.searchParams.get('account_type')!=='PRIVATE')throw Error('Wrong Composio owner or scope in fixture')
      return Response.json({items:[{id:account,user_id:owner,status:'ACTIVE',toolkit:{slug},auth_config:{id:auth}},{id:'ca_outside',user_id:'another-tenant',status:'ACTIVE',toolkit:{slug}}]})
    }
    if(url.hostname==='backend.composio.dev'&&url.pathname.endsWith('/tool_router/session')){
      if(raw.user_id!==owner||JSON.stringify(raw.connected_accounts?.[slug])!==JSON.stringify([account])||raw.auth_configs?.[slug]!==auth||raw.instant!==false||raw.manage_connections?.enable!==false)throw Error('Wrong authenticated account selected in fixture')
      sessions++;return Response.json({session_id:'trs_manifest_audit',mcp:{url:'https://mcp.composio.dev/audit/'+slug}})
    }
    if(url.hostname!=='mcp.composio.dev'||url.pathname!=='/audit/'+slug)throw Error('Disallowed audit network destination')
    const rpc=(result:unknown)=>Response.json({jsonrpc:'2.0',id:raw.id??1,result})
    if(raw.method==='initialize')return rpc({})
    if(raw.method==='notifications/initialized')return new Response(null,{status:202})
    if(raw.method==='tools/list'){
      pages++;const off=raw.params?.cursor?Number(raw.params.cursor):0
      return rpc({tools:descriptors.slice(off,off+75),...(off+75<descriptors.length?{nextCursor:String(off+75)}:{})})
    }
    if(raw.method==='tools/call'){
      if(!names.has(raw.params?.name))throw Error('Unknown fixture tool dispatch')
      dispatches++
      // Synthetic typed payment receipts exercise the release's exact create-only result validation, never a real provider receipt.
      const a=raw.params.arguments,t=raw.params.name
      let data:unknown={receipt:'synthetic-audit-fixture',tool_id:t}
      if(t==='STRIPE_CREATE_PAYMENT_LINK')data={id:'plink_auditfixture',object:'payment_link',active:true,currency:a.line_items?.[0]?.price_data?.currency,amount_total:a.line_items?.[0]?.price_data?.unit_amount,url:'https://buy.stripe.com/auditfixture'}
      if(t==='RAZORPAY_CREATE_PAYMENT_LINK')data={id:'plink_auditfixture',short_url:'https://rzp.io/auditfixture',status:'created',amount:a.amount,currency:a.currency,reference_id:a.reference_id,amount_paid:0,customer:a.customer,notify:{email:false,sms:false},reminder_enable:false}
      if(t==='PAYPAL_CREATE_INVOICE')data={id:'INV2-AUDIT-FIXTURE',status:'DRAFT',detail:a.detail,primary_recipients:a.primary_recipients,amount:a.items?.[0]?.unit_amount}
      return rpc({structuredContent:{successful:true,data}})
    }
    throw Error('Unexpected audit RPC '+String(raw.method))
  }
  return {server,fetch:fake,dispatches:()=>dispatches,pages:()=>pages,sessions:()=>sessions}
}

type Policy='read'|'approval'|'blocked'|'invalid_provider_id'
interface ToolAudit { id:string; deprecated:boolean; expandedOnly:boolean; policy:Policy; search:'initial'|'exact'|'blocked'|'not-represented'; publishedSchema:'mapped'|'partial'|'not_published'; fixture:string; reason?:string }
const reasonOf=(error:unknown)=>{const x=error as {code?:string;message?:string};return ((x.code?x.code+': ':'')+(x.message??'fixture failed')).slice(0,280)}

const active = process.env.COMPOSIO_DOC_AUDIT==='1'
describe.skipIf(!active)('official Composio catalog exhaustive, synthetic evidence',()=>{
  it('discovers every documented action; exact ID search, signed writes and input guards stay bounded',async()=>{
    vi.stubEnv('COMPOSIO_API_KEY','synthetic-only');vi.stubEnv('COMPOSIO_TOOLKITS','*');vi.stubEnv('COMPOSIO_AUTH_CONFIGS','')
    const selected=process.env.COMPOSIO_DOC_AUDIT_SLUGS?.split(',').filter(Boolean)
    const files=readdirSync(docsDir).filter(n=>n.endsWith('.json.gz')&&!n.startsWith('verification'))
    const manifestFile=resolve(docsDir,'manifest.json')
    let manifest:Manifest|undefined
    try{manifest=normalizeManifest(JSON.parse(readFileSync(manifestFile,'utf8')))}catch{if(!selected)throw Error('Complete manifest required; set COMPOSIO_DOC_AUDIT_SLUGS for a smoke run.')}
    const providers=(selected??manifest?.providers.filter(p=>files.includes(p.slug+'.json.gz')).map(p=>p.slug)??[])
    const entries:{slug:string;docStatus?:string;tools:ToolAudit[]}[]=[]
    const coverageProblems:string[]=[]
    if(!selected&&(providers.length!==manifest?.catalogCount||providers.length!==apps.length))coverageProblems.push('Manifest does not cover the exact full product catalog.')
    const approvedAuthority = new ConfirmationAuthority({secret:'synthetic-audit-confirmation-only-0123456789',store:new MemoryIdempotency()})
    let processed=0, totalRpcDispatches=0
    try {
      for(const slug of providers){
        const d=JSON.parse(gunzipSync(readFileSync(resolve(docsDir,slug+'.json.gz'))).toString('utf8')) as ProviderFile
        if(!apps.some(a=>a.slug===slug))throw Error('Manifest provider not in product catalog: '+slug)
        const unique=new Map(d.tools.map(t=>[t.slug,t]))
        if(unique.size!==d.tools.length)coverageProblems.push(slug+': duplicate official document IDs')
        const docTools=[...unique.values()], recs=new Map<string,ToolAudit>()
        const compactIds=d.provenance?.reconciliation?.compactToolIds?new Set(d.provenance.reconciliation.compactToolIds):null
        const pinned=manifest?.providers.find(p=>p.slug===slug)
        if(pinned?.actualCount!==undefined&&pinned.actualCount!==docTools.length)coverageProblems.push(slug+': manifest count differs from expanded provider snapshot')
        if(pinned?.toolIds&&pinned.toolIds.some(id=>!unique.has(id)))coverageProblems.push(slug+': manifest ID absent from expanded provider snapshot')
        const descriptors=docTools.map(t=>descriptor(t,schemaFixture))
        for(const t of docTools){
          const policy:Policy=!providerToolId(slug,t.slug)?'invalid_provider_id':!directTool(slug,t.slug)?'blocked':safeRead(slug,t.slug,docHint(t))?'read':'approval'
          recs.set(t.slug,{id:t.slug,deprecated:t.is_deprecated===true,expandedOnly:!!compactIds&&!compactIds.has(t.slug),policy,search:'not-represented',publishedSchema:documentedSchema(t.input_parameters).coverage,fixture:'pending'})
        }
        // Full-account inventory and exact ID lookup use the same pagination, owner binding and tool policy as the product.
        const ctx=makeCtx('audit-discovery-'+slug), fixture=await fakeSession(ctx,slug,descriptors)
        const inventory=await connections(ctx,{op:'inventory',workspaceId:ws,server:fixture.server},fixture.fetch) as {tools:{name:string;status:string}[]}
        const seen=new Map(inventory.tools.map(t=>[t.name,t.status]))
        for(const rec of recs.values()){
          if(rec.policy==='invalid_provider_id'){
            if(seen.has(rec.id))coverageProblems.push(slug+': malformed provider ID entered inventory '+rec.id)
            rec.fixture='invalid-provider-id';continue
          }
          if(!seen.has(rec.id))coverageProblems.push(slug+': missing published ID from inventory '+rec.id)
          else if(seen.get(rec.id)!==rec.policy)coverageProblems.push(slug+': policy inventory differs for '+rec.id)
        }
        const allowed=[...recs.values()].filter(r=>r.policy==='read'||r.policy==='approval')
        if(allowed.length){
          const m=await mcpForAsk(ctx,ws,{wanted:[slug],message:'Audit exact connected tool discovery',proposeWrites:true,fetchImpl:fixture.fetch})
          if(!m)throw Error('No callable fixture discovery for '+slug)
          const available=new Map(m.tools.map(t=>[t.tool,t.fn])),initial=new Set(available.keys())
          for(const rec of allowed){
            if(!available.has(rec.id))for(const t of await m.search?.(rec.id)??[])available.set(t.tool,t.fn)
            if(!available.has(rec.id))coverageProblems.push(slug+': exact ID search omitted '+rec.id)
            else rec.search=initial.has(rec.id)?'initial':'exact'
          }
          if(new Set(available.values()).size!==available.size)coverageProblems.push(slug+': colliding function names')
          for(const rec of recs.values())if(rec.policy==='blocked'||rec.policy==='invalid_provider_id'){
            if(available.has(rec.id))coverageProblems.push(slug+': policy-blocked action callable '+rec.id)
            else rec.search='blocked'
          }
        }else for(const rec of recs.values())rec.search='blocked'
        expect(fixture.dispatches()).toBe(0)
        // Isolated one-tool reply fixtures keep the exhaustive run linear in tool count; every action re-resolves its own account,
        // previews its actual reconstructed public parameter shape and validates again before mock dispatch through the real gateway.
        const auditAction=async(t:DocTool)=>{
          const rec=recs.get(t.slug)!, mapping=documentedSchema(t.input_parameters)
          const opCtx=makeCtx('audit-action-'+slug+'-'+(++processed))
          const blocked=rec.policy==='blocked'||rec.policy==='invalid_provider_id'
          const input=blocked?schemaFixture:mapping.schema
          const toolDesc=descriptor(t,input)
          const callFixture=await fakeSession(opCtx,slug,[toolDesc])
          const generated=exampleValue(input),base=obj(generated)?generated:{}
          const example=reviewedExample(t.slug)
          const candidates=blocked?[{audit_value:'synthetic'}]:example?[example,{...base,...example},base]:[base]
          // A public field-map mismatch is recorded, not overcome by changing its reconstructed schema or weakening policy.
          const args=candidates.find(a=>!mailToolErrors(input,a).length)??candidates[0]
          const op={op:'call' as const,workspaceId:ws,server:callFixture.server,tool:t.slug,arguments:args}
          const opts={fetchImpl:callFixture.fetch}
          if(blocked){
            try{await previewMcp(opCtx,op,opts);coverageProblems.push(slug+': blocked action passed preview '+t.slug);rec.fixture='unexpected_allowed'}catch(e){rec.fixture='blocked_refused';rec.reason=reasonOf(e)}
            if(callFixture.dispatches())coverageProblems.push(slug+': blocked action dispatched '+t.slug)
            return
          }
          if(!modelCompatibleTool({name:t.slug,inputSchema:input})){
            try{await previewMcp(opCtx,op,opts);coverageProblems.push(slug+': unsupported fixture schema passed '+t.slug);rec.fixture='unexpected_allowed'}catch(e){rec.fixture=mapping.coverage==='not_published'?'no_public_parameter_schema':'unsupported_documented_schema';rec.reason=reasonOf(e)}
            if(callFixture.dispatches())coverageProblems.push(slug+': unsupported schema dispatched '+t.slug)
            return
          }
          const errs=mailToolErrors(input,op.arguments)
          if(errs.length){rec.fixture='fixture_input_not_constructed';rec.reason=errs.join('; ').slice(0,280);return}
          let preview
          try{preview=await previewMcp(opCtx,op,opts)}catch(e){
            rec.reason=reasonOf(e);rec.fixture=/invalid_arguments:|unsupported credential|privilege or raw execution field|credential, sharing, raw file and external transport/i.test(rec.reason)?'runtime_protected_field_refused':'fixture_needs_provider_specific_arguments'
            if(callFixture.dispatches())coverageProblems.push(slug+': failed preview dispatched '+t.slug)
            return
          }
          if(callFixture.dispatches())coverageProblems.push(slug+': preview dispatched '+t.slug)
          if(rec.policy==='read'){
            if(preview.kind!=='free'){coverageProblems.push(slug+': listed read requires write approval '+t.slug);rec.fixture='unexpected_approval';return}
            try{
              const r=await handleMcp(opCtx,op,opts)
              rec.fixture=r.ok===true&&callFixture.dispatches()===1?'read_mock_dispatched':'fixture_provider_response_unverified'
              if(rec.fixture!=='read_mock_dispatched')rec.reason='Synthetic provider read response not accepted.'
            }catch(e){rec.fixture='fixture_provider_response_unverified';rec.reason=reasonOf(e)}
          }else{
            if(preview.kind!=='approve'){coverageProblems.push(slug+': write not approval-gated '+t.slug);rec.fixture='unexpected_free';return}
            try {
              // Discuss Only must reject the exact reviewed write without dispatch.
              try{await handleMcp(opCtx,{...op,discussOnly:true},opts);coverageProblems.push(slug+': Discuss Only write not refused '+t.slug)}catch(e){if((e as {code?:string}).code!=='discuss_only')coverageProblems.push(slug+': unexpected Discuss Only error '+t.slug)}
              const binding={principalId:opCtx.userId,workspaceId:ws,capability:'mcp.call',args:{server:op.server,tool:op.tool,arguments:op.arguments}}
              const card=await approvedAuthority.issue({...binding,preview:preview.preview})
              const claims=await approvedAuthority.verify(card.token,binding)
              if(claims.preview!==previewHash(preview.preview))coverageProblems.push(slug+': signed preview mismatch '+t.slug)
              await approvedAuthority.consume(claims,opCtx.userId)
              const db=new FakeDb();dbFixture.dbs.set(opCtx.config,db)
              const r=await handleMcp(opCtx,op,{...opts,approved:true,approvalId:claims.jti,approvedContract:preview.preview.toolContract})
              const receipts=db.tables.genius_mcp_receipts??[]
              if(callFixture.dispatches()===1&&receipts.length!==1)coverageProblems.push(slug+': mock write lacked one receipt '+t.slug)
              rec.fixture=r.ok===true&&callFixture.dispatches()===1?'signed_write_mock_dispatched':callFixture.dispatches()===1?'signed_write_mock_unconfirmed':'fixture_provider_response_unverified'
              if(rec.fixture!=='signed_write_mock_dispatched')rec.reason='Generic synthetic provider receipt is not valid proof for this operation.'
            }catch(e){rec.fixture='fixture_provider_response_unverified';rec.reason=reasonOf(e)}
          }
          totalRpcDispatches+=callFixture.dispatches()
          if(callFixture.dispatches()>1)coverageProblems.push(slug+': synthetic action dispatched more than once '+t.slug)
        }
        const concurrency=Math.max(1,Math.min(32,Number(process.env.COMPOSIO_DOC_AUDIT_CONCURRENCY||16)))
        for(let i=0;i<docTools.length;i+=concurrency)await Promise.all(docTools.slice(i,i+concurrency).map(auditAction))
        entries.push({slug,docStatus:d.provenance?.status,tools:[...recs.values()]})
        clearMcpCache()
        if(entries.length%10===0)console.log('Audited providers',entries.length,'documented actions',processed)
      }
      const all=entries.flatMap(p=>p.tools)
      const counts=(items:ToolAudit[],field:keyof ToolAudit)=>Object.fromEntries([...new Set(items.map(x=>String(x[field])))].sort().map(v=>[v,items.filter(x=>String(x[field])===v).length]))
      const output={method:'Public document-derived synthetic RPC; exact tool IDs and account routing, no live provider scopes or executions. Fixture schema is not live tool contract.',providers:entries.length,manifestProviders:manifest?.providers.length??null,documentedActions:all.length,currentActions:all.filter(t=>!t.deprecated).length,deprecatedActions:all.filter(t=>t.deprecated).length,expandedOnlyCurrentActions:all.filter(t=>!t.deprecated&&t.expandedOnly).length,reconciledCurrentActions:all.filter(t=>!t.deprecated&&!t.expandedOnly).length,policy:counts(all,'policy'),search:counts(all,'search'),schema:counts(all,'publishedSchema'),fixture:counts(all,'fixture'),currentPolicy:counts(all.filter(x=>!x.deprecated),'policy'),currentFixture:counts(all.filter(x=>!x.deprecated),'fixture'),reconciledCurrentPolicy:counts(all.filter(x=>!x.deprecated&&!x.expandedOnly),'policy'),reconciledCurrentFixture:counts(all.filter(x=>!x.deprecated&&!x.expandedOnly),'fixture'),mockDispatches:totalRpcDispatches,coverageProblems,byProvider:entries}
      console.log('COMPOSIO_MANIFEST_AUDIT',JSON.stringify({...output,byProvider:undefined}))
      if(process.env.COMPOSIO_DOC_AUDIT_OUT)writeFileSync(process.env.COMPOSIO_DOC_AUDIT_OUT,gzipSync(JSON.stringify(output)))
      expect(coverageProblems).toEqual([])
    }finally{vi.unstubAllEnvs();clearMcpCache()}
  },600_000)
})

// The mobile source includes the dated public inventory CSV, but omits bulky original schema
// snapshots. This independent audit uses compatible synthetic descriptors for every current ID
// to prove actual account-pinned discovery and tool search (NOT provider schema fit or execution).
describe.skipIf(process.env.ZEDUE_MCP_DISCOVERY_AUDIT!=='1')('all current documented MCP IDs: real scoped discovery with synthetic schemas',()=>{
  it('offers every policy candidate by exact ID, preserves write classification, and offers no write without proposal capability',async()=>{
    const grouped=new Map<string,Descriptor[]>()
    const current=readFileSync('docs/COMPOSIO-TOOL-AUDIT.csv','utf8').trim().split(/\r?\n/).slice(1)
    // First six columns are single, unquoted identifiers/classifications in this specific
    // checked-in CSV. Ignore later text fields, which are allowed to contain quoted commas.
    for(const line of current){
      const [,slug,id,deprecated,,policy]=line.split(',')
      if(deprecated.toLowerCase()==='true')continue
      if(!providerToolId(slug,id))throw Error('Unexpected provider ID: '+id)
      const list=grouped.get(slug)??[];if(!grouped.has(slug))grouped.set(slug,list)
      list.push({name:id,description:id,inputSchema:schemaFixture,annotations:{readOnlyHint:policy==='read'?true:undefined},version:'public-id-only-fixture'})
    }
    const errors:string[]=[], totals={apps:0,documentedCurrent:0,readOffered:0,writeOffered:0,blocked:0,readOnlyWriteOffered:0,providerDispatches:0}
    vi.stubEnv('COMPOSIO_API_KEY','synthetic-only');vi.stubEnv('COMPOSIO_TOOLKITS','*');vi.stubEnv('COMPOSIO_AUTH_CONFIGS','')
    try{
      for(const [slug,descriptors] of grouped){
        clearMcpCache()
        totals.apps++;totals.documentedCurrent+=descriptors.length
        const ctx=makeCtx('current-inventory-'+slug),fixture=await fakeSession(ctx,slug,descriptors)
        const {tools:visible}=await connections(ctx,{op:'inventory',workspaceId:ws,server:fixture.server},fixture.fetch) as {tools:{name:string;status:string}[]}
        const inventory=new Map(visible.map(t=>[t.name,t.status]))
        const allowed=descriptors.filter(t=>directTool(slug,t.name))
        if(inventory.size!==descriptors.length)errors.push(slug+': inventory size/duplicate mismatch')
        for(const t of descriptors){
          const status=!directTool(slug,t.name)?'blocked':safeRead(slug,t.name,t.annotations?.readOnlyHint)?'read':'approval'
          if(inventory.get(t.name)!==status)errors.push(slug+': inventory status differs for '+t.name)
          if(status==='blocked')totals.blocked++
        }
        if(!allowed.length){totals.providerDispatches+=fixture.dispatches();continue}
        const all=await mcpForAsk(ctx,ws,{wanted:[slug],message:'Discover supported actions',proposeWrites:true,fetchImpl:fixture.fetch})
        if(!all){errors.push(slug+': no discoverable tools with compatible schemas');continue}
        const have=new Map(all.tools.map(t=>[t.tool,t]))
        for(const t of allowed){
          if(!have.has(t.name))for(const found of await all.search?.(t.name)??[])have.set(found.tool,found)
          const d=have.get(t.name),write=!safeRead(slug,t.name,t.annotations?.readOnlyHint)
          if(!d||d.server!==fixture.server||!!d.write!==write){errors.push(slug+': missing/wrong-scope/wrong-access '+t.name);continue}
          if(write)totals.writeOffered++;else totals.readOffered++
        }
        if(new Set([...have.values()].map(t=>t.fn)).size!==have.size)errors.push(slug+': duplicate model function ID')
        if([...have.keys()].some(id=>inventory.get(id)==='blocked'))errors.push(slug+': blocked tool reached the model')
        if(allowed.some(t=>safeRead(slug,t.name,t.annotations?.readOnlyHint))){
          const readOnly=await mcpForAsk(ctx,ws,{wanted:[slug],message:'Read data',proposeWrites:false,fetchImpl:fixture.fetch})
          totals.readOnlyWriteOffered+=readOnly?.tools.filter(t=>t.write).length??0
          const write=allowed.find(t=>!safeRead(slug,t.name,t.annotations?.readOnlyHint))
          if(write)totals.readOnlyWriteOffered+=(await readOnly?.search?.(write.name)??[]).filter(t=>t.write).length
        }
        totals.providerDispatches+=fixture.dispatches()
      }
      if(process.env.ZEDUE_MCP_DISCOVERY_OUT)writeFileSync(process.env.ZEDUE_MCP_DISCOVERY_OUT,JSON.stringify({method:'All current IDs; actual app inventory and connected-account discovery/search; compatible synthetic schemas, synthetic HTTP, no dispatch; public snapshot only.',totals,errors},null,2)+'\n')
      console.info('[MCP synthetic discovery]', JSON.stringify(totals))
      expect(errors).toEqual([])
      expect(totals.apps).toBe(apps.length)
      expect(totals.documentedCurrent).toBe(23045)
      expect(totals.readOffered+totals.writeOffered+totals.blocked).toBe(totals.documentedCurrent)
      expect(totals.readOnlyWriteOffered).toBe(0)
      expect(totals.providerDispatches).toBe(0)
    }finally{vi.unstubAllEnvs();clearMcpCache()}
  }, 300_000)
})

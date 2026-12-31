// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { Composer } from '#/components/studio/Composer'
import { StudioPanels } from '#/components/studio/StudioPanels'
import { BrandLogo } from '#/components/integrations/BrandLogo'
import { Button } from '#/components/ui/Button'
const dir=process.env.ZEDUE_VISUAL_OUT
const brands=[['salesforce','Salesforce'],['gmail','Gmail'],['hubspot','HubSpot'],['outlook','Microsoft Outlook'],['googlecalendar','Google Calendar'],['slack','Slack']]
describe('design review fixture (synthetic data)',()=>{
 it.skipIf(!dir)('renders actual composer and split layout markup to visual-review HTML',()=>{
  const css=readFileSync(resolve('dist/client/assets',readdirSync('dist/client/assets').find(f=>f.startsWith('styles-')&&f.endsWith('.css'))!),'utf8')
  mkdirSync(dir!,{recursive:true})
  for(const theme of ['light','dark'] as const){
   const toolbar=<div className="flex h-12 items-center justify-between gap-2 px-3"><strong className="text-sm font-semibold">Sales workspace</strong><span className="rounded-md border border-line px-2 py-1 text-xs text-muted">Draft preview</span></div>
   const preview=<><div className="flex h-12 items-center justify-between gap-2 px-2"><div className="flex items-center gap-2 text-sm"><span className="rounded-md border border-[#2B7FFF]/45 bg-primary-soft px-2.5 py-1.5 text-link">Workspace</span><span className="text-muted">Preview</span><span className="text-muted">Data</span></div><Button variant="primary">Apply</Button></div><div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-line bg-surface p-6"><div className="flex items-end justify-between"><div><h1 className="text-xl font-semibold">Sales overview</h1><p className="mt-1 text-sm text-muted">Example workspace · synthetic data</p></div><Button variant="primary">New deal</Button></div><div className="mt-7 grid grid-cols-3 gap-3">{[['Pipeline','$128,000'],['Open deals','24'],['Won this month','8']].map(([label,value])=><div key={label} className="rounded-xl border border-line bg-surface p-4"><p className="text-xs text-muted">{label}</p><p className="mt-3 text-2xl font-semibold">{value}</p></div>)}</div><h2 className="mt-7 text-sm font-semibold">Connected apps</h2><div className="mt-3 grid grid-cols-2 gap-3">{brands.map(([slug,name])=><div key={slug} className="flex items-center gap-3 rounded-lg border border-line bg-surface p-3"><BrandLogo brand={slug} size={36}/><span className="text-sm font-medium">{name}</span></div>)}</div></div></>
   const chat=<>{toolbar}<div className="flex flex-1 flex-col gap-4 overflow-hidden px-4 pt-3 text-sm"><div className="self-end rounded-xl bg-subtle p-3">Build a professional B2B sales CRM.</div><div>Here's a plan for your sales workflow. Review the proposed changes in the preview.</div><div className="rounded-xl border border-line bg-surface p-3"><strong className="font-semibold">CRM structure</strong><p className="mt-1 text-xs text-muted">Leads · Accounts · Contacts · Deals</p></div></div><Composer hero running={false} onSend={()=>{}} onCancel={()=>{}} /></>
   const html=renderToStaticMarkup(<div className="flex h-[760px] w-full flex-col bg-app"><StudioPanels chat={chat} preview={preview} mobile="chat" previewDefault /></div>)
   const localAssets=html.replaceAll('src="/brand/apps/','src="file://'+resolve('public/brand/apps')+'/')
   writeFileSync(resolve(dir!,theme+'.html'),'<!doctype html><html class="'+theme+'" data-theme="'+theme+'"><head><meta charset="utf-8"><style>'+css+'</style></head><body style="margin:0">'+localAssets+'</body></html>')
   expect(html).toContain('genius-composer')
  }
 })
})

// @vitest-environment jsdom
import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { editorText, setEditorSelection } from '#/components/studio/MentionEditor'
import { mentionParts } from '#/components/studio/MentionText'
import { UserMessage } from '#/components/studio/UserMessage'
import { Composer } from '#/components/studio/Composer'
import { Button } from '#/components/ui/Button'
import { BrandLogo, hasBrandLogo, brandLogoPath } from '#/components/integrations/BrandLogo'
import { brandAssets } from '#/components/integrations/brandAssets'
import { apps } from '#/genius/integrations'
import { CONNECTOR_BRAND, COMING_SOON } from '#/components/integrations/catalog'
import { MAIN_NAV, EXTRA_PAGES } from '#/services/navService'
import { SHORTCUT_PAGES } from '#/components/layout/sidebar/sidebarItems'
import { useStudioLayout } from '#/stores/studioLayoutStore'
import { Route } from '#/routes/agents'
import { applyTheme } from '#/stores/themeStore'
import { normalizeLayout } from '#/lib/nav/sidebarLayout'

afterEach(()=>{cleanup();useStudioLayout.getState().setDraft('');applyTheme('light')})

describe('UI polish',()=>{
 it('every app and connector has a real checked-in local SVG, including aliases',()=>{
  const slugs=new Set([...apps.map(a=>a.slug),...Object.values(CONNECTOR_BRAND).map(a=>a.brand),...COMING_SOON.map(a=>a.brand)])
  expect(slugs.size).toBe(171)
  for(const slug of slugs){
   expect(hasBrandLogo(slug),slug).toBe(true)
   const asset=brandLogoPath(slug)!
   expect(asset,slug).toMatch(/^\/brand\/apps\/[a-z0-9_]+\.svg$/)
   const file=resolve('public',asset.slice(1))
   expect(existsSync(file),slug).toBe(true)
   const svg=readFileSync(file,'utf8'); expect(svg,slug).toMatch(/<svg\b/); expect(svg,slug).not.toMatch(/<image\b/i)
  }
  expect(Object.keys(brandAssets)).toHaveLength(slugs.size)
  expect(hasBrandLogo('__proto__')).toBe(false)
  render(<BrandLogo brand="salesforce" />)
  expect(document.querySelector('img')?.getAttribute('src')).toBe('/brand/apps/salesforce.svg')
 })
 it('uses pure white for the canvas, subtle sidebar and coal rail, with no added visual inspector',()=>{
  const css=readFileSync('src/styles.css','utf8')
  const light=css.split(':root, html.light')[1].split('html.dark')[0]
  for(const token of ['app','surface','composer','studio-shell']) expect(light).toMatch(new RegExp('--'+token+': #ffffff'))
  expect(light).toMatch(/--side: #f8f8f8/)
  expect(light).toMatch(/--rail: #000000/)
  expect(css).toContain('.icon-rail .rail-cell.rail-current')
  expect(readFileSync('src/components/layout/IconRail.tsx','utf8')).toContain('icon-rail flex')
  const studio=readFileSync('src/components/studio/StudioView.tsx','utf8')+readFileSync('src/components/studio/StudioPanels.tsx','utf8')
  expect(studio).not.toMatch(/>Typography<|>Spacing<|>Font size<|>Margin<|>Padding</)
 })
 it('preserves the exact main blue button style',()=>{
  render(<Button variant="primary">Apply</Button>)
  const btn=screen.getByRole('button',{name:'Apply'})
  expect(btn.className).toContain('from-[#2B7FFF]')
  expect(btn.className).toContain('to-[#155DFC]')
  expect(btn.className).toContain('border-[#1C64F2]')
 })
 it('renders matching composer controls in light and dark, sends on Enter, and stops a running task',async()=>{
  const send=vi.fn(), stop=vi.fn()
  const {rerender}=render(<Composer hero onSend={send} onCancel={stop} running={false}/>)
  for(const theme of ['light','dark'] as const){
   applyTheme(theme)
   expect(screen.getByTestId('genius-composer').className).toContain('genius-composer')
   expect(screen.getByRole('button',{ name:'Send' }).className).toContain('genius-send-button')
  }
  const editor=screen.getByRole('textbox',{name:'Message to Genius Studio'})
  editor.textContent='Create a pipeline';fireEvent.input(editor)
  fireEvent.keyDown(editor,{key:'Enter'})
  expect(send).toHaveBeenCalledWith('Create a pipeline',undefined)
  rerender(<Composer hero onSend={send} onCancel={stop} running />)
  fireEvent.click(screen.getByRole('button',{name:'Stop'}))
  expect(stop).toHaveBeenCalledOnce()
 })
 it('offers a disconnected app in an explicit connection mention without changing ordinary mention behavior',()=>{
  const send=vi.fn()
  render(<Composer hero onSend={send} onCancel={()=>{}} running={false}/>)
  const editor=screen.getByRole('textbox',{name:'Message to Genius Studio'}) as HTMLDivElement
  editor.textContent='Connect @hub';fireEvent.input(editor)
  expect(screen.getByRole('option',{name:/hubspot/i})).toBeTruthy()
  fireEvent.keyDown(editor,{key:'Enter'})
  expect(editor.querySelector('[data-mention]')?.getAttribute('data-mention')).toBe('@hubspot')
  expect(editor.textContent).toBe('Connect HubSpot ')
  expect(send).not.toHaveBeenCalled()
 })
 it('renders exact mentions with brand marks in the draft and sent message while preserving the wire handle',()=>{
  const send=vi.fn()
  render(<Composer hero onSend={send} onCancel={()=>{}} running={false}/>)
  const editor=screen.getByRole('textbox',{name:'Message to Genius Studio'})
  editor.textContent='Use @apollo';fireEvent.input(editor)
  fireEvent.keyDown(editor,{key:'Enter'})
  expect(editor.querySelector('[data-mention="@apollo"] img')?.getAttribute('src')).toBe('/brand/apps/apollo.svg')
  expect(editorText(editor)).toBe('Use @apollo ')
  fireEvent.click(screen.getByRole('button',{name:'Send'}))
  expect(send).toHaveBeenCalledWith('Use @apollo',undefined)
  render(<UserMessage text="Use @apollo and email me@apollo.example or @unknown"/>)
  expect(screen.getByTestId('user-message').querySelectorAll('[data-mention]')).toHaveLength(1)
  expect(screen.getByTestId('user-message').textContent).toContain('Apollo.io')
  expect(mentionParts('me@apollo.example @unknown').every(p=>!p.slug)).toBe(true)
 })
 it('provides file attachment and searchable app entry in the plus menu',()=>{
  render(<Composer hero onSend={()=>{}} onCancel={()=>{}} running={false}/>)
  fireEvent.click(screen.getByRole('button',{name:'Attachments and apps'}))
  expect(screen.getByRole('button',{name:'Attach files & documents'})).toBeTruthy()
  fireEvent.change(screen.getByRole('textbox',{name:'Search apps'}),{target:{value:'apollo'}})
  fireEvent.click(screen.getByRole('button',{name:'Apollo.io'}))
  const editor=screen.getByRole('textbox',{name:'Message to Genius Studio'})
  expect(editorText(editor)).toBe('@apollo ')
 })
 it('inserts a mention at the caret without deleting the rest of the prompt',()=>{
  render(<Composer hero onSend={()=>{}} onCancel={()=>{}} running={false}/>)
  const editor=screen.getByRole('textbox',{name:'Message to Genius Studio'})
  editor.focus()
  editor.textContent='Use @apo for this';setEditorSelection(editor,8);fireEvent.input(editor)
  fireEvent.keyDown(editor,{key:'Enter'})
  expect(editorText(editor)).toBe('Use @apollo  for this')
 })
 it('drops agent management from every navigation entry and redirects a direct route',()=>{
  expect([...MAIN_NAV,...EXTRA_PAGES,...SHORTCUT_PAGES].some(x=>x.path==='/agents')).toBe(false)
  const saved={version:1,sections:[{id:'sec_shortcuts',builtin:'shortcuts',label:'Shortcuts',items:[{id:'itm_agents',kind:'page',target:'/agents'},{id:'itm_tasks',kind:'page',target:'/tasks'}]}]}
  expect(normalizeLayout(saved).sections.flatMap(s=>s.items).some(i=>i.target==='/agents')).toBe(false)
  const before=Route.options.beforeLoad
  expect(typeof before).toBe('function')
  let result:unknown
  try{before?.({} as never)}catch(e){result=e}
  expect(result).toBeTruthy()
 })
})

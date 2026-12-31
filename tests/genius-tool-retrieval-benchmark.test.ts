import {readFileSync} from 'node:fs'
import {gunzipSync} from 'node:zlib'
import {join} from 'node:path'
import {describe,it,expect} from 'vitest'
import {rankTools} from '#/server/genius/toolRetrieval'
import {baselineRelevance} from './tools/baselineToolRelevance'
import {apps} from '#/genius/integrations'
interface Case {prompt:string;app?:string;apps?:string[];expectedIds:string[]}
interface Tool {slug:string;description?:string;is_deprecated?:boolean}
const dir=process.cwd()
const file=process.env.GENIUS_RETRIEVAL_CASES
const eligibleOnly=process.env.GENIUS_RETRIEVAL_ELIGIBLE==='1'
function eligibleIds(){const ids=new Set<string>();for(const sub of ['composio-audit','composio-roadmap-reconciliation']){const report=JSON.parse(gunzipSync(readFileSync(join(dir,'docs',sub,'verification.json.gz'))).toString());for(const p of report.byProvider)for(const r of p.tools)if(!r.deprecated&&r.policy!=='blocked'&&r.fixture!=='unsupported_documented_schema')ids.add(r.id)}return ids}
const load=(slug:string):Tool[]=>{for(const sub of ['composio-audit','composio-roadmap-reconciliation'])try{return JSON.parse(gunzipSync(readFileSync(join(dir,'docs',sub,slug+'.json.gz'))).toString()).tools}catch{/* try next */}return []}
describe.runIf(!!file)('independent retrieval benchmark (public documented tool names; no live model)',()=>{
 it('reports frozen baseline and upgraded rankings',()=>{
  const eligible=eligibleOnly?eligibleIds():undefined
  const allCases:Case[]=JSON.parse(readFileSync(file!,'utf8'))
  const cases=allCases.filter(c=>!eligible||c.expectedIds.every(id=>eligible.has(id)))
  const cache=new Map<string,Tool[]>()
  const results=cases.map(c=>{
   const slugs=c.apps??(c.app?[c.app]:apps.map(a=>a.slug))
   const pool=slugs.flatMap(slug=>{if(!cache.has(slug))cache.set(slug,load(slug));return cache.get(slug)!}).filter(t=>!t.is_deprecated&&(!eligible||eligible.has(t.slug))).map(t=>({name:t.slug,description:t.description??''}))
   expect(pool.length,`Missing documents for ${slugs.join(',')}`).toBeGreaterThan(0)
   for(const id of c.expectedIds)expect(pool.some(t=>t.name===id),`Expected ID not in corpus: ${id}`).toBe(true)
   const start=performance.now();const before=pool.map(tool=>({tool,score:baselineRelevance(tool.name,c.prompt,tool.description)})).sort((a,b)=>b.score-a.score);const baselineMs=performance.now()-start
   const then=performance.now();const after=rankTools(pool,c.prompt).filter(r=>r.score>0);const upgradedMs=performance.now()-then
   const ranks=(list:typeof before)=>c.expectedIds.map(id=>list.findIndex(x=>x.tool.name===id)+1)
   return {prompt:c.prompt,apps:slugs.length,pool:pool.length,expected:c.expectedIds,before:ranks(before),after:ranks(after),beforeTop:before.slice(0,3).map(x=>x.tool.name),afterTop:after.slice(0,3).map(x=>x.tool.name),baselineMs,upgradedMs}
  })
  function metrics(which:'before'|'after') {const positives=results.filter(r=>r.expected.length);return {cases:positives.length,top1:positives.filter(r=>r[which].some(x=>x===1)).length,top5:positives.filter(r=>r[which].some(x=>x>0&&x<=5)).length,top12:positives.filter(r=>r[which].some(x=>x>0&&x<=12)).length,allExpectedTop12:positives.filter(r=>r[which].every(x=>x>0&&x<=12)).length,mrr:positives.reduce((a,r)=>{const present=r[which].filter(x=>x>0);return a+(present.length?1/Math.min(...present):0)},0)/Math.max(1,positives.length)}}
  const report={pool:eligibleOnly?'audit-policy-eligible':'all-current-public-docs',excludedExpectedBlocked:allCases.length-cases.length,baseline:metrics('before'),upgraded:metrics('after'),results}
  console.log(JSON.stringify(report))
  expect(results.length).toBeGreaterThan(0)
 })
})

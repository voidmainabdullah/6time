/** Reproduce the public documentation-only tool audit; no live network or account secrets are used. */
import { readFileSync, writeFileSync, mkdtempSync, createWriteStream } from 'node:fs'
import { tmpdir, availableParallelism } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync, gzipSync } from 'node:zlib'
import { spawn } from 'node:child_process'
const cwd=resolve(fileURLToPath(new URL('..',import.meta.url)))
const directory=resolve(process.env.COMPOSIO_DOC_AUDIT_DIR||join(cwd,'docs/composio-audit'))
const rawManifest=JSON.parse(readFileSync(join(directory,'manifest.json'),'utf8'))
const roadmapRows=(rawManifest.records||[]).filter(r=>r.slug&&Array.isArray(r.toolIds))
const manifest=rawManifest.providers?rawManifest:{providers:roadmapRows.map(r=>({slug:r.slug,actualCount:r.count,toolIds:r.toolIds})),documentedTools:roadmapRows.reduce((a,r)=>a+r.count,0),nondeprecatedTools:roadmapRows.reduce((a,r)=>a+r.nondeprecated,0)}
const outputs=mkdtempSync(join(tmpdir(),'zedue-composio-audit-'))
const n=Math.max(1,Math.min(8,availableParallelism(),manifest.providers.length,Number(process.env.COMPOSIO_AUDIT_WORKERS||6)))
const chunks=Array.from({length:n},()=>({slugs:[],weight:0}))
for(const p of [...manifest.providers].sort((a,b)=>b.actualCount-a.actualCount)){
  const chunk=chunks.reduce((a,b)=>a.weight<=b.weight?a:b)
  chunk.slugs.push(p.slug);chunk.weight+=p.actualCount
}
const paths=[]
let completed=0
console.log(`Synthetic audit: ${manifest.providers.length} providers, ${manifest.documentedTools} expanded IDs, ${n} worker processes.`)
const results=await Promise.all(chunks.map((p,i)=>new Promise((done,reject)=>{
  if(!p.slugs.length){done(0);return}
  const dest=join(outputs,`part-${i}.json.gz`);paths.push(dest)
  const log=createWriteStream(join(outputs,`part-${i}.log`))
  const child=spawn(join(cwd,'node_modules','.bin','vitest'),['run','tests/genius-composio-manifest-audit.test.ts'],{cwd,env:{...process.env,COMPOSIO_API_KEY:'',GENIUS_MCP_SERVERS:'',COMPOSIO_DOC_AUDIT:'1',COMPOSIO_DOC_AUDIT_DIR:directory,COMPOSIO_DOC_AUDIT_SLUGS:p.slugs.join(','),COMPOSIO_DOC_AUDIT_OUT:dest},stdio:['ignore','pipe','pipe']})
  child.stdout.pipe(log,{end:false});child.stderr.pipe(log,{end:false});child.on('error',reject)
  child.on('exit',code=>{log.end();console.log(`Finished ${++completed}/${n}: ${p.slugs.length} providers / ${p.weight} IDs (exit ${code}).`);done(code??1)})
})))
const coverageProblems=[],byProvider=[],seen=new Set();let mockDispatches=0
for(const file of paths){
  let part;try{part=JSON.parse(gunzipSync(readFileSync(file)).toString('utf8'))}catch{coverageProblems.push('Worker output unavailable: '+file);continue}
  coverageProblems.push(...part.coverageProblems);mockDispatches+=part.mockDispatches
  for(const p of part.byProvider){
    if(seen.has(p.slug))coverageProblems.push('Duplicated provider report: '+p.slug)
    seen.add(p.slug);byProvider.push(p)
  }
}
for(const p of manifest.providers){
  const provider=byProvider.find(x=>x.slug===p.slug)
  if(!provider){coverageProblems.push('Missing provider: '+p.slug);continue}
  const ids=new Set(provider.tools.map(t=>t.id))
  if(ids.size!==p.actualCount||p.toolIds.some(id=>!ids.has(id)))coverageProblems.push('Provider report does not reconcile exact documented IDs: '+p.slug)
}
const all=byProvider.flatMap(p=>p.tools),current=all.filter(t=>!t.deprecated),reconciled=current.filter(t=>!t.expandedOnly)
function counts(items,field){const result={};for(const t of items){const key=String(t[field]);result[key]=(result[key]||0)+1}return result}
const report={method:'Public docs-derived synthetic tool-router/MCP account fixture. Full paginated exact-ID inventory/search uses a generic synthetic schema only to prove routing. Per-action previews and mock dispatches use mapped public input field descriptors; missing/partial schemas and specialized argument guards are reported separately. No live OAuth, provider schema, provider execution, credentials or provider acceptance verified.',providers:byProvider.length,manifestProviders:manifest.providers.length,documentedActions:all.length,currentActions:current.length,deprecatedActions:all.length-current.length,expandedOnlyCurrentActions:current.length-reconciled.length,reconciledCurrentActions:reconciled.length,policy:counts(all,'policy'),search:counts(all,'search'),schema:counts(all,'publishedSchema'),fixture:counts(all,'fixture'),currentPolicy:counts(current,'policy'),currentFixture:counts(current,'fixture'),reconciledCurrentPolicy:counts(reconciled,'policy'),reconciledCurrentFixture:counts(reconciled,'fixture'),mockDispatches,coverageProblems,byProvider:byProvider.sort((a,b)=>a.slug.localeCompare(b.slug)).map(p=>({...p,summary:{documented:p.tools.length,current:p.tools.filter(t=>!t.deprecated).length,policy:counts(p.tools,'policy'),search:counts(p.tools,'search'),schema:counts(p.tools,'publishedSchema'),fixture:counts(p.tools,'fixture')}}))}
if(all.length!==manifest.documentedTools||current.length!==manifest.nondeprecatedTools)coverageProblems.push('Expanded/current totals differ from manifest')
const target=resolve(process.env.COMPOSIO_DOC_AUDIT_OUT||join(directory,'verification.json.gz'))
writeFileSync(target,gzipSync(JSON.stringify(report)))
console.log(JSON.stringify({...report,byProvider:undefined},null,2))
console.log(`Report written to ${target}. Individual worker logs: ${outputs}`)
if(results.some(code=>code!==0)||coverageProblems.length)process.exitCode=1

import { describe, expect, it } from 'vitest'
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { directTool, safeRead } from '#/server/genius/externalPolicy'
import { removalContract } from '#/server/genius/removalContracts'
import { apps } from '#/genius/integrations'
import { prepareToolQuery, toolRelevance } from '#/server/genius/toolRetrieval'

// Public documentation-derived inventory already shipped with the source. No OAuth keys, network,
// provider schemas or side effects. This audit distinguishes policy, exact-ID retrieval and live execution.
function csv(line:string):string[] {
  const fields:string[]=[];let field='',quoted=false
  for(let i=0;i<line.length;i++){
    const c=line[i]
    if(c==='"'){
      if(quoted&&line[i+1]==='"'){field+='"';i++}else quoted=!quoted
    }else if(c===','&&!quoted){fields.push(field);field=''}else field+=c
  }
  if(quoted)throw Error('Malformed CSV line')
  fields.push(field);return fields
}
const quote=(s:string)=>/[",\n\r]/.test(s)?'"'+s.replace(/"/g,'""')+'"':s
const flag=(value:string)=>value.trim().toLowerCase()==='true'
const raw=readFileSync('docs/COMPOSIO-TOOL-AUDIT.csv','utf8').trim().split(/\r?\n/)
const headers=csv(raw.shift()!)
const rows=raw.map(r=>Object.fromEntries(csv(r).map((v,i)=>[headers[i],v])))
const catalog=new Set(apps.map(a=>a.slug))
type Counts={read:number;approval:number;blocked:number;uncertain:number;deprecated:number}
const zero=():Counts=>({read:0,approval:0,blocked:0,uncertain:0,deprecated:0})
const count=(tot:Counts,admission:'read'|'approval'|'blocked',deprecated:boolean,uncertain:boolean)=>{
  if(deprecated)tot.deprecated++
  else{tot[admission]++;if(uncertain)tot.uncertain++}
}
describe('MCP current documented inventory, with exact ID and approval eligibility',()=>{
  it('reconciles every documented ID and excludes deprecated actions from available totals',()=>{
    const seen=new Set<string>(), byApp=new Map<string,Counts>(), total=zero()
    const errors:string[]=[], out=['toolkit,tool_id,deprecated,uncertain,installed,policy,exact_id_score,requires_permission,execution_evidence']
    for(const r of rows){
      const {toolkit,tool_id:id}=r
      const key=toolkit+':'+id
      if(seen.has(key))errors.push('duplicate '+key);seen.add(key)
      if(!catalog.has(toolkit))errors.push('not in catalog '+toolkit)
      const deprecated=flag(r.deprecated),uncertain=flag(r.expanded_only_uncertain)
      const admitted=directTool(toolkit,id)
      // The prior public snapshot's read classification is used only as a synthetic hint;
      // current live provider annotations and schema checks still gate execution.
      const admission=!admitted?'blocked':safeRead(toolkit,id,r.policy==='read'?true:undefined)?'read':'approval'
      const exact=admitted&&!deprecated?toolRelevance({name:id},prepareToolQuery(id)):0
      if(admitted&&!deprecated&&exact!==10000)errors.push('exact ID retrieval '+key)
      if(!byApp.has(toolkit))byApp.set(toolkit,zero())
      count(total,admission,deprecated,uncertain)
      count(byApp.get(toolkit)!,admission,deprecated,uncertain)
      const removal=removalContract(id)
      out.push([toolkit,id,String(deprecated),String(uncertain),String(catalog.has(toolkit)),deprecated?'deprecated':admission,String(exact),deprecated||admission==='blocked'?'':admission==='read'?'records.read':removal?'schema.manage+'+removal.permission:'schema.manage','live-unverified'].map(quote).join(','))
    }
    expect(errors).toEqual([])
    expect(seen.size).toBe(23567)
    expect(byApp.size).toBe(catalog.size)
    expect(total.deprecated).toBe(522)
    expect(total.uncertain).toBe(226)
    expect(total.read+total.approval+total.blocked).toBe(23045)
    // There must be actual policy-approved write candidates; read-only is not the default for all integrations.
    expect(total.approval).toBeGreaterThan(7000)
    if(process.env.ZEDUE_WRITE_MCP_AUDIT==='1'){
      const dir='docs/agentic-mcp-audit'; mkdirSync(dir,{recursive:true})
      writeFileSync(dir+'/per-tool-current-policy.csv',out.join('\n')+'\n')
      writeFileSync(dir+'/per-app-current-policy.json',JSON.stringify({method:'Public snapshot; policy and isolated exact-ID score only. Deprecated entries not counted as current, uncertain subset flagged. Model selection, live schemas, account scopes and provider execution not verified by this inventory.',total,catalogApps:catalog.size,byApp:Object.fromEntries([...byApp].sort(([a],[b])=>a.localeCompare(b)))},null,2)+'\n')
      console.info('[MCP current policy]',JSON.stringify({apps:catalog.size,documented:seen.size,...total}))
    }
  })
})

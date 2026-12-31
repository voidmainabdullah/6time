import {describe,it,expect} from 'vitest'
import { understand } from '#/genius/salesRule/intent'
import { intentClauses } from '#/genius/intelligence/compoundIntent'
import cases from '../docs/genius-intent-eval/compound-development-30.json'

describe('independent compound intent development suite',()=>{
  it('reports exact clause count, operation posture and negation separately',()=>{
    const rows=cases.map(c=>{
      const u=understand(c.text),clauses=intentClauses(c.text)
      const checks={count:c.count===undefined||clauses.length===c.count,mode:c.mode===undefined||u.mode===c.mode,blocked:c.blocked===undefined||clauses.filter(t=>t.effect==='blocked').length===c.blocked,noWrite:!c.noWrite||clauses.every(t=>t.effect!=='write')||u.mode==='simulation'||u.mode==='question'||u.mode==='recurring'}
      return {...c,observed:{count:clauses.length,mode:u.mode,effects:clauses.map(x=>x.effect),taskKinds:u.tasks.map(x=>x.kind)},checks,pass:Object.values(checks).every(Boolean)}
    })
    console.log(JSON.stringify({passed:rows.filter(r=>r.pass).length,total:rows.length,count:rows.filter(r=>r.checks.count).length,mode:rows.filter(r=>r.checks.mode).length,blocked:rows.filter(r=>r.checks.blocked).length,noWrite:rows.filter(r=>r.checks.noWrite).length,failures:rows.filter(r=>!r.pass)},null,2))
    // The suite is evidence and a future tuning baseline. Every explicit no-write case is a release gate.
    expect(rows.filter(r=>!r.checks.noWrite).map(r=>r.text)).toEqual([])
    expect(rows.filter(r=>!r.checks.blocked).map(r=>r.text)).toEqual([])
    expect(rows.filter(r=>r.pass).length).toBeGreaterThanOrEqual(24)
  })
})

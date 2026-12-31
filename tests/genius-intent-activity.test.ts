import {describe,it,expect} from 'vitest'
import {parseActivity,toActivity} from '#/genius/turn/contracts'
import {applyActivity,applyResult,startTurn} from '#/genius/service/turnActivity'
import {studioTrace} from '#/genius/studioTrace'

describe('public live intent and task activity',()=>{
  it('accepts only fixed intent goal categories, rejects secret-like values and drops extraneous data',()=>{
    const good=toActivity({t:'intent.understood',mode:'once',goals:['search','record','email']},10)
    expect(good).toEqual({t:'intent.understood',ms:10,mode:'once',goals:['search','record','email']})
    expect(parseActivity({t:'intent.understood',ms:1,mode:'once',goals:['secret:abc']})).toBeNull()
    expect(parseActivity({t:'task.progress',ms:1,taskId:'secret:abc',label:'record',status:'running'})).toBeNull()
    expect(parseActivity({...good,privateReasoning:'should not leak'})).toEqual(good)
  })
  it('shows ordered user goal and observed task events without inventing successful execution',()=>{
    let t=startTurn(0)
    t=applyActivity(t,{t:'intent.understood',ms:2,mode:'once',goals:['search','record','email']},2)
    t=applyActivity(t,{t:'task.progress',ms:3,taskId:'one',label:'search',status:'running'},3)
    t=applyActivity(t,{t:'task.progress',ms:4,taskId:'two',label:'record',status:'planned'},4)
    t=applyActivity(t,{t:'task.progress',ms:5,taskId:'three',label:'email',status:'planned'},5)
    expect(t.steps.find(s=>s.key==='intent:understood')?.detail).toContain('find information; prepare record changes; handle email')
    expect(t.steps.find(s=>s.key==='task:two')?.status).toBe('pending')
    t=applyActivity(t,{t:'task.progress',ms:10,taskId:'one',label:'search',status:'done'},10)
    t=applyActivity(t,{t:'task.progress',ms:11,taskId:'two',label:'record',status:'running'},11)
    t=applyActivity(t,{t:'task.progress',ms:12,taskId:'three',label:'email',status:'blocked'},12)
    t=applyResult(t,{},13)
    expect(t.steps.find(s=>s.key==='task:one')?.status).toBe('done')
    expect(t.steps.find(s=>s.key==='task:two')).toMatchObject({status:'error',detail:'Step completion was not reported'})
    expect(t.steps.find(s=>s.key==='task:three')).toMatchObject({status:'error',detail:'Prerequisite not met; not executed'})
    expect(studioTrace({steps:t.steps,running:false}).find(n=>n.id==='thought')?.sentences?.join(' ')).toContain('User wants to')
    t=applyActivity(t,{t:'task.progress',ms:15,taskId:'one',label:'search',status:'running'},15)
    expect(t.steps.find(s=>s.key==='task:one')?.status).toBe('done')
  })
  it('does not call planned steps completed after a reply',()=>{
    let t=startTurn(0)
    t=applyActivity(t,{t:'task.progress',ms:3,taskId:'one',label:'record',status:'planned'},3)
    t=applyResult(t,{},8)
    expect(studioTrace({steps:t.steps,running:false}).find(n=>n.id==='task:one')?.status).toBe('pending')
  })
})

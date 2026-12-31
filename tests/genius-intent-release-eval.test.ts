import {it,expect} from 'vitest'
import {understand} from '#/genius/salesRule/intent'
import cases from '../docs/genius-intent-eval/compound-holdout-32.json'
it('release regression on independently written then tuned prompts',()=>{
 const rows=cases.map(c=>{const u=understand(c.text);return {...c,observedCount:u.tasks.length,observedMode:u.mode,countCorrect:c.count===undefined||u.tasks.length===c.count,modeCorrect:c.mode===undefined||u.mode===c.mode}})
 console.log(JSON.stringify({countCorrect:rows.filter(x=>x.count!==undefined&&x.countCorrect).length,countTotal:rows.filter(x=>x.count!==undefined).length,modeCorrect:rows.filter(x=>x.mode!==undefined&&x.modeCorrect).length,modeTotal:rows.filter(x=>x.mode!==undefined).length,allCorrect:rows.filter(x=>x.countCorrect&&x.modeCorrect).length,total:rows.length,failures:rows.filter(x=>!x.countCorrect||!x.modeCorrect)},null,2))
 expect(rows.filter(x=>!x.countCorrect||!x.modeCorrect)).toEqual([])
})

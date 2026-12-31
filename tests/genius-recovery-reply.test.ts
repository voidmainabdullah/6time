import {describe,it,expect,vi} from 'vitest'
import {isPlanRefusal,planRecovery,humanFailureText} from '#/genius/intelligence/recovery'
import {naturalPlanRecovery} from '#/server/genius/recoveryReply'
const input={request:'Add an owner relationship to Deals',code:'no_plan',status:422,reason:'I understood the requested change, but could not prepare a valid plan. Nothing was changed.'}
describe('Genius conversational plan recovery',()=>{
 it('generates a useful contextual answer and one typed clarification; no execution claim',async()=>{
  const writer=vi.fn(async()=>JSON.stringify({reply:'I couldn’t prepare the owner relationship yet.',question:'Should each deal have one owner or multiple owners?'}))
  const r=await naturalPlanRecovery(input,writer)
  expect(writer).toHaveBeenCalledOnce()
  expect(writer.mock.calls[0]).toBeDefined()
  expect(r.response).toContain('Should each deal have one owner or multiple owners?')
  expect(r.response).toContain('Nothing was changed.')
  expect(r.recovery).toMatchObject({kind:'clarify',code:'no_plan',status:422,question:'Should each deal have one owner or multiple owners?'})
 })
 it('falls back if the model is unavailable, invents an approval, claims success or leaks an internal code',async()=>{
  for(const text of [
    'invalid JSON',
    JSON.stringify({reply:"I've proposed a plan and it's waiting for your approval.",question:'Approve?'}),
    JSON.stringify({reply:'I have created the field.',question:'Which one?'}),
    JSON.stringify({reply:'HTTP 422 no_plan req_123456',question:'Which one?'})
  ])expect(await naturalPlanRecovery(input,async()=>text)).toEqual(planRecovery('no_plan',422,input.reason))
  expect(await naturalPlanRecovery(input,async()=>{throw Error('offline')})).toEqual(planRecovery('no_plan',422,input.reason))
 })
 it('keeps exact clarification and no-op facts, and retains a previously waiting plan',async()=>{
  const writer=vi.fn(async()=>{throw Error('unexpected')})
  expect((await naturalPlanRecovery({...input,code:'needs_clarification',reason:'Which company should I use? Nothing was changed.'},writer)).recovery.question).toBe('Which company should I use?')
  expect((await naturalPlanRecovery({...input,code:'nothing_to_change',reason:'The Email field already exists. Nothing was changed.'},writer)).response).toContain('Email field already exists')
  expect(writer).not.toHaveBeenCalled()
  const revised=planRecovery('no_plan',422,'',true)
  expect(revised.recovery.kind).toBe('explain')
  expect(revised.response).toContain('existing plan is still waiting')
 })
 it('turns unexpected technical payloads into actionable words instead of error codes',()=>{
  expect(humanFailureText('HTTP 503 stack trace: req_abcdef123','server')).toContain('could confirm')
  expect(humanFailureText('Please sign in again.','session_expired')).toBe('Please sign in again.')
  expect(humanFailureText('GMAIL_SEND_EMAIL cp_d90a1234','validation')).not.toContain('GMAIL_SEND_EMAIL')
 })
 it('never treats access, network, database, uncertain execution or connection errors as a successful plan',()=>{
  for(const [code,status] of [['forbidden',403],['network',0],['db_error',500],['verification_failed',502],['not_connected',422],['approval_stale',409],['no_plan',500]] as const)expect(isPlanRefusal(code,status)).toBe(false)
  for(const code of ['no_plan','plan_invalid','proposal_invalid','proposal_unknown_module','needs_clarification'])expect(isPlanRefusal(code,422)).toBe(true)
 })
})

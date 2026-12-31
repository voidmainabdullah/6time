// @vitest-environment jsdom
import {cleanup,fireEvent,render,screen,within} from '@testing-library/react'
import {afterEach,describe,expect,it} from 'vitest'
import {ActivityCard} from '#/components/studio/ActivityCard'
import {applyActivity,startTurn} from '#/genius/service/turnActivity'
import type {ChatItem} from '#/stores/studioStore'

afterEach(cleanup)
describe('Genius intent-aware activity UI',()=>{
  it('shows a short real label and expands to the understood goal and ordered tasks',()=>{
    const now=Date.now()
    let turn=startTurn(now)
    turn=applyActivity(turn,{t:'intent.understood',ms:1,mode:'once',goals:['search','dashboard','email']},now+1)
    turn=applyActivity(turn,{t:'task.progress',ms:2,taskId:'one',label:'search',status:'running'},now+2)
    turn=applyActivity(turn,{t:'task.progress',ms:3,taskId:'two',label:'dashboard',status:'planned'},now+3)
    turn=applyActivity(turn,{t:'task.progress',ms:4,taskId:'three',label:'email',status:'planned'},now+4)
    const item:Extract<ChatItem,{kind:'steps'}>={id:'rail',kind:'steps',steps:turn.steps,running:true,startedAt:now,lane:'work'}
    const {rerender}=render(<ActivityCard item={item}/>)
    const rail=within(screen.getByTestId('activity-card'))
    const header=rail.getByRole('button',{name:/^Finding information ·/})
    expect(header.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(header)
    expect(header.getAttribute('aria-expanded')).toBe('true')
    // Open the nested public goal summary, not model reasoning. The remaining steps are only planned.
    expect(rail.getByRole('button',{name:/Request summary/}).getAttribute('aria-expanded')).toBe('true')
    expect(rail.getByText(/User wants to find information; build or edit dashboard widgets; handle email/)).toBeTruthy()
    expect(rail.getAllByText(/Planned; not started/).length).toBeGreaterThan(0)
    turn=applyActivity(turn,{t:'task.progress',ms:5,taskId:'one',label:'search',status:'done'},now+5)
    turn=applyActivity(turn,{t:'task.progress',ms:6,taskId:'two',label:'dashboard',status:'running'},now+6)
    rerender(<ActivityCard item={{...item,steps:turn.steps}}/>)
    expect(rail.getByRole('button',{name:/Planning dashboard.*·/})).toBeTruthy()
  })
})

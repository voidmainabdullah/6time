// @vitest-environment jsdom
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, } from '@testing-library/react'
import { ChatList, CHAT_WINDOW } from '#/components/studio/ChatPanel'
import { ChatColumn } from '#/components/studio/ChatColumn'
import { setChatStatus } from '#/stores/chatStatusStore'
import type { ChatItem } from '#/stores/studioStore'
import { resetWorld, WS } from './helpers'

const message = (n: number): ChatItem => ({ id: 'm' + n, kind: 'user', text: 'Message ' + n })
const messages = (start: number, count: number): ChatItem[] => Array.from({ length: count }, (_, i) => message(start + i))
const rows = () => Array.from(screen.getByTestId('chat-message-window').querySelectorAll<HTMLElement>('[data-message-id]')).map((el) => el.dataset.messageId)
const older = () => screen.getByTestId('earlier-messages')
const latest = () => screen.getByTestId('jump-to-latest')
const noop = () => {}
beforeEach(() => { sessionStorage.clear(); resetWorld(); vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => setTimeout(() => fn(0), 0)); vi.stubGlobal('cancelAnimationFrame', clearTimeout) })
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('bounded Genius message windows', () => {
  it('shows skeletons only for an empty initial restore and keeps existing rows visible during a background load', () => {
    const { rerender } = render(<ChatList chat={[]} running={false} waiting={false} loading />)
    expect(screen.getByTestId('chat-history-skeleton')).toBeTruthy()
    expect(screen.getByTestId('chat-history-loading').textContent).toContain('Loading your messages')
    rerender(<ChatList chat={messages(0, 10)} running={false} waiting={false} loading />)
    expect(screen.queryByTestId('chat-history-skeleton')).toBeNull()
    expect(screen.getByTestId('chat-history-loading').textContent).toContain('Loading conversation history')
    expect(rows()).toHaveLength(10)
    rerender(<ChatList chat={messages(0, 10)} running={false} waiting={false} />)
    expect(screen.queryByTestId('chat-history-loading')).toBeNull()
    expect(rows()).toHaveLength(10)
  })
  it('keeps old messages visible with an honest disabled loading control until an earlier fetch fails', async () => {
    let finish!: (ok: boolean) => void
    const earlier = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve }))
    render(<ChatList chat={messages(100, 48)} running={false} waiting={false} earlier={earlier} />)
    fireEvent.click(older())
    expect(older().textContent).toContain('Loading earlier messages')
    expect((older() as HTMLButtonElement).disabled).toBe(true)
    expect(rows()).toHaveLength(CHAT_WINDOW)
    fireEvent.click(older())
    expect(earlier).toHaveBeenCalledTimes(1)
    finish(false)
    await waitFor(() => expect(older().textContent).toContain('Try again'))
    expect((older() as HTMLButtonElement).disabled).toBe(false)
    expect(rows()).toHaveLength(CHAT_WINDOW)
  })
  it('shows the actual history recovery action even when no earlier messages could be read', () => {
    setChatStatus(WS, { state: 'unsaved', unread: true, cause: 'offline', reason: 'Your earlier chat could not be loaded.' })
    render(<ChatColumn chat={[]} running={false} asking={null} onSend={noop} onCancel={noop} onAnswers={noop} onSkip={noop} loadFailed />)
    expect(screen.getByTestId('chat-history-unavailable')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
    expect(screen.getByTestId('chat-status').getAttribute('data-cause')).toBe('offline')
  })
  it('mounts at most 48 of 5000 messages and traverses the loaded history without mutating it', () => {
    const chat = messages(0, 5000)
    render(<ChatList chat={chat} running={false} waiting={false} />)
    expect(rows()).toHaveLength(CHAT_WINDOW)
    expect(rows().at(0)).toBe('m4952')
    expect(rows().at(-1)).toBe('m4999')
    fireEvent.click(older())
    expect(rows()).toHaveLength(CHAT_WINDOW)
    expect(rows().at(0)).toBe('m4910')
    expect(rows()).toContain('m4952')
    expect(document.activeElement?.id).toBe('msg-m4952')
    for (let i = 0; i < 4; i++) { fireEvent.click(older()); expect(rows().length).toBeLessThanOrEqual(CHAT_WINDOW) }
    fireEvent.click(screen.getByRole('button', { name: 'Show newer messages' }))
    expect(rows()).toHaveLength(CHAT_WINDOW)
    fireEvent.click(latest())
    expect(rows().at(-1)).toBe('m4999')
    expect(chat).toHaveLength(5000)
  })
  it('loads remote history only once local earlier windows are exhausted, overlaps the prior first item', async () => {
    const fetchPage = vi.fn()
    function Harness() {
      const [chat, setChat] = useState(messages(100, 48))
      return <ChatList chat={chat} running={false} waiting={false} earlier={chat[0].id === 'm100' ? async () => {
        fetchPage()
        setChat((items) => [...messages(52, 48), ...items])
        return true
      } : undefined} />
    }
    render(<Harness />)
    fireEvent.click(older())
    await waitFor(() => expect(rows().at(0)).toBe('m58'))
    expect(rows()).toHaveLength(CHAT_WINDOW)
    expect(rows()).toContain('m100')
    expect(fetchPage).toHaveBeenCalledTimes(1)
    fireEvent.click(older())
    expect(rows().at(0)).toBe('m52')
    expect(fetchPage).toHaveBeenCalledTimes(1)
    expect(rows().length).toBeLessThanOrEqual(CHAT_WINDOW)
  })
  it('keeps recent exchanges context-based and groups genuinely archived messages by date',()=>{
    const recent:ChatItem[]=[{id:'recent',kind:'user',text:'Recent',historyAt:new Date().toISOString()}]
    const oldDate=new Date(Date.now()-30*86400000).toISOString()
    const olderDate=new Date(Date.now()-31*86400000).toISOString()
    const old=messages(0,70).map((m,i)=>({...m,historyAt:i<40?olderDate:oldDate}))
    render(<ChatList chat={[...old,...recent]} running={false} waiting={false}/>)
    expect(rows().at(-1)).toBe('recent')
    expect(rows().length).toBeLessThanOrEqual(CHAT_WINDOW)
    expect(screen.getAllByTestId('archive-day').length).toBeGreaterThan(0)
    expect(screen.getAllByTestId('archive-day').every(e=>e.querySelector('time')?.dateTime!==recent[0].historyAt)).toBe(true)
    fireEvent.click(older())
    expect(rows()).not.toContain('recent')
    fireEvent.click(latest())
    expect(rows().at(-1)).toBe('recent')
  })
  it('retains the complete live window when remote history fails and exposes a retry', async () => {
    const fetchPage = vi.fn(async () => { throw Error('offline') })
    render(<ChatList chat={messages(100, 48)} running={false} waiting={false} earlier={fetchPage} />)
    fireEvent.click(older())
    await waitFor(() => expect(older().textContent).toContain('Try again'))
    expect(rows().at(0)).toBe('m100')
    expect(rows()).toHaveLength(CHAT_WINDOW)
    fireEvent.click(older())
    await waitFor(() => expect(fetchPage).toHaveBeenCalledTimes(2))
  })
  it('opens the correct bounded window for a distant search hit and focuses the exact result', () => {
    const chat = messages(0, 500)
    const { rerender } = render(<ChatList chat={chat} running={false} waiting={false} />)
    rerender(<ChatList chat={chat} running={false} waiting={false} jump={{ id: 'm15', n: 1 }} />)
    expect(rows()).toContain('m15')
    expect(rows()).toHaveLength(CHAT_WINDOW)
    expect(document.activeElement?.id).toBe('msg-m15')
    expect(screen.getByTestId('chat-message-window').getAttribute('aria-live')).toBe('off')
  })
  it('does not jump away from older reading when another message arrives, and can return to the current answer', () => {
    const chat = messages(0, 140)
    const { rerender } = render(<ChatList chat={chat} running={false} waiting={false} />)
    fireEvent.click(older())
    const old = rows()
    const next: ChatItem[] = [...chat, { id: 'assistant-new', kind: 'assistant', text: 'New streaming answer' }]
    rerender(<ChatList chat={next} running waiting={false} />)
    expect(rows()).toEqual(old)
    expect(screen.getByRole('button', { name: /Back to latest \(/ })).toBeTruthy()
    fireEvent.click(latest())
    expect(rows().at(-1)).toBe('assistant-new')
    expect(rows()).toHaveLength(CHAT_WINDOW)
    expect(screen.getByTestId('chat-message-window').getAttribute('aria-live')).toBe('polite')
    rerender(<ChatList chat={[...chat, { id: 'assistant-new', kind: 'assistant', text: 'Finished streaming answer' }]} running={false} waiting={false} />)
    expect(rows().at(-1)).toBe('assistant-new')
  })
  it('returns to the new exchange when the reader explicitly sends another message', () => {
    const chat = messages(0, 140)
    const { rerender } = render(<ChatList chat={chat} running={false} waiting={false} follow={0} />)
    fireEvent.click(older())
    expect(rows().at(-1)).not.toBe('m139')
    rerender(<ChatList chat={[...chat, message(140)]} running waiting={false} follow={1} />)
    expect(rows().at(-1)).toBe('m140')
    expect(rows()).toHaveLength(CHAT_WINDOW)
  })
  it('finds an older pending approval and routes its explicit button to the original callback', () => {
    const approval = { id: 'approval-old', kind: 'approval', state: 'waiting', requestId: 'req', approval: { preview: { title: 'Change account', items: [] } } } as unknown as ChatItem
    const chat = [...messages(0, 10), approval, ...messages(11, 190)]
    const approve = vi.fn()
    render(<ChatList chat={chat} running={false} waiting={false} onAction={{ approve, cancel: noop, refresh: noop }} />)
    expect(screen.queryByTestId('approval-card')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Go to pending action' }))
    expect(rows()).toContain('approval-old')
    expect(document.activeElement?.id).toBe('card-approval-old')
    expect(rows()).toHaveLength(CHAT_WINDOW)
    expect(approve).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('approval-approve'))
    expect(approve).toHaveBeenCalledWith('approval-old')
  })
  it('keeps app connection cards reachable through history without initiating authorization on render', () => {
    const app: ChatItem = { id: 'connect-old', kind: 'assistant', text: 'Connect this app', appConnect: { workspaceId: WS, slug: 'hubspot' } }
    const chat = [app, ...messages(0, 100)]
    render(<ChatList chat={chat} running={false} waiting={false} jump={{ id: 'connect-old', n: 1 }} />)
    expect(rows()).toContain('connect-old')
    expect(screen.getByTestId('app-connect-card')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Connect HubSpot' })).toBeTruthy()
  })
})

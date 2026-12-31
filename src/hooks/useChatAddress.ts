import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate, useRouterState } from '@tanstack/react-router'
import type { ID } from '#/types'
import { useChatStatus } from '#/stores/chatStatusStore'
import { messagesBackTo, openChat, restoreChat, wantChat, type Opened } from '#/stores/studioStore'
import { useWorkspaceStore } from '#/stores/workspaceStore'
import { toast } from '#/utils/toast'

const SAY: Partial<Record<Opened, [string, string]>> = {
  gone: ['That chat is not available', 'It was deleted, or it belongs to another account or workspace.'],
  failed: ['The chat could not be opened', 'It is still saved. Check your connection and try again.'],
  unsaved: ['This chat is not saved yet', 'It stays open so nothing is lost. Try again when it is saved.'],
}

/**
 * Keeps the address of the Genius page and the conversation on it the same: /genius?w=<workspace>&chat=<conversation>. Opening such an address,
 * or going back and forward, shows that conversation; a new one gets its address once it is saved. Also goes to one message (a search result).
 */
export function useChatAddress(ws: ID) {
  const navigate = useNavigate()
  const search = useRouterState({ select: (s) => s.location.search as { w?: string; chat?: string } })
  const path = useRouterState({ select: (s) => s.location.pathname })
  const { w, chat } = search
  const thread = useChatStatus((s) => s.threads[ws])
  const known = useWorkspaceStore((s) => !w || s.workspaces.some((x) => x.id === w))
  const [jump, setJump] = useState<{ id: string; n: number } | undefined>()
  const [opening, setOpening] = useState(false)
  const [seeking, setSeeking] = useState(false)
  const seekRequest = useRef(0)
  const busy = useRef(0)
  const target = useRef<{ threadId: string; seq: number; id: string } | null>(null)
  const here = path.replace(/\/$/, '') === '/genius'
  useEffect(() => { seekRequest.current++; setSeeking(false) }, [ws, chat])
  const show = useCallback((to: { w?: string; chat?: string }, replace: boolean) => { void navigate({ to: '/genius', search: to, replace }) }, [navigate])

  const goTo = useCallback(async (t: { seq: number; id: string }) => {
    const mine = ++seekRequest.current
    setSeeking(true)
    try {
      const found = await messagesBackTo(ws, t.seq, t.id)
      if (seekRequest.current !== mine) return
      if (found) setJump((j) => ({ id: t.id, n: (j?.n ?? 0) + 1 }))
      else toast.info('That message could not be opened', 'The chat remains open. Try the search again.')
    } finally {
      if (seekRequest.current === mine) setSeeking(false)
    }
  }, [ws])

  // the address says which conversation: open it. Only a change of the address does this, never a change of the chat
  useEffect(() => {
    if (!here) { setOpening(false); return }
    if (w && w !== ws && known) { if (chat) wantChat(w, chat); useWorkspaceStore.getState().setCurrent(w); return }
    if (!chat || (w && w !== ws)) { setOpening(false); void restoreChat(ws); return }
    const mine = ++busy.current
    setOpening(useChatStatus.getState().threads[ws]?.id !== chat)
    wantChat(ws, chat)
    void openChat(ws, chat).then((r) => {
      if (busy.current !== mine) return
      busy.current = 0
      setOpening(false)
      const t = target.current
      target.current = null
      if (r === 'open') { if (t?.threadId === chat) void goTo(t); return }
      // without saved conversations on this server there is nothing to say: the one chat is shown
      if (SAY[r] && useChatStatus.getState().support?.threads) toast.warning(...SAY[r])
      const now = useChatStatus.getState().threads[ws]
      if (r !== 'stale') show(now?.saved ? { w: ws, chat: now.id } : {}, true)
    }).catch(() => {
      if (busy.current !== mine) return
      busy.current = 0
      setOpening(false)
      target.current = null
      toast.warning('The chat could not be opened', 'The current chat remains here. Try opening it from Chats again.')
      const now = useChatStatus.getState().threads[ws]
      show(now?.saved ? { w: ws, chat: now.id } : {}, true)
    })
  }, [here, w, chat, ws, known, goTo, show])

  // the conversation on the page got its place in the database, or gave way to a new one: the address follows
  const id = thread?.saved ? thread.id : undefined
  useEffect(() => {
    if (!here || busy.current || !thread) return
    if (id ? id !== chat || w !== ws : chat && w === ws) show(id ? { w: ws, chat: id } : {}, true)
  }, [id, thread?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  const open = useCallback((threadId: string, at?: { seq: number; id: string }) => {
    if (useChatStatus.getState().threads[ws]?.id === threadId) { if (at) void goTo(at); return }
    target.current = at ? { threadId, ...at } : null
    show({ w: ws, chat: threadId }, false)
  }, [ws, goTo, show])
  return { open, jump, historyLoading: opening || seeking }
}

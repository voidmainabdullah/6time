import type { ID } from '#/types'
import { newChatBlocked, useChatStatus } from '#/stores/chatStatusStore'
import { newChat } from '#/stores/studioStore'
import { toast } from '#/utils/toast'

/** Every "New chat" button: the chat on screen is saved first, and stays where it is (with the reason) when that did not work. */
export async function startNewChat(ws: ID): Promise<boolean> {
  const ok = await newChat(ws)
  if (!ok) {
    const s = useChatStatus.getState(), blocked = newChatBlocked(s)
    if (blocked) toast.warning('Your chat is kept', blocked)
    else toast.warning('This chat is not saved yet', `It stays open so nothing is lost. ${s.byWs[ws]?.reason ?? 'Try again when the connection is back.'}`)
  }
  return ok
}

/** why the button cannot be used right now ('' when it can) */
export const useNewChatBlocked = (): string => useChatStatus(newChatBlocked)

import { AlertTriangle, Check, CloudOff, Loader2 } from 'lucide-react'
import { useWsId } from '#/hooks/useData'
import { useChatStatus, type ChatCause } from '#/stores/chatStatusStore'
import { retryChat } from '#/stores/studioStore'
import { cn } from '#/utils/id'

const SHORT: Record<ChatCause, string> = { offline: 'Offline, not saved', session: 'Not saved, signed out', setup: 'Not saved, setup needed', access: 'Not saved, no access', deleted: 'Chat deleted', too_long: 'Not saved, too long', outdated: 'Not saved, page out of date', failed: 'Not saved' }

/** Whether this conversation is really stored. "Saved" is said only after the database confirmed what is on screen. */
export function ChatStatusLine({ hidden }: { hidden?: boolean }) {
  const ws = useWsId()
  const s = useChatStatus((x) => x.byWs[ws])
  if (!s || hidden || s.state === 'loading') return null
  const bad = s.state === 'unsaved'
  const label = bad ? (s.unread ? 'Earlier chat not loaded' : SHORT[s.cause ?? 'failed']) : s.state === 'saved' ? 'Saved' : 'Saving…'
  const I = bad ? (s.cause === 'offline' ? CloudOff : AlertTriangle) : s.state === 'saved' ? Check : Loader2
  return (
    <div role="status" data-testid="chat-status" data-state={s.state} data-cause={s.cause} className={cn('flex min-h-5 flex-wrap items-center gap-x-1.5 px-4 pt-1 text-[11.5px] leading-[18px]', bad ? 'text-fg' : 'text-muted-2')}>
      <I size={12} aria-hidden className={cn('shrink-0', bad && 'text-danger', s.state === 'saving' && 'motion-safe:animate-spin')} />
      <span className={bad?undefined:"sr-only"}>{label}</span>
      {bad && s.reason && <span className="min-w-0 text-muted">{s.reason}</span>}
      {bad && s.cause === 'session' && <a href="/login?next=/genius" className="font-medium text-link hover:underline">Sign in</a>}
      {bad && s.cause === 'outdated' && <button type="button" onClick={() => window.location.reload()} className="font-medium text-link hover:underline">Reload</button>}
      {bad && s.cause !== 'session' && s.cause !== 'outdated' && s.cause !== 'deleted' && <button type="button" onClick={retryChat} className="font-medium text-link hover:underline">Retry</button>}
    </div>
  )
}

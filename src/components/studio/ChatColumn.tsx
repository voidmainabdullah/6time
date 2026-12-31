import { useState, type ReactNode } from 'react'
import type { Question } from '#/genius/blueprint/schema'
import type { QuestionAnswer } from '#/genius/state/types'
import type { ChatItem } from '#/stores/studioStore'
import { cn } from '#/utils/id'
import { ChatList, ClarifyDock, type ActionHandlers } from './ChatPanel'
import { ChatStatusLine } from './ChatStatusLine'
import { Composer } from './Composer'
import type { AccessControl } from './AccessMode'

export interface ChatColumnProps {
  chat: ChatItem[]
  access?: AccessControl
  running: boolean
  loading?: boolean
  loadFailed?: boolean
  asking: Question[] | null
  onSend: (text: string, files?: import('#/genius/threads/files').ChatFileRef[]) => void
  onCancel: () => void
  onAnswers: (a: QuestionAnswer[]) => void
  onSkip: () => void
  onLink?: (link: NonNullable<Extract<ChatItem, { kind: 'assistant' }>['link']>) => void
  footer?: ReactNode
  /** approve / cancel handlers for server-executed plans (the workspace is bound by the caller) */
  onServerRun?: { approve: (id: string) => void; cancel: (id: string) => void }
  /** approve / cancel / preview again for one change the AI proposed */
  onAction?: ActionHandlers
  /** "Try again" on a failed request line */
  onRetryItem?: (id: string) => void
  /** opens Review changes on one card */
  onViewChanges?: (id: string) => void
  /** the saved conversation on screen: its earlier messages, a message to go to, and where it was being read */
  threadId?: string
  earlier?: () => Promise<boolean>
  jump?: { id: string; n: number }
  seed?: string
  onSeedUsed?: () => void
  /** a roomy panel: keep the text and the box to a comfortable reading width in the middle */
  wide?: boolean
}

/**
 * The messages, the question card and the message box: the whole conversation, used by the Genius page and by the
 * floating panel alike (both read the same session, so it is one conversation). The box is fixed to the bottom, with a
 * soft shadow on its top edge; the messages scroll above it and stay readable while the AI works.
 */
export function ChatColumn(p: ChatColumnProps) {
  const [follow, setFollow] = useState(0)
  const [reviewJump,setReviewJump]=useState<{id:string;n:number}>()
  const pending=p.chat.filter(c=>c.kind==='serverRun'&&c.lifecycle==='awaiting_approval')
  const review=pending.at(-1)
  return (
    <>
      <ChatList key={p.threadId ?? 'chat'} keep={p.threadId} follow={follow} loading={p.loading} loadFailed={p.loadFailed} earlier={p.earlier} jump={reviewJump && (!p.jump || reviewJump.n>p.jump.n) ? reviewJump : p.jump} chat={p.chat} running={p.running} waiting={!!p.asking} onLink={p.onLink} onServerRun={p.onServerRun} onAction={p.onAction} onRetryItem={p.onRetryItem} onViewChanges={p.onViewChanges} readOnly={p.access?.mode === 'read'} footer={p.footer} className={cn(p.wide && 'lg:px-[max(1rem,calc((100%-760px)/2))]')} />
      <div className="composer-dock relative z-[2] shrink-0 bg-app">
        <div className={cn(p.wide && 'mx-auto w-full max-w-[800px]')}>
          {!!review && <div className="mx-3 mb-1 flex items-center justify-between gap-2 rounded-lg border border-line bg-app px-3 py-2 text-xs" data-testid="pending-schema-review"><span className="min-w-0 truncate text-muted">{pending.length} pending schema {pending.length===1?'review':'reviews'}</span><button className="shrink-0 font-medium text-link hover:underline" type="button" onClick={()=>setReviewJump({id:review.id,n:Date.now()})}>Review</button></div>}
          <ChatStatusLine hidden={!p.chat.length && !p.loadFailed} />
          {p.asking && <ClarifyDock key={p.asking.map((q) => q.id).join()} questions={p.asking} onSubmit={p.onAnswers} onSkip={p.onSkip} disabled={p.running || p.access?.mode === 'read'} />}
          <Composer onSend={(text, files) => { setFollow((n) => n + 1); p.onSend(text, files) }} onCancel={p.onCancel} running={p.running} seed={p.seed} onSeedUsed={p.onSeedUsed} access={p.access} />
        </div>
      </div>
    </>
  )
}

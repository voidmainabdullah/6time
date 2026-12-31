import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { LayoutDashboard, Volume2, VolumeX, Check, ChevronDown, ExternalLink, Layers, Monitor, MessageSquare, MessagesSquare, MousePointerClick, Smartphone, Tablet, Share2, Menu as Menu2, History, SquarePen, Database, Eye, Brain } from 'lucide-react'
import type { GeniSelection } from '#/genius/selection'
import { toast } from '#/utils/toast'
import type { Question } from '#/genius/blueprint/schema'
import type { QuestionAnswer } from '#/genius/state/types'
import { affectsPreview, type ChatItem } from '#/stores/studioStore'
import { useStudioLayout } from '#/stores/studioLayoutStore'
import { useAiPrefetch } from '#/hooks/useAiPrefetch'
import { Icon } from '#/components/ui/Icon'
import { Menu, Popover } from '#/components/ui/Popover'
import { cn } from '#/utils/id'
import { buttonClass } from '#/components/ui/Button'
import { setSound, soundOn } from '#/utils/sound'
import { previewLine } from '#/utils/activityText'
import { PreviewFrame, type Device } from '#/components/preview/PreviewFrame'
import { WorkspaceFrame } from '#/components/workspace/WorkspaceFrame'
import { EMBED_START } from '#/components/workspace/embed'
import { OVERVIEW_PAGE as OVERVIEW } from '#/components/preview/protocol'
import { useStudioSelection } from '#/stores/studioSelectionStore'
import type { ShownThread } from '#/stores/chatStatusStore'
import { ChatColumn } from './ChatColumn'
import type { AccessControl } from './AccessMode'
import { GeniusLanding } from './GeniusLanding'
import { PreviewGenerating } from './PreviewGenerating'
import { CollapseButton, StudioPanels } from './StudioPanels'
import type { PApp } from './previewModel'
import { pageOfMarks, type ChangeMark } from '#/genius/preview/planPreview'

type Tab = 'workspace' | 'preview' | 'data' | 'review'

export interface StudioViewProps {
  title: string
  projects: { id: string; name: string; current: boolean }[]
  onPickProject: (id: string | 'new') => void
  onHistory: () => void
  onNewChat: () => void
  /** why a new chat cannot be started now: the button is off and says so */
  newChatBlocked?: string
  chat: ChatItem[]
  running: boolean
  asking: Question[] | null
  /** the request of the task that is working now (the preview picks its wording from it) */
  working?: string
  /** changes when a finished task produced something the preview shows */
  previewHint?: number
  onSend: (text: string, files?: import('#/genius/threads/files').ChatFileRef[]) => void
  onCancel: () => void
  onAnswers: (a: QuestionAnswer[]) => void
  onSkip: () => void
  /** a quiet inline note in the chat (for example: the AI model is not connected) */
  notice?: ReactNode
  onRetry?: () => void
  published?: { name: string; onOpen: () => void } | null
  app: PApp | null
  /** a calculation / rule / dashboard drafted from words: shown in the Preview tab instead of the app */
  config?: { id: string; card: ReactNode } | null
  /** a link under a chat line (for example "Open Calculations") */
  onLink?: (link: NonNullable<Extract<ChatItem, { kind: 'assistant' }>['link']>) => void
  onServerRun?: { approve: (id: string) => void; cancel: (id: string) => void }
  /** approve / cancel / preview again for one change the AI proposed */
  onAction?: import('./ChatPanel').ActionHandlers
  /** "Try again" on one failed request line (same text, same request id) */
  onRetryItem?: (id: string) => void
  /** what Review changes shows; a function gets the way back to a card in the chat */
  review: ReactNode | ((openCard: (id: string) => void) => ReactNode) | null
  /** "View all changes" on a card: which card Review changes is about */
  onViewChanges?: (id: string) => void
  /** what a waiting plan changes in the preview: outlined there, and gone with the plan */
  marks?: ChangeMark[]
  /** changes when a new plan is waiting for approval: the Review tab opens by itself so the person sees what Apply will create */
  reviewKey?: string
  publish: { label: string; disabled: boolean; busy: boolean; onClick: () => void; hidden?: boolean; /** what the button does, said in words */ title?: string }
  onShare: () => void
  onOpenTab: () => void
  onMenu?: () => void
  /** the "AI memory" panel, opened from the chat header */
  memory?: ReactNode
  /** the list of saved chats */
  onChats?: () => void
  /** the saved chat on screen, when there is one */
  thread?: ShownThread
  historyLoading?: boolean
  historyFailed?: boolean
  earlier?: () => Promise<boolean>
  jump?: { id: string; n: number }
  /** Mode is shared by landing, chat and floating composer. */
  access?: AccessControl
}

/**
 * The Genius screen. Empty: a centred intro. Once a conversation starts: a Chat panel and a Preview panel side by side
 * (each can be folded away, the divider can be dragged). The preview only ever shows the rendered result.
 */
export function StudioView(p: StudioViewProps) {
  // nothing generated yet: the panel shows the live workspace (its overview). A design the AI built takes the panel when it arrives.
  const [tab, setTab] = useState<Tab>(p.app || p.config ? 'preview' : 'workspace')
  const [wsPath, setWsPath] = useState(EMBED_START)
  const [device, setDevice] = useState<Device>('desktop')
  const [page, setPage] = useState(OVERVIEW)
  const [mobile, setMobile] = useState<'chat' | 'preview'>('chat')
  const [seed, setSeed] = useState<string | undefined>()
  const [cardJump, setCardJump] = useState<{ id: string; n: number }>()
  const cardSequence = useRef(0)
  useEffect(() => setCardJump(undefined), [p.thread?.id, p.jump?.id, p.jump?.n])
  const selectMode = useStudioSelection((s) => s.selectMode)
  const setSelectMode = useStudioSelection((s) => s.setSelectMode)
  const chips = useStudioSelection((s) => s.chips)
  const setChatOpen = useStudioLayout((s) => s.setChatOpen)
  // "Ask Geni about this" in the preview: the target becomes a chip in the composer and the cursor goes there
  const ask = useCallback((sel: GeniSelection) => {
    const added = useStudioSelection.getState().add(sel)
    if (!added) toast.info('Already added', 'That is already in your message, or the message has the most pointers it can hold.')
    setChatOpen(true)
    setMobile('chat')
  }, [setChatOpen])
  const pages = useMemo(() => (p.app ? [{ id: OVERVIEW, label: 'Overview', icon: 'LayoutDashboard' }, ...p.app.modules.map((m) => ({ id: m.id, label: m.plural, icon: m.icon }))] : []), [p.app])
  const current = pages.find((x) => x.id === page) ?? pages[0]
  const configId = p.config?.id
  useEffect(() => { if (configId) setTab('preview') }, [configId])
  const hasDesign = !!p.app
  useEffect(() => { if (hasDesign) setTab((t) => (t === 'workspace' ? 'preview' : t)) }, [hasDesign])
  const hasApp = !!p.app || !!p.config
  const [sound, setSoundState] = useState(true)
  useEffect(() => setSoundState(soundOn()), [])
  const toggleSound = () => { const n = !sound; setSound(n); setSoundState(n) }
  const revealPreview = useStudioLayout((s) => s.revealPreview)
  useEffect(() => { if (p.reviewKey) { setTab('review'); revealPreview() } }, [p.reviewKey, revealPreview])
  // the preview is on the page where the first change is, once per plan: it never pulls the person back there afterwards
  const firstMark = p.marks?.[0]?.id
  useEffect(() => { const to = p.marks?.[0]?.kind === 'widget' ? OVERVIEW : p.marks && pageOfMarks(p.marks); if (firstMark && to) setPage(to) }, [firstMark]) // eslint-disable-line react-hooks/exhaustive-deps
  // Review changes is for reading: it leads back to the card that holds the approval
  const openCard = useCallback((id: string) => {
    setChatOpen(true)
    setMobile('chat')
    setCardJump({ id, n: --cardSequence.current })
  }, [setChatOpen])
  const viewChanges = p.onViewChanges
  const openReview = useCallback((id: string) => { viewChanges?.(id); setTab('review'); setMobile('preview'); revealPreview() }, [viewChanges, revealPreview])
  const review = typeof p.review === 'function' ? p.review(openCard) : p.review
  useAiPrefetch('studio', true)

  // the preview opens by itself when the work affects it (a build, dashboard, form or layout), never for a plain question
  useEffect(() => { if (p.working && affectsPreview(p.working)) revealPreview() }, [p.working, revealPreview])
  const firstHint = useRef(p.previewHint)
  useEffect(() => {
    if (p.previewHint && p.previewHint !== firstHint.current) revealPreview()
  }, [p.previewHint, revealPreview])

  // preview-specific controls (device, page, share, publish) only exist while a generated design is on show
  const designTab = tab === 'preview' || tab === 'data' || (tab === 'review' && !!p.review)
  const generating = p.running && !!p.working && affectsPreview(p.working)
  // a build in progress opens the Preview tab (it shows the progress), so the person is never left looking at the workspace while the design is made
  useEffect(() => { if (generating) setTab((t) => (t === 'workspace' ? 'preview' : t)) }, [generating])
  const stepsNow = useMemo(() => {
    const last = [...p.chat].reverse().find((c) => c.kind === 'steps')
    return last && last.kind === 'steps' ? last.steps : []
  }, [p.chat])
  const line = previewLine(p.working ?? '', stepsNow)

  const landing = p.chat.length === 0 && !p.running && !p.app && !p.asking && !p.historyLoading && !p.historyFailed
  if (landing) return <GeniusLanding onSend={p.onSend} onCancel={p.onCancel} running={p.running} onMenu={p.onMenu} onChats={p.onChats} access={p.access} />

  const chatPanel = (
    <>
      <div className="flex h-12 shrink-0 items-center gap-1 px-3">
        <Popover width={260} trigger={({ toggle, ref }) => (
          <button ref={ref} type="button" onClick={toggle} aria-label="Switch project" className="flex min-w-0 items-center gap-2 rounded-lg px-1.5 py-1 text-[13px] font-medium transition hover:bg-surface">
            <Icon name="Sparkles" size={15} className="shrink-0 text-link" /><span className="truncate">{p.title}</span><ChevronDown size={14} className="shrink-0 text-muted" />
          </button>
        )}>
          {(close) => (
            <div>
              <div className="section-label px-2.5 py-1.5">Project</div>
              <button type="button" onClick={() => { close(); p.onPickProject('new') }} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] hover:bg-subtle"><Icon name="Plus" size={14} className="text-muted" />New project</button>
              {p.projects.length > 0 && <div className="my-1 h-px bg-line" />}
              {p.projects.map((x) => (
                <button key={x.id} type="button" onClick={() => { close(); p.onPickProject(x.id) }} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] hover:bg-subtle"><Icon name="FolderKanban" size={14} className="text-muted" /><span className="flex-1 truncate">{x.name}</span>{x.current && <Check size={14} className="text-link" />}</button>
              ))}
            </div>
          )}
        </Popover>
        <span className="ml-auto" />
        <IconBtn label={sound ? 'Mute sounds' : 'Turn sounds on'} onClick={toggleSound}>{sound ? <Volume2 size={15} /> : <VolumeX size={15} />}</IconBtn>
        {p.memory && (
          <Popover width={340} align="right" label="AI memory" trigger={({ toggle, ref, open }) => (
            <button ref={ref} type="button" onClick={toggle} aria-expanded={open} aria-label="AI memory" title="AI memory" className="flex size-8 items-center justify-center rounded-lg text-muted transition hover:bg-surface hover:text-fg"><Brain size={15} /></button>
          )}>
            {() => p.memory}
          </Popover>
        )}
        {p.onChats && <IconBtn label="Chats" onClick={p.onChats}><MessagesSquare size={15} /></IconBtn>}
        <IconBtn label="History" onClick={p.onHistory}><History size={15} /></IconBtn>
        <IconBtn label="New chat" onClick={p.onNewChat} blocked={p.newChatBlocked}><SquarePen size={15} /></IconBtn>
        <CollapseButton side="chat" />
      </div>
      <ChatColumn
        wide
        access={p.access}
        threadId={p.thread?.id}
        earlier={p.earlier}
        jump={cardJump ?? p.jump}
        loading={p.historyLoading}
        loadFailed={p.historyFailed}
        chat={p.chat}
        running={p.running}
        asking={p.asking}
        onSend={p.onSend}
        onCancel={p.onCancel}
        onAnswers={p.onAnswers}
        onSkip={p.onSkip}
        onLink={p.onLink}
        onServerRun={p.onServerRun}
        onViewChanges={viewChanges ? openReview : undefined}
        onAction={p.onAction}
        onRetryItem={p.onRetryItem}
        seed={seed}
        onSeedUsed={() => setSeed(undefined)}
        footer={
          <>
            {p.notice}
            {p.onRetry && !p.running && <button type="button" onClick={p.onRetry} className="px-1 text-[13px] text-link hover:underline">Try again</button>}
            {p.published && (
              <div className="rounded-xl bg-surface p-3.5 text-[13px]">
                <div className="flex items-center gap-2 font-medium"><Check size={15} className="text-success" />Published as “{p.published.name}”</div>
                <p className="mt-1 text-xs text-muted">It is a separate project with its own sidebar. Find it any time under My projects.</p>
                <button type="button" onClick={p.published.onOpen} className="mt-3 h-8 rounded-lg bg-subtle px-3 text-[13px] hover:bg-line">Open project</button>
              </div>
            )}
          </>
        }
      />
    </>
  )

  const previewPanel = (
    <>
      <div className="scroll-thin flex h-12 shrink-0 items-center gap-1.5 overflow-x-auto px-1.5">
        <div className="flex shrink-0 rounded-lg border border-line bg-surface p-0.5" role="tablist" aria-label="Preview mode">
          <TabBtn active={tab === 'workspace'} onClick={() => setTab('workspace')} label="Workspace" icon={<LayoutDashboard size={14} />} text />
          <TabBtn active={tab === 'preview'} onClick={() => setTab('preview')} label="Preview" icon={<Eye size={14} />} disabled={!hasApp && !generating} text />
          <TabBtn active={tab === 'data'} onClick={() => setTab('data')} label="Data" icon={<Database size={14} />} disabled={!p.app} text />
          <TabBtn active={tab === 'review'} onClick={() => setTab('review')} label="Review changes" icon={<Layers size={14} />} disabled={!p.review} text />
        </div>
        {designTab && (
        <div className="mx-auto flex shrink-0 items-center gap-1.5 max-xl:hidden">
          <Menu align="left" width={170} items={([['desktop', 'Desktop', 'Monitor'], ['tablet', 'Tablet', 'Tablet'], ['mobile', 'Mobile', 'Smartphone']] as const).map(([id, label]) => ({ label, checked: device === id, onClick: () => setDevice(id) }))} trigger={({ toggle, ref }) => (
            <button ref={ref} type="button" aria-label="Device" onClick={toggle} className="flex size-8 items-center justify-center rounded-lg border border-line text-muted transition hover:bg-surface hover:text-fg">{device === 'desktop' ? <Monitor size={15} /> : device === 'tablet' ? <Tablet size={15} /> : <Smartphone size={15} />}</button>
          )} />
          <Menu align="left" width={220} items={pages.map((x) => ({ label: x.label, icon: x.icon, checked: current?.id === x.id, onClick: () => { setPage(x.id); if (tab !== 'data' && tab !== 'preview') setTab('preview') } }))} trigger={({ toggle, ref }) => (
            <button ref={ref} type="button" aria-label="Page" onClick={toggle} disabled={!p.app} className="flex h-8 w-44 items-center justify-between rounded-lg border border-line px-3 text-[13px] text-fg transition hover:bg-surface disabled:text-muted-2"><span className="truncate">{current?.label ?? 'Overview'}</span><ChevronDown size={14} className="text-muted" /></button>
          )} />
          <button type="button" aria-label="Open preview in a new tab" onClick={p.onOpenTab} disabled={!p.app} className="flex size-8 items-center justify-center rounded-lg text-muted transition hover:bg-surface hover:text-fg disabled:opacity-40"><ExternalLink size={15} /></button>
        </div>
        )}
        {tab === 'workspace' && (
          <div className="mx-auto flex min-w-0 items-center gap-1.5 max-xl:hidden" data-testid="workspace-bar">
            <span className="max-w-56 truncate text-[13px] text-muted" title={wsPath}>{wsPath}</span>
            <a href={wsPath} target="_blank" rel="noreferrer" aria-label="Open this page in a new tab" className="flex size-8 items-center justify-center rounded-lg text-muted transition hover:bg-surface hover:text-fg"><ExternalLink size={15} /></a>
          </div>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            aria-pressed={selectMode}
            aria-label="Select an element in the preview"
            title={selectMode ? 'Select mode is on (Esc clears the selection)' : 'Select an element to ask Genius about it'}
            onClick={() => setSelectMode(!selectMode)}
            disabled={tab === 'workspace' ? false : !p.app?.world || tab === 'review' || (!!p.config && tab === 'preview')}
            className={cn('flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-[13px] font-medium transition disabled:text-muted-2 disabled:opacity-60', selectMode ? 'bg-[#3b82f6] text-white hover:bg-[#2563eb]' : 'text-fg hover:bg-surface')}
          >
            <MousePointerClick size={14} /><span className="max-xl:hidden">Select</span>
          </button>
          {designTab && <button type="button" onClick={p.onShare} disabled={!p.app} className="flex h-8 items-center gap-1.5 rounded-lg px-3 text-[13px] text-fg transition hover:bg-surface disabled:text-muted-2"><Share2 size={14} className="xl:hidden" /><span className="max-xl:hidden">Share</span></button>}
          {designTab && !p.publish.hidden && (
            <button type="button" onClick={p.publish.onClick} title={p.publish.title} disabled={p.publish.disabled || p.publish.busy} className={buttonClass('primary')}>{p.publish.busy ? (p.publish.label === 'Apply' ? 'Applying…' : 'Publishing…') : p.publish.label}</button>
          )}
          <CollapseButton side="preview" />
        </div>
      </div>
      <div className="studio-preview-canvas relative min-h-0 flex-1 overflow-hidden rounded-xl border border-line bg-surface">
        {tab === 'workspace' ? (
          <WorkspaceFrame selectMode={selectMode} held={chips} onAsk={ask} onLocation={setWsPath} />
        ) : hasApp ? (
          <div key={tab} className="rise-in h-full"><PreviewBody tab={tab} app={p.app} config={p.config ?? null} page={page} setPage={setPage} device={device} review={review} marks={p.marks} pages={pages} selectMode={selectMode && !(p.config && tab === 'preview')} held={chips} onAsk={ask} /></div>
        ) : tab === 'review' && review ? (
          <div className="scroll-thin h-full overflow-y-auto">{review}</div>
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-1 px-6 text-center" data-testid="preview-empty">
            <span className="text-sm text-muted">Your preview will appear here</span>
            <span className="text-xs text-muted-2">Ask for something to be built or changed and the result shows up here.</span>
          </div>
        )}
        <PreviewGenerating active={generating} line={line} />
      </div>
    </>
  )

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="studio">
      <div className="flex h-12 shrink-0 items-center gap-2 px-3 lg:hidden">
        {p.onMenu && <button type="button" aria-label="Open menu" onClick={p.onMenu} className="-ml-1 flex size-8 items-center justify-center rounded-lg text-muted hover:bg-surface hover:text-fg lg:hidden"><Menu2 size={17} /></button>}
        
        <div className="flex rounded-full border border-line bg-surface p-0.5 lg:hidden" role="tablist" aria-label="Panel">
          {([['chat', 'Chat', MessageSquare], ['preview', 'Preview', Eye]] as const).map(([id, label, I]) => (
            <button key={id} type="button" role="tab" aria-selected={mobile === id} onClick={() => setMobile(id)} className={cn('flex h-7 items-center gap-1.5 rounded-full px-3 text-[13px] font-medium', mobile === id ? 'bg-primary text-white' : 'text-muted')}><I size={14} />{label}</button>
          ))}
        </div>
      </div>
      <StudioPanels chat={chatPanel} preview={previewPanel} mobile={mobile} previewDefault={hasApp || generating} />
    </div>
  )
}

function TabBtn({ active, onClick, label, icon, disabled, text }: { active: boolean; onClick: () => void; label: string; icon: ReactNode; disabled?: boolean; text?: boolean }) {
  return (
    <button type="button" role="tab" aria-selected={active} aria-label={label} title={label} disabled={disabled} onClick={onClick} className={cn('flex h-7 items-center justify-center gap-1.5 rounded-md border border-transparent text-[13px] font-medium whitespace-nowrap transition-colors disabled:opacity-40', text ? 'px-2.5' : 'w-8', active ? 'border-[#2B7FFF]/45 bg-primary-soft text-link' : 'text-muted hover:text-fg')}>
      {icon}{text && label}
    </button>
  )
}

function IconBtn({ label, onClick, children, blocked }: { label: string; onClick: () => void; children: ReactNode; blocked?: string }) {
  return <button type="button" aria-label={label} title={blocked || label} disabled={!!blocked} onClick={onClick} className="disabled:cursor-not-allowed disabled:opacity-40 flex size-8 items-center justify-center rounded-lg text-muted transition hover:bg-surface hover:text-fg">{children}</button>
}

function PreviewBody({ tab, app, config, page, setPage, device, review, marks, pages, selectMode, held, onAsk }: { marks?: ChangeMark[]; tab: Tab; app: PApp | null; config: { id: string; card: ReactNode } | null; page: string; setPage: (p: string) => void; device: Device; review: ReactNode | null; pages: { id: string; label: string }[]; selectMode: boolean; held: GeniSelection[]; onAsk: (s: GeniSelection) => void }) {
  if (tab === 'review') return <div className="scroll-thin h-full overflow-y-auto">{review}</div>
  // a drafted configuration takes the preview; the Data tab keeps showing the project's own sample data
  if (config && tab === 'preview') return <>{config.card}</>
  if (!app) return <>{config?.card}</>
  // the Data tab is the real records page of a module (the Overview has no records, so it opens the first module)
  const dataPage = page === OVERVIEW ? (pages[1]?.id ?? OVERVIEW) : page
  return <PreviewFrame world={app.world} error={app.error} page={tab === 'data' ? dataPage : page} onPage={setPage} device={device} selectMode={selectMode} held={held} onAsk={onAsk} marks={marks} />
}

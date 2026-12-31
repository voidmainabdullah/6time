import { PlannedChanges } from '#/components/studio/PlannedChanges'
import { executionFromProposal } from '#/genius/present/fromProposal'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Info } from 'lucide-react'
import { useModules, usePageTitle, usePerms, useWorkspace, useWsId } from '#/hooks/useData'
import { readConfig } from '#/genius/config/storePort'
import { OperateCard } from '#/components/studio/OperateCard'
import { BulkCard } from '#/components/studio/BulkCard'
import { RecordCard } from '#/components/studio/RecordCard'
import { AiMemoryPanel } from '#/components/studio/AiMemoryPanel'
import { applyProposal } from '#/genius/service/actions'
import { planPreview } from '#/genius/preview/planPreview'
import { computePlanHash } from '#/genius/service/planHash'
import { confirmationsOfProposal } from '#/genius/service/architect-run'
import { fetchHealth } from '#/genius/service/transport'
import { useGeniusStore } from '#/genius/state/geniusStore'
import type { HealthInfo } from '#/genius/server/handlers'
import { useGo } from '#/components/layout/AppLink'
import { StudioView } from '#/components/studio/StudioView'
import { ReviewPanel } from '#/components/studio/ReviewPanel'
import { fromBlueprint, fromProject, stashPreview, type PApp } from '#/components/studio/previewModel'
import { useStudioSelection } from '#/stores/studioSelectionStore'
import { approveAction, cancelAction, refreshAction, approveServerRun, cancelServerRun, earlierMessages, answerAsked, cancelBulk, cancelOperate, confirmOperate, cancelConfig, cancelRecord, confirmBulk, decideBulkField, cancelStudio, confirmConfig, confirmRecord, editConfig, retryTurn, sendToStudio, setAccessMode, skipAsked, useSession, useStudioStore, type ChatLink } from '#/stores/studioStore'
import { ConfigCard } from '#/components/studio/ConfigCard'
import { useConfigNav } from '#/stores/configNavStore'
import { useSelectionStore } from '#/stores/selectionStore'
import { useWorkspaceStore } from '#/stores/workspaceStore'
import { useDashboardStore, useFormStore, useViewStore } from '#/stores/collections'
import { useEngineStore } from '#/stores/engineStore'
import { useUiStore } from '#/stores/uiStore'
import { isHomeWorkspace } from '#/services/workspaceService'
import { confirmDialog, toast } from '#/utils/toast'
import { startNewChat, useNewChatBlocked } from '#/components/studio/startNewChat'
import { uid } from '#/utils/id'
import { useChatStatus } from '#/stores/chatStatusStore'
import { useAuthStore } from '#/genius/auth/authStore'
import { useChatAddress } from '#/hooks/useChatAddress'
import { useConnectReturn } from '#/hooks/useConnectReturn'
import { Button } from '#/components/ui/Button'
import { ChatHistory } from '#/components/studio/ChatHistory'

/** Genius Studio: describe a CRM, see it appear on the right, publish it as its own project. */
export function GeniusPage() {
  const ws = useWsId()
  const workspace = useWorkspace()
  const all = useWorkspaceStore((s) => s.workspaces)
  const go = useGo()
  const perms = usePerms()
  const session = useSession(ws)
  const blocked = useNewChatBlocked()
  const modules = useModules()
  const proposals = useGeniusStore((s) => s.proposals)
  // the preview of a published project is drawn from its real configuration: a change to any part of it (not only a module) redraws it
  const forms = useFormStore((s) => s.items)
  const views = useViewStore((s) => s.items)
  const dashboards = useDashboardStore((s) => s.items)
  const engineDocs = useEngineStore((s) => s.docs)
  const [health, setHealth] = useState<HealthInfo | 'unreachable' | null>(null)
  const [publishing, setPublishing] = useState(false)
  usePageTitle('Genius Studio · Zedue')
  // loads the saved chat: the one the address names, else the newest
  const address = useChatAddress(ws)
  const connectReturn = useConnectReturn(ws)
  const thread = useChatStatus((s) => s.threads[ws])
  const historyStatus = useChatStatus((s) => s.byWs[ws])
  const signedIn = useAuthStore((s) => !!s.userId)
  const historyLoading = address.historyLoading || (!!ws && signedIn && (!historyStatus || historyStatus.state === 'loading'))
  const historyFailed = historyStatus?.state === 'unsaved' && !!historyStatus.unread
  const [chatsOpen, setChatsOpen] = useState(false)

  useEffect(() => {
    let live = true
    fetchHealth().then((h) => live && setHealth(h)).catch(() => live && setHealth('unreachable'))
    return () => { live = false }
  }, [])

  const home = workspace ? isHomeWorkspace(workspace, all) : true
  const proposal = session.proposalId ? proposals.find((p) => p.id === session.proposalId) : undefined
  const published = [...session.chat].reverse().find((c) => c.kind === 'published')
  const pendingRun = [...session.chat].reverse().find((c): c is Extract<typeof c, { kind: 'serverRun' }> => c.kind === 'serverRun' && c.lifecycle === 'awaiting_approval')
  // Review changes: the card the person opened, else the one that waits for them
  const [viewing, setViewing] = useState<string | null>(null)
  type Card = Extract<(typeof session.chat)[number], { kind: 'serverRun' | 'approval' }>
  const isCard = (c: (typeof session.chat)[number]): c is Card => c.kind === 'serverRun' || c.kind === 'approval'
  const reviewed = session.chat.find((c): c is Card => c.id === viewing && isCard(c)) ?? pendingRun ?? [...session.chat].reverse().find((c): c is Card => c.kind === 'approval' && c.state === 'waiting')
  // a newer plan takes over from an older card that was being looked at
  const pendingId = pendingRun?.id
  useEffect(() => setViewing(null), [ws, pendingId])
  const canBuild = perms.can('manageFields')

  // the preview is built from the real compiled design: a new design as it will be created, a waiting change on top of the project, or the project itself
  const open = proposal && (proposal.state === 'draft' || proposal.state === 'validated')
  // a waiting plan is drawn on top of the project in the preview only, with marks on what it adds or changes; both go when it is decided
  const planned = useMemo(() => (pendingRun?.ops.length ? planPreview(readConfig(ws), pendingRun.ops, pendingRun.planHash) : null), [pendingRun?.ops, pendingRun?.planHash, modules, forms, views, dashboards, ws]) // eslint-disable-line react-hooks/exhaustive-deps
  const app = useMemo<PApp | null>(() => {
    if (planned?.marks.length) return fromProject(workspace?.name ?? 'Project', planned.config)
    if (proposal?.blueprint) return fromBlueprint(proposal.blueprint)
    // a workspace that already has modules is previewed from its real configuration, whether or not it is the home workspace: changes applied by the server land here
    if (modules.length) return fromProject(workspace?.name ?? 'Project', readConfig(ws), open && proposal.patch ? proposal.patch.ops : undefined)
    return null
  }, [planned, proposal, open, modules, forms, views, dashboards, engineDocs, workspace?.name, ws])

  // pointers into the preview belong to one project's chat: leaving it clears them
  useEffect(() => {
    useStudioSelection.getState().clear()
    useStudioSelection.getState().setSelectMode(false)
  }, [ws])

  // the exact plan on screen: Publish carries this hash, so a plan that changes underneath the person is refused
  const reviewedRef = useRef<{ id: string; hash: string } | null>(null)
  if (proposal && proposal.state === 'validated' && reviewedRef.current?.id !== proposal.id) reviewedRef.current = { id: proposal.id, hash: computePlanHash(proposal) }
  const reviewedPlanHash = proposal && reviewedRef.current?.id === proposal.id ? reviewedRef.current.hash : undefined
  const publishable = !!proposal && proposal.state === 'validated' && canBuild && !session.discussOnly
  const done = proposal?.state === 'accepted' || proposal?.state === 'superseded'

  const publish = async () => {
    if (!proposal || publishing || useStudioStore.getState().sessions[ws]?.discussOnly) return
    // removals and archives, from the proposal's operations and from what the compiler will remove: always an explicit yes
    const destructive = confirmationsOfProposal(proposal)
    if (destructive.length && !(await confirmDialog({ title: 'This change removes parts of the project', message: `${destructive.map((c) => c.reason).slice(0, 5).join('; ')}. Your records are kept, but these definitions go away. You can undo it from History.`, confirmLabel: 'Apply', danger: true }))) return
    if (useStudioStore.getState().sessions[ws]?.discussOnly) return
    if (!reviewedPlanHash) { toast.error('Nothing was changed', 'Review the plan first, then apply it.'); return }
    setPublishing(true)
    const r = applyProposal(proposal.id, { confirmDestructive: destructive.length > 0, approvedPlanHash: reviewedPlanHash })
    setPublishing(false)
    if (!r.ok) {
      toast.error('Nothing was changed', r.error)
      return
    }
    // read back what was saved: the result is only "applied" when the saved configuration matches the approved plan
    const verification = useGeniusStore.getState().proposals.find((x) => x.id === proposal.id)?.verification
    if (verification && verification.status !== 'SUCCESS') {
      toast.error(verification.status === 'FAILURE' ? 'Applied, but the result did not check out' : 'Partly applied', `${verification.verified} of ${verification.checked} changes were confirmed in the saved project. Not confirmed: ${verification.failed.map((f) => f.change.label).slice(0, 4).join(', ')}. You can undo it from History.`)
    }
    // the real read-back, drawn as the execution card (published only when every change was found in the saved project)
    const card = executionFromProposal(useGeniusStore.getState().proposals.find((x) => x.id === proposal.id) ?? proposal)
    if (card) useStudioStore.getState().push(ws, { id: uid('chat'), kind: 'assistant', text: card.type === 'execution_result' ? card.summary : '', presentation: card })
    const newWs = (r as { workspaceId?: string }).workspaceId
    if (newWs && newWs !== ws) {
      const name = useWorkspaceStore.getState().workspaces.find((w) => w.id === newWs)?.name ?? 'New project'
      useStudioStore.getState().push(ws, { id: uid('chat'), kind: 'published', workspaceId: newWs, name })
      toast.success('Project published', `“${name}” is in My projects.`)
    } else if (proposal.kind === 'build') {
      const name = useWorkspaceStore.getState().workspaces.find((w) => w.id === ws)?.name ?? 'this workspace'
      useStudioStore.getState().push(ws, { id: uid('chat'), kind: 'assistant', text: `Saved in “${name}”. Its modules are in the sidebar under Modules.`, tone: 'muted' })
      toast.success('Project saved', `It is in “${name}”. You can undo it from History.`)
    } else toast.success(r.duplicate ? 'Already applied' : 'Change applied', 'You can undo it from History.')
  }

  const openPublished = () => {
    if (published?.kind !== 'published') return
    useWorkspaceStore.getState().setCurrent(published.workspaceId)
    go('/genius')
  }

  /** the button under "Saved the calculation…": the module's tab, or the dashboard that was just saved */
  const openLink = (l: ChatLink) => {
    if (l.moduleId && l.tab) useConfigNav.getState().set({ tab: { moduleId: l.moduleId, tab: l.tab } })
    if (l.dashboardId) useSelectionStore.getState().set({ dashboardId: l.dashboardId })
    go(l.to)
  }

  const projects = all.filter((w) => !isHomeWorkspace(w, all)).map((w) => ({ id: w.id, name: w.name, current: w.id === ws }))

  const pickProject = (id: string) => {
    if (id === 'new') {
      useUiStore.getState().setNewProjectOpen(true)
      return
    }
    useWorkspaceStore.getState().setCurrent(id)
  }

  // a preview that cannot be handed to another tab says so (it used to do nothing)
  const stashFailed = () => toast.error('Could not open the preview in a new tab', 'This browser has no room left to store it. The preview here still works; free some browser storage and try again.')
  const share = () => {
    if (!app || !app.world) return toast.error('Nothing to share yet', app?.error ?? 'The preview has not been drawn.')
    if (!stashPreview(app)) return stashFailed()
    void navigator.clipboard?.writeText(`${location.origin}/preview`)
    toast.info('Preview link copied', 'It opens the latest preview in this browser.')
  }
  const openTab = () => {
    if (!app || !app.world) return toast.error('Nothing to open yet', app?.error ?? 'The preview has not been drawn.')
    if (!stashPreview(app)) return stashFailed()
    if (!window.open('/preview', '_blank', 'noopener')) toast.info('Your browser blocked the new tab', 'Allow pop-ups for this site, or copy the link with Share.')
  }

  const notice =
    health === 'unreachable' ? (
      <Note>The AI service could not be reached. Renaming, explaining and undo still work.</Note>
    ) : health && !health.geminiConfigured ? (
      <Note>AI is not connected yet. Add GEMINI_API_KEY to the server to turn building on. Exact changes still work.</Note>
    ) : !canBuild ? (
      <Note>Your role can ask questions but cannot publish changes.</Note>
    ) : null

  return (
    <>
    {connectReturn.state && (
      <div role="status" className="fixed inset-x-3 bottom-3 z-50 mx-auto flex max-w-lg flex-wrap items-center gap-3 rounded-xl border border-line bg-surface p-3 shadow-lg" data-testid="connect-resume">
        <p className="min-w-0 flex-1 text-sm text-fg">{connectReturn.state.app} connection is pending.</p>
        <Button size="sm" variant="primary" disabled={connectReturn.state.busy} onClick={() => void connectReturn.resume()}>{connectReturn.state.busy ? 'Checking…' : 'Check connection'}</Button>
        <Button size="sm" variant="ghost" onClick={() => void connectReturn.cancel()}>Dismiss</Button>
      </div>
    )}
    <ChatHistory ws={ws} open={chatsOpen} onClose={() => setChatsOpen(false)} onOpen={(id, at) => { setChatsOpen(false); address.open(id, at) }} onNew={() => void startNewChat(ws).then((ok) => ok && setChatsOpen(false))} />
    <StudioView
      onChats={() => setChatsOpen(true)}
      thread={thread}
      historyLoading={historyLoading}
      historyFailed={historyFailed}
      earlier={thread?.more ? () => earlierMessages(ws) : undefined}
      jump={address.jump}
      title={home ? 'New project' : (workspace?.name ?? 'Project')}
      projects={projects}
      onPickProject={pickProject}
      onHistory={() => go('/history')}
      onNewChat={() => void startNewChat(ws)}
      newChatBlocked={blocked}
      chat={session.chat}
      running={session.running}
      asking={session.asking}
      working={session.working}
      previewHint={session.previewHint}
      onSend={(t, files) => void sendToStudio(ws, t, { files })}
      onCancel={() => cancelStudio(ws)}
      onAnswers={(a) => answerAsked(ws, a)}
      onSkip={() => skipAsked(ws)}
      notice={notice}
      onRetry={session.retryable && session.request ? () => void sendToStudio(ws, session.request, { echo: false, selections: session.selections ?? [] }) : undefined}
      published={published?.kind === 'published' ? { name: published.name, onOpen: openPublished } : null}
      app={app}
      config={!session.config && session.operatePlan ? { id: session.operatePlan.id, card: <OperateCard plan={session.operatePlan} busy={session.running} readOnly={!!session.discussOnly} onConfirm={() => void confirmOperate(ws)} onCancel={() => cancelOperate(ws)} /> } : !session.config && session.bulkDraft ? { id: session.bulkDraft.id, card: <BulkCard draft={session.bulkDraft} readOnly={!!session.discussOnly} module={modules.find((m) => m.id === session.bulkDraft!.moduleId)} onDecide={(k, d) => decideBulkField(ws, k, d)} onConfirm={() => confirmBulk(ws)} onCancel={() => cancelBulk(ws)} /> } : !session.config && session.recordDraft ? { id: session.recordDraft.id, card: <RecordCard draft={session.recordDraft} readOnly={!!session.discussOnly} onConfirm={() => confirmRecord(ws)} onCancel={() => cancelRecord(ws)} /> } : session.config ? { id: session.config.id, card: <ConfigCard draft={session.config} readOnly={!!session.discussOnly} modules={modules} onConfirm={() => void confirmConfig(ws)} onEdit={() => { const to = editConfig(ws); if (to) go(to) }} onCancel={() => cancelConfig(ws)} /> } : null}
      onLink={openLink}
      onServerRun={{ approve: (id) => void approveServerRun(ws, id), cancel: (id) => cancelServerRun(ws, id) }}
      onAction={{ approve: (id) => void approveAction(ws, id), cancel: (id) => cancelAction(ws, id), refresh: (id) => void refreshAction(ws, id) }}
      onRetryItem={(id) => void retryTurn(ws, id)}
      onViewChanges={setViewing}
      marks={planned?.marks}
      review={reviewed ? (openCard) => <PlannedChanges key={reviewed.id} run={reviewed} modules={modules as never} onOpenApproval={() => openCard(reviewed.id)} /> : proposal ? <ReviewPanel proposal={proposal} cfg={readConfig(ws)} /> : null}
      reviewKey={pendingRun?.id}
      // a Genius plan has one approval, on its card in the chat; this button only turns a drafted design into a saved project
      publish={pendingRun || !proposal
        ? { label: 'Publish', hidden: true, disabled: true, busy: false, onClick: () => undefined }
        : { title: home || proposal.kind === 'build' ? 'Saves this draft as a real project. Until then it exists only in this preview.' : 'Saves this drafted change to the project. Until then it exists only in this preview.', label: done ? 'Published' : home || proposal?.kind === 'build' ? 'Publish' : 'Apply', disabled: !publishable || done, busy: publishing, onClick: () => void publish() }}
      onShare={share}
      onOpenTab={openTab}
      onMenu={() => useUiStore.getState().setMobileNav(true)}
      memory={<AiMemoryPanel workspaceId={ws} onOpenChat={address.open} />}
      access={{ mode: session.discussOnly ? 'read' : 'full', onChange: mode => setAccessMode(ws, mode), disabled: publishing || session.chat.some(c => c.kind === 'approval' ? c.state === 'running' : c.kind === 'serverRun' && (c.busy || c.lifecycle === 'applying')) }}
    />
    </>
  )
}

function Note({ children }: { children: React.ReactNode }) {
  return <p className="flex items-start gap-2 px-1 text-xs leading-relaxed text-muted-2"><Info size={13} className="mt-0.5 shrink-0" />{children}</p>
}

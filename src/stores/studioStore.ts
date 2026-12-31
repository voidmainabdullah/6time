import { blockedConnectionRequest, contextualEmailRequest } from '#/genius/intelligence/conversationContinuity'
import { boundedHistoryText } from '#/genius/intelligence/promptPurifier'
import type { Module } from '#/types'
import { withoutPhantomApproval } from '#/genius/intelligence/claims'
import { operateWithModel, runPlan, OPERATION_WORDS, type OperatePlan } from '#/genius/service/operate'
import { toCanonical } from '#/genius/ai/multilingual'
import { extractWithModel, looksStructured } from '#/genius/service/extractData'
import { newCorrelationId } from '#/genius/ai/observability'
import { confirmBulkDraft, decideField, draftBulk, findMention, undecided, type BulkDraft } from '#/genius/service/bulkDraft'
import { confirmRecordDraft, draftRecord, type RecordDraft } from '#/genius/service/recordDraft'
import { create } from 'zustand'
import { useAuthStore } from '#/genius/auth/authStore'
import { setChatStatus, setShownThread, useChatStatus } from '#/stores/chatStatusStore'
import { useWorkspaceStore } from '#/stores/workspaceStore'
import { clearUnsynced, keepUnsynced, readUnsynced, withUnsynced } from '#/genius/service/chatUnsynced'
import type { ID } from '#/types'
import type { Question } from '#/genius/blueprint/schema'
import { autoAnswer, autoAnswerConfigure, MAX_ASKED } from '#/genius/ai/auto-answer'
import { confirmDraft, type ConfigDraft } from '#/genius/service/configure'
import { refineOnServer } from '#/genius/service/refineClient'
import { isDiscussion, runGenius, type RunOutput, type StepEvent } from '#/genius/service/run'
import { analyzeSpeechAct, bareDecision, normalizeMessage } from '#/genius/intelligence/speechAct'
import { RECIPIENT_CONTEXT_MARK, recipientAddress } from '#/genius/intelligence/recipientReply'
import { actionRequest, answersQuestion, withAnswer, withData, withSelected } from '#/genius/intelligence/chatAction'
import { classifyTurn } from '#/genius/intelligence/conversationGate'
import { asksForNewCrm, withNoChangeNote } from '#/genius/intelligence/claims'
import { executionFromConfig } from '#/genius/present/fromProposal'
import { buildLocalPresentation, wantedPresentation } from '#/genius/present/localData'
import { gateReply, gateTurn, WAITING, type GatePending } from '#/genius/intelligence/turnGate'
import { useConfigNav } from '#/stores/configNavStore'
import { useSelectionStore } from '#/stores/selectionStore'
import { saveConfig } from '#/engine/service'
import { useEngineStore } from '#/stores/engineStore'
import type { ConfigKind, DashboardBody } from '#/engine/schema'
import { useSettingsStore } from '#/stores/settingsStore'
import { httpTransport } from '#/genius/service/transport'
import type { ProjectDestination, QuestionAnswer } from '#/genius/state/types'
import { destinationFromAnswers, withoutDestination } from '#/genius/service/projectDestination'
import { uid } from '#/utils/id'
import { sound } from '#/utils/sound'
import { afterPaint } from '#/components/studio/afterPaint'
import { friendlyStatus } from '#/utils/activityText'
import { describeOmitted } from '#/genius/service/salvage'
import { decompose } from '#/genius/core/decompose'
import { loadMcpTools } from '#/genius/service/mcpTools'
import { connectionIntent, connectionSuggestions, previewAppConnection, previewAppConnections, type AppConnectAction } from '#/genius/service/connectApp'
import { loadSpecialists } from '#/genius/service/specialistTools'
import { routeSemantically, intentOf, type SemanticDecision } from '#/genius/agent/router'
import { stateObservers } from '#/genius/agent/observers'
import type { AppState } from '#/genius/agent/registry'
import { readConfig } from '#/genius/config/storePort'
import { currentActor, submitProposal } from '#/genius/service/builder'
import { can } from '#/genius/permissions/policy'
import { agentById } from '#/genius/core/roster'
import type { Blueprint } from '#/genius/blueprint/schema'
import type { GeniSelection } from '#/genius/selection'
import { useGeniusStore } from '#/genius/state/geniusStore'
import type { ApprovalInfo } from '#/genius/service/serverExec'
import { decidesForMe, isCrmBuild, typedAnswers, type Requirement } from '#/genius/build/discovery'
import type { PlanView } from '#/genius/build/planView'
import { isPlanEdit } from '#/genius/build/revise'
import type { BuildReport } from '#/server/genius/buildReport'
import { announcePlan, needsServerState, onPlanNews, patchFor } from '#/genius/service/planReconcile'
import type { DesignAbout } from '#/genius/threads/designs'
import { approveOnServer, decideOnServer, openDesign, planStatusOnServer, planWithAnswers, proposeOnServer, renewDesign, revisePlanOnServer, saveDraftOnServer, serverExecutionEnabled, streamOnServer, type ServerPlan } from '#/genius/service/serverExec'
import { isPlanRefusal, planRecovery, humanFailureText, type PlanRecovery } from '#/genius/intelligence/recovery'
import { classifyFailure, errorMessage, FAILURE_SHORT, type FailureInfo, type FailureKind } from '#/lib/api'
import { newRequestId } from '#/genius/service/turnClient'
import type { ListTally } from '#/genius/build/recordList'
import type { Now } from '#/genius/present/changes'
import { nowOf } from '#/genius/present/planRows'
import { standingLines } from '#/genius/intelligence/standing'
import { workState, type TouchedRecord } from '#/genius/intelligence/workState'
import { focusOf, type RecordSet } from '#/genius/intelligence/recordSet'
import type { PendingApproval } from '#/genius/turn/contracts'
import { parseApproval, previewAgain, runApproval } from '#/genius/service/approvals'
import { applyActivity, applyFailure, applyFirstToken, applyReceived, applyResult, applyRetry, applyRoute, applySent, startTurn, type LiveTurn } from '#/genius/service/turnActivity'
import { clockOf, type TurnDiag } from '#/genius/service/turnDiagnostics'
import { slowPart } from '#/genius/service/turnTimings'
import { chipLabel, takeSelections } from '#/stores/studioSelectionStore'
import type { ChatFileRef } from '#/genius/threads/files'
import { learnFromAction } from '#/genius/state/aiMemoryStore'
import { useModuleStore as modulesNow } from '#/stores/moduleStore'
import type { StepResult } from '#/genius/service/operate'

const moduleNamed = (id: ID | undefined) => {
  const m = id ? modulesNow.getState().modules.find((x) => x.id === id) : undefined
  return m ? [{ name: m.name }] : []
}

/** what a confirmed plan teaches the AI memory: the modules it touched, the meeting settings and the people it wrote to */
function learnFromPlan(ws: ID, p: OperatePlan, results: StepResult[]) {
  const okSteps = p.steps.filter((_, i) => results[i]?.ok)
  const meeting = okSteps.find((s) => s.kind === 'meeting')
  learnFromAction(ws, {
    request: p.request,
    modules: okSteps.flatMap((s) => ('moduleName' in s && s.moduleName ? [{ name: s.moduleName }] : [])),
    meeting: meeting?.kind === 'meeting' ? { provider: meeting.provider || undefined, timezone: meeting.timezone, attendee: meeting.attendee } : undefined,
    emails: okSteps.flatMap((s) => (s.kind === 'email' ? [{ to: s.to }] : [])),
  })
}

/**
 * The conversation of GeniCRM Studio, per workspace. Every line of progress, every question and every answer lives
 * here (and is drawn in the chat column); the preview panel only ever receives the finished design.
 */
export type ChatItem = { historyAt?: string } & (
  /** `refs`: the labels of what the person pointed at in the preview with this message ("Field: Email") */
  | { id: string; kind: 'user'; text: string; refs?: string[]; /** the stored originals it came with */ files?: ChatFileRef[] }
  | {
    id: string; kind: 'assistant'; text: string; tone?: 'error' | 'muted'; link?: ChatLink; /** typed presentation from the server (validated again before it is drawn) */ presentation?: unknown
    /** the records this answer is about (ids and filters, saved with the message): what "those" and "their" mean next */
    recordSet?: RecordSet
    /** An explicit connection request: no credential or authorization URL is persisted. */
    appConnect?: AppConnectAction
    /** The exact request waiting solely on connection prerequisites, for a deliberate same-chat resume. */
    connectionWait?: { workspaceId: string; request: string }
    /** Server's unanswered question, tied to the request even if a tab closes before session save. */
    awaitingDetail?: NonNullable<StudioSession['openQuestion']>
    /** the reply stopped before the server finished it: what is shown is partial */
    incomplete?: boolean
    /** what failed, for the details view (machine code, status, trace id): never secrets */
    failure?: TurnFailure
    /** conversational response when planning stopped before an approval existed */
    recovery?: PlanRecovery
    /** a manual retry resends the SAME logical request (same request id), with its original text */
    retry?: TurnRetry
    retrying?: boolean
  }
  | { id: string; kind: 'steps'; steps: StepEvent[]; running: boolean; startedAt: number; ms?: number; outcome?: TaskOutcome; result?: TaskResult; strategy?: string;
      /** a streamed turn: one line while it is not known what it is (`open`) or is conversation (`chat`); the full rail once it is work */
      lane?: 'open' | 'chat' | 'work';
      /** what took the time in a slow turn, as measured */
      note?: string
      /** where its time went, for "Copy diagnostics": numbers and ids only */
      diag?: TurnDiag }
  | { id: string; kind: 'qa'; title: string; pairs: { q: string; a: string; auto: boolean }[] }
  | { id: string; kind: 'published'; workspaceId: ID; name: string }
  /** a plan proposed by the server execution path: reviewed here, approved by hash, executed and read back by the server */
  | { id: string; kind: 'serverRun'; request: string; ops: unknown[]; planHash: string; threadId?: string; approval?: ApprovalInfo; lifecycle: string; response: string; actions: { id: string; type: string; dependsOn: string[]; status: string; error?: string }[]; runId?: string; busy?: boolean; /** the plan in plain words, from the operations the hash covers */ plan?: PlanView; /** after the run: every planned item as read back */ report?: BuildReport; /** the read-back could not be made */ unverified?: boolean; /** whether this page shows what the run saved */ sync?: 'running' | 'done' | 'failed'; /** a pasted list: where every entry went */ tally?: ListTally; /** what the plan touches as it was before the run */ was?: Now }
  /** a change the AI proposed and the server signed: it runs only from the card's Approve button (`refresh`: it was refused untouched, so it can be previewed again) */
  | { id: string; kind: 'approval'; approval: PendingApproval; state: 'waiting' | 'running' | 'applied' | 'failed' | 'cancelled' | 'expired'; requestId: string; message?: string; refresh?: boolean; /** the outside service never confirmed: it may or may not have happened */ unsure?: boolean; /** what the person asked for, so a typed correction can start from it */ request?: string; /** whether this page shows what was saved */ sync?: 'running' | 'done' | 'failed'; /** the records it really changed, as the server confirmed them */ touched?: TouchedRecord[] }

)

export interface TurnFailure { kind: FailureKind; code: string; status: number; traceId?: string; turnId?: string; requestId?: string }
export interface TurnRetry { request: string; requestId: string; /** the activity rail of the failed attempt, cleared once the retry settles */ railId?: string; /** the line its answer goes to: the same one as the first time */ replyId?: string; /** `plan`: the request went straight to the planner (no stream) */ mode?: 'stream' | 'plan' }

/** how a task ended: done, failed, cancelled by the person, or paused until they answer */
export type TaskOutcome = 'done' | 'failed' | 'cancelled' | 'waiting'
/** what a finished task produced, so the summary never claims more than happened */
export type TaskResult = 'answer' | 'draft' | 'applied' | 'plain'

/** a button under a chat line that opens the page where something was saved */
export interface ChatLink {
  label: string
  to: string
  tab?: 'calculations' | 'rules'
  moduleId?: string
  dashboardId?: string
}

export interface StudioSession {
  chat: ChatItem[]
  running: boolean
  /** a calculation / rule / dashboard drafted from words, waiting for Confirm, Edit or Cancel (nothing is saved yet) */
  config: ConfigDraft | null
  /** a record written from words ("add employee Abdullah"), waiting for Confirm or Cancel; nothing is saved yet */
  recordDraft?: RecordDraft | null
  /** loose data for a module the person named with /Module_Name, waiting for their decisions and Confirm */
  bulkDraft?: BulkDraft | null
  /** changes to records and emails decided from one instruction, waiting for Confirm */
  operatePlan?: OperatePlan | null
  /** the docked questions belong to a configure request (they are never answered by guessing) */
  configuring: boolean
  /** questions that are genuinely ambiguous and shown in the docked card */
  asking: Question[] | null
  /** answers the client already gave silently, sent together with the user's own */
  autoPending: QuestionAnswer[]
  /** the docked questions are the server builder's: the request they belong to and what was answered in earlier rounds */
  building?: { request: string; requirements: Requirement[] } | null
  /** more questions of the local design, shown after the docked ones are answered */
  askLater?: Question[]
  request: string
  /** what was pointed at in the preview for the request above (kept for retries and for the rounds of questions) */
  selections?: GeniSelection[]
  proposalId?: string
  /** where the person chose to save the project being designed (kept while its draft is open, so refining it does not ask again) */
  destination?: ProjectDestination
  retryable: boolean
  /** the request of the task that is working now (the preview picks its wording from it) */
  working?: string
  /** the last finished task changed something the preview shows (build, dashboard, form, UI): the preview opens for it */
  previewHint?: number
  /** discuss-only mode: Genius explains and answers, but drafts, plans and changes nothing */
  discussOnly?: boolean
  /** Full access: Genius may also plan removing, archiving, type changes and switching things on or off (each still needs Apply) */
  fullAccess?: boolean
  /** a record, email or meeting instruction the server answered with a question: the next message may be its answer */
  openQuestion?: { request: string; question: string; recipientContext?: string; candidates?: { id: string; text: string }[]; /** the next message is data to add, however it is written */ data?: string } | null
}


// ---- the chat lives in the person's database, not in this browser ----
const serverKnows = new Set<ID>()
/** the server can only work in a workspace the database has: make sure this one is there (once per page load) */
async function ensureServerWorkspace(ws: ID): Promise<void> {
  if (!ws || serverKnows.has(ws)) return
  try {
    const ok = await Promise.race([(await import('#/crm/sync/engine')).ensureWorkspaceOnServer(ws), new Promise<boolean>((r) => setTimeout(() => r(false), 10_000))])
    if (ok) serverKnows.add(ws)
  } catch { /* the turn reports its own error */ }
}

const restored = new Set<ID>()
const saveTimers = new Map<ID, ReturnType<typeof setTimeout>>()
/** load this workspace's saved chat once (never over a chat that already has messages) */
export function restoreChat(ws: ID): Promise<void> {
  if (!ws || restored.has(ws)) return Promise.resolve()
  // OAuth return/reload may construct the workspace session before auth has loaded.
  // A saved Read Only choice is enforced before resuming its task.
  if (storedReadOnly(ws) && !useStudioStore.getState().sessions[ws]?.discussOnly) useStudioStore.getState().patch(ws, { discussOnly: true, fullAccess: false })
  // the page and the floating panel both ask: one load answers both
  const p = restoring.get(ws) ?? restore(ws).finally(() => restoring.delete(ws))
  restoring.set(ws, p)
  return p
}
const restoring = new Map<ID, Promise<void>>()
/** saved conversations, message by message (chatThreads.ts); loaded with the first chat and undefined until then */
let threads: typeof import('#/genius/service/chatThreads') | undefined

/** what other pages and devices wrote, put into the chat where it belongs */
const applyRemote = (ws: ID) => (r: { items: ChatItem[]; removed: string[] }) => {
  if (!r.items.length && !r.removed.length) return
  useStudioStore.getState().patch(ws, (s) => ({ chat: threads!.mergeRemote(ws, s.chat, r) }))
}

/** tells the page which saved conversation it shows */
const noteThread = (ws: ID) => {
  const t = threads?.threadOf(ws)
  setShownThread(ws, t && { id: t.id, saved: t.saved, more: t.more, resume: t.resume, ...(t.info ? { title: t.info.title, lastActivityAt: t.info.lastActivityAt } : {}) })
}

/** Resume only the exact request attached to this card in the active conversation.
 * Old cards and standalone Connect requests never pick up a later, unrelated user message. */
export const waitingRequest = (ws: ID, cardId: string): { threadId: string; message: string } | undefined => {
  const threadId = threads?.threadOf(ws)?.id
  const card = useStudioStore.getState().sessions[ws]?.chat.find(c => c.id === cardId)
  const message = card?.kind === 'assistant' && card.appConnect?.workspaceId === ws ? card.appConnect.resumeMessage : undefined
  return threadId && /^[A-Za-z0-9_-]{1,80}$/.test(threadId) && message?.trim() && message.length <= 4000 ? { threadId, message } : undefined
}

/** the conversation an address names: opened by the first load instead of the newest one */
const wanted = new Map<ID, string>()
export const wantChat = (ws: ID, threadId: string) => { if (!restored.has(ws) && !restoring.has(ws)) wanted.set(ws, threadId) }

async function restore(ws: ID): Promise<void> {
  await ensureServerWorkspace(ws)
  persist ??= await import('#/genius/service/chatPersist')
  const { loadChat, saveCause } = persist
  // the saved conversations when this server has them; the one saved document when it does not
  if (useAuthStore.getState().userId) threads ??= await import('#/genius/service/chatThreads')
  // what this browser kept because it never reached the database belongs to one chat: that one is opened
  const kept = readUnsynced(ws)
  const asked = wanted.get(ws)
  wanted.delete(ws)
  let shown = threads ? await threads.loadThread(ws, (t) => showSaved(ws, t), kept?.threadId ?? asked) : 'off'
  // the named chat is gone or belongs to somebody else: the newest own one is opened, and the page says so (openChat below)
  if (threads && shown === null && !kept?.threadId && asked && ['access', 'deleted'].includes(threads.threadCause(ws))) shown = await threads.loadThread(ws, (t) => showSaved(ws, t))
  if (threads && shown === null && kept?.threadId && threads.threadCause(ws) === 'access') {
    // the database never got that chat at all: it goes on under the id it was begun with
    shown = await threads.loadThread(ws, () => undefined)
    if (shown === 'shown') { threads.newThread(ws, kept.threadId); showSaved(ws, { items: [], open: {} }) }
  }
  if (shown === 'shown') { watchAnswers(ws); return }
  const saved = shown === null ? null : await loadChat(ws)
  if (saved === null) {
    // could not read: never save over what may be there, say so, and keep trying (nothing is saved until the earlier chat is known)
    if (useAuthStore.getState().userId) {
      const cause = shown === null ? threads!.threadCause(ws) : saveCause(ws)
      setChatStatus(ws, { state: 'unsaved', unread: true, cause, reason: `Your earlier chat could not be loaded. ${cause === 'session' ? 'Sign in again to see it.' : cause === 'access' ? 'You may no longer have access to this workspace.' : cause === 'offline' ? 'You are offline; it is loaded when the connection is back.' : 'Trying again.'}` })
      keepLocal(ws)
      later(ws, 'load', () => { void restoreChat(ws) })
    }
    return
  }
  showSaved(ws, saved)
}

/** what the database has not confirmed is kept in this browser until it has (chatUnsynced.ts) */
function keepLocal(ws: ID) {
  const chat = useStudioStore.getState().sessions[ws]?.chat
  if (!chat?.length || !persist) return
  const thread = threads?.threadOf(ws)?.id
  keepUnsynced(ws, !restored.has(ws) ? persist.serializeItems(chat) : thread ? threads!.unsavedOf(ws, chat) : persist.unsavedItems(ws, chat), thread ?? '')
}
/** loaded with the first chat; kept here because a page that is closing has no time to load anything */
let persist: typeof import('#/genius/service/chatPersist') | undefined

function showSaved(ws: ID, saved: { items: ChatItem[]; open: Partial<StudioSession> }) {
  attempts.delete(`load:${ws}`)
  restored.add(ws)
  noteThread(ws)
  const { open } = saved, id = threads?.threadOf(ws)?.id
  const items = withUnsynced(withUnsynced(saved.items, readUnsynced(ws, '')), id ? readUnsynced(ws, id) : null)
  const cur = useStudioStore.getState().sessions[ws]
  if (items.length) {
    // already finished in an earlier visit: not loaded again. One that was open is checked against the server below
    for (const c of items) if (c.kind === 'serverRun' && c.lifecycle !== 'awaiting_approval' && c.lifecycle !== 'applying') pulled.add(c.id)
    // a question that was still open keeps the request it belongs to, so the next message can answer it
    if (!cur?.chat.length) useStudioStore.getState().patch(ws, { chat: items, ...open })
    // the person was faster than the load: the earlier messages go before what was typed meanwhile, and the next save has both
    else useStudioStore.getState().patch(ws, (s) => { const have = new Set(s.chat.map((c) => c.id)); return { chat: [...items.filter((c) => !have.has(c.id)), ...s.chat] } })
  }
  if (!cur?.chat.length && items.length === saved.items.length) setChatStatus(ws, { state: 'saved' })
  else dirty(ws, 0)
  void reconcileRuns(ws)
}

const watching = new Set<ID>()
/** an answer is still being written for another page or device: look for it now and then, for a few minutes. Nothing is sent again from here */
function watchAnswers(ws: ID) {
  if (watching.has(ws) || !threads?.threadOf(ws)?.waiting) return
  watching.add(ws)
  let n = 0
  const look = () => setTimeout(() => {
    void refreshChat(ws).finally(() => { if (threads?.threadOf(ws)?.waiting && ++n < 40) look(); else watching.delete(ws) })
  }, 8000)
  look()
}
/** what was written elsewhere since this page last looked */
const refreshChat = async (ws: ID) => { try { await threads?.catchUp(ws, applyRemote(ws)) } catch { /* the next look finds it */ } }

/** what waits to be saved is saved now; true when everything is (a chat that was deleted has nothing left to save) */
async function saved(ws: ID): Promise<boolean> {
  if (useChatStatus.getState().byWs[ws]?.cause === 'deleted') { clearTimeout(saveTimers.get(ws)); saveTimers.delete(ws); return true }
  const t = saveTimers.get(ws)
  if (t) { clearTimeout(t); saveTimers.delete(ws); await saveNow(ws) } else await saving.get(ws)
  if (useChatStatus.getState().byWs[ws]?.state === 'unsaved') await saveNow(ws)
  return useChatStatus.getState().byWs[ws]?.state !== 'unsaved'
}

/** Before an OAuth link leaves the page, protect the original card and its
 * request in the exact original conversation. A confirmed local unsynced copy
 * is sufficient when the remote save is slow; neither mechanism runs a turn. */
export async function saveChatForConnection(ws: ID, threadId?: string): Promise<boolean> {
  const actor=useAuthStore.getState().userId
  if(!actor)return true
  const current=()=>useAuthStore.getState().userId===actor&&useWorkspaceStore.getState().currentId===ws&&useChatStatus.getState().threads[ws]?.id===threadId
  if(!current()||useChatStatus.getState().byWs[ws]?.cause==='deleted')return false
  const chat=useStudioStore.getState().sessions[ws]?.chat
  if(!chat?.length)return true
  persist??=await import('#/genius/service/chatPersist')
  if(!current())return false
  // Keep the not-yet-acknowledged messages locally before starting any network
  // wait. The normal thread restore merges them by message id after OAuth.
  const pending=!restored.has(ws)?persist.serializeItems(chat):threadId&&threads?threads.unsavedOf(ws,chat):persist.unsavedItems(ws,chat)
  const local=!!pending.length&&keepUnsynced(ws,pending,threadId??'')
  const flush=async()=>{
    if(!restored.has(ws))return false
    do {if(!current()||!(await saved(ws)))return false}while(saveTimers.has(ws))
    return true
  }
  let timer:ReturnType<typeof setTimeout>|undefined
  try {
    const durable=await (local?Promise.race([flush(),new Promise<boolean>(r=>{timer=setTimeout(()=>r(false),2000)})]):flush())
    return current()&&useChatStatus.getState().byWs[ws]?.cause!=='deleted'&&(durable||local)
  } finally {if(timer)clearTimeout(timer)}
}

/**
 * "New chat". With saved conversations the one on screen stays in the list; false when it could not be saved, and then it stays on screen.
 * A server that has only the one document cannot put a chat aside: there the chat stays (false), because emptying it would throw it away.
 * Only without an account, where nothing is saved, does it simply empty the page.
 */
export async function newChat(ws: ID): Promise<boolean> {
  // it is not known yet what is saved here: find out first, so nothing typed meanwhile is thrown away
  if (!restored.has(ws) && useAuthStore.getState().userId && useStudioStore.getState().sessions[ws]?.chat.length) {
    await restoreChat(ws)
    if (!restored.has(ws)) return false
  }
  if (threads?.threadOf(ws)) {
    cancelStudio(ws)
    // again when something was said while it was being saved
    do { if (!(await saved(ws))) return false } while (saveTimers.has(ws))
    if (threads.newThread(ws)) setChatStatus(ws, { state: 'saved' })
  } else if (useAuthStore.getState().userId && useStudioStore.getState().sessions[ws]?.chat.length) return false
  useStudioStore.getState().reset(ws, true)
  noteThread(ws)
  return true
}
/** the newest wish wins: of two chats that are opened quickly one after the other, the first one's late answer is not shown */
const opening = new Map<ID, number>()
export type Opened = 'open' | 'unsaved' | 'gone' | 'failed' | 'stale'
/** shows another saved conversation; the one on screen is saved first, and stays when that or the opening did not work */
export async function openChat(ws: ID, threadId: string): Promise<Opened> {
  const turn = (opening.get(ws) ?? 0) + 1
  opening.set(ws, turn)
  const mine = () => opening.get(ws) === turn
  if (!restored.has(ws)) await restoreChat(ws)
  if (!mine()) return 'stale'
  if (!threads?.threadsOn()) return 'failed'
  if (threads.threadOf(ws)?.id === threadId) return 'open'
  cancelStudio(ws)
  do { if (!(await saved(ws))) return mine() ? 'unsaved' : 'stale' } while (saveTimers.has(ws))
  if (!mine()) return 'stale'
  const r = await threads.loadThread(ws, (t) => { useStudioStore.getState().reset(ws, true); showSaved(ws, t) }, threadId, () => mine() && !saveTimers.has(ws))
  if (!mine()) return 'stale'
  // something was said here while the other one was on its way: this one stays, with what was said
  if (r !== 'shown' && saveTimers.has(ws)) return 'unsaved'
  if (r === 'shown') { watchAnswers(ws); return 'open' }
  return ['access', 'deleted'].includes(threads.threadCause(ws)) ? 'gone' : 'failed'
}
const older = (ws: ID) => (r: { items: ChatItem[]; removed: string[] }) => { for (const c of r.items) if (c.kind === 'serverRun') pulled.add(c.id); applyRemote(ws)(r) }
/** earlier messages of a long conversation; false when they could not be read */
export async function earlierMessages(ws: ID): Promise<boolean> {
  try { await threads?.loadEarlier(ws, older(ws)); return true } catch { return false } finally { noteThread(ws) }
}
/** loads back to one message; false when it is not there any more */
export async function messagesBackTo(ws: ID, seq: number, id: string): Promise<boolean> {
  try { return !!(await threads?.loadBackTo(ws, seq, id, older(ws))) } catch { return false } finally { noteThread(ws) }
}
/** deletes a saved conversation. When it is the one on screen, an empty one takes its place and nothing of the old one is sent again */
export async function deleteChat(ws: ID, threadId: string): Promise<void> {
  if (!threads) return
  const shown = threads.threadOf(ws)?.id === threadId
  if (shown) cancelStudio(ws)
  await threads.deleteThread(ws, threadId)
  clearUnsynced(ws, threadId)
  if (!shown || threads.threadOf(ws)?.id !== threadId) return
  clearTimeout(saveTimers.get(ws))
  saveTimers.delete(ws)
  threads.newThread(ws)
  useStudioStore.getState().reset(ws)
  setChatStatus(ws, { state: 'saved' })
  noteThread(ws)
}

/** try again, further apart each time (3 s, 10 s, 30 s, then every minute), and at once when the connection comes back */
const WAITS = [3_000, 10_000, 30_000, 60_000]
const attempts = new Map<string, number>()
const retries = new Map<string, { timer: ReturnType<typeof setTimeout>; run: () => void }>()
function later(ws: ID, what: 'load' | 'save', run: () => void) {
  const key = `${what}:${ws}`, n = attempts.get(key) ?? 0
  attempts.set(key, n + 1)
  clearTimeout(retries.get(key)?.timer)
  retries.set(key, { run, timer: setTimeout(() => { retries.delete(key); run() }, WAITS[Math.min(n, WAITS.length - 1)]) })
}
/** "Retry": what waits for its next attempt is tried now */
export const retryChat = () => retryNow()
const retryNow = () => { for (const [key, r] of [...retries]) { clearTimeout(r.timer); retries.delete(key); r.run() } }

onPlanNews((n) => { void reconcileRuns(n.ws, n.threadId) })
if (typeof document !== 'undefined') document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') { for (const ws of restored) { void refreshChat(ws); void reconcileRuns(ws) } } else flushSaves()
})
if (typeof window !== 'undefined') {
  window.addEventListener('online', retryNow)
  window.addEventListener('pagehide', () => flushSaves())
}

const accessModeKey = (ws: ID) => { const actor = useAuthStore.getState().userId; return actor && ws ? `genius-access:${actor}:${ws}` : null }
const storedReadOnly = (ws: ID) => { try { const k = accessModeKey(ws); return !!k && sessionStorage.getItem(k) === 'read' } catch { return false } }
const EMPTY: StudioSession = { chat: [], running: false, config: null, configuring: false, asking: null, autoPending: [], request: '', retryable: false, discussOnly: false, fullAccess: true }

const EMPTY_READ: StudioSession = { ...EMPTY, discussOnly: true, fullAccess: false }
const emptyFor = (ws: ID) => storedReadOnly(ws) ? EMPTY_READ : EMPTY

interface StudioState {
  sessions: Record<ID, StudioSession>
  patch: (ws: ID, p: Partial<StudioSession> | ((s: StudioSession) => Partial<StudioSession>)) => void
  push: (ws: ID, item: ChatItem) => void
  reset: (ws: ID, preserveMode?: boolean) => void
}

export const useStudioStore = create<StudioState>((set) => ({
  sessions: {},
  patch: (ws, p) => set((s) => {
    const cur = s.sessions[ws] ?? emptyFor(ws)
    return { sessions: { ...s.sessions, [ws]: { ...cur, ...(typeof p === 'function' ? p(cur) : p) } } }
  }),
  push: (ws, item) => set((s) => {
    const cur = s.sessions[ws] ?? emptyFor(ws)
    return { sessions: { ...s.sessions, [ws]: { ...cur, chat: [...cur.chat, item] } } }
  }),
  reset: (ws, preserveMode) => set((s) => ({ sessions: { ...s.sessions, [ws]: { ...EMPTY, ...(preserveMode && (s.sessions[ws]?.discussOnly || storedReadOnly(ws)) ? { discussOnly: true, fullAccess: false } : {}) } } })),
}))

export const useSession = (ws: ID): StudioSession => useStudioStore((s) => s.sessions[ws]) ?? emptyFor(ws)

const aborters = new Map<ID, AbortController>()

const MAX_AUTO_ROUNDS = 2

/** Does the request change what the preview shows (a build, dashboard, form, layout)? A plain question does not. */
export const affectsPreview = (request: string): boolean => !/^\s*(what|which|who|when|where|why|how|show me|tell me|explain|list)\b/i.test(request) && !/\?\s*$/.test(request)

/** What went wrong, in plain words: what could not be done, why, and what state any partial change is in. */
export function failureText(what: string, why: string, partial = 'Nothing was changed.'): string {
  const w = what.trim().replace(/\s+/g, ' ')
  const short = w.length > 90 ? `${w.slice(0, 87)}...` : w
  return `I could not complete this: “${short}”.\n\nWhy: ${why.replace(/[.\s]+$/, '')}.\n\nStatus of changes: ${partial}`
}

/**
 * The unpublished design the person is looking at, when a selection should apply to it. Only a design that is still waiting to be
 * published counts; a published project is changed through its saved modules (the selection's ids are the real ones there).
 */
export function refinableDesign(ws: ID): Blueprint | undefined {
  const id = useStudioStore.getState().sessions[ws]?.proposalId
  const p = id ? useGeniusStore.getState().proposals.find((x) => x.id === id) : undefined
  return p && p.kind === 'build' && p.blueprint && (p.state === 'draft' || p.state === 'validated') ? p.blueprint : undefined
}

/** a session draft stays confirmable by chat for this long; after that it needs a fresh request */
const STUDIO_DRAFT_TTL_MS = 30 * 60_000

type StudioPending = GatePending & { confirm: () => unknown; cancel: () => void }

/** Every draft of this session that is waiting for the person's Confirm, in the order they were made. */
function studioPending(ws: ID): StudioPending[] {
  const s = useStudioStore.getState().sessions[ws]
  if (!s) return []
  const now = Date.now()
  const live = (createdAt?: string) => {
    const at = Date.parse(createdAt ?? '') || now
    return { createdAt: new Date(at).toISOString(), expiresAt: new Date(at + STUDIO_DRAFT_TTL_MS).toISOString(), status: WAITING }
  }
  const out: StudioPending[] = []
  if (s.recordDraft?.status === 'draft') out.push({ id: 'record', operationId: 'record.create', summary: s.recordDraft.summary.slice(0, 160), keywords: [s.recordDraft.moduleName.toLowerCase(), 'record'], ...live(s.recordDraft.createdAt), confirm: () => confirmRecord(ws), cancel: () => cancelRecord(ws) })
  if (s.bulkDraft?.status === 'draft') out.push({ id: 'bulk', operationId: 'record.import', summary: `Add ${s.bulkDraft.rows.length} record${s.bulkDraft.rows.length === 1 ? '' : 's'} to ${s.bulkDraft.moduleName}`, keywords: [s.bulkDraft.moduleName.toLowerCase(), 'records'], ...live(), confirm: () => confirmBulk(ws), cancel: () => cancelBulk(ws) })
  if (s.operatePlan?.status === 'draft') out.push({ id: 'operate', operationId: 'record.update', summary: s.operatePlan.summary.slice(0, 160), keywords: ['plan', 'email', 'meeting'], ...live(), confirm: () => confirmOperate(ws), cancel: () => cancelOperate(ws) })
  for (const c of s.chat) if (c.kind === 'approval' && c.state === 'waiting') out.push({ id: c.id, operationId: 'record.approve', summary: c.approval.preview.title.slice(0, 160), createdAt: new Date(now).toISOString(), expiresAt: c.approval.expiresAt, status: WAITING, confirm: () => undefined, cancel: () => cancelAction(ws, c.id) })
  if (s.config?.status === 'draft') out.push({ id: 'config', operationId: 'builder.configure', summary: s.config.summary.slice(0, 160), keywords: [s.config.kind, 'dashboard', 'rule', 'calculation'], ...live(), confirm: () => confirmConfig(ws), cancel: () => cancelConfig(ws) })
  return out
}

/**
 * Turn gate for the Studio chat, before any drafting or model call: "yes" / "haan" / "confirm" confirms exactly the one draft
 * that is waiting, "no" / "nahi" cancels it, and "Haan, lekin …" turns into a corrected request. Returns true when the turn was
 * handled here, a new request text for an amendment, or false to carry on as normal.
 */
async function gateStudioTurn(ws: ID, request: string): Promise<boolean | string> {
  const pending = studioPending(ws)
  const d = gateTurn(request, pending)
  if (d.kind === 'pass') return false
  const st = useStudioStore.getState()
  const reply = (text: string, tone?: 'error' | 'muted') => st.push(ws, { id: uid('chat'), kind: 'assistant', text, tone })
  // a server-signed card is approved with its own button, next to exactly what it will do; a typed "yes" never sends its token
  const cards = (ids: string[]) => ids.length > 0 && ids.every((id) => approvalItem(ws, id))
  if ((d.kind === 'confirm' && cards([d.action.id])) || (d.kind === 'disambiguate' && d.decision === 'confirm' && cards(d.candidates.map((c) => c.id)))) {
    reply('Press Approve on the card to go ahead. Nothing has been changed or sent yet.', 'muted')
    return true
  }
  if (d.kind === 'confirm') {
    await pending.find((p) => p.id === d.action.id)!.confirm()
    return true
  }
  if (d.kind === 'reject') {
    pending.find((p) => p.id === d.action.id)!.cancel()
    return true
  }
  if (d.kind === 'amend') {
    const p = pending.find((x) => x.id === d.action.id)!
    const card = approvalItem(ws, p.id)
    if (card) {
      p.cancel()
      return card.request ? withAnswer(card.request, `Approve “${card.approval.preview.title}”?`, `No, change it: ${d.amendment}`) : d.amendment
    }
    const before = st.sessions[ws]?.request ?? ''
    // the old draft (and its approval) is gone before the corrected one is made
    st.patch(ws, p.id === 'record' ? { recordDraft: null } : p.id === 'bulk' ? { bulkDraft: null } : p.id === 'operate' ? { operatePlan: null } : { config: null })
    return before ? `${before}. Change: ${d.amendment}` : d.amendment
  }
  if (d.kind === 'expired') pending.find((p) => p.id === d.action.id)?.cancel()
  reply(gateReply(d) ?? 'Nothing was changed.', 'muted')
  return true
}

/** Full Access is the normal proposal mode, not an authorization grant. Read Only
 * takes precedence even when a legacy session carries inconsistent flags. */
export const fullAccessOf = (s?: Pick<StudioSession, 'discussOnly' | 'fullAccess'>): boolean => !s?.discussOnly
export function setAccessMode(ws: ID, mode: 'full' | 'read') {
  const st = useStudioStore.getState()
  const current = st.sessions[ws]
  // The request/approval already in flight keeps its original mode; never present
  // a different access setting while a change is applying.
  if (current?.running || current?.chat.some(c => c.kind === 'approval' ? c.state === 'running' : c.kind === 'serverRun' && (c.busy || c.lifecycle === 'applying'))) return
  try { const k = accessModeKey(ws); if (k) { if (mode === 'read') sessionStorage.setItem(k, 'read'); else sessionStorage.removeItem(k) } } catch { /* storage unavailable: keep the in-memory mode */ }
  st.patch(ws, { discussOnly: mode === 'read', fullAccess: mode === 'full' })
}
export function setDiscussOnly(ws: ID, on: boolean) { setAccessMode(ws, on ? 'read' : 'full') }
export function setFullAccess(ws: ID, on: boolean) { setAccessMode(ws, on ? 'full' : 'read') }

/** A draft prepared earlier is not permission to dispatch it while Read Only is selected. */
function blockReadOnly(ws: ID): boolean {
  if (!useStudioStore.getState().sessions[ws]?.discussOnly) return false
  say(ws, 'Read Only is on. Switch to Full Access to approve this change. Nothing was changed or sent.', 'muted')
  return true
}

/**
 * When the AI cannot answer a summary or report request, the figures are still computed from the records. They are shown with a plain
 * note that the AI's written overview is missing, so the person is never left with only an error for a question the data can answer.
 */
async function dataFallback(ws: ID, request: string, stepsId: string, update: ((fn: (i: Extract<ChatItem, { kind: 'steps' }>) => Extract<ChatItem, { kind: 'steps' }>) => void) | null): Promise<boolean> {
  const turn = classifyTurn(request)
  if (turn.kind !== 'read' && turn.kind !== 'analysis') return false
  const presentation = await localPresentation(ws, request, 'The AI could not write an overview just now. These figures are counted directly from your records.')
  if (!presentation) return false
  if (update) update((i) => ({ ...i, running: false, ms: Date.now() - i.startedAt, outcome: 'done' }))
  else endTask(ws, stepsId, 'done', 'answer')
  useStudioStore.getState().push(ws, { id: uid('chat'), kind: 'assistant', text: 'The AI could not write an overview just now. These figures are counted directly from your records.', presentation })
  useStudioStore.getState().patch(ws, { running: false, working: undefined, retryable: true })
  return true
}

async function localPresentation(ws: ID, request: string, answer: string): Promise<unknown | undefined> {
  const wanted = wantedPresentation(request)
  if (!wanted || !classifyTurn(request).route.match(/read|conversation/)) return undefined
  try {
    const [{ useModuleStore }, { useRecordStore }, { useWorkspaceStore }] = await Promise.all([import('#/stores/moduleStore'), import('#/stores/recordStore'), import('#/stores/workspaceStore')])
    const modules = useModuleStore.getState().modules.filter((m) => m.workspaceId === ws)
    const records = useRecordStore.getState().records.filter((r) => r.workspaceId === ws)
    const name = useWorkspaceStore.getState().workspaces?.find?.((w: { id: string; name: string }) => w.id === ws)?.name
    return buildLocalPresentation({ request, wanted, answerText: answer, workspaceName: name, modules, records }) ?? undefined
  } catch {
    return undefined // a failed local read must never hide the answer
  }
}

function recentLines(ws: ID): string[] {
  const chat = useStudioStore.getState().sessions[ws]?.chat ?? []
  // settled in messages that are further back than what is loaded: what the work is about, and every requirement that still holds
  const kept = threads?.threadOf(ws)?.resume
  const goal = kept?.objective && !chat.some((c) => c.id === kept.objective!.id) ? [{ id: kept.objective.id, text: `The work this conversation is about: ${kept.objective.text.slice(0, 180)}`, no: true as const }] : []
  // cards are not chat lines: what they really did goes along as its own last line, so "that customer" has something exact to point at
  const state = workState(chat, (id) => modulesNow.getState().modules.find((m) => m.id === id)?.name, [...goal, ...(kept?.standing ?? [])])
  const spoken = chat.filter((c): c is Extract<ChatItem, { kind: 'user' | 'assistant' }> => c.kind === 'user' || (c.kind === 'assistant' && !c.appConnect))
  // the message being answered travels as the request itself; in the history too, the model would read the instruction twice
  if (spoken.at(-1)?.kind === 'user') spoken.pop()
  const lines = spoken.slice(state ? -9 : -10).map((c) => `${c.kind}: ${boundedHistoryText(c.text,5500)}`)
  return state ? [...lines, `assistant: ${state}`] : lines
}

/** true when the server path handled the message (a plan card or an error was shown); false to continue with the existing pipeline */
/** a step event updates the line it belongs to: by its own key when it has one (a repeated step is a new line), else by its id */
const sameStep = (a: StepEvent, b: StepEvent) => (a.key || b.key ? a.key === b.key : a.id === b.id)

/** Semantic routing is on in the browser (it needs the AI service); `genius.semanticRouting` = 0 turns it off. Without it the keyword classifier decides, as before. */
const ROUTING_KEY = 'genius.semanticRouting'
export const semanticRoutingEnabled = (): boolean => { try { return typeof localStorage !== 'undefined' && localStorage.getItem(ROUTING_KEY) !== '0' } catch { return false } }
let routingForced: boolean | undefined
/** tests and embedders can force it on or off */
export const forceSemanticRouting = (on: boolean | undefined) => { routingForced = on }
const routingOn = () => routingForced ?? semanticRoutingEnabled()

function appStateOf(ws: ID): AppState {
  const cfg = readConfig(ws)
  const actor = currentActor()
  return {
    hasModules: cfg.modules.some((m) => !m.system && !m.archived),
    moduleCount: cfg.modules.filter((m) => !m.system && !m.archived).length,
    workflowCount: cfg.workflows.length,
    hasVersions: useGeniusStore.getState().versions.some((v) => v.workspaceId === ws && !v.undone),
    canChange: can(actor.role, 'manageFields'),
    discussOnly: useStudioStore.getState().sessions[ws]?.discussOnly ?? false,
  }
}

/** Asks the router what the message means. Shows what it is doing; returns nothing (and the keyword classifier takes over) when it cannot answer. */
async function trySemanticRoute(ws: ID, request: string): Promise<SemanticDecision | undefined> {
  const st = useStudioStore.getState()
  const railId = uid('chat')
  const started = Date.now()
  const key = 'route#1'
  st.push(ws, { id: railId, kind: 'steps', steps: [{ id: 'core', key, agent: 'Router', label: 'Understanding what you mean', status: 'running', startedAt: started }], running: true, startedAt: started })
  const setRail = (steps: StepEvent[], running: boolean, outcome?: TaskOutcome) => useStudioStore.getState().patch(ws, (s) => ({ chat: s.chat.map((c) => (c.id === railId && c.kind === 'steps' ? { ...c, steps, running, outcome, ms: running ? undefined : Date.now() - started } : c)) }))
  const live: StepEvent[] = [{ id: 'core', key, agent: 'Router', label: 'Understanding what you mean', status: 'running', startedAt: started }]
  let decision: SemanticDecision | undefined
  try {
    const [mcp, specialists] = await Promise.all([loadMcpTools(ws), loadSpecialists(ws)])
    decision = await routeSemantically({
      extraTools: mcp.tools, grants: mcp.grants, specialists,
      request, history: recentLines(ws), state: appStateOf(ws), workspaceId: ws, correlationId: newCorrelationId(Date.now()), transport: httpTransport,
      observers: stateObservers(() => readConfig(ws), currentActor),
      onEvent: (e) => { if (e.phase === 'act' && e.tool) { live.push({ id: 'agent', key: `look#${live.length}`, agent: 'Router', label: `Looking at ${e.tool.replace(/_/g, ' ')}`, status: 'running', startedAt: Date.now() }); setRail([...live], true) } },
    })
  } catch { decision = undefined }
  const looked = live.slice(1).map((x) => ({ ...x, status: 'done' as const }))
  if (!decision) { setRail([{ ...live[0], status: 'skipped', detail: 'used the built-in rules' }], false, 'done'); useStudioStore.getState().patch(ws, (s) => ({ chat: s.chat.filter((c) => c.id !== railId) })); return undefined }
  setRail([{ ...live[0], status: 'done', ms: Date.now() - started, detail: `${decision.tool.replace(/_/g, ' ')}${decision.reason ? ` · ${decision.reason}` : ''}` }, ...looked], false, 'done')
  return decision
}

/** what this conversation says about the design being made: kept with it, so it can be taken up again long after the draft expired */
function aboutDesign(ws: ID, request: string, continues?: string): DesignAbout {
  const thread = useChatStatus.getState().threads[ws]?.id
  return {
    ...(thread ? { threadId: thread } : {}), ...(continues ? { continues } : {}), objective: request.slice(0, 2000), instruction: request.slice(0, 4000), questions: [],
    requirements: standingLines(useStudioStore.getState().sessions[ws]?.chat ?? []).slice(-60).map((l) => ({ text: l.text, status: l.no ? 'rejected' as const : 'accepted' as const })),
  }
}

/** Takes up a saved design again. Nothing is applied: a design goes back into the preview, a plan comes back as a new one to approve. */
export async function resumeDesign(ws: ID, id: string): Promise<void> {
  const { design, check, approval } = await openDesign(ws, id)
  const st = useStudioStore.getState(), s = design.state
  const part = (title: string, lines: string[]) => (lines.length ? [`${title}\n${lines.slice(0, 12).map((l) => `- ${l}`).join('\n')}`] : [])
  const no = [...check.problems, ...check.missingPermissions.map((p) => `Your role does not have the right "${p}".`)]
  const text = [
    `Saved design: ${design.title || 'Untitled'}, version ${design.revision}, last changed ${new Date(design.updatedAt).toLocaleDateString()}.`,
    ...part('You asked for', s.requirements.filter((r) => r.status === 'accepted').map((r) => r.text)), ...part('You did not want', s.requirements.filter((r) => r.status === 'rejected').map((r) => r.text)),
    ...part('Still open', s.questions), ...part('Changed in your CRM since then', check.changes), ...part('In the way now', no),
    ...(s.outcome ? [`Last result: ${s.outcome.text || s.outcome.lifecycle}`] : []),
    'Nothing was changed. Applying it needs your approval again.',
  ].join('\n\n')
  st.push(ws, { id: uid('chat'), kind: 'assistant', text })
  if (st.sessions[ws]?.discussOnly) return
  if (design.kind === 'blueprint') {
    const { proposal, outcome } = submitProposal(ws, { kind: 'build', raw: design.content, request: s.objective || design.title, intent: 'modify' })
    st.patch(ws, { proposalId: proposal.id, ...(outcome.report.ok ? { previewHint: Date.now() } : {}) })
    if (proposal.blueprint) void saveDraftOnServer(ws, proposal.id, proposal.blueprint, outcome.report.ok ? 'validated' : 'draft', { ...(design.ref ? { continues: design.ref } : {}) })
    return
  }
  if (no.length || !['expired', 'cancelled', 'failed', 'blocked', 'superseded'].includes(approval.phase)) return
  const plan = await renewDesign(ws, id, fullAccessOf(st.sessions[ws]))
  if (plan.lifecycle !== 'awaiting_approval') return
  st.push(ws, { id: uid('chat'), kind: 'serverRun', request: s.objective || design.title, ops: plan.ops ?? [], planHash: plan.planHash ?? '', threadId: plan.threadId, approval: plan.approval, lifecycle: plan.lifecycle, response: plan.response, actions: plan.actions, ...(plan.plan ? { plan: plan.plan } : {}), was: nowOf(ws, plan.ops ?? []) })
}

/** what crm.ask answers (server/genius/assistant AskResult) */
interface ActionReply { recordSet?: RecordSet; answer: string; approvals: unknown[]; clarification: { question: string; recipientContext?: string; recipientRequest?: string; candidates?: { id: string; label: string; module: string; preview?: Record<string, unknown> }[] } }

function showActionReply(ws: ID, request: string, r: Partial<ActionReply>, replyId?: string): TaskResult {
  // Opaque recipient context is only transport metadata, never displayed or kept on action-card request text.
  request = request.split(RECIPIENT_CONTEXT_MARK)[0]
  const st = useStudioStore.getState()
  const answer = withoutPhantomApproval(r.answer?.trim() || 'I could not work that out. Nothing was changed.', (r.approvals ?? []).some(a => !!parseApproval(a)))
  const questionText = answer.replace(/\s*Nothing (?:was|has been) (?:changed|sent|booked)\.\s*$/i, '').trim()
  const hasApproval=(r.approvals??[]).some(a=>!!parseApproval(a))
  const asked=r.clarification?.question??(!hasApproval&&/\?\s*$/.test(questionText)?questionText:undefined)
  const awaitingDetail=asked&&!hasApproval?{request:r.clarification?.recipientRequest??request,question:asked,...(r.clarification?.recipientContext?{recipientContext:r.clarification.recipientContext}:{}),candidates:r.clarification?.candidates?.map(c=>({id:c.id,text:`${c.label} (${c.module}, record ${c.id})`}))}:undefined
  const item:ChatItem={id:replyId??uid('chat'),kind:'assistant',text:answer,...(r.recordSet?{recordSet:r.recordSet}:{}),...(awaitingDetail?{awaitingDetail}:{})}
  st.patch(ws,s=>({chat:s.chat.some(c=>c.id===item.id)?s.chat.map(c=>c.id===item.id?item:c):[...s.chat,item],...(awaitingDetail?{openQuestion:awaitingDetail}:{})}))
  const shown=pushApprovals(ws,r.approvals??[],request)
  if ((r.approvals?.length ?? 0) > shown) st.push(ws, { id: uid('chat'), kind: 'assistant', tone: 'error', text: 'A proposed change could not be shown completely, so it cannot be approved. Nothing was changed. Ask for it again.' })
  return shown ? 'draft' : 'plain'
}

/**
 * The next message after a question about a waiting instruction. An answer is sent together with the instruction it belongs to; "no"
 * drops it; anything else is a new message. Returns true when it was settled here.
 */
function continueQuestion(ws: ID, text: string): string | true | null {
  const st = useStudioStore.getState()
  const q = st.sessions[ws]?.openQuestion
  if (!q) return null
  st.patch(ws, { openQuestion: null })
  if (bareDecision(normalizeMessage(text)) === 'reject') {
    st.push(ws, { id: uid('chat'), kind: 'assistant', text: 'Okay, I left it. Nothing was changed.', tone: 'muted' })
    return true
  }
  if (q.recipientContext) {
    if (st.sessions[ws]?.discussOnly) {
      st.patch(ws, { openQuestion: q })
      st.push(ws, { id: uid('chat'), kind: 'assistant', text: 'Read Only is on. Switch to Full Access to prepare the email and optional CRM update.' })
      return true
    }
    // This question only accepts one address, not arbitrary new instructions or a "yes".
    const address = recipientAddress(text)
    if (address) return withAnswer(q.request, q.question, address) + RECIPIENT_CONTEXT_MARK + q.recipientContext
    if (answersQuestion(text)) {
      st.patch(ws, { openQuestion: q })
      st.push(ws, { id: uid('chat'), kind: 'assistant', text: 'Please provide one email address, or say cancel.' })
      return true
    }
    return null
  }
  if (q.data) return actionRequest(text) || /\?\s*$/.test(text) ? null : withData(q.data, text)
  const emailDetails = /\b(?:subject|body|message|content)\b/i.test(q.question) && /^(?:subject|body|message)\s*:/i.test(text.trim())
  if (!emailDetails && !answersQuestion(text)) return null
  const n = /^\s*(?:number |no\.? |option |#)?(\d{1,2})[.)]?\s*$/i.exec(text)
  const picked = n ? q.candidates?.[Number(n[1]) - 1] : q.candidates?.filter((c) => c.text.toLowerCase().startsWith(`${text.trim().toLowerCase()} (`))
  const one = Array.isArray(picked) ? (picked.length === 1 ? picked[0] : undefined) : picked
  return withAnswer(q.request, q.question, one?.text ?? text)
}

/** "/Leads Sara, sara@x.com": the module named with a slash, turned into an instruction the server can act on */
async function mentionRequest(ws: ID, request: string): Promise<string | true | null> {
  if (!/(^|\s)\//.test(request)) return null
  const { useModuleStore } = await import('#/stores/moduleStore')
  const hit = findMention(request, useModuleStore.getState().modules.filter((m) => m.workspaceId === ws))
  const say = (text: string, tone?: 'error') => { useStudioStore.getState().push(ws, { id: uid('chat'), kind: 'assistant', text, tone }); return true as const }
  if (!hit) return null
  if ('unknown' in hit) return /^\s*\//.test(request) ? say(`There is no module called “${hit.unknown}”. Your modules: ${hit.names.join(', ') || 'none yet'}. Type / to pick one.`, 'error') : null
  if ('ambiguous' in hit) return say(`“${hit.ambiguous.join('” and “')}” both fit. Type / and pick the exact module.`)
  if (!hit.rest) {
    useStudioStore.getState().patch(ws, { openQuestion: { request, question: '', data: hit.module.name } })
    return say(`Got it, ${hit.module.name}. Now send the data: one record per line, or any loose text. You will see every value before anything is saved.`)
  }
  // an instruction, a question or a design change says for itself what it wants; bare values are data to add
  const about = analyzeSpeechAct(hit.rest)
  if (about.route !== 'conversation' || about.act !== 'chat') return `${hit.rest.replace(/[.\s]+$/, '')} (in the ${hit.module.name} module)`
  return withData(hit.module.name, hit.rest)
}

type ServerRun = Extract<ChatItem, { kind: 'serverRun' }>
interface PlanCall {
  run: (requestId: string) => Promise<ServerPlan>
  /** answers given to the builder so far, kept if it has more to ask */
  requirements?: Requirement[]
  /** the plan that `run` changes: replaced when the new one is there, untouched otherwise */
  replaces?: string
  failed?: () => void
}

/** The builder's questions, answered: the same request goes back with everything known so far. */
async function continueBuild(ws: ID, a: { answers?: Requirement[]; decideForMe?: boolean; note?: string }): Promise<void> {
  const st = useStudioStore.getState()
  const s = st.sessions[ws]
  if (!s?.building || !s.asking || s.running || blockReadOnly(ws)) return
  const { building, asking } = s
  const answers = a.answers ?? []
  const requirements = [...building.requirements.filter((r) => !answers.some((x) => x.id === r.id)), ...answers]
  const request = a.note ? `${building.request}\n${a.note}` : building.request
  st.patch(ws, (x) => ({ asking: null, building: null, chat: x.chat.map((c) => (c.kind === 'steps' && c.outcome === 'waiting' ? { ...c, outcome: 'done' as const } : c)) }))
  const options = { history: recentLines(ws), fullAccess: fullAccessOf(s) }
  await planOnServer(ws, request, { requirements, run: (requestId) => planWithAnswers(ws, request, { requirements, decideForMe: a.decideForMe }, { ...options, requestId }), failed: () => st.patch(ws, { asking, building }) })
}

async function planOnServer(ws: ID, request: string, call: PlanCall): Promise<void> {
  const ctl = new AbortController()
  aborters.set(ws, ctl)
  useStudioStore.getState().patch(ws, { running: true, working: request, retryable: false })
  try { await tryServerPlan(ws, request, undefined, { call, signal: ctl.signal }) } finally {
    if (aborters.get(ws) === ctl) { aborters.delete(ws); useStudioStore.getState().patch(ws, { running: false, working: undefined }) }
  }
}

/** A message typed while the builder's questions are open. True when it was an answer to them (or dropped them). */
async function answerBuilder(ws: ID, text: string): Promise<boolean> {
  const st = useStudioStore.getState()
  const s = st.sessions[ws]
  if (!s?.building || !s.asking?.length || s.discussOnly) return false
  if (isCrmBuild(text) || actionRequest(text)) { st.patch(ws, { asking: null, building: null }); return false }
  // a question back is answered like any other; the builder's own questions stay open
  if (/\?\s*$/.test(text)) return false
  const only = s.asking.length === 1 ? s.asking[0] : undefined
  // "no" to "should anything happen by itself?" is an answer; to the rest it means: leave it
  if (bareDecision(normalizeMessage(text)) === 'reject' && only?.id !== 'automations') {
    st.patch(ws, (x) => ({ asking: null, building: null, chat: x.chat.map((c) => (c.kind === 'steps' && c.outcome === 'waiting' ? { ...c, outcome: 'cancelled' as const } : c)) }))
    st.push(ws, { id: uid('chat'), kind: 'assistant', text: 'Okay, I left it. Nothing was changed.', tone: 'muted' })
    return true
  }
  // "PKR, you decide the rest": what it does say is read together with the request
  if (decidesForMe(text)) { await continueBuild(ws, { decideForMe: true, note: text }); return true }
  const answers = typedAnswers(s.asking, text)
  if (answers.length) await continueBuild(ws, { answers })
  // "yes", "thanks", "hello": nothing is recorded and nothing is sent; the same questions are asked again
  else st.push(ws, { id: uid('chat'), kind: 'assistant', text: `I still need ${only ? 'this' : 'these'} before I can plan:\n\n${s.asking.map((q) => `- ${q.question}`).join('\n')}\n\nAnswer here or in the card, or say "you decide".` })
  return true
}

const USE_THE_BUTTON = 'Press Approve on the card to build exactly this plan. Nothing has been changed yet.'
/** A message about a plan that waits on its card: a change makes a new plan, "no" cancels it, and "yes" only points to the button. */
async function editWaitingPlan(ws: ID, text: string): Promise<boolean> {
  const st = useStudioStore.getState()
  const s = st.sessions[ws]
  const card = s?.chat.filter((c): c is ServerRun => c.kind === 'serverRun' && c.lifecycle === 'awaiting_approval' && !c.busy && !!c.plan).at(-1)
  if (!s || !card?.plan || s.discussOnly || studioPending(ws).length) return false
  const decision = bareDecision(normalizeMessage(text))
  const explicitlyApprove = /^(?:approve\s+(?:and\s+apply\s+)?(?:this|the)\s+plan|apply\s+(?:this|the)\s+plan)[.!]?$/i.test(text.trim())
  const onlyPending = s.chat.filter(c=>c.kind==='serverRun'&&c.lifecycle==='awaiting_approval').length===1
  if (explicitlyApprove && onlyPending && s.chat.filter(c=>c.kind!=='user' && !(c.kind==='assistant'&&c.text===USE_THE_BUTTON)).at(-1)?.id===card.id) {
    await approveServerRun(ws,card.id)
    return true
  }
  if (decision) {
    // only when the plan is the last thing that was said: a "yes" to something newer is not about it
    if (s.chat.filter((c) => c.kind !== 'user' && !(c.kind === 'assistant' && c.text === USE_THE_BUTTON)).at(-1)?.id !== card.id) return false
    if (decision === 'reject') cancelServerRun(ws, card.id)
    else st.push(ws, { id: uid('chat'), kind: 'assistant', text: USE_THE_BUTTON, tone: 'muted' })
    return true
  }
  if (!isPlanEdit(text, card.plan)) return false
  const base = { request: card.request, ops: card.ops, assumptions: card.plan.assumptions, confirmed: card.plan.confirmed, limitations: card.plan.limitations, ...(card.threadId && card.planHash ? { replaces: { threadId: card.threadId, planHash: card.planHash } } : {}) }
  const options = { history: recentLines(ws), fullAccess: fullAccessOf(s) }
  await planOnServer(ws, card.request, { replaces: card.id, run: (requestId) => revisePlanOnServer(ws, text, base, { ...options, requestId }) })
  return true
}

async function tryServerPlan(ws: ID, request: string, preFetched?: ServerPlan, o: { live?: Rail; requestId?: string; call?: PlanCall; signal?: AbortSignal; /** the id the server stored this plan's card under: the card here is the same one, never a second to approve */ cardId?: string } = {}): Promise<boolean> {
  const st = useStudioStore.getState()
  const requestId = o.requestId ?? newRequestId()
  // a streamed turn already has its live rail: the result is added to it. Otherwise the rail shows right away which agents this
  // request will involve (the same deterministic split the server makes), then replaces that with what each agent really did.
  const railId = o.live?.id ?? uid('chat')
  const started = o.live?.started ?? Date.now()
  const expected = decompose(request).filter((t) => t.agent !== 'verification')
  const core: StepEvent = { id: 'core', key: 'core#1', agent: 'Genius Core', label: 'Planning with specialist agents', status: 'running', startedAt: started, lines: expected.length ? [`will involve: ${expected.map((t) => agentById(t.agent).label).join(', ')}`] : ['working out what to change'] }
  if (!o.live) st.push(ws, { id: railId, kind: 'steps', steps: [core], running: true, startedAt: started })
  const setRail = (steps: StepEvent[], running: boolean, outcome?: TaskOutcome, strategy?: string) => useStudioStore.getState().patch(ws, (s) => ({ chat: s.chat.map((c) => (c.id === railId && c.kind === 'steps' ? { ...c, steps, running, outcome, ms: running ? undefined : Date.now() - started, ...(strategy ? { strategy } : {}) } : c)) }))
  // the rail of a streamed turn is its record of what happened: it stays; a planning-only rail is dropped when nothing was planned
  const dropRail = () => { if (!o.live) useStudioStore.getState().patch(ws, (s) => ({ chat: s.chat.filter((c) => c.id !== railId) })) }
  const settled = (result: TaskResult) => { if (o.live) endTask(ws, railId, 'done', result) }
  try {
    const plan: ServerPlan & Partial<ActionReply> = preFetched ?? (await (o.call ? o.call.run(requestId) : proposeOnServer(ws, request, recentLines(ws), st.sessions[ws]?.discussOnly ?? false, requestId, fullAccessOf(st.sessions[ws]), focusOf(st.sessions[ws]?.chat ?? []))))
    // the person pressed Stop: cancelStudio already closed the activity and said so
    if (o.signal?.aborted) return true
    if(plan.recovery && plan.lifecycle==='needs_input' && !plan.ops?.length && !plan.approval){
      const rec=plan.recovery
      if(o.live) { o.live.turn=applyResult(o.live.turn,{},Date.now());setRail(o.live.turn.steps,false,'done') }
      else setRail([{...core,status:'done',lines:undefined}],false,'done')
      const item:ChatItem={id:o.cardId??uid('chat'),kind:'assistant',text:plan.response,recovery:{...rec,requestId,...(plan.turn?.traceId?{traceId:plan.turn.traceId}:{}),...(plan.turn?.id?{turnId:plan.turn.id}:{})}}
      const continuation=(o.call?.requirements??[]).reduce((r,a)=>withAnswer(r,a.question??a.id,a.answer),request).slice(0,40000)
      st.patch(ws,s=>({chat:s.chat.some(c=>c.id===item.id)?s.chat.map(c=>c.id===item.id?item:c):[...s.chat,item],...(rec.question&&!o.call?.replaces?{openQuestion:{request:continuation,question:rec.question}}:{})}))
      if(!rec.question)o.call?.failed?.()
      return true
    }
    const agents = plan.agents ?? []
    if (o.live) {
      o.live.turn = applyResult(o.live.turn, { agents }, Date.now())
      setRail(o.live.turn.steps, false, 'done', plan.strategy)
    } else setRail([
      { ...core, status: 'done', ms: Date.now() - started, lines: undefined, detail: agents.length ? `${agents.length} agents worked on it` : 'planned' },
      ...agents.map((a, i): StepEvent => ({ id: 'agent', key: `agent#${i}`, agent: a.label, label: a.label, status: a.status === 'failed' || a.status === 'denied' || a.status === 'blocked' ? 'error' : a.status === 'skipped' ? 'skipped' : 'done', detail: a.detail })),
    ], false, 'done', plan.strategy)
    // the builder needs to know more before it can plan: its questions are docked, and nothing is planned yet
    if (plan.lifecycle === 'needs_input' && plan.discovery?.questions.length) {
      sound.ask()
      st.patch(ws, { asking: plan.discovery.questions, building: { request, requirements: o.call?.requirements ?? [] }, autoPending: [], askLater: [], configuring: false })
      endTask(ws, railId, 'waiting')
      st.push(ws, { id: uid('chat'), kind: 'assistant', text: plan.response })
      return true
    }
    if (plan.lifecycle === 'awaiting_approval' && (!plan.ops?.length || !/^[a-f0-9]{64}$/.test(plan.planHash ?? ''))) {
      throw new Error('The server did not return a valid approval plan. Nothing was changed.')
    }
    // a record, email or meeting instruction: what the server says about it, and a card for each change it proposes
    if (plan.turn?.capability === 'crm.ask' && plan.lifecycle !== 'awaiting_approval') { settled(showActionReply(ws, request, plan, o.cardId)); return true }
    // the server already answered (streamed turns): show its answer; otherwise conversation is answered by the existing chat path
    const about = plan.recordSet ? { recordSet: plan.recordSet } : {}
    if (plan.lifecycle !== 'awaiting_approval' && (plan.route === 'conversation' || plan.route === 'read') && (preFetched || plan.recordSet) && plan.response?.trim() && (!plan.presentation || (plan.recordSet && (plan.presentation as { type?: string }).type === 'answer'))) { dropRail(); settled('answer'); st.push(ws, { id: uid('chat'), kind: 'assistant', text: plan.response, ...about }); return true }
    if (plan.lifecycle !== 'awaiting_approval' && plan.route === 'conversation') { dropRail(); return false }
    if (plan.lifecycle !== 'awaiting_approval' && plan.route === 'read') {
      // only real data answers (summary / report / analysis) are drawn from the server; conversation stays on the existing path
      const t = (plan.presentation as { type?: string } | undefined)?.type
      if (t !== 'summary' && t !== 'report' && t !== 'analysis') { dropRail(); return false }
      settled('answer')
      st.push(ws, { id: uid('chat'), kind: 'assistant', text: plan.response, presentation: plan.presentation, ...about })
      return true
    }
    settled(plan.lifecycle === 'awaiting_approval' ? 'draft' : 'plain')
    if (o.call?.replaces) {
      // no new plan came of it: the one that is waiting stays exactly as it was
      if (plan.lifecycle !== 'awaiting_approval') { st.push(ws, { id: uid('chat'), kind: 'assistant', text: plan.response }); return true }
      cancelServerRun(ws, o.call.replaces, { text: 'Replaced by the changed plan below. Nothing was changed.', keepThread: plan.threadId })
    }
    const card: ChatItem = { id: o.cardId ?? uid('chat'), kind: 'serverRun', request, ops: plan.ops ?? [], planHash: plan.planHash ?? '', threadId: plan.threadId, approval: plan.approval, lifecycle: plan.lifecycle, response: plan.response, actions: plan.actions, ...(plan.plan ? { plan: plan.plan } : {}), ...(plan.tally ? { tally: plan.tally } : {}), was: nowOf(ws, plan.ops ?? []) }
    useStudioStore.getState().patch(ws, (s) => ({ chat: [...s.chat.filter((c) => c.id !== card.id), card] }))
    // a plan is on the table: questions of an earlier build are no longer open
    if (plan.lifecycle === 'awaiting_approval' && st.sessions[ws]?.building) st.patch(ws, { asking: null, building: null })
    return true
  } catch (e) {
    if (o.signal?.aborted) return true
    // No local fallback: running the request in the browser would skip the server's approval and verification. The person retries.
    const info = classifyFailure(e)
    // a question, or "it is already there", is an answer here too
    if (isPlanRefusal(info.code,info.status)) {
      const r=planRecovery(info.code,info.status,info.message,!!o.call?.replaces)
      setRail([{...core,status:'done',lines:undefined}],false,'done')
      st.push(ws,{id:o.cardId??uid('chat'),kind:'assistant',text:r.response,recovery:{...r.recovery,requestId,...(info.traceId?{traceId:info.traceId}:{}),...(info.turnId?{turnId:info.turnId}:{})}})
      if(r.recovery.question&&!o.call)st.patch(ws,{openQuestion:{request,question:r.recovery.question}})
      o.call?.failed?.()
      return true
    }
    if (!o.call && (info.code === 'needs_clarification' || info.code === 'nothing_to_change')) {
      setRail([{ ...core, status: 'done', lines: undefined }], false, 'done')
      st.push(ws, { id: uid('chat'), kind: 'assistant', text: info.message })
      if (info.code === 'needs_clarification') useStudioStore.getState().patch(ws, { openQuestion: { request, question: info.message } })
      return true
    }
    setRail([{ ...core, status: 'error', detail: FAILURE_SHORT[info.kind], lines: undefined }], false, 'failed')
    // answers and plan changes are not in `request`, so "Try again" could not repeat them: the questions or the plan are still there to use
    st.push(ws, failureItem(info, info.retryable && !o.call ? { request, requestId, railId, mode: 'plan' } : undefined))
    o.call?.failed?.()
    return true
  }
}

/** the chat line for a failed request: plain words, the diagnostics for the details view, and a retry when one can help */
function failureItem(info: FailureInfo, retry?: TurnRetry): ChatItem {
  return { id: uid('chat'), kind: 'assistant', tone: 'error', text: humanFailureText(info.message,info.kind,info.code,info.status), failure: failureOf(info, retry?.requestId), ...(retry ? { retry } : {}) }
}
const failureOf = (info: FailureInfo, requestId?: string): TurnFailure => ({ kind: info.kind, code: info.code, status: info.status, ...(info.traceId ? { traceId: info.traceId } : {}), ...(info.turnId ? { turnId: info.turnId } : {}), ...((requestId ?? info.requestId) ? { requestId: requestId ?? info.requestId } : {}) })

/** an instruction that cannot run without the server says exactly that: there is no local version of it, and none was tried */
function actionFailure(info: FailureInfo, e: unknown, request: string): FailureInfo {
  const kind = actionRequest(request)
  if (!kind || info.kind !== 'setup_required') return info
  const what = kind === 'email' ? 'Sending an email' : kind === 'meeting' ? 'Booking a meeting' : 'Changing records'
  const ai = /GEMINI|\bAI\b|ai_not_configured/.test(`${(e as Error).message} ${JSON.stringify((e as { data?: unknown }).data ?? '')} ${info.code}`)
  return { ...info, message: ai ? `${what} from chat needs the AI service, which is not set up on this server yet. An administrator needs to finish the setup. Nothing was changed or sent.` : `${what} from chat only works through the server database, and this app is not fully connected to it yet. An administrator needs to finish the setup. Nothing was changed or sent.` }
}

/** how often the words of an arriving reply are put on the page */
const WORDS_MS = 60

/** the live activity rail of one streamed turn */
interface Rail { id: string; started: number; turn: LiveTurn }
const openingLine = (r: { id: string; started: number }): ChatItem => ({ id: r.id, kind: 'steps', steps: startTurn(r.started).steps, running: true, startedAt: r.started, lane: 'open' })
/** whether this message goes straight to the server: nothing here is waiting for an answer to it, and it names no module with a slash */
const goesStraightToServer = (ws: ID, request: string) => {
  const s = useStudioStore.getState().sessions[ws]
  return serverExecutionEnabled() && !s?.openQuestion && !s?.building && !s?.asking?.length && !request.includes('/')
    && !s?.chat.some((c) => c.kind === 'serverRun' && c.lifecycle === 'awaiting_approval') && gateTurn(request, studioPending(ws)).kind === 'pass'
}

/**
 * Streams a free-text turn from the server; true when it was fully handled here. The activity card opens at once and moves with
 * what the server reports. A turn only succeeds on the server's terminal event: a dropped or cut-off stream is shown as an incomplete
 * answer with a retry, never as a finished one. `requestId` is ONE logical request; a manual retry passes the same one back.
 */
async function serverFirst(ws: ID, request: string, o: { requestId: string; replaces?: string[]; /** the activity line already on screen since the message was sent */ line?: { id: string; started: number }; /** the line a repeated request answers on */ replyId?: string }): Promise<boolean> {
  const st = useStudioStore.getState()
  const itemId = o.replyId ?? uid('chat')
  let shown = false
  /** a repeated request answers on the line that failed before, so both devices and the database keep one answer for one message */
  const put = (item: ChatItem) => useStudioStore.getState().patch(ws, (s) => ({ chat: s.chat.some((c) => c.id === item.id) ? s.chat.map((c) => (c.id === item.id ? item : c)) : [...s.chat, item] }))
  const show = (text: string) => {
    const cur = useStudioStore.getState()
    if (!shown) { shown = true; put({ id: itemId, kind: 'assistant', text }) } else cur.patch(ws, (s) => ({ chat: s.chat.map((c) => (c.id === itemId && c.kind === 'assistant' ? { ...c, text } : c)) }))
  }
  // every change here draws the whole studio again, and words can arrive faster than that takes: the first ones show at once, later ones
  // together every WORDS_MS (the reply itself is revealed smoothly in between). `flush` puts up what is still held, however the turn ends.
  let held: string | undefined, wordsTimer: ReturnType<typeof setTimeout> | undefined
  const flush = () => { clearTimeout(wordsTimer); wordsTimer = undefined; if (held !== undefined) { const t = held; held = undefined; show(t) } }
  const words = (soFar: string) => {
    if (!shown) { show(soFar); return }
    held = soFar
    wordsTimer ??= setTimeout(flush, WORDS_MS)
  }
  const started = o.line?.started ?? Date.now()
  const rail: Rail = { id: o.line?.id ?? uid('chat'), started, turn: startTurn(started) }
  let lane: 'open' | 'chat' | 'work' = 'open', note: string | undefined
  if (!o.line) st.push(ws, openingLine(rail))
  const draw = (running: boolean, outcome?: TaskOutcome, result?: TaskResult) => useStudioStore.getState().patch(ws, (s) => ({ chat: s.chat.map((c) => (c.id === rail.id && c.kind === 'steps' ? { ...c, steps: rail.turn.steps, running, lane, diag: clockOf(o.requestId)?.read(), ...(note ? { note } : {}), ...(running ? {} : { outcome, ms: Date.now() - started, ...(result ? { result } : {}) }) } : c)) }))
  const step = (fn: (t: LiveTurn) => LiveTurn) => { rail.turn = fn(rail.turn); draw(true) }
  const ctl = new AbortController()
  aborters.set(ws, ctl)
  st.patch(ws, { running: true, working: request, retryable: false })
  let firstToken = false, answered = false
  // the message on screen that is being answered. When what is sent is not what was typed (a reply to a question, say), the page saves it itself
  const message = [...(useStudioStore.getState().sessions[ws]?.chat ?? [])].reverse().find((c) => c.kind === 'user' && (!o.replaces?.length || c.text === request))
  const chatRef = message?.kind === 'user' && message.text === request ? threads?.beginTurn(ws, { messageId: message.id, replyId: itemId, railId: rail.id, ...(message.files?.length ? { files: message.files } : {}) }, !!o.replaces?.length) : undefined
  try {
    const r = await streamOnServer(ws, request, recentLines(ws), useStudioStore.getState().sessions[ws]?.discussOnly ?? false, { focus: focusOf(useStudioStore.getState().sessions[ws]?.chat ?? []), chat: chatRef, threadId: threads?.threadOf(ws)?.id, requestId: o.requestId, startedAt: started, signal: ctl.signal, fullAccess: fullAccessOf(useStudioStore.getState().sessions[ws]) }, {
      onSent: () => step(applySent),
      onReceived: () => step((t) => applyReceived(t, Date.now())),
      onRoute: (intent) => { lane = intent === 'CHAT' ? 'chat' : 'work'; step((t) => applyRoute(t, intent, Date.now())) },
      onActivity: (ev) => step((t) => applyActivity(t, ev, Date.now())),
      onRetry: (attempt) => step((t) => applyRetry(t, attempt, Date.now())),
      onDelta: (_d, soFar) => {
        if (!firstToken) { firstToken = true; step((t) => applyFirstToken(t, Date.now() - started)) }
        if (!shown) void afterPaint().then(() => clockOf(o.requestId)?.painted())
        words(soFar)
      },
    })
    flush()
    if (ctl.signal.aborted) return true
    note = slowPart(r.timings)
    if (r.intent === 'CHAT' && (shown || r.text) && r.data?.lifecycle !== 'awaiting_approval' && !r.data?.recovery) {
      const final = withoutPhantomApproval(r.data?.response || r.text, false)
      show(final)
      rail.turn = { ...rail.turn, steps: rail.turn.steps.map((s) => (s.status === 'running' ? { ...s, status: 'done', ms: Date.now() - (s.startedAt ?? started) } : s)) }
      draw(false, 'done', 'answer')
      return true
    }
    const plan = r.data
    if (!plan) {
      // the server finished with nothing to show: the browser's own path answers it and opens its own activity
      useStudioStore.getState().patch(ws, (s) => ({ chat: s.chat.filter((c) => c.id !== rail.id) }))
      return false
    }
    draw(true) // the finished timings go on the card before the plan is put under it
    useStudioStore.getState().patch(ws, { running: false, working: undefined })
    const handled = await tryServerPlan(ws, request, plan, { live: rail, requestId: o.requestId, ...(plan.lifecycle === 'awaiting_approval' || chatRef && !shown ? { cardId: itemId } : {}) })
    answered = !!useStudioStore.getState().sessions[ws]?.chat.some((c) => c.id === itemId && (c.kind === 'serverRun'||c.kind==='assistant'))
    return handled
  } catch (e) {
    flush()
    // the person pressed Stop: cancelStudio already closed the activity and said so
    if (ctl.signal.aborted || (e instanceof DOMException && e.name === 'AbortError')) return true
    // The server resolved the provider BEFORE any action. Recheck account availability in this exact workspace,
    // then persist one actual Connect card per disconnected app. Never convert arbitrary errors into connection prompts.
    const suggested=connectionSuggestions(e)
    if(!shown&&suggested.length&&useStudioStore.getState().sessions[ws]?.discussOnly){
      draw(false,'done','plain');answered=true;put({id:itemId,kind:'assistant',text:'Discuss Only is on. Switch it off before connecting an app. Nothing was connected or changed.'});return true
    }
    if(!shown&&suggested.length&&!useStudioStore.getState().sessions[ws]?.discussOnly){
      const previews=await previewAppConnections(ws,suggested).catch(()=>[{kind:'blocked' as const,text:'I could not verify app availability. Check Integrations → Genius MCP.'}])
      if(ctl.signal.aborted)return true
      if(!useStudioStore.getState().sessions[ws]?.discussOnly){
        rail.turn={...rail.turn,steps:rail.turn.steps.map(s=>s.status==='running'?{...s,status:'done',ms:Date.now()-(s.startedAt??started)}:s)}
        draw(false,'done','plain');answered=true
        put({id:itemId,kind:'assistant',text:(e as Error).message,...(request.length<=4000&&previews.some(p=>p.kind==='ready')?{connectionWait:{workspaceId:ws,request}}:{})})
        for(const p of previews){
          // An explicit retry while prerequisites are still pending reuses the original card.
          if(p.kind==='ready'&&st.sessions[ws]?.chat.some(c=>c.kind==='assistant'&&c.appConnect?.workspaceId===ws&&c.appConnect.slug===p.action.slug&&c.appConnect.resumeMessage===request))continue
          st.push(ws,{id:uid('chat'),kind:'assistant',text:p.kind==='connected'?p.text+' Send the original request again to continue.':p.text,...(p.kind==='ready'?{appConnect:{...p.action,...(request.trim().length<=4000?{resumeMessage:request}:{})}}:{})})
        }
        return true
      }
    }
    const info = actionFailure(classifyFailure(e), e, request)
    // Older servers can still send the structured planning refusal as HTTP/SSE
    // error. Convert known pre-approval refusals to the same conversational reply.
    if(!shown&&isPlanRefusal(info.code,info.status)){
      const r=planRecovery(info.code,info.status,info.message)
      rail.turn=applyResult(rail.turn,{},Date.now());draw(false,'done','plain');answered=true
      put({id:itemId,kind:'assistant',text:r.response,recovery:{...r.recovery,requestId:o.requestId,...(info.traceId?{traceId:info.traceId}:{}),...(info.turnId?{turnId:info.turnId}:{})}})
      if(r.recovery.question)st.patch(ws,{openQuestion:{request,question:r.recovery.question}})
      return true
    }
    // the server needs one thing more: that is a question, not a failure, and the next message answers it
    if (info.code === 'needs_clarification' && !shown) {
      draw(false, 'done', 'plain')
      useStudioStore.getState().push(ws, { id: uid('chat'), kind: 'assistant', text: info.message })
      useStudioStore.getState().patch(ws, { openQuestion: { request, question: info.message } })
      return true
    }
    // everything in the request is already there: an answer, not an error
    if (info.code === 'nothing_to_change' && !shown) {
      draw(false, 'done', 'plain')
      useStudioStore.getState().push(ws, { id: uid('chat'), kind: 'assistant', text: info.message })
      return true
    }
    rail.turn = applyFailure(rail.turn, FAILURE_SHORT[info.kind], Date.now())
    draw(false, 'failed')
    const retry: TurnRetry | undefined = info.retryable ? { request, requestId: o.requestId, railId: rail.id, ...(chatRef ? { replyId: itemId } : {}) } : undefined
    // part of an answer is already on screen: it stays, marked incomplete, and is never run again somewhere else
    if (shown) useStudioStore.getState().patch(ws, (s) => ({ chat: s.chat.map((c) => (c.id === itemId && c.kind === 'assistant' ? { ...c, incomplete: true, failure: failureOf(info, o.requestId), ...(retry ? { retry } : {}) } : c)) }))
    else { answered = true; put({ ...failureItem(info, retry), ...(chatRef ? { id: itemId } : {}) }) }
    return true
  } finally {
    if (aborters.get(ws) === ctl) aborters.delete(ws)
    // the server is done with these lines: from here the page keeps them saved like any other
    threads?.endTurn(ws, chatRef)
    const old = o.replaces?.filter((id) => id !== itemId || !(shown || answered))
    useStudioStore.getState().patch(ws, (s) => ({ running: false, working: undefined, ...(old?.length ? { chat: s.chat.filter((c) => !old.includes(c.id)) } : chatRef ? { chat: [...s.chat] } : {}) }))
  }
}

/**
 * "Try again" on a failed request: the same text and the SAME request id, so the server replays a run that already finished instead
 * of running (and billing) it twice. The stale error and its activity are cleared once the retry settles, whichever way it goes.
 */
export async function retryTurn(ws: ID, itemId: string) {
  const s = useStudioStore.getState().sessions[ws]
  const item = s?.chat.find((c) => c.id === itemId)
  if (!s || s.running || !item || item.kind !== 'assistant' || !item.retry || item.retrying) return
  const retry = item.retry
  useStudioStore.getState().patch(ws, (x) => ({ chat: x.chat.map((c) => (c.id === itemId && c.kind === 'assistant' ? { ...c, retrying: true } : c)) }))
  const replaces = [itemId, ...(retry.railId ? [retry.railId] : [])]
  if (retry.mode === 'plan') {
    try { await tryServerPlan(ws, retry.request, undefined, { requestId: retry.requestId }) } finally {
      useStudioStore.getState().patch(ws, (x) => ({ chat: x.chat.filter((c) => !replaces.includes(c.id)) }))
    }
    return
  }
  await sendToStudio(ws, retry.request, { echo: false, requestId: retry.requestId, replaces, ...(retry.replyId ? { replyId: retry.replyId } : {}) })
}

export async function approveServerRun(ws: ID, itemId: string) {
  if (blockReadOnly(ws)) return
  const st = useStudioStore.getState()
  const item = st.sessions[ws]?.chat.find((c) => c.id === itemId)
  if (!item || item.kind !== 'serverRun' || item.lifecycle !== 'awaiting_approval' || item.busy) return
  const patch = (p: Partial<Extract<ChatItem, { kind: 'serverRun' }>>) => st.patch(ws, (x) => ({ chat: x.chat.map((c) => (c.id === itemId && c.kind === 'serverRun' ? { ...c, ...p } : c)) }))
  // show progress at once: the run can take many seconds and used to look like a frozen screen until the modules suddenly appeared
  const before = { lifecycle: item.lifecycle, actions: item.actions }
  const at = item.threadId ? { threadId: item.threadId, planHash: item.planHash } : null
  patch({ busy: true, lifecycle: 'applying', was: nowOf(ws, item.ops), response: 'Applying your changes. This can take a few seconds. Nothing is published.', actions: item.actions.length ? item.actions.map((a) => ({ ...a, status: 'running' })) : [{ id: 'applying', type: 'apply', status: 'running', dependsOn: [] } as never] })
  try {
    // the exact operations and hash that were shown: the server refuses anything that hashes differently
    const r = item.threadId ? await decideOnServer(ws, { threadId: item.threadId, planHash: item.planHash, decision: 'approve', request: item.request }) : await approveOnServer(ws, item.request, item.ops, item.planHash)
    patch({ busy: false, lifecycle: r.lifecycle, response: r.response, actions: r.actions, runId: r.runId, ...(r.report ? { report: r.report } : {}), ...(r.unverified ? { unverified: true } : {}) })
    // a run that left something out can come with a correction: it is its own plan and card, and applies nothing until approved
    if (r.repair) st.push(ws, { ...(r.repair.plan ? { plan: r.repair.plan } : {}), id: uid('chat'), kind: 'serverRun', request: item.request, ops: r.repair.ops, planHash: r.repair.planHash, threadId: r.repair.threadId, approval: r.repair.approval, lifecycle: 'awaiting_approval', response: r.repair.summary, actions: [], was: nowOf(ws, r.repair.ops) })
  } catch (e) {
    // the answer is missing, or the plan was already decided somewhere else: the server's own record says what happened, nothing is sent again
    if (at && needsServerState(e)) {
      const seen = await followPlan(ws, itemId, at)
      if (seen) { if (at) announcePlan(ws, at.threadId); return }
      patch({ busy: false, lifecycle: before.lifecycle, actions: before.actions, response: `${errorMessage(e)} I could not check whether it was applied. Approve again to find out: the same plan is never applied twice.` })
      return
    }
    // the plan is still waiting for the person: it goes back to the approval state so it can be retried
    patch({ busy: false, lifecycle: before.lifecycle, actions: before.actions, response: errorMessage(e) })
    return
  }
  if (at) announcePlan(ws, at.threadId)
}

const FOLLOW_MS = 5 * 60_000
/** brings one card to the state the server has for its plan, waiting for a run that is still going. False: the state could not be read */
async function followPlan(ws: ID, itemId: string, at: { threadId: string; planHash: string }): Promise<boolean> {
  const card = () => useStudioStore.getState().sessions[ws]?.chat.find((c): c is RunItem => c.id === itemId && c.kind === 'serverRun')
  const until = Date.now() + FOLLOW_MS
  for (let wait = 400, misses = 0; Date.now() < until; wait = Math.min(wait * 1.5, 4000)) {
    const s = await planStatusOnServer(ws, at).catch(() => null)
    const now = card()
    if (!now || now.planHash !== at.planHash) return true // replaced or cleared while we asked
    if (!s?.phase) { if (++misses >= 3) return false } else {
      const p = patchFor(s)
      const going = p.lifecycle === 'applying'
      // a card that already shows the end of its run is never moved back
      if (now.lifecycle === 'awaiting_approval' || now.lifecycle === 'applying') useStudioStore.getState().patch(ws, (x) => ({ chat: x.chat.map((c) => (c.id === itemId && c.kind === 'serverRun' ? { ...c, ...p, ...(p.lifecycle === 'awaiting_approval' && now.lifecycle === 'applying' ? { actions: c.actions.map((a) => ({ ...a, status: 'planned' })), response: p.response ?? 'This plan was not started. It is still waiting for your approval.' } : {}), busy: going } : c)) }))
      if (!going) return true
    }
    await new Promise((r) => setTimeout(r, wait))
  }
  return false
}

type RunItem = Extract<ChatItem, { kind: 'serverRun' }>
const reconciling = new Set<string>()
/** every open plan of this chat, checked against the server: after a reload, when the tab is looked at again, or when another tab decided one */
export async function reconcileRuns(ws: ID, threadId?: string): Promise<void> {
  const open = (useStudioStore.getState().sessions[ws]?.chat ?? []).filter((c): c is RunItem => c.kind === 'serverRun' && !!c.threadId && !c.busy && (c.lifecycle === 'awaiting_approval' || c.lifecycle === 'applying') && (!threadId || c.threadId === threadId))
  await Promise.all(open.map(async (c) => {
    if (reconciling.has(c.id)) return
    reconciling.add(c.id)
    try { await followPlan(ws, c.id, { threadId: c.threadId!, planHash: c.planHash }) } finally { reconciling.delete(c.id) }
  }))
}

export function cancelServerRun(ws: ID, itemId: string, o: { text?: string; /** a thread the replacing plan lives in: not closed */ keepThread?: string } = {}) {
  const it = useStudioStore.getState().sessions[ws]?.chat.find((c) => c.id === itemId)
  // a pending approval is closed on the server too, so it cannot be approved later
  if (it && it.kind === 'serverRun' && it.threadId && it.threadId !== o.keepThread && it.lifecycle === 'awaiting_approval') { const thread = it.threadId; void decideOnServer(ws, { threadId: thread, planHash: it.planHash, decision: 'reject', request: it.request }).then(() => announcePlan(ws, thread)).catch(() => undefined) }
  useStudioStore.getState().patch(ws, (x) => ({ chat: x.chat.map((c) => (c.id === itemId && c.kind === 'serverRun' && c.lifecycle === 'awaiting_approval' ? { ...c, lifecycle: 'cancelled', response: o.text ?? 'Cancelled. Nothing was changed.' } : c)) }))
}

// ---- changes the AI proposed: shown as cards, run only by the person's click ----
type ApprovalItem = Extract<ChatItem, { kind: 'approval' }>
const approvalItem = (ws: ID, itemId: string) => useStudioStore.getState().sessions[ws]?.chat.find((c): c is ApprovalItem => c.id === itemId && c.kind === 'approval')
const patchApproval = (ws: ID, itemId: string, p: Partial<ApprovalItem>) => useStudioStore.getState().patch(ws, (x) => ({ chat: x.chat.map((c) => (c.id === itemId && c.kind === 'approval' ? { ...c, ...p } : c)) }))

/** puts proposed changes in the chat. It runs nothing; returns how many could be shown */
export function pushApprovals(ws: ID, approvals: readonly unknown[], request?: string): number {
  const valid = approvals.map(parseApproval).filter((a): a is PendingApproval => !!a)
  for (const approval of valid) useStudioStore.getState().push(ws, { id: uid('chat'), kind: 'approval', approval, state: 'waiting', requestId: newRequestId(), ...(request ? { request } : {}) })
  return valid.length
}

/** the Approve button. The only code that sends a confirmation token back */
export async function approveAction(ws: ID, itemId: string) {
  if (blockReadOnly(ws)) return
  const item = approvalItem(ws, itemId)
  if (!item || item.state !== 'waiting') return
  patchApproval(ws, itemId, { state: 'running', message: undefined })
  let before:import('#/types').CrmRecord[]=[]
  let committed:TouchedRecord[]=[]
  try {
    if(item.approval.capability!=='mcp.call')before=(await import('#/stores/recordStore')).useRecordStore.getState().records.filter(r=>r.workspaceId===ws)
    const r = await runApproval(ws, item.approval, item.requestId)
    committed=r.touched??[]
    const inside = item.approval.capability !== 'mcp.call'
    // A sign-out, workspace reset or card removal can happen while the
    // network is running. Do not recreate chat state or a follow-up approval.
    if (approvalItem(ws,itemId)?.approval.token!==item.approval.token||approvalItem(ws,itemId)?.state!=='running') return
    patchApproval(ws, itemId, { state: r.ok ? 'applied' : 'failed', message: r.message, ...(r.unsure ? { unsure: true } : {}), ...(r.touched?.length ? { touched: r.touched } : {}), ...(inside ? { sync: 'running' as const } : {}) })
    if(r.ok&&!r.unsure&&r.next){
      const known=new Set(useStudioStore.getState().sessions[ws]?.chat.flatMap(c=>c.kind==='approval'?[c.approval.token]:[])??[])
      const fresh=r.next.approvals.filter(a=>{if(known.has(a.token))return false;known.add(a.token);return true})
      if(r.next.answer.trim())useStudioStore.getState().push(ws,{id:uid('chat'),kind:'assistant',text:r.next.answer})
      if(fresh.length){
        useStudioStore.getState().push(ws,{id:uid('chat'),kind:'assistant',text:'Next step is ready for your review. Nothing else will run until you approve it.'})
        pushApprovals(ws,fresh,item.request)
      }
    }
  } catch (e) {
    const f = e as { status?: number; code?: string; data?: { retryable?: boolean } }
    // no answer: it may or may not have run. The same request id makes the server replay the result, so pressing Approve again is safe
    if (f.status === 0 || f.data?.retryable) { patchApproval(ws, itemId, { state: 'waiting', message: `${errorMessage(e)} Press Approve again to check: it is never applied twice.` }); return }
    patchApproval(ws, itemId, { state: f.code === 'approval_expired' ? 'expired' : 'failed', message: errorMessage(e), refresh: ['approval_expired', 'approval_stale', 'approval_invalid'].includes(f.code ?? '') })
    return
  }
  if (item.approval.capability !== 'mcp.call') {
    const got = await import('#/crm/sync/engine').then((m) => m.pullWorkspace(ws)).catch(() => undefined)
    patchApproval(ws, itemId, { sync: got?.ok ? 'done' : 'failed' })
    if(got?.ok && committed.length){
      try{(await import('#/services/workflowEngine')).onApprovedRecords(ws,item.requestId,before,committed)}
      catch{patchApproval(ws,itemId,{message:'Records were saved. Check workflow history before retrying automation.'})}
    }
  }
}

export function cancelAction(ws: ID, itemId: string) {
  if (approvalItem(ws, itemId)?.state === 'waiting') patchApproval(ws, itemId, { state: 'cancelled', message: 'Cancelled. Nothing was changed.' })
}

/** "Preview again" on a refused or expired card: a fresh preview, which needs its own click */
export async function refreshAction(ws: ID, itemId: string) {
  if (blockReadOnly(ws)) return
  const item = approvalItem(ws, itemId)
  if (!item || !item.refresh || (item.state !== 'failed' && item.state !== 'expired')) return
  patchApproval(ws, itemId, { state: 'running', message: undefined })
  try {
    const r = await previewAgain(ws, item.approval)
    if ('approval' in r) patchApproval(ws, itemId, { state: 'waiting', approval: r.approval, requestId: newRequestId(), refresh: false })
    else patchApproval(ws, itemId, { state: 'failed', message: r.problem, refresh: false })
  } catch (e) { patchApproval(ws, itemId, { state: item.state, message: errorMessage(e) }) }
}

/** workspaces whose newest message is being drawn right now */
const drawing = new Set<ID>()

export async function sendToStudio(ws: ID, text: string, opts: { files?: ChatFileRef[]; answers?: QuestionAnswer[]; echo?: boolean; round?: number; stepsId?: string; selections?: GeniSelection[]; destination?: ProjectDestination; /** a manual retry: the original request id, and the failed lines it replaces */ requestId?: string; replaces?: string[]; replyId?: string } = {}) {
  const st = useStudioStore.getState()
  let request = text.trim()
  if (!request || (st.sessions[ws]?.running ?? false) || drawing.has(ws)) return
  const resume = !opts.requestId && opts.echo !== false && !opts.answers && !opts.files?.length && !st.sessions[ws]?.discussOnly ? blockedConnectionRequest(st.sessions[ws]?.chat ?? [], request, ws) : undefined
  const rawRequest = request
  const emailReply = contextualEmailRequest(request, recentLines(ws), !!st.sessions[ws]?.discussOnly) !== request
  if (emailReply) st.patch(ws,{openQuestion:null})
  if (resume) request = resume
  const stepsId = opts.stepsId ?? uid('chat')
  // what was pointed at in the preview travels with this message (and with its retries and follow-up rounds); the chips are used up
  const selections = opts.selections ?? takeSelections()
  // a new project asks where to save it every time; the answer is only carried through the follow-up rounds of THIS build and
  // while its unpublished draft is open (refining the draft must not ask again)
  const destination = opts.destination ?? (opts.answers || refinableDesign(ws) ? st.sessions[ws]?.destination : undefined)
  // the line that says what is being waited for is drawn together with the message, not in a second drawing after it
  const connect = opts.echo !== false && !opts.answers && !opts.files?.length && !selections.length && !opts.requestId ? connectionIntent(request) : null
  const line = !connect && opts.echo !== false && !opts.answers && !selections.length && !opts.requestId && goesStraightToServer(ws, request) ? { id: uid('chat'), started: Date.now() } : undefined
  if (opts.echo !== false) st.patch(ws, (s) => ({ chat: [...s.chat, { id: uid('chat'), kind: 'user', text: rawRequest, ...(selections.length ? { refs: selections.map(chipLabel) } : {}), ...(opts.files?.length ? { files: opts.files } : {}) }, ...(line ? [openingLine(line)] : [])] }))
  // the message is on screen before anything else happens; a second Enter in that one frame is not a second message
  if (opts.echo !== false) { drawing.add(ws); try { await afterPaint() } finally { drawing.delete(ws) } }
  sound.send()
  if (connect) {
    const reply = (text: string, appConnect?: AppConnectAction) => st.push(ws, { id: uid('chat'), kind: 'assistant', text, ...(appConnect ? { appConnect } : {}) })
    if (useStudioStore.getState().sessions[ws]?.discussOnly) { reply('Discuss Only is on. Switch it off before connecting an app. Nothing was connected.'); return }
    if (connect.kind === 'clarify') { reply('Which app do you want to connect? Name one exact app (for example, Connect @hubspot). You can also check Integrations → Genius MCP.'); return }
    drawing.add(ws)
    try {
      const p = await previewAppConnection(ws, connect.slug)
      if (useStudioStore.getState().sessions[ws]?.discussOnly) reply('Discuss Only is on. Nothing was connected.')
      else reply(p.text, p.kind === 'ready' ? p.action : undefined)
    } catch (e) { reply(`I could not check the connection: ${errorMessage(e)} Nothing was connected.`) }
    finally { drawing.delete(ws) }
    return
  }
  // a confirmation, rejection or amendment of a waiting draft is settled before anything else (no model call)
  if (!resume && !emailReply && !line && !opts.answers && !selections.length && !opts.requestId) {
    // the answer to a question about an instruction comes first: "yes" or "2" belongs to it, not to an older card
    if (await answerBuilder(ws, request)) return
    const answered = continueQuestion(ws, request)
    if (answered === true) return
    if (answered === null && serverExecutionEnabled() && (await editWaitingPlan(ws, request))) return
    const gated = answered === null ? await gateStudioTurn(ws, request) : answered
    if (gated === true) return
    if (typeof gated === 'string') request = gated
    else if (serverExecutionEnabled()) {
      const named = await mentionRequest(ws, request)
      if (named === true) return
      if (named) request = named
    }
  }
  // records picked in the preview are changed on the server like any other record; their ids say which ones are meant
  const pickedData = selections.length > 0 && selections.every((x) => x.kind === 'data' && !!x.recordId) && !opts.answers && !opts.requestId && serverExecutionEnabled()
  if (pickedData) {
    const names = new Map(modulesNow.getState().modules.filter((m) => m.workspaceId === ws).map((m) => [m.id, m]))
    request = withSelected(request, selections.map((x) => { const m = x.moduleId ? names.get(x.moduleId) : undefined; const f = m?.fields.find((y) => y.id === x.fieldId); return `${x.recordId}${m ? ` in ${m.name}` : ''}${f ? `, field ${f.label}` : ''}` }))
  }
  // The SERVER decides what a message is (a one-word model call on the raw message, before anything is loaded). Conversation streams back
  // at once; anything that needs the workspace comes back as a plan or an answer. Only if the server could not make sense of it does
  // the browser's own reading below run.
  let serverSaidNoChange = false
  let serverRouted = false
  if (!opts.answers && (!selections.length || pickedData) && serverExecutionEnabled()) {
    // one request id per deliberate send (even of identical text); a retry brings back the original one
    if (await serverFirst(ws, request, { requestId: opts.requestId ?? newRequestId(), replaces: opts.replaces, line, ...(opts.replyId ? { replyId: opts.replyId } : {}) })) return
    // the server looked at it and had nothing to show or plan: the browser may only ANSWER it from here, never draft or apply it
    if (actionRequest(request, { discussOnly: st.sessions[ws]?.discussOnly ?? false })) {
      st.push(ws, { id: uid('chat'), kind: 'assistant', tone: 'error', text: 'The server did not prepare this change, so nothing was changed or sent. Send it again, or say which record you mean.' })
      return
    }
    serverRouted = true
    serverSaidNoChange = true
  }
  // Conversation first: greetings, "baat sun", "I have an idea" get an immediate reply with no CRM scan, no steps and no model call;
  // a message that might or might not be a request gets one short question. Nothing here can draft, apply or call a tool.
  if (!opts.answers && !selections.length) {
    const turn = classifyTurn(request, { discussOnly: st.sessions[ws]?.discussOnly ?? false, history: recentLines(ws) })
    const quick = turn.reply ?? (turn.kind === 'ambiguous' ? turn.clarify : undefined)
    if (quick) { st.push(ws, { id: uid('chat'), kind: 'assistant', text: quick }); return }
  }
  // The router decides what the message MEANS (build, change, ask, explain, chat...) from the abilities that are possible right now.
  // Where it cannot answer, everything below falls back to the keyword rules exactly as before.
  const sem = !opts.answers && !selections.length && routingOn() ? await trySemanticRoute(ws, request) : undefined
  if (sem?.tool === 'chat_reply' && sem.reply) { st.push(ws, { id: uid('chat'), kind: 'assistant', text: sem.reply }); return }
  if (sem?.tool === 'ask_clarification' && sem.question) { st.push(ws, { id: uid('chat'), kind: 'assistant', text: sem.question }); return }
  // Server execution path: commands are proposed by the server, reviewed here and approved by plan hash. Questions,
  // read-only and conversational messages never enter it. An unreachable server is a visible, retryable error, never a local run.
  if (!opts.answers && !selections.length && serverExecutionEnabled() && !serverRouted) {
    const turn = classifyTurn(request, { discussOnly: st.sessions[ws]?.discussOnly ?? false, history: recentLines(ws) })
    // writes get a reviewable plan; data questions get a typed summary/report; conversation never goes through here
    if (sem ? sem.mutating && sem.tool !== 'change_records' : (turn.mutating || turn.kind === 'read' || turn.kind === 'analysis')) {
      if (await tryServerPlan(ws, request)) return
      // the server decided this message is not a change (conversation, or a read it does not present): the browser must not
      // overrule it, so the local pipeline may only answer it, never draft or apply it (ADR-001, build intent moved to /turn)
      serverSaidNoChange = true
    }
  }
  const discussOnly = (st.sessions[ws]?.discussOnly ?? false) || serverSaidNoChange
  // questions, ideas, "what if" and negated instructions are answered, never drafted (they go straight to the answer path)
  const discussing = discussOnly || (sem ? !sem.mutating : isDiscussion(request))
  // a long description of a CRM to build (it may mention email, "and/or", people to add...) is never one of the small shortcuts below
  const brief = sem ? sem.tool === 'build_crm' : asksForNewCrm(request) || classifyTurn(request, { history: recentLines(ws), hasModules: true }).kind === 'build'
  const speech = analyzeSpeechAct(request)
  const draftingText = speech.act === 'command' && speech.route === 'conversation'
  // data for a module named with /Module_Name: the AI places each value in the right field and asks before creating a field that does not exist
  if (!brief && !discussOnly && !opts.answers && !selections.length && request.includes('/')) {
    const { useModuleStore } = await import('#/stores/moduleStore')
    const hit = findMention(request, useModuleStore.getState().modules.filter((m) => m.workspaceId === ws))
    if (hit && 'unknown' in hit) {
      st.push(ws, { id: uid('chat'), kind: 'assistant', tone: 'error', text: `There is no module called “${hit.unknown}”. Your modules: ${hit.names.join(', ') || 'none yet'}. Type / to pick one.` })
      return
    }
    if (hit && 'ambiguous' in hit) {
      st.push(ws, { id: uid('chat'), kind: 'assistant', text: `“${hit.ambiguous.join('” and “')}” both fit. Type / and pick the exact module.` })
      return
    }
    if (hit && 'module' in hit) {
      let tModule = hit.module
      let tRest = hit.rest
      if (!tRest) {
        st.push(ws, { id: uid('chat'), kind: 'assistant', text: `Got it, ${tModule.name}. Now send the data: one record per line, or any loose text. I will place each value in the right field.` })
        return
      }
      // changing, replacing, deleting records or sending an email: the AI decides what to do, the app resolves, validates and asks once
      if ((!AUTOMATE_RE.test(toCanonical(tRest)) || MAILISH_RE.test(toCanonical(tRest))) && OPERATION_WORDS.test(toCanonical(tRest))) {
        const r = await runOperate(ws, request, tModule, tRest)
        if (r.handled) return
        tModule = r.module
        tRest = r.text
      }
      // sentences in any language (Roman Urdu paragraphs, mixed text) are read by the AI; rows and "label: value" lists are read by rules, instantly
      let b: ReturnType<typeof draftBulk> | null = null
      let readNote = ''
      if (!looksStructured(tRest)) {
        const stepsId2 = uid('chat')
        st.push(ws, { id: stepsId2, kind: 'steps', steps: [{ id: 'handle', label: 'Reading your text and finding the records', status: 'running' }], running: true, startedAt: Date.now() })
        st.patch(ws, { running: true, working: request, retryable: false })
        const ctl2 = new AbortController()
        aborters.set(ws, ctl2)
        let ex: Awaited<ReturnType<typeof extractWithModel>>
        try {
          ex = await extractWithModel({ workspaceId: ws, correlationId: newCorrelationId(Date.now()), modules: useModuleStore.getState().modules.filter((m) => m.workspaceId === ws), target: tModule, request, data: tRest, transport: httpTransport, signal: ctl2.signal })
        } catch {
          ex = { kind: 'unavailable', why: 'error' }
        }
        aborters.delete(ws)
        const done = (outcome: TaskOutcome) => endTask(ws, stepsId2, outcome, outcome === 'done' ? 'draft' : undefined)
        st.patch(ws, { running: false, working: undefined })
        if (ctl2.signal.aborted) { done('cancelled'); return }
        if (ex.kind === 'draft') {
          done('done')
          b = { ...ex.draft, notes: ex.draft.notes }
          readNote = ' I read it with the AI and mapped every value to a field.'
        } else if (ex.kind === 'none') {
          done('failed')
          st.push(ws, { id: uid('chat'), kind: 'assistant', text: ex.message })
          return
        } else {
          // the AI could not be reached: rules still do what they can, and the person is told
          done('failed')
          st.push(ws, { id: uid('chat'), kind: 'assistant', tone: 'muted', text: 'The AI could not read this text just now, so I used the simple rules instead. Check the review carefully.' })
        }
      }
      b ??= draftBulk(ws, tModule, request, tRest)
      if ('empty' in b) {
        st.push(ws, { id: uid('chat'), kind: 'assistant', text: 'I could not find any data in that message. Send the data after the module name.' })
        return
      }
      st.patch(ws, { bulkDraft: b, recordDraft: null, config: null, asking: null, request, retryable: false })
      const ask = b.newFields.length ? ` ${b.newFields.length} value${b.newFields.length === 1 ? ' has' : 's have'} no field in ${b.moduleName} yet (${b.newFields.map((f) => f.label).join(', ')}). I will not create a field without your yes.` : ''
      st.push(ws, { id: uid('chat'), kind: 'assistant', text: `I found ${b.rows.length} record${b.rows.length === 1 ? '' : 's'} for ${b.moduleName}.${readNote}${ask}${b.problems.length ? `\n\nProblems: ${b.problems.slice(0, 3).join('; ')}.` : ''}` })
      return
    }
  }
  // "send email to someone@example.com that ...": no module needed, only an address and what to say
  if (!brief && !discussing && !draftingText && !opts.answers && !selections.length && !request.includes('/') && (!sem || sem.tool === 'change_records') && EMAIL_INTENT.test(request)) {
    const { useModuleStore } = await import('#/stores/moduleStore')
    const mods = useModuleStore.getState().modules.filter((m) => m.workspaceId === ws && !m.archived && !m.system)
    const target = mods.find((m) => request.toLowerCase().includes(m.name.toLowerCase())) ?? mods[0]
    const r = await runOperate(ws, request, target, request)
    if (r.handled) return
  }
  // a record from plain words ("add employee Abdullah in data"): drafted from the project's own modules, never guessed, and written only on Confirm
  if (!brief && !discussing && !opts.answers && !selections.length && (!sem || sem.tool === 'change_records')) {
    const rec = draftRecord(ws, request)
    if (rec?.kind === 'ambiguous') {
      st.push(ws, { id: uid('chat'), kind: 'assistant', text: rec.message })
      return
    }
    if (rec?.kind === 'draft') {
      const d = rec.draft
      st.patch(ws, { recordDraft: d, config: null, asking: null, request, retryable: false })
      st.push(ws, { id: uid('chat'), kind: 'assistant', text: d.problems.length ? `${d.summary}\n\nIt cannot be added yet: ${d.problems.join('; ')}. Send the missing details, for example “add ${d.moduleName.replace(/s$/i, '').toLowerCase()} ${d.lines[0]?.value ?? ''} with email name@example.com”.` : `${d.summary}${d.permission.allowed ? '' : `\n\n${d.permission.message}`}` })
      if (!d.problems.length && d.permission.allowed) st.push(ws, { id: uid('chat'), kind: 'assistant', tone: 'muted', text: 'Nothing is saved until you press Confirm.' })
      return
    }
  }
  // DATA pointed at in the preview (a record or one of its values): it is changed as records, through the operate path, never by redesigning the module
  if (selections.length && selections.every((x) => x.kind === 'data') && !opts.answers && !discussOnly) {
    const { useModuleStore } = await import('#/stores/moduleStore')
    const first = selections[0]
    const target = useModuleStore.getState().modules.find((m) => m.id === first.moduleId && m.workspaceId === ws)
    if (target) {
      const context = selections.map((x) => `Selected data: record id ${x.recordId ?? '?'} of module "${target.name}"${x.fieldId ? `, field "${target.fields.find((f) => f.id === x.fieldId)?.label ?? x.fieldId}"` : ''}${x.text ? `, value shown: "${x.text.slice(0, 200)}"` : ''}. Apply the request to this record only.`).join('\n')
      const r = await runOperate(ws, request, target, `${request}\n\n${context}`)
      if (r.handled) return
    }
  }
  // the follow-up rounds of one task (the app settling obvious details itself) continue the same activity, so its timer keeps the real start
  const continuing = !!opts.stepsId && st.sessions[ws]?.chat.some((c) => c.id === stepsId)
  if (continuing) st.patch(ws, (s) => ({ chat: s.chat.map((c) => (c.id === stepsId && c.kind === 'steps' ? { ...c, running: true, outcome: undefined, ms: undefined } : c)) }))
  else st.push(ws, { id: stepsId, kind: 'steps', steps: [], running: true, startedAt: Date.now() })
  st.patch(ws, { running: true, asking: null, building: null, askLater: [], request, selections, working: request, retryable: false, config: null, recordDraft: null, bulkDraft: null, operatePlan: null })
  const ctl = new AbortController()
  aborters.set(ws, ctl)
  const update = (fn: (i: Extract<ChatItem, { kind: 'steps' }>) => Extract<ChatItem, { kind: 'steps' }>) =>
    useStudioStore.getState().patch(ws, (s) => ({ chat: s.chat.map((c) => (c.id === stepsId && c.kind === 'steps' ? fn(c) : c)) }))
  let out: RunOutput | null = null
  let failed: string | null = null
  try {
    // refining the design open in the preview happens on the server (studio.refine); only when the server cannot be given the draft
    // does the browser refine it locally, and that only ever produces a preview (applying always needs the server's approval)
    const openDraft = selections.length && !opts.answers && !discussOnly && serverExecutionEnabled() ? refinableDesign(ws) : undefined
    const openId = useStudioStore.getState().sessions[ws]?.proposalId
    if (openDraft && openId) out = await refineOnServer(ws, { proposalId: openId, blueprint: openDraft, request, selections, onStep: (e) => update((i) => ({ ...i, steps: i.steps.some((x) => sameStep(x, e)) ? i.steps.map((x) => (sameStep(x, e) ? e : x)) : [...i.steps, e] })) })
    if (!out) out = await runGenius({ workspaceId: ws, request, answers: opts.answers, destination, selections, discussOnly, baseBlueprint: selections.length ? refinableDesign(ws) : undefined, signal: ctl.signal, ...(sem && intentOf(sem) ? { intentHint: intentOf(sem) } : {}), onStep: (e) => { if (e.status === 'running') sound.step(); update((i) => ({ ...i, steps: i.steps.some((s) => sameStep(s, e)) ? i.steps.map((s) => (sameStep(s, e) ? e : s)) : [...i.steps, e] })) } }, { transport: httpTransport })
  } catch (e) {
    if (!ctl.signal.aborted) failed = e instanceof Error ? e.message : 'unknown problem'
  }
  aborters.delete(ws)
  if (ctl.signal.aborted) {
    // cancelStudio already closed the activity at the moment of the click; keep that time
    useStudioStore.getState().patch(ws, { running: false, working: undefined })
    return
  }
  if (failed !== null) {
    if (await dataFallback(ws, request, stepsId, update)) return
    update((i) => ({ ...i, running: false, ms: Date.now() - i.startedAt, outcome: 'failed' }))
    useStudioStore.getState().push(ws, { id: uid('chat'), kind: 'assistant', tone: 'error', text: failureText(request, 'I ran into a problem while preparing the request', 'Nothing was changed.') })
    useStudioStore.getState().patch(ws, { retryable: true, running: false, working: undefined })
    return
  }
  update((i) => ({ ...i, running: false, ms: Date.now() - i.startedAt, outcome: 'done' }))
  useStudioStore.getState().patch(ws, { running: false, working: undefined })
  if (out) await handleOutput(ws, request, out, { ...opts, stepsId, selections, destination })
}

/** close the activity of a task with how it ended (the timer stops here) */
function endTask(ws: ID, stepsId: string | undefined, outcome: TaskOutcome, result?: TaskResult) {
  if (!stepsId) return
  useStudioStore.getState().patch(ws, (s) => ({ chat: s.chat.map((c) => (c.id === stepsId && c.kind === 'steps' ? { ...c, running: false, outcome, result: result ?? c.result, ms: c.ms ?? Date.now() - c.startedAt } : c)) }))
}

async function handleOutput(ws: ID, request: string, out: RunOutput, opts: { answers?: QuestionAnswer[]; round?: number; stepsId?: string; selections?: GeniSelection[]; destination?: ProjectDestination }) {
  const st = useStudioStore.getState()
  const say = (text: string, tone?: 'error' | 'muted') => st.push(ws, { id: uid('chat'), kind: 'assistant', text, tone })
  const sid = opts.stepsId
  const end = (outcome: TaskOutcome, result?: TaskResult) => endTask(ws, sid, outcome, result)
  if (out.kind === 'configure') {
    st.patch(ws, { config: out.draft, configuring: false, previewHint: Date.now() })
    end('done', 'draft')
    sound.done()
    const d = out.draft
    say(`${d.summary}${d.permission.allowed ? '' : `\n\n${d.permission.message ?? 'Your role is not allowed to make this change.'} You can look at the preview, but only someone with access can confirm it.`}`)
    if (d.permission.allowed) say('The preview on the right shows what it will do on your real records. Nothing is saved until you press Confirm.', 'muted')
    return
  }
  if (out.kind === 'configure_invalid') {
    sound.error()
    st.patch(ws, { configuring: false })
    end('failed')
    const lines = out.errors.slice(0, 5).map((e) => `• ${e.path === '(root)' ? '' : `${e.path}: `}${e.message}`)
    say(`${failureText(request, `the request did not match your existing fields${out.attempts ? ', even after one automatic fix' : ''}`, 'Nothing was saved or changed.')}\n\n${lines.join('\n')}\n\nCheck the field names, or say it another way.`, 'error')
    return
  }
  if (out.kind === 'clarify' && out.intent === 'configure') {
    sound.ask()
    // a configuration is only ever drafted from names the person confirmed: only a question with a single possible answer is settled silently
    const { auto, ask, later } = autoAnswerConfigure(out.questions)
    if (auto.length) st.push(ws, { id: uid('chat'), kind: 'qa', title: 'Filled in the obvious detail', pairs: auto.map((a) => ({ q: a.question, a: a.answer, auto: true })) })
    if (!ask.length) {
      if ((opts.round ?? 0) >= MAX_AUTO_ROUNDS) {
        end('failed')
        say(failureText(request, 'I could not settle the details on my own', 'Nothing was changed.') + '\n\nSay which fields you mean and send it again.', 'error')
        return
      }
      await sendToStudio(ws, request, { answers: [...(opts.answers ?? []), ...auto], echo: false, round: (opts.round ?? 0) + 1, stepsId: sid, selections: opts.selections })
      return
    }
    st.patch(ws, { asking: ask, askLater: later, building: null, autoPending: [...(opts.answers ?? []), ...auto], configuring: true })
    end('waiting')
    say('A few details need fixing. I will not guess between names, so I need one thing from you.')
    return
  }
  if (out.kind === 'destination') {
    // never answered silently: this is the one question the person always sees, before anything is designed
    sound.ask()
    st.patch(ws, { asking: [out.question], askLater: [], building: null, autoPending: opts.answers ?? [], configuring: false, destination: undefined })
    end('waiting')
    say('Before I design anything, tell me where this project should live.')
    return
  }
  if (out.kind === 'clarify') {
    sound.ask()
    const { auto, ask, later } = autoAnswer(out.questions, request)
    const pairs = auto.map((a) => ({ q: a.question, a: a.answer, auto: true }))
    if (pairs.length) st.push(ws, { id: uid('chat'), kind: 'qa', title: ask.length ? 'Filled in the obvious details' : "Confirmed the CRM's scope and defaults", pairs })
    if (ask.length === 0) {
      if ((opts.round ?? 0) >= MAX_AUTO_ROUNDS) {
        end('failed')
        say(failureText(request, 'I could not settle the details on my own', 'Nothing was changed.') + '\n\nAdd a little more about your business and send it again.', 'error')
        st.patch(ws, { retryable: false })
        return
      }
      await sendToStudio(ws, request, { answers: [...(opts.answers ?? []), ...auto], echo: false, round: (opts.round ?? 0) + 1, stepsId: sid, selections: opts.selections })
      return
    }
    st.patch(ws, { asking: ask, askLater: later, building: null, autoPending: [...(opts.answers ?? []), ...auto] })
    end('waiting')
    say("I'll build a practical CRM from this. A couple of details are worth confirming first.")
    return
  }
  if (out.kind === 'proposal') {
    // refining the open design makes the next version of the same saved one; anything else starts its own
    const continues = opts.selections?.length ? st.sessions[ws]?.proposalId : undefined
    st.patch(ws, { proposalId: out.proposal.id, ...(out.valid ? { previewHint: Date.now() } : {}) })
    if (serverExecutionEnabled() && out.proposal.kind === 'build' && out.proposal.blueprint) void saveDraftOnServer(ws, out.proposal.id, out.proposal.blueprint, out.valid ? 'validated' : 'draft', aboutDesign(ws, request, continues))
    const ok = out.valid
    if (ok) sound.done(); else sound.error()
    end(ok ? 'done' : 'failed', ok ? 'draft' : undefined)
    say(ok ? out.proposal.summary || 'Your CRM design is ready.' : failureText(request, friendlyStatus(out.stoppedBecause ?? 'the design still has problems'), 'Nothing was applied. The details are under Review changes.'), ok ? undefined : 'error')
    if (ok && out.enriched?.some((e) => e.added)) {
      const done = out.enriched.filter((e) => e.added).map((e) => `${e.added} ${e.layer}${e.added === 1 ? '' : 's'}`).join(', ')
      say(`Specialist agents added ${done} on top of the data model.${out.enriched.some((e) => e.layer === 'data flow' && e.added) ? ' Data flows are created switched off; you turn them on in Data Flow.' : ''}`, 'muted')
    }
    if (ok && out.omitted?.length) {
      const left = out.omitted.slice(0, 6).map((o) => `• ${o.kind} ${o.id}${o.where ? ` (${o.where})` : ''}: ${friendlyStatus(o.reason)}`).join('\n')
      say(`I built everything that passed every check. ${describeOmitted(out.omitted)} could not be built correctly, so ${out.omitted.length === 1 ? 'it was' : 'they were'} left out instead of being guessed:\n\n${left}${out.omitted.length > 6 ? `\n• and ${out.omitted.length - 6} more` : ''}\n\nAsk for any of them by name and I will add it on top of this design.`, 'muted')
    }
    if (ok) say(out.proposal.kind === 'build' ? `The preview shows the result with sample data. Press Publish to ${out.proposal.destination?.mode === 'current' ? 'save it in this workspace' : out.proposal.destination?.workspaceName ? `create the new workspace “${out.proposal.destination.workspaceName}” with it` : 'create it in a new workspace'}.` : 'Press Publish to apply this change to the project. You can undo it from History.', 'muted')
    return
  }
  if (out.kind === 'answer' && !st.sessions[ws]?.discussOnly && (asksForNewCrm(request) || classifyTurn(request, { hasModules: true }).kind === 'build')) {
    // an explicit request to BUILD must end in a design, a question or an error: text that merely describes one is never shown as the result
    sound.error()
    end('failed')
    say(failureText(request, 'the AI described a design instead of producing one that can be previewed', 'Nothing was designed, created or changed.') + '\n\nSend the request again to retry the build.', 'error')
    st.patch(ws, { retryable: true })
    return
  }
  if (out.kind === 'answer') {
    end('done', 'answer')
    const answerText = withNoChangeNote(out.text, false) + (out.references.length ? `\n\nBased on: ${out.references.join(', ')}` : '')
    // a summary / report request gets a dedicated presentation, with every figure counted from the workspace's real records
    const presentation = await localPresentation(ws, request, out.text)
    st.push(ws, { id: uid('chat'), kind: 'assistant', text: answerText, ...(presentation ? { presentation } : {}) })
    return
  }
  if (out.kind === 'restore') {
    end('done', 'plain')
    say(out.text)
    return
  }
  if (await dataFallback(ws, request, sid ?? '', null)) return
  sound.error()
  end('failed')
  say(failureText(request, friendlyStatus(out.message), 'Nothing was changed.'), 'error')
  st.patch(ws, { retryable: out.retryable })
}

export function answerAsked(ws: ID, answers: QuestionAnswer[], o: { /** left to Genius (Skip): shown as its choices, not the person's */ byGenius?: boolean } = {}) {
  const s = useStudioStore.getState()
  const sess = s.sessions[ws]
  if (!sess) return
  if (sess.building) {
    if (sess.running) return
    s.push(ws, { id: uid('chat'), kind: 'qa', title: 'Your answers', pairs: answers.map((a) => ({ q: a.question, a: a.answer, auto: false })) })
    void continueBuild(ws, { answers: answers.map((a) => ({ id: a.questionId, question: a.question, answer: a.answer })) })
    return
  }
  if (sess.askLater?.length) {
    s.push(ws, { id: uid('chat'), kind: 'qa', title: 'Your answers', pairs: answers.map((a) => ({ q: a.question, a: a.answer, auto: false })) })
    s.patch(ws, { autoPending: [...sess.autoPending, ...answers], asking: sess.askLater.slice(0, MAX_ASKED), askLater: sess.askLater.slice(MAX_ASKED) })
    return
  }
  // the task that was waiting for this answer is finished waiting
  s.patch(ws, (x) => ({ chat: x.chat.map((c) => (c.kind === 'steps' && c.outcome === 'waiting' ? { ...c, outcome: 'done' as const } : c)) }))
  s.push(ws, { id: uid('chat'), kind: 'qa', title: o.byGenius ? 'You left these to me' : sess.configuring ? 'Your answer' : answers.some((a) => a.questionId === 'destination') ? 'Where to save it' : "Confirmed the CRM's core details", pairs: answers.map((a) => ({ q: a.question, a: a.answer, auto: !!o.byGenius })) })
  // where to save it is not a design answer: it is kept for this build only and never stored in the project's memory
  const destination = destinationFromAnswers(answers) ?? sess.destination
  if (destination) s.patch(ws, { destination })
  void sendToStudio(ws, sess.request, { answers: withoutDestination([...sess.autoPending, ...answers]), destination, echo: false, round: 1, selections: sess.selections ?? [] })
}

/** "Skip" takes each question's own default (or its first option) so the build can go on. For a configuration it stops instead: a name is never guessed. */
export function skipAsked(ws: ID) {
  const sess = useStudioStore.getState().sessions[ws]
  if (!sess?.asking) return
  if (sess.configuring) {
    const s = useStudioStore.getState()
    s.patch(ws, { asking: null, askLater: [], configuring: false })
    s.push(ws, { id: uid('chat'), kind: 'assistant', text: 'Okay. I did not build anything. Say which fields you mean whenever you are ready.', tone: 'muted' })
    return
  }
  // the server's builder decides what is left and lists every choice as an assumption on the plan
  if (sess.building) { void continueBuild(ws, { decideForMe: true }); return }
  const at = new Date().toISOString()
  const left = [...sess.asking, ...(sess.askLater ?? [])]
  useStudioStore.getState().patch(ws, { askLater: [] })
  answerAsked(ws, left.map((q) => ({ questionId: q.id, question: q.question, answer: q.safeDefault ?? q.options[0] ?? 'Use your best judgement', at })), { byGenius: true })
}

// ---- the configuration draft: Confirm / Edit / Cancel -----------------------------------------------------------------------

const say = (ws: ID, text: string, tone?: 'error' | 'muted', link?: ChatLink) => useStudioStore.getState().push(ws, { id: uid('chat'), kind: 'assistant', text, tone, link })
const setDraft = (ws: ID, d: ConfigDraft | null) => useStudioStore.getState().patch(ws, { config: d })

/**
 * Confirm: save the draft through the engine (validated again, permission checked, versioned, persisted), run it (recalculate
 * the affected records, refresh the widgets) and say where it lives. A role without the permission gets the reason, not a save.
 */
export async function confirmConfig(ws: ID): Promise<boolean> {
  if (blockReadOnly(ws)) return false
  const draft = useStudioStore.getState().sessions[ws]?.config
  if (!draft || draft.status !== 'draft') return false
  if (!draft.permission.allowed) {
    say(ws, `${draft.permission.message ?? 'Your role is not allowed to make this change.'} Nothing was saved. Ask someone with access to confirm it, or use a different role.`, 'error')
    return false
  }
  // the apply gets its own activity: apply -> verify -> done, with the real timer
  const stepsId = uid('chat')
  const startedAt = Date.now()
  const store = useStudioStore.getState()
  store.push(ws, { id: stepsId, kind: 'steps', steps: [{ id: 'apply', label: 'apply', status: 'running' }], running: true, startedAt })
  store.patch(ws, { running: true, working: `apply ${draft.kind}` })
  const setSteps = (steps: StepEvent[]) => useStudioStore.getState().patch(ws, (s) => ({ chat: s.chat.map((c) => (c.id === stepsId && c.kind === 'steps' ? { ...c, steps } : c)) }))
  const finish = (outcome: TaskOutcome, result?: TaskResult) => {
    useStudioStore.getState().patch(ws, (s) => ({ running: false, working: undefined, chat: s.chat.map((c) => (c.id === stepsId && c.kind === 'steps' ? { ...c, running: false, outcome, result, ms: Date.now() - c.startedAt } : c)) }))
  }
  let r: Awaited<ReturnType<typeof confirmDraft>>
  try {
    r = await confirmDraft(draft, { approvedPlanHash: draft.planHash })
  } catch (e) {
    setSteps([{ id: 'apply', label: 'apply', status: 'error' }])
    finish('failed')
    sound.error()
    say(ws, failureText(`Save the ${kindLabelOf(draft.kind)}`, `something went wrong on our side (${e instanceof Error ? e.message : 'unknown'})`, 'Nothing was saved.'), 'error')
    return false
  }
  if (!r.ok) {
    setSteps([{ id: 'apply', label: 'apply', status: 'error' }])
    finish('failed')
    sound.error()
    say(ws, failureText(`Save the ${kindLabelOf(draft.kind)}`, friendlyStatus(r.message), 'Nothing was saved.'), 'error')
    return false
  }
  setSteps([{ id: 'apply', label: 'apply', status: 'done' }, { id: 'verify', label: 'verify', status: 'running' }])
  // success is only reported once the saved item can be read back from the stored configuration
  const verified = !!r.savedId && !!useEngineStore.getState().get(ws, draft.kind as ConfigKind, r.savedId)
  if (!verified) {
    setSteps([{ id: 'apply', label: 'apply', status: 'done' }, { id: 'verify', label: 'verify', status: 'error' }])
    finish('failed')
    sound.error()
    say(ws, failureText(`Save the ${kindLabelOf(draft.kind)}`, 'it could not be found after saving', 'The change may have been applied. Check History to be sure.'), 'error', { label: 'Open History', to: '/history' })
    return false
  }
  setSteps([{ id: 'apply', label: 'apply', status: 'done' }, { id: 'verify', label: 'verify', status: 'done' }])
  finish('done', 'applied')
  sound.done()
  setDraft(ws, { ...draft, status: 'saved', savedId: r.savedId })
  learnFromAction(ws, { request: draft.request, modules: moduleNamed(draft.entity) })
  useStudioStore.getState().push(ws, { id: uid('chat'), kind: 'assistant', text: `${r.message}${r.warnings.length ? `\n\n${r.warnings.join(' ')}` : ''}\n\nYou can undo this from History.`, presentation: executionFromConfig(draft.kind, r.savedId!, `${r.message}${r.warnings.length ? ` ${r.warnings.join(' ')}` : ''} You can undo this from History.`), ...(r.link ? { link: { label: r.link.label, to: r.link.to, tab: r.link.tab, moduleId: r.link.moduleId, dashboardId: r.link.dashboardId } } : {}) })
  return true
}

const kindLabelOf = (k: string) => (k === 'calculations' ? 'calculation' : k === 'conditional_rules' ? 'rule' : 'dashboard')

export function cancelConfig(ws: ID) {
  const draft = useStudioStore.getState().sessions[ws]?.config
  if (!draft || draft.status !== 'draft') return
  setDraft(ws, null)
  say(ws, 'Cancelled. Nothing was saved or changed.', 'muted')
}

/**
 * Edit: hand the draft to the editor that already exists for it. A calculation or rule opens in the module's Calculations /
 * Rules editor with the draft loaded (nothing is saved until Save there). A dashboard has no unsaved editor, so it is saved
 * as the person's own dashboard (validated, permission checked) and opened in the dashboard builder to adjust.
 * Returns the page to go to, or null when it could not be opened.
 */
export function editConfig(ws: ID): string | null {
  const draft = useStudioStore.getState().sessions[ws]?.config
  if (!draft || draft.status !== 'draft') return null
  if (!draft.permission.allowed) {
    say(ws, `${draft.permission.message ?? 'Your role is not allowed to make this change.'} The editor would not let you save it either.`, 'error')
    return null
  }
  if (draft.kind === 'dashboards') {
    const userId = useSettingsStore.getState().settings.currentUserId ?? ''
    const res = saveConfig(ws, { ...(draft.body as DashboardBody), scope: 'user', userId }, { expected: 'dashboards', ownerId: userId })
    if (!res.ok || !res.item) {
      say(ws, `Could not open it in the dashboard builder. ${res.errors[0]?.message ?? ''}`.trim(), 'error')
      return null
    }
    useSelectionStore.getState().set({ dashboardId: res.item.id })
    useConfigNav.getState().set({ dashboard: { workspaceId: ws, dashboardId: res.item.id } })
    setDraft(ws, { ...draft, status: 'saved', savedId: res.item.id })
    say(ws, `Opened as your own dashboard “${(draft.body as DashboardBody).name}” in the builder. Adjust the widgets there; it is already saved, and you can delete it from the dashboard menu.`, 'muted')
    return '/dashboards'
  }
  const moduleId = draft.entity ?? (draft.body as { entity?: string }).entity
  if (!moduleId) return null
  useConfigNav.getState().set({ module: { workspaceId: ws, moduleId, tab: draft.kind === 'calculations' ? 'calculations' : 'rules', body: draft.body as unknown as Record<string, unknown> } })
  setDraft(ws, null)
  say(ws, `Opened in the ${draft.kind === 'calculations' ? 'Calculations' : 'Rules'} editor with your draft loaded. Nothing is saved until you press Save there.`, 'muted')
  return `/m/${moduleId}`
}

/**
 * Stop the task that is running. The timer stops right here. Changes that were already applied before the click stay
 * (they are not reversed); the chat says so and points to History for undo.
 */
export function cancelStudio(ws: ID) {
  const sess = useStudioStore.getState().sessions[ws]
  if (!sess?.running) return
  aborters.get(ws)?.abort()
  useStudioStore.getState().patch(ws, (s) => ({ running: false, working: undefined, chat: s.chat.map((c) => (c.kind === 'steps' && c.running ? { ...c, running: false, outcome: 'cancelled' as const, ms: Date.now() - c.startedAt } : c)) }))
  say(ws, 'Task cancelled. None of its changes had been applied. Changes applied earlier are not reversed; you can undo them from History.', 'muted', { label: 'Open History', to: '/history' })
}

/** Confirm a drafted record: the approval carries the hash stamped on that exact draft, and the saved record is read back and checked. */
export function confirmRecord(ws: ID): boolean {
  if (blockReadOnly(ws)) return false
  const d = useStudioStore.getState().sessions[ws]?.recordDraft
  if (!d || d.status !== 'draft') return false
  const r = confirmRecordDraft(d, { approvedPlanHash: d.planHash })
  if (!r.ok) {
    say(ws, r.message, 'error')
    return false
  }
  const v = r.verification
  useStudioStore.getState().patch(ws, { recordDraft: { ...d, status: 'saved', outcome: v.status, savedId: r.record.id } })
  learnFromAction(ws, { request: d.request, modules: [{ name: d.moduleName }] })
  say(ws, v.status === 'SUCCESS' ? `Added to ${d.moduleName}. I read the record back and all ${v.checked} value${v.checked === 1 ? '' : 's'} match.` : `Added to ${d.moduleName}, but ${v.status === 'FAILURE' ? 'the saved record does not match what you approved' : `these values did not match: ${v.mismatched.join(', ')}`}. Open the record and check it.`, v.status === 'SUCCESS' ? undefined : 'error')
  return true
}

export function cancelRecord(ws: ID) {
  const d = useStudioStore.getState().sessions[ws]?.recordDraft
  if (!d || d.status !== 'draft') return
  useStudioStore.getState().patch(ws, { recordDraft: null })
  say(ws, 'Cancelled. Nothing was saved.', 'muted')
}

/** The person's yes or no on creating one new field. The plan (and its hash) changes with it. */
export function decideBulkField(ws: ID, key: string, decision: 'create' | 'skip') {
  const d = useStudioStore.getState().sessions[ws]?.bulkDraft
  if (!d || d.status !== 'draft') return
  useStudioStore.getState().patch(ws, { bulkDraft: decideField(d, key, decision) })
}

export function confirmBulk(ws: ID): boolean {
  if (blockReadOnly(ws)) return false
  const d = useStudioStore.getState().sessions[ws]?.bulkDraft
  if (!d || d.status !== 'draft') return false
  if (undecided(d).length) {
    say(ws, `Decide on ${undecided(d).map((f) => f.label).join(', ')} first: create the field or skip it.`, 'error')
    return false
  }
  const r = confirmBulkDraft(d, { approvedPlanHash: d.planHash })
  if (!r.ok) {
    say(ws, r.message, 'error')
    return false
  }
  const v = r.verification
  useStudioStore.getState().patch(ws, { bulkDraft: { ...d, status: 'saved', outcome: v.status } })
  if (v.saved > 0) learnFromAction(ws, { request: d.request, modules: [{ name: d.moduleName }] })
  const made = v.fieldsCreated.length ? ` Created the field${v.fieldsCreated.length === 1 ? '' : 's'} ${v.fieldsCreated.join(', ')}.` : ''
  say(ws, v.status === 'SUCCESS' ? `Added ${v.saved} record${v.saved === 1 ? '' : 's'} to ${d.moduleName}.${made} I read them back and every value matches.` : `${v.saved} of ${v.rows} records were added to ${d.moduleName}.${made} ${v.mismatched ? `${v.mismatched} did not read back exactly as approved. ` : ''}Open the module and check them.`, v.status === 'SUCCESS' ? undefined : 'error')
  // "…and summarize how many employees are in each department": counted from the saved records, not guessed
  const ask = /how many[^.?]*?\beach\s+([a-z][a-z ]{1,30}?)(?:[.?!]|$)/i.exec(d.request)
  if (ask && v.saved > 0) {
    void import('#/stores/moduleStore').then(({ useModuleStore }) => {
      const m = useModuleStore.getState().modules.find((x) => x.id === d.moduleId)
      const key = ask[1].trim().toLowerCase().replace(/[^a-z0-9]+/g, '')
      const f = m?.fields.find((x) => x.label.toLowerCase().replace(/[^a-z0-9]+/g, '') === key)
      if (!m || !f) return
      void import('#/stores/recordStore').then(({ useRecordStore }) => {
        const counts = new Map<string, number>()
        for (const r of useRecordStore.getState().records.filter((x) => x.workspaceId === ws && x.moduleId === d.moduleId)) {
          const raw = r.data[f.id]
          const label = f.options?.find((o) => o.id === raw)?.label ?? String(raw ?? '').trim() ?? ''
          counts.set(label || '(none)', (counts.get(label || '(none)') ?? 0) + 1)
        }
        say(ws, `${m.name} by ${f.label}: ${[...counts.entries()].map(([k, n]) => `${k} ${n}`).join(', ')}.`)
      })
    })
  }
  return true
}

export function cancelBulk(ws: ID) {
  const d = useStudioStore.getState().sessions[ws]?.bulkDraft
  if (!d || d.status !== 'draft') return
  useStudioStore.getState().patch(ws, { bulkDraft: null })
  say(ws, 'Cancelled. Nothing was saved and no field was created.', 'muted')
}

/**
 * What to tell the person when the AI could not finish: the real reason in plain words, what is safe (nothing changed) and the
 * most useful next step for THIS request, instead of a bare refusal.
 */
function unavailableReply(why: string, message: string | undefined, request: string): string {
  const long = request.length > 700
  const tips: string[] = []
  if (why === 'auth_required') return 'Your session has expired. Sign in again and send this once more. Nothing was changed.'
  if (why === 'insufficient_credits' || why === 'limit_reached') return message ?? 'You have used all the AI credits on your plan. Nothing was changed. Upgrade or wait for the next reset, then send this again.'
  if (why === 'too_large') tips.push('Send it in two or three smaller parts, for example one module or one task at a time.')
  else if (long) tips.push('This is a long request. Splitting it into smaller steps makes it much more likely to finish.')
  if (why === 'bad_request') tips.push('Try rewording it a little, for example “schedule a meeting with name@email.com tomorrow at 3 pm”.')
  if (!tips.length) tips.push('The AI is busy right now. I already tried other models, so give it about a minute and send the same message again.')
  return `${message ? message.replace(/\s*Your CRM is unchanged\.?$/i, '').trim() : 'I could not finish this one just now.'} Nothing was changed.\n\n${tips.join(' ')}`
}

const AUTOMATE_RE = /\b(workflow|automation|automate|whenever|every time|every (day|week|month)|trigger|when .{0,40}\b(is|are) (created|added|updated|changed))\b/i
/** email automations (welcome email, auto-reply) are handled with the record operations; every other workflow goes to the build pipeline */
const MAILISH_RE = /\b(e-?mail|auto-?reply|welcome mail|newsletter)\b/i
/** instructions that need no module: an email to an address, an email automation, or a video meeting */
const EMAIL_INTENT = /\b(send|write|mail)\b[^.]{0,40}\be-?mail\b|\be-?mail\b[^.]{0,60}[^\s@]+@[^\s@]+\.[^\s@]+|\bauto-?reply\b|\b(welcome|follow-?up|thank[- ]you)\s+e-?mail\b|\be-?mail\s+(automation|template)\b|\bautomation\b[^.]{0,80}\be-?mail\b|\b(schedule|create|book|arrange|set up|make|setup)\b[^.]{0,40}\b(meeting|google meet|zoom|meet link)\b|\b(meeting|google meet|zoom)\b[^.]{0,40}\b(link|invite)\b/i

/**
 * One instruction about records or an email. Returns { handled: true } when it was dealt with here (a plan, a question, a refusal)
 * and { handled: false, module, text } when every operation was "add", so the data flow (which asks before creating a field) takes it.
 */
async function runOperate(ws: ID, request: string, target: Module | undefined, instruction: string): Promise<{ handled: true } | { handled: false; module: Module; text: string }> {
  const st = useStudioStore.getState()
  const say = (text: string, tone?: 'error' | 'muted') => st.push(ws, { id: uid('chat'), kind: 'assistant', text, tone })
  const stepsId = uid('chat')
  st.push(ws, { id: stepsId, kind: 'steps', steps: [{ id: 'handle', label: 'Working out what to do', status: 'running' }], running: true, startedAt: Date.now() })
  st.patch(ws, { running: true, working: request, retryable: false })
  const ctl = new AbortController()
  aborters.set(ws, ctl)
  const { useModuleStore } = await import('#/stores/moduleStore')
  let out: Awaited<ReturnType<typeof operateWithModel>>
  try {
    out = await operateWithModel({ workspaceId: ws, correlationId: newCorrelationId(Date.now()), modules: useModuleStore.getState().modules.filter((m) => m.workspaceId === ws), target, request, instruction, transport: httpTransport, signal: ctl.signal })
  } catch {
    out = { kind: 'unavailable', why: 'error' }
  }
  aborters.delete(ws)
  st.patch(ws, { running: false, working: undefined })
  if (ctl.signal.aborted) { endTask(ws, stepsId, 'cancelled'); return { handled: true } }
  if (out.kind === 'plan') {
    endTask(ws, stepsId, 'done', 'draft')
    st.patch(ws, { operatePlan: out.plan, bulkDraft: null, recordDraft: null, config: null, asking: null, request })
    say(`${out.plan.summary}${out.plan.problems.length ? `\n\n${out.plan.steps.length ? 'I can do the rest, but not this' : 'I could not do this'}: ${out.plan.problems.slice(0, 3).join(' ')}` : ''}${out.plan.permission.allowed ? '' : `\n\n${out.plan.permission.message}`}`)
    if (out.plan.steps.length && out.plan.permission.allowed) say('Nothing is changed or sent until you press Confirm.', 'muted')
    return { handled: true }
  }
  if (out.kind === 'add_only') {
    endTask(ws, stepsId, 'done', 'draft')
    return { handled: false, module: out.module, text: out.text }
  }
  endTask(ws, stepsId, out.kind === 'ask' ? 'waiting' : 'failed')
  if (out.kind === 'ask') say(out.question)
  else if (out.kind === 'none') say(out.message)
  else say(unavailableReply(out.why, 'message' in out ? out.message : undefined, request), 'error')
  return { handled: true }
}

export async function confirmOperate(ws: ID): Promise<boolean> {
  if (blockReadOnly(ws)) return false
  const p = useStudioStore.getState().sessions[ws]?.operatePlan
  if (!p || p.status !== 'draft') return false
  const { api } = await import('#/lib/api')
  const { integrationsApi } = await import('#/services/integrations/client')
  const { invalidateAutomationRules } = await import('#/services/integrations/automationRunner')
  const { useAuthStore } = await import('#/genius/auth/authStore')
  useStudioStore.getState().patch(ws, { running: true, working: 'Applying the plan' })
  const r = await runPlan(p, { approvedPlanHash: p.planHash }, {
    sendEmail: (m) => api<{ id?: string }>('/api/crm-send', { body: m }),
    automation: {
      saveTemplate: (t) => integrationsApi.saveTemplate(t),
      saveRule: (x) => integrationsApi.saveRule(x),
      data: () => integrationsApi.automation(),
      invalidate: invalidateAutomationRules,
    },
    meetings: {
      status: async () => { const d = await api<{ status: { google: { connected: boolean }; zoom: { connected: boolean } } }>('/api/meetings'); return { google: !!d.status.google.connected, zoom: !!d.status.zoom.connected } },
      create: async (m) => (await api<{ meeting: { joinUrl?: string; provider?: string } }>('/api/meetings', { body: { action: 'create', meeting: m } })).meeting,
    },
    authEmail: () => useAuthStore.getState().email,
  })
  useStudioStore.getState().patch(ws, { running: false, working: undefined })
  if (!r.ok) {
    say(ws, r.message, 'error')
    return false
  }
  useStudioStore.getState().patch(ws, { operatePlan: { ...p, status: 'done', results: r.results } })
  if (r.status !== 'FAILURE') learnFromPlan(ws, p, r.results)
  const lines = r.results.map((x) => `${x.ok && x.verified ? '✓' : '✗'} ${x.detail}`).join('\n')
  say(ws, `${r.status === 'SUCCESS' ? 'Done. I read everything back and it matches.' : r.status === 'PARTIAL_SUCCESS' ? 'Partly done. Some steps did not complete or did not read back correctly:' : 'Nothing worked:'}\n\n${lines}`, r.status === 'SUCCESS' ? undefined : 'error')
  return true
}

export function cancelOperate(ws: ID) {
  const p = useStudioStore.getState().sessions[ws]?.operatePlan
  if (!p || p.status !== 'draft') return
  useStudioStore.getState().patch(ws, { operatePlan: null })
  say(ws, 'Cancelled. Nothing was changed or sent.', 'muted')
}


// save the chat a moment after it changes (only once this workspace's saved chat has been read, so an empty page never wipes it)
const pulled = new Set<string>()
/**
 * A server run that saved something (all of it, or part before a step failed): bring its database changes into the screens, once. The
 * card itself says "Synchronizing" until they are there; only a page that could not load them gets a line of its own.
 */
function pullAppliedRuns(ws: ID, chat: ChatItem[]) {
  for (const c of chat) {
    // open (again): what it saves next has not been loaded yet
    if (c.kind === 'serverRun' && (c.lifecycle === 'awaiting_approval' || c.lifecycle === 'applying')) pulled.delete(c.id)
    if (c.kind !== 'serverRun' || pulled.has(c.id) || !(c.lifecycle === 'applied' || c.lifecycle === 'published' || ((c.lifecycle === 'failed' || c.lifecycle === 'blocked') && c.actions.some((a) => a.status === 'done')))) continue
    pulled.add(c.id)
    const mark = (sync: 'running' | 'done' | 'failed') => useStudioStore.getState().patch(ws, (x) => ({ chat: x.chat.map((y) => (y.id === c.id && y.kind === 'serverRun' ? { ...y, sync } : y)) }))
    mark('running')
    void import('#/crm/sync/engine').then((m) => m.pullWorkspace(ws)).catch((e: unknown) => ({ ok: false, modules: 0, reason: e instanceof Error ? e.message : 'unknown' })).then((r) => {
      const good = r.ok && !r.reason
      mark(good ? 'done' : 'failed')
      if (!good) useStudioStore.getState().push(ws, { id: uid('chat'), kind: 'assistant', tone: 'error', text: 'The changes are saved, but I could not refresh this page yet. Reload when your connection is back.' })
    })
  }
}

const saving = new Map<ID, Promise<void>>()
/** one save at a time per workspace: two at once would refuse each other */
function saveNow(ws: ID): Promise<void> {
  const next = (saving.get(ws) ?? Promise.resolve()).then(async () => {
    const m = await import('#/genius/service/chatPersist')
    const s = useStudioStore.getState().sessions[ws]
    if (!s) return
    setChatStatus(ws, { state: 'saving' })
    const thread = threads?.threadOf(ws)?.id
    const now = () => { const x = useStudioStore.getState().sessions[ws] ?? EMPTY; return { chat: x.chat, open: m.serializeSession(x) } }
    const kept = threads ? await threads.saveThread(ws, now, applyRemote(ws)) : 'off'
    const ok = kept !== 'off' ? kept : await m.saveChat(ws, s.chat, m.serializeSession(s), (merged) => {
      // another tab wrote in between: what it added is shown here too, and what was typed meanwhile stays
      const have = new Set(s.chat.map((c) => c.id))
      const theirs = merged.filter((c) => !have.has(c.id))
      if (!theirs.length) return
      useStudioStore.getState().patch(ws, (x) => {
        const now = new Map(x.chat.map((c) => [c.id, c]))
        const ordered = merged.flatMap((c) => (have.has(c.id) ? (now.has(c.id) ? [now.get(c.id)!] : []) : [c]))
        const placed = new Set(ordered.map((c) => c.id))
        return { chat: [...ordered, ...x.chat.filter((c) => !placed.has(c.id))] }
      })
    })
    if (ok) {
      noteThread(ws)
      attempts.delete(`save:${ws}`)
      if (kept === 'off' || threads!.threadOf(ws)?.id === thread) clearUnsynced(ws, thread, new Set(s.chat.map((c) => c.id)))
      // something may have been said while this was on its way: that has its own save coming
      setChatStatus(ws, saveTimers.has(ws) ? { state: 'saving' } : { state: 'saved', savedAt: Date.now() })
    } else {
      const cause = kept === 'off' ? m.saveCause(ws) : threads!.threadCause(ws)
      setChatStatus(ws, { state: 'unsaved', cause, reason: kept === 'off' ? m.saveProblem(ws) : threads!.threadProblem(ws) })
      // the person deleted this chat somewhere else: nothing of it stays behind here, and it is not sent again
      if (cause === 'deleted') { clearUnsynced(ws, thread); return }
      keepLocal(ws)
      if (cause !== 'outdated') later(ws, 'save', () => { void saveNow(ws) })
    }
  }).catch(() => undefined)
  saving.set(ws, next)
  return next
}

useStudioStore.subscribe((state, prev) => {
  for (const ws of Object.keys(state.sessions)) {
    const s = state.sessions[ws], was = prev.sessions[ws]
    const now = s?.chat
    if (now && now !== was?.chat) pullAppliedRuns(ws, now)
    if (!restored.has(ws) || !now || (now === was?.chat && s.openQuestion === was?.openQuestion && s.building === was?.building && s.asking === was?.asking)) continue
    // what the person said is saved almost at once; an answer that is still being written waits for a pause
    const last = now.at(-1)
    dirty(ws, last?.kind === 'user' && last !== was?.chat.at(-1) ? 100 : 1500)
  }
})

/** something changed: save it after a moment */
function dirty(ws: ID, ms: number) {
  clearTimeout(saveTimers.get(ws))
  setChatStatus(ws, { state: 'saving' })
  saveTimers.set(ws, setTimeout(() => { saveTimers.delete(ws); void saveNow(ws) }, ms))
}
/** the page is being hidden or closed: what still waits for its moment is sent now */
function flushSaves() {
  // the browser may cut a request of a closing page short: until the database has said yes, this browser keeps it
  for (const [ws, s] of Object.entries(useChatStatus.getState().byWs)) if (s.state !== 'saved' && s.cause !== 'deleted') keepLocal(ws)
  for (const [ws, t] of [...saveTimers]) { clearTimeout(t); saveTimers.delete(ws); void saveNow(ws) }
}

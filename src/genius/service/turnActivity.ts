import type { ActivityEvent } from '#/genius/turn/contracts'
import { GOAL_COPY, intentSummary } from './intentActivity'
import type { StepEvent, StepId } from './run'
import type { Intent } from './turnClient'

/**
 * Folds the events of ONE streamed server turn into the activity rail's steps. Every step comes from something that really
 * happened: the request leaving the browser, an `activity` event from the server, the route, a retry, the result or the failure.
 * Nothing is predicted or timed here except what was observed; a stage the server never reported is never shown.
 */
export interface LiveTurn {
  steps: StepEvent[]
  intent?: Intent
  kind?: string
  capability?: string
}

export interface ResultAgent { label: string; status: string; detail?: string }

const AGENT: Partial<Record<StepId, string>> = {
  intake: 'Genius server', classify: 'Router', context: 'Context agent', gate: 'Policy gate', analyze: 'Data agent', plan: 'Genius Core', assign: 'Genius Core',
  execute: 'Executor', verify: 'Verifier', approval: 'Review & Apply', compensate: 'Saga compensation', respond: 'Genius server', reconnect: 'Connection',
}
export const INTENT_LABEL: Record<Intent, string> = { CHAT: 'conversation', READ: 'question about your data', MUTATE: 'change request', FULL: 'full pipeline' }

/** what a capability's run is called on the rail, and which agent does it */
export function workStep(capability: string, kind?: string): { id: StepId; label: string; agent: string } {
  if (capability === 'chat.reply') return { id: 'respond', label: 'Writing the reply', agent: 'Conversation agent' }
  if (capability === 'studio.propose') return kind === 'read' || kind === 'converse' ? { id: 'analyze', label: 'Analyzing your workspace', agent: 'Genius Core' } : { id: 'plan', label: 'Planning operations', agent: 'Genius Core' }
  if (capability === 'crm.ask') return { id: 'analyze', label: 'Analyzing your records', agent: 'Data agent' }
  if (capability === 'specialist.run') return { id: 'analyze', label: 'Running a read-only specialist', agent: 'Specialist agent' }
  return { id: 'execute', label: `Executing ${capability}`, agent: 'Executor' }
}

export function startTurn(now: number): LiveTurn {
  // nothing has left the browser yet: what can take time here is the sign-in token
  return { steps: [{ id: 'intake', key: 'intake', label: 'Checking your sign-in', status: 'running', startedAt: now, agent: 'This browser' }] }
}

/** the request has left the browser. Until the server's first word nothing is being understood, so it does not say so */
export function applySent(t: LiveTurn): LiveTurn {
  return { ...t, steps: t.steps.map((s) => (s.id === 'intake' && s.status === 'running' ? { ...s, label: 'Connecting to Genius', agent: AGENT.intake, detail: 'sent, waiting for the server' } : s)) }
}
/** the server has the request and accepted the session */
export function applyReceived(t: LiveTurn, now: number): LiveTurn {
  return { ...t, steps: endReconnect(received(t.steps, now), now) }
}

const begin = (steps: StepEvent[], s: Omit<StepEvent, 'status' | 'startedAt'>, now: number): StepEvent[] =>
  steps.some((x) => x.key === s.key && x.status === 'running') ? steps : [...steps, { agent: AGENT[s.id], ...s, status: 'running', startedAt: now }]
const settle = (steps: StepEvent[], key: string, status: StepEvent['status'], now: number, detail?: string): StepEvent[] =>
  steps.map((x) => (x.key === key && x.status === 'running' ? { ...x, status, ms: Math.max(0, now - (x.startedAt ?? now)), ...(detail !== undefined ? { detail } : {}) } : x))
const add = (steps: StepEvent[], s: Omit<StepEvent, 'startedAt' | 'ms'>, now: number): StepEvent[] => [...steps.filter((x) => x.key !== s.key), { agent: AGENT[s.id], ...s, startedAt: now }]
/** the first word from the server ends the wait for it */
const received = (steps: StepEvent[], now: number) => settle(steps, 'intake', 'done', now, 'received by the server')
/** a reconnect is over as soon as the server answers again */
const endReconnect = (steps: StepEvent[], now: number): StepEvent[] => steps.map((x) => (x.id === 'reconnect' && x.status === 'running' ? { ...x, status: 'done', ms: Math.max(0, now - (x.startedAt ?? now)), detail: 'reconnected' } : x))
const closeRunning = (steps: StepEvent[], status: 'done' | 'error', now: number, keep: (s: StepEvent) => boolean = () => false) =>
  steps.map((x) => (x.status === 'running' && !keep(x) ? { ...x, status: x.key?.startsWith('task:') ? 'error' : status, ...(x.key?.startsWith('task:') ? {detail:'Step completion was not reported'} : {}), ms: Math.max(0, now - (x.startedAt ?? now)) } : x))

export function applyRoute(t: LiveTurn, intent: Intent, now: number): LiveTurn {
  let steps = received(t.steps, now)
  steps = settle(steps, 'classify', 'done', now, INTENT_LABEL[intent])
  return { ...t, intent, steps }
}

export function applyActivity(t: LiveTurn, ev: ActivityEvent, now: number): LiveTurn {
  let steps = endReconnect(received(t.steps, now), now)
  const work = t.capability ? workStep(t.capability, t.kind) : undefined
  const workKey = t.capability ? `cap:${t.capability}` : ''
  switch (ev.t) {
    case 'intent.understood':
      return { ...t, steps: add(steps, { id: 'understand', key: 'intent:understood', label: 'Understanding request', status: 'done', detail: intentSummary(ev.mode, ev.goals) }, now) }
    case 'task.progress': {
      const key = `task:${ev.taskId}`
      const prior = steps.find(s => s.key === key)
      // A later duplicate planned/running message may not regress a finished step.
      if (prior && (prior.status === 'done' || prior.status === 'error') && (ev.status === 'planned' || ev.status === 'running')) return { ...t, steps }
      const status: StepEvent['status'] = ev.status === 'planned' ? 'pending' : ev.status === 'failed' || ev.status === 'blocked' ? 'error' : ev.status
      const start = prior?.status === 'running' ? prior.startedAt : status === 'running' ? now : undefined
      const providerAction = ev.taskId.startsWith('intent_write_') && ev.label==='integration'
      const detail = ev.status === 'planned' ? (ev.taskId.startsWith('plan_step_')?'Prepared for approval; not executed':ev.taskId.startsWith('intent_')?'Identified requirement; not started':'Planned; not started') : ev.status === 'blocked' ? 'Prerequisite not met; not executed' : ev.status === 'failed' ? 'Step failed' : ev.status === 'done' ? (providerAction?'The connected provider accepted this action':'This reported step finished') : 'In progress'
      const label = providerAction ? (ev.status==='done'?'App action accepted':'Running app action') : GOAL_COPY[ev.label].action
      const step: StepEvent = { id:'agent', key, label, status, detail, ...(start !== undefined ? { startedAt:start, ...(status !== 'running' ? { ms:Math.max(0,now-start) } : {}) } : {}) }
      return { ...t, steps: prior ? steps.map(s=>s.key===key?step:s) : [...steps,step] }
    }
    case 'stage': {
      // the first model stayed silent or refused: said, not hidden in the waiting time
      if (ev.stage === 'model') return { ...t, steps: add(steps, { id: 'reconnect', key: `model:${ev.detail ?? ''}`, label: 'The AI model did not answer', status: 'done', detail: 'asking another one' }, now) }
      const key = ev.stage
      const label = ev.stage === 'classify' ? 'Understanding request' : 'Loading workspace'
      if (ev.status === 'running') steps = begin(steps, { id: ev.stage, key, label }, now)
      else steps = settle(steps, key, ev.status === 'done' ? 'done' : 'error', now, ev.stage === 'classify' && ev.detail ? INTENT_LABEL[ev.detail as Intent] ?? undefined : ev.detail)
      return { ...t, steps }
    }
    case 'turn.admitted': return { ...t, steps }
    case 'turn.routed': return { ...t, steps, kind: ev.kind, capability: ev.capability }
    case 'gate.allowed':
      return { ...t, steps: add(steps, { id: 'gate', key: 'gate', label: 'Validating request', status: 'done', detail: ev.effect === 'read' ? 'allowed (read-only)' : ev.approval === 'none' ? 'allowed' : 'allowed (changes need your approval)' }, now) }
    case 'gate.denied':
      return { ...t, steps: add(steps, { id: 'gate', key: 'gate', label: 'Validating request', status: 'error', detail: ev.reason }, now) }
    case 'step.started': {
      const w = workStep(ev.stepId, t.kind)
      return { ...t, steps: begin(steps, { id: w.id, key: `cap:${ev.stepId}`, label: w.label, agent: w.agent }, now) }
    }
    case 'step.verified':
      steps = settle(steps, `cap:${ev.stepId}`, 'done', now)
      return { ...t, steps: add(steps, { id: 'verify', key: `verify:${ev.stepId}`, label: 'Verifying the result', status: 'done', detail: 'read back and confirmed' }, now) }
    case 'step.failed':
      return { ...t, steps: settle(steps, `cap:${ev.stepId}`, 'error', now, ev.verification ? 'the result could not be confirmed' : 'failed') }
    case 'step.compensated':
      return { ...t, steps: add(steps, { id: 'compensate', key: `compensate:${ev.stepId}`, label: 'Rolling back the partial change', status: 'done' }, now) }
    case 'approval.required':
      return { ...t, steps: add(steps, { id: 'approval', key: 'approval', label: 'Waiting for your approval', status: 'done', detail: 'nothing changes until you approve the plan' }, now) }
    case 'turn.done':
      return { ...t, steps: work ? settle(steps, workKey, 'done', now) : steps }
    case 'turn.error':
      return { ...t, steps: closeRunning(steps, 'error', now) }
  }
}

export function applyRetry(t: LiveTurn, attempt: number, now: number): LiveTurn {
  const steps = closeRunning(t.steps, 'error', now, (s) => s.id === 'intake')
  return { ...t, steps: [...steps, { id: 'reconnect', key: `reconnect#${attempt}`, label: 'Reconnecting', status: 'running', startedAt: now, agent: AGENT.reconnect, detail: `attempt ${attempt}, same request` }] }
}

/** the first piece of the reply arrived: its latency, measured from the moment the request left the browser */
export function applyFirstToken(t: LiveTurn, ms: number): LiveTurn {
  const running = t.steps.filter((s) => s.status === 'running' && s.id === 'respond')
  const key = running[running.length - 1]?.key
  if (!key) return t
  const text = ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`
  return { ...t, steps: t.steps.map((s) => (s.key === key ? { ...s, detail: `first words after ${text}` } : s)) }
}

const agentStatus = (s: string): StepEvent['status'] => (s === 'failed' || s === 'denied' || s === 'blocked' ? 'error' : s === 'skipped' ? 'skipped' : 'done')

/** the server's answer: the specialist agents it really used (with what each did), then the response is ready */
export function applyResult(t: LiveTurn, r: { agents?: ResultAgent[] }, now: number): LiveTurn {
  let steps = closeRunning(received(t.steps, now), 'done', now)
  const agents = r.agents ?? []
  if (agents.length) {
    steps = add(steps, { id: 'assign', key: 'assign', label: 'Assigning specialist agents', status: 'done', detail: `${agents.length} agent${agents.length === 1 ? '' : 's'}: ${agents.map((a) => a.label).join(', ')}` }, now)
    steps = [...steps, ...agents.map((a, i): StepEvent => ({ id: 'agent', key: `agent#${i}`, agent: a.label, label: a.label, status: agentStatus(a.status), detail: a.detail }))]
  }
  return { ...t, steps: add(steps, { id: 'respond', key: 'respond:ready', label: 'Preparing response', status: 'done' }, now) }
}

/** the request failed: whatever was still running stops as failed, with the reason in plain words */
export function applyFailure(t: LiveTurn, detail: string, now: number): LiveTurn {
  const running = t.steps.filter((s) => s.status === 'running')
  let steps = closeRunning(t.steps, 'error', now)
  if (running.length) { const last = running[running.length - 1]; steps = steps.map((x) => (x.key === last.key ? { ...x, detail } : x)) }
  else steps = [...steps, { id: 'respond', key: 'respond:failed', label: 'Preparing response', status: 'error', detail, startedAt: now, ms: 0, agent: AGENT.respond }]
  return { ...t, steps }
}

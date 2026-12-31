import type { IntentGoal, IntentMode } from '#/genius/turn/contracts'
/** Fixed presentation strings. No model output or conversational data is ever revealed by this surface. */
export const GOAL_COPY: Record<IntentGoal, { action: string; goal: string }> = {
  conversation: {action:'Writing reply',goal:'discuss the request'}, read:{action:'Checking data',goal:'read existing data'}, search:{action:'Finding information',goal:'find information'},
  analyze:{action:'Analyzing data',goal:'analyze data'}, report:{action:'Preparing report',goal:'produce a report'}, dashboard:{action:'Planning dashboard',goal:'build or edit dashboard widgets'},
  record:{action:'Planning records',goal:'prepare record changes'}, schema:{action:'Planning structure',goal:'configure CRM structure'}, calculate:{action:'Planning calculation',goal:'calculate a metric'},
  workflow:{action:'Planning workflow',goal:'set up a workflow'}, integration:{action:'Checking connection',goal:'use a connected app'}, email:{action:'Preparing email',goal:'handle email'},
  message:{action:'Preparing message',goal:'handle a message'}, meeting:{action:'Planning meeting',goal:'handle a meeting'}, payment:{action:'Preparing payment',goal:'prepare a payment-related action'},
  verify:{action:'Verifying result',goal:'verify the result'}, assign:{action:'Planning assignment',goal:'assign ownership'}, task:{action:'Planning task',goal:'manage a task'}, other:{action:'Checking request',goal:'handle the remaining request'},
}
export function intentSummary(mode: IntentMode, goals: IntentGoal[]): string {
  // Keep all distinct categories in the order received. No invented specifics, permission or execution claim.
  const unique=[...new Set(goals)].map(g=>GOAL_COPY[g].goal)
  const list=unique.join('; ')
  return mode==='question'?`User wants to ${list}. This is a read-only request.`:mode==='simulation'?`User wants to simulate: ${list}. No changes will be applied.`:mode==='recurring'?`User wants a recurring rule to ${list}. Review is required before activation.`:`User wants to ${list}. Any changes require the existing approval checks.`
}

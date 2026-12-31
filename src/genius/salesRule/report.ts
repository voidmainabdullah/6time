import { reportWindow, tally, type Outcome } from './core'
export interface Report { key: string; startMs: number; endMs: number; deals: number; byStep: Record<string, Record<string, number>>; zeroActivity: boolean; corrections?: Record<string, number> }
/** one private digest per approved period, built from stored outcomes; a day with no deals still produces a report */
export function buildReport(slotYmd: string, hour: number, timeZone: string, outcomes: (Outcome & { atMs: number })[]): Report {
  const w = reportWindow(slotYmd, hour, timeZone)
  const inWin = outcomes.filter((o) => o.atMs > w.startMs && o.atMs <= w.endMs).sort((a, b) => a.atMs - b.atMs)
  return { ...w, deals: new Set(inWin.map((o) => o.dealId)).size, byStep: tally(inWin), zeroActivity: inWin.length === 0 }
}
/** the report for a slot is created once: the key is unique, a second attempt returns the stored one */
export const reportKey = (workspaceId: string, lineageId: string, slotKey: string) => `${workspaceId}:${lineageId}:${slotKey}`

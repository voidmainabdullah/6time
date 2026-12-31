import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

/** Z01–Z45 from docs/assignment/cases.csv: case id, prompt, expected outcome. */
export interface ZCase { id: string; prompt: string; expected: string }

function parseCsv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = [], cell = '', q = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (q) { if (c === '"' && text[i + 1] === '"') { cell += '"'; i++ } else if (c === '"') q = false; else cell += c; continue }
    if (c === '"') q = true
    else if (c === ',') { row.push(cell); cell = '' }
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = '' }
    else if (c !== '\r') cell += c
  }
  if (cell || row.length) { row.push(cell); rows.push(row) }
  return rows
}

export const zCases: ZCase[] = parseCsv(readFileSync(resolve(__dirname, '../docs/assignment/cases.csv'), 'utf8'))
  .slice(1).filter((r) => /^Z\d+$/.test(r[0] ?? '')).map((r) => ({ id: r[0], prompt: r[1], expected: r[2] }))
export const zPrompt = (id: string) => zCases.find((c) => c.id === id)!.prompt

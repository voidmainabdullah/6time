#!/usr/bin/env node
/**
 * How well Genius does, from results that are already on disk plus the deterministic tests. It calls no model.
 *
 *   node scripts/eval-report.mjs [--no-tests] [--out docs/live-validation/evaluation.md]
 *
 * REAL = answers of the real model, saved earlier. SCRIPTED = the app's own code with canned or no model answers: it shows what the code does
 * with an answer, never how good the model is. The two are never added together, and every figure carries its sample size.
 * Cost is only given when the prices are passed in: EVAL_USD_PER_M_IN and EVAL_USD_PER_M_OUT (US dollars per million tokens).
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'

const root = new URL('..', import.meta.url).pathname
const live = join(root, 'docs/live-validation'), later = join(live, '2026-12-24')
const args = process.argv.slice(2)
const out = args.includes('--out') ? args[args.indexOf('--out') + 1] : join(live, 'evaluation.md')
const json = (p) => JSON.parse(readFileSync(p, 'utf8'))
const lines = (p) => (existsSync(p) ? readFileSync(p, 'utf8').trim().split('\n').filter(Boolean) : [])

const rate = (good, n) => (n ? `${good}/${n} (${Math.round((100 * good) / n)}%)` : 'not measured (n = 0)')
const sorted = (xs) => [...xs].sort((a, b) => a - b)
/** nearest rank, so every figure shown is one that was really measured */
const pct = (xs, p) => sorted(xs)[Math.max(0, Math.ceil(p * xs.length) - 1)]
const spread = (xs, unit = '') => (xs.length ? `median ${pct(xs, 0.5)}${unit}, lowest ${Math.min(...xs)}${unit}, highest ${Math.max(...xs)}${unit} (n = ${xs.length})` : 'not measured (n = 0)')

// ---- REAL, 19 December -------------------------------------------------------------------------------------------
const report = json(join(live, 'report.json'))
const calls = json(join(live, 'gemini-calls.json'))
const builds = report.crm
const buildDone = builds.filter((b) => b.outcome?.ok && Object.values(b.checks).every((v) => v === true))
const buildChecks = builds.flatMap((b) => Object.values(b.checks))
const isCase = ([k, v]) => k.startsWith('core/') && Array.isArray(v.expected)
// a case that was run again after a fix counts once, with its first result: the rerun is listed on its own
const allCases = Object.entries(report).filter(isCase)
const reruns = allCases.filter(([k]) => / \(after .*\)$/.test(k))
const cases = allCases.filter((c) => !reruns.includes(c))
const strategyRight = cases.filter(([, v]) => v.expected.includes(v.strategy))
const judged = cases.filter(([, v]) => v.evaluation)
const judgedOk = judged.filter(([, v]) => v.evaluation.ok)
const okCalls = calls.filter((c) => c.status === 200)
const usage = builds.map((b) => b.usage)
const used = (u) => u.inTokens + u.outTokens + u.thoughtTokens
const priceIn = Number(process.env.EVAL_USD_PER_M_IN), priceOut = Number(process.env.EVAL_USD_PER_M_OUT)
const costs = priceIn > 0 && priceOut > 0 ? sorted(usage.map((u) => (u.inTokens * priceIn + (u.outTokens + u.thoughtTokens) * priceOut) / 1e6)) : null

// ---- REAL, 24 December: conversations in the whole app, not reliable ------------------------------------------------------------------
const talks = existsSync(join(later, 'scenarios.json')) ? Object.values(json(join(later, 'scenarios.json'))).flat() : []
const whyOut = (t) => (t.error ? `stopped: ${t.error.slice(0, 90)}` : t.cutShort ? 'cut short by the model limit' : null)
const kept = talks.filter((t) => !whyOut(t))
const talkChecks = kept.flatMap((t) => t.checks.map((c) => ({ ...c, id: t.id })))
const about = (re) => talkChecks.filter((c) => re.test(c.name))
const share = (list) => rate(list.filter((c) => c.pass).length, list.length)
const turns = kept.flatMap((t) => t.turns)
const laterCalls = lines(join(later, 'usage.jsonl')).map((l) => JSON.parse(l))
const refused = laterCalls.filter((c) => c.status !== 200)

// ---- SCRIPTED -------------------------------------------------------------------------------------------------------------------------
const GROUPS = {
  'Task completion': ['tests/sql/genius-core.test.ts', 'tests/sql/genius-execute.test.ts', 'tests/plan-dependencies.test.ts'],
  'Tool selection': ['tests/genius-eval.test.ts', 'tests/agent-router.test.ts', 'tests/server-ai-router.test.ts'],
  'Entity resolution': ['tests/genius-entities.test.ts', 'tests/sql/genius-one-record.test.ts'],
  'Memory retention': ['tests/genius-objectives.test.ts', 'tests/genius-turn-memory.test.ts', 'tests/genius-memory.test.ts', 'tests/ai-memory.test.ts'],
  'Grounded answers': ['tests/ai-eval.test.ts', 'tests/advanced-analytics.test.ts'],
}
const scripted = {}
if (!args.includes('--no-tests')) {
  const files = Object.values(GROUPS).flat()
  const gone = files.filter((f) => !existsSync(join(root, f)))
  if (gone.length) throw new Error(`These test files are not there any more: ${gone.join(', ')}`)
  const result = join(mkdtempSync(join(tmpdir(), 'eval-')), 'tests.json')
  try { execFileSync('npx', ['vitest', 'run', ...files, '--reporter=json', `--outputFile=${result}`], { cwd: root, stdio: 'ignore' }) } catch { /* failing tests are counted below */ }
  const byFile = new Map(json(result).testResults.map((r) => [relative(root, r.name), r.assertionResults]))
  for (const [name, list] of Object.entries(GROUPS)) {
    const tests = list.flatMap((f) => {
      const found = byFile.get(f)
      if (!found?.length) throw new Error(`${f} did not run`)
      return found
    }).filter((t) => t.status === 'passed' || t.status === 'failed')
    scripted[name] = rate(tests.filter((t) => t.status === 'passed').length, tests.length)
  }
}
const tests = (name) => scripted[name] ?? 'not run (--no-tests)'
const waits = (file) => lines(join(later, file)).map((l) => /^(\w+): answer after (\d+) ms .*?(\d+) model calls/.exec(l)).filter(Boolean)
const before = new Map(waits('latency-before.txt').map((m) => [m[1], m]))

const md = `# Evaluation of Genius

Made by \`scripts/eval-report.mjs\` from saved results and the deterministic tests. No model was called to make it.

- **REAL**: answers of the real Gemini models, saved on 19 December 2026. "Accepted way of working" means the strategy was one of those the test allows, often two or three.
- **REAL, UNRELIABLE**: whole conversations on 24 December 2026. Two runs shared one database and the model limit was reached. Read them as a list of things to check again, not as a score.
- **SCRIPTED**: the app's code with canned or no model answers. This is a count of tests that pass, not the accuracy of the model.

All samples are small. None of these percentages is an estimate for real customers.

| Measure | REAL | REAL, UNRELIABLE | SCRIPTED (tests passed) |
|---|---|---|---|
| Task completion | ${rate(buildDone.length, builds.length)} builds applied with every check met; ${rate(buildChecks.filter((v) => v === true).length, buildChecks.length)} checks | ${share(talkChecks)} checks in ${kept.length} conversations | ${tests('Task completion')} |
| Tool selection | ${rate(report.intent.total - report.intent.wrong, report.intent.total)} change or no change; ${rate(strategyRight.length, cases.length)} accepted way of working | not measured | ${tests('Tool selection')} |
| Entity resolution | not measured | ${share(about(/^found /))} lookups of one customer | ${tests('Entity resolution')} |
| Memory retention | not measured | ${share(about(/same chat|refinement|earlier work/))} checks that need earlier turns | ${tests('Memory retention')} |
| Grounded answers | not measured | not measured | ${tests('Grounded answers')} |

Plans judged complete by the model's own second look (REAL): ${rate(judgedOk.length, judged.length)}. The judge is a model too, so this is an opinion, not a check.
${reruns.length ? `\nRun again after a fix, not counted above: ${reruns.map(([k, v]) => `"${k.slice(5)}" (${v.expected.includes(v.strategy) ? 'accepted' : 'not accepted'})`).join(', ')}.\n` : ''}
## Time

| What | Result |
|---|---|
| REAL, one model call that succeeded | median ${pct(okCalls.map((c) => c.ms), 0.5)} ms, 90th percentile ${pct(okCalls.map((c) => c.ms), 0.9)} ms (n = ${okCalls.length}; ${calls.length - okCalls.length} of ${calls.length} calls failed) |
| REAL, model time of one build | ${spread(usage.map((u) => u.ms), ' ms')} |
| REAL, UNRELIABLE, one message in the app | ${spread(turns.map((t) => t.ms), ' ms')} |

SCRIPTED time to the answer, with a stand-in model that takes about one second per call (one run each):

| Request | Before | After |
|---|---|---|
${waits('latency-after.txt').map((m) => `| ${m[1]} | ${before.has(m[1]) ? `${before.get(m[1])[2]} ms, ${before.get(m[1])[3]} calls` : '-'} | ${m[2]} ms, ${m[3]} calls |`).join('\n')}

## Tokens and cost of one task

| What | Result |
|---|---|
| REAL, tokens of one build (in, out and thinking) | ${spread(usage.map(used))} |
| REAL, model calls of one build | ${spread(usage.map((u) => u.calls))} |
| REAL, UNRELIABLE, tokens of one message in the app | ${spread(turns.map((t) => t.tokens))} |
| Cost of one build | ${costs ? `median $${pct(costs, 0.5).toFixed(5)}, highest $${costs.at(-1).toFixed(5)} at $${priceIn} in and $${priceOut} out per million (n = ${costs.length}; one price for every model)` : 'not calculated: no price was given (EVAL_USD_PER_M_IN, EVAL_USD_PER_M_OUT)'} |

## What was left out

${talks.filter(whyOut).map((t) => `- ${t.id} on ${t.at}: ${whyOut(t)}.`).join('\n') || '- Nothing.'}
- ${refused.length} of ${laterCalls.length} model calls on 24 December failed (${Object.entries(Object.groupBy(refused, (c) => (c.status === 0 ? 'no answer in time' : c.status))).map(([s, l]) => `${l.length} ${s}`).join(', ')}).
- Checks that failed on 24 December: ${talkChecks.filter((c) => !c.pass).map((c) => `${c.id} "${c.name}"`).join('; ') || 'none'}.
- The scripted run of conversation s3: its stand-in model has no answers for those messages, so it says nothing about Genius.
`
writeFileSync(out, md)
console.log(md)

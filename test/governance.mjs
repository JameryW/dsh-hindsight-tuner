/**
 * Regression: a first-turn deep recall must fill the injection budget.
 *
 * The real window this pins: budget 2400, requested 3155, but only 558 tokens
 * were delivered (23% use) and the transcript replaced the large relevant
 * section with a `[cut section ...]` pointer. Mechanism: `selectSectionsByQuery`
 * keeps a small matching section that fits the ceiling, drops the large matching
 * section whole, and returns `selected: true`; the governor then renders the
 * stub plus a pointer while most of the allocation is idle.
 *
 * The selection must fall back to the score-order reordering when the kept
 * sections leave most of the ceiling unused and a matching section was dropped,
 * so the governor's structure-aware trim cuts inside the large relevant section
 * and fills the budget. This test also pins the cut marker wording: it must not
 * pretend the `allotted` share was actually delivered.
 *
 * Zero dependencies. Run with `node test/governance.mjs`.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// The governor journals turn events; keep the live DSH profile untouched.
const scratch = mkdtempSync(join(tmpdir(), 'dsh-hindsight-governance-'))
process.env.DSH_HOME = scratch

const { estimateTokens, selectSectionsByQuery, trimToBudget, buildRecoverableMarker } = await import('../lib/tokens.js')
const { flushJournal } = await import('../lib/log.js')
const { createGovernor } = await import('../lib/governor.js')

process.on('exit', () => {
  try { flushJournal() } catch { /* diagnostics only */ }
  rmSync(scratch, { recursive: true, force: true })
})

const QUERY = 'Fix the budget in lib/tokens.js so trimToBudget holds the cap'
const CAP = 2300
// The sizes reported from the live under-fill window: a small matching section
// that fits and a 5374-token matching section that does not.
const SMALL_TOKENS = 66
const BIG_TOKENS = 5374
const BIG_SENTINEL = '[governance-test: big matching section body]'

// Pure ASCII outside fences tokenizes at 0.28 tokens per character, so a exact
// character count pins the fixture to an exact token size on every platform.
function asciiLengthFor(tokens) {
  for (let chars = Math.ceil(tokens / 0.28); chars > 0; chars -= 1) {
    if (estimateTokens('x'.repeat(chars)) === tokens && estimateTokens(`${'x'.repeat(chars)}\n`) === tokens) {
      return chars
    }
  }
  throw new Error(`no pure-ASCII length yields exactly ${tokens} tokens`)
}

/** A section of exactly `tokens` tokens whose heading and body match QUERY. */
function matchingSection(heading, fillLine, tokens, sentinel = '') {
  const length = asciiLengthFor(tokens)
  let body = `${heading}${sentinel}`
  // Keep at least one filler character on the last line: a section that ends on
  // a bare newline would add a blank-line boundary the real fixture must not have.
  while (body.length + fillLine.length + 1 <= length) body += fillLine
  body += 'x'.repeat(length - body.length)
  return `${body}\n`
}

// The failing shape: a small matching section fits the ceiling and survives,
// while the large matching section that follows it is dropped whole.
const small = matchingSection('## Tuning pin\n', '- trimToBudget budget note in lib/tokens.js\n', SMALL_TOKENS)
const big = matchingSection(
  '## Budget architecture\n',
  '- trimToBudget budget guard in lib/tokens.js keeps the cap and records dropped sections\n',
  BIG_TOKENS,
  `- ${BIG_SENTINEL}\n`,
)
const recallText = small + big

assert.equal(estimateTokens(small), SMALL_TOKENS, 'small fixture matches the reported size')
assert.equal(estimateTokens(big), BIG_TOKENS, 'big fixture matches the reported size')
assert.ok(estimateTokens(recallText) > CAP, 'fixture is over the ceiling so capping happens')

// --- selection: under-fill falls back to reorder + trim ----------------------
const selection = selectSectionsByQuery(recallText, QUERY, { maxTokens: CAP })
assert.equal(selection.selected, false, 'a mostly-idle matching selection hands back the reorder')
assert.equal(selection.dropped, '', 'the fallback leaves the dropped tail to the trim')
assert.equal(estimateTokens(selection.text), estimateTokens(recallText), 'the fallback keeps the whole recall for the trim')
assert.ok(selection.text.includes(BIG_SENTINEL), 'the large matching section is still in the payload')
assert.ok(selection.text.startsWith('## Budget architecture'), 'the larger matching section moves first so the trim cuts inside it')

const marker = buildRecoverableMarker('\n\n…[governance-test cut]')
const trimmed = trimToBudget(selection.text, CAP, marker, estimateTokens)
assert.ok(estimateTokens(trimmed) <= CAP, `trim holds the ceiling (${estimateTokens(trimmed)} <= ${CAP})`)
assert.ok(
  estimateTokens(trimmed) >= CAP * 0.9,
  `trim fills the ceiling instead of under-filling (${estimateTokens(trimmed)} of ${CAP})`,
)
assert.ok(trimmed.includes(BIG_SENTINEL), 'the trim spends the budget inside the large relevant section')

// --- boundaries that must keep their existing behaviour ----------------------
const noMatch = selectSectionsByQuery(recallText, 'zebra xylophone', { maxTokens: CAP })
assert.equal(noMatch.selected, false, 'no lexical match is a no-op')
assert.equal(noMatch.text, recallText)

const emptyQuery = selectSectionsByQuery(recallText, '', { maxTokens: CAP })
assert.equal(emptyQuery.text, recallText, 'empty query is a no-op')

const allFit = selectSectionsByQuery(recallText, QUERY, { maxTokens: CAP + BIG_TOKENS })
assert.equal(allFit.selected, false, 'when every section fits the selection stays a no-op')
assert.equal(allFit.text, recallText)
assert.equal(allFit.dropped, '')

const tooTinyCap = selectSectionsByQuery(recallText, QUERY, { maxTokens: 10 })
assert.equal(tooTinyCap.selected, false, 'nothing fits -> the existing reorder fallback')
assert.equal(estimateTokens(tooTinyCap.text), estimateTokens(recallText), 'the reorder is a permutation')
assert.ok(tooTinyCap.text.includes('## Tuning pin'), 'the reorder keeps every section for the trim')

const singleOverflow = selectSectionsByQuery(big, QUERY, { maxTokens: 300 })
assert.equal(singleOverflow.selected, false, 'an oversized matching section alone still falls back to reorder')
assert.ok(singleOverflow.text.startsWith('## Budget architecture'), 'the matching section moves first so the trim cuts inside it')

// A selection that already spends the ceiling keeps the pointer path: 90 of a
// 100-token ceiling is used and a matching section is dropped, so a reorder
// would only add a trim for no gain.
const nearFullSmall = matchingSection('## Tuning pin\n', '- trimToBudget budget note in lib/tokens.js\n', 90)
const nearFullBig = matchingSection('## Budget architecture\n', '- trimToBudget budget guard in lib/tokens.js keeps the cap\n', 500)
const nearFull = selectSectionsByQuery(nearFullSmall + nearFullBig, QUERY, { maxTokens: 100 })
assert.equal(nearFull.selected, true, 'a selection that nearly fills the ceiling keeps the recoverable-pointer path')
assert.ok(nearFull.dropped.includes('## Budget architecture'), 'the dropped matching section is still named for the pointer')

// --- governor end to end: the under-fill window ------------------------------
function makeGovernor(cap) {
  const settings = {
    maxInjectTokens: cap,
    // The live window used the deep tier; a fixed ceiling exercises the same
    // trim branch without depending on tier selection.
    budgetPolicy: 'off',
    repeatPolicy: 'inject',
    repeatThreshold: 0.9,
    verifyReminder: false,
    viewPolicy: 'truncate',
    viewContextMessages: 0,
    sourceKind: 'plugin:hindsight',
  }
  const stats = {
    sources: {}, stackTurns: 0, preSteps: 0, prestepErrors: 0, totalChars: 0, totalTokens: 0,
    turns: 0, seen: 0, lastTurnTokens: 0, maxTurnTokens: 0, scenarios: {}, tiers: {},
    capped: 0, dropped: 0, trimmedTokens: 0, viewTurns: 0, viewKept: 0, viewOmitted: 0,
    reentered: 0, deltas: 0, deltaSaved: 0, repeatSkips: 0, savedTokens: 0,
  }
  const meter = { mode: 'fast', measure: estimateTokens, count: estimateTokens, fastCount: estimateTokens }
  return { governor: createGovernor(settings, stats, meter), stats }
}

let sessionSeq = 0
async function deliver(cap, { prompt = QUERY, text = recallText } = {}) {
  sessionSeq += 1
  const { governor, stats } = makeGovernor(cap)
  const human = { id: `human-${sessionSeq}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] }
  const recall = {
    id: `recall-${sessionSeq}`,
    role: 'user',
    source: { kind: 'plugin:hindsight', form: 'recall' },
    content: [{ type: 'text', text }],
  }
  const payload = { agent: { session: { header: { id: `governance-${sessionSeq}` } } } }
  const decision = await governor.onPreStep(payload, async () => ({ kind: 'enter', messages: [human, recall] }))
  const delivered = decision.messages.filter((message) => message.source?.kind === 'plugin:hindsight')
  return { text: delivered[0]?.content[0].text ?? '', count: delivered.length, stats }
}

const capped = await deliver(CAP)
const cappedTokens = estimateTokens(capped.text)
assert.equal(capped.count, 1, 'the recall message survives the cap')
assert.ok(cappedTokens <= CAP, `the cap is still honoured (${cappedTokens} <= ${CAP})`)
assert.ok(cappedTokens >= CAP * 0.9, `the capped turn fills its budget (delivered ${cappedTokens} of ${CAP})`)
assert.ok(capped.stats.last.after >= CAP * 0.9, `the recorded after count fills the budget (${capped.stats.last.after})`)
assert.ok(capped.stats.last.before > capped.stats.last.after, 'the journal still records a real trim')
assert.ok(capped.text.includes(BIG_SENTINEL), 'the large relevant section body reaches the model')
assert.ok(capped.text.includes('## Budget architecture'), 'the large relevant heading is delivered')
assert.match(capped.text, /\[cut section "Tuning pin"/, 'the dropped small section is still named by the recoverable pointer')

// The marker names the target share instead of claiming it was delivered.
assert.match(capped.text, /dsh-hindsight-tuner: cut from ~\d+ tokens to fit a ~2300-token share/, 'the marker names the share it was trimmed to')
assert.doesNotMatch(capped.text, /to ~2300 tokens/, 'the marker never claims the allotted share was actually delivered')
assert.ok(capped.text.includes('Ask Hindsight for the full recall explicitly'), 'the recovery hint survives')

// A budget that fits the whole recall must not truncate or add a marker.
const underBudget = await deliver(estimateTokens(recallText) + 1000)
assert.ok(underBudget.text.includes(recallText), 'a sufficient budget delivers the recall intact')
assert.doesNotMatch(underBudget.text, /dsh-hindsight-tuner: cut from/, 'no cut marker when nothing is cut')

// An unrelated prompt keeps the recall whole (no lexical signal -> no reorder)
// and the prefix trim still fills the ceiling.
const noSignal = await deliver(CAP, { prompt: 'hello there' })
assert.ok(estimateTokens(noSignal.text) <= CAP, 'no-signal trim still honours the cap')
assert.ok(noSignal.text.includes(BIG_SENTINEL), 'no-signal prefix trim still reaches the large section')

console.log('governance: all checks passed')

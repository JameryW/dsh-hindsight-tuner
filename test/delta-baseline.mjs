/**
 * Regression: repeat/tier overlap uses the whole memory the model has seen
 * (base + every delivered delta), not just the latest delta fragment.
 *
 * Zero dependencies. Run with `node test/delta-baseline.mjs`.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const scratch = mkdtempSync(join(tmpdir(), 'dsh-hindsight-delta-'))
process.env.DSH_HOME = scratch

const { createGovernor, chooseTier } = await import('../lib/governor.js')
const { estimateTokens } = await import('../lib/tokens.js')
const { flushJournal } = await import('../lib/log.js')

process.on('exit', () => {
  try { flushJournal() } catch { /* diagnostics only */ }
  rmSync(scratch, { recursive: true, force: true })
})

function makeStats() {
  return {
    sources: {}, stackTurns: 0, preSteps: 0, prestepErrors: 0, totalChars: 0, totalTokens: 0,
    turns: 0, seen: 0, lastTurnTokens: 0, maxTurnTokens: 0, scenarios: {}, tiers: {},
    capped: 0, dropped: 0, trimmedTokens: 0, viewTurns: 0, viewKept: 0, viewOmitted: 0,
    reentered: 0, deltas: 0, deltaSaved: 0, repeatSkips: 0, savedTokens: 0,
    globalPrefCapped: 0, globalPrefSavedTokens: 0, lastRepeat: 0, ratios: [],
  }
}

const meter = { mode: 'fast', measure: estimateTokens, count: estimateTokens, fastCount: estimateTokens }
const governor = createGovernor({
  maxInjectTokens: 10_000,
  budgetPolicy: 'off',
  repeatPolicy: 'skip',
  repeatThreshold: 0.9,
  verifyReminder: false,
  viewPolicy: 'truncate',
  sourceKind: 'plugin:hindsight',
  decisionTrace: false,
}, makeStats(), meter, { fetchRecall: async () => null })

const session = { header: { id: 'delta-baseline', cwd: scratch }, snapshotEvents: () => [] }
const human = (text) => ({ id: `human-${text}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
const recall = (id, text) => ({ id, role: 'user', source: { kind: 'plugin:hindsight', form: 'recall' }, content: [{ type: 'text', text }] })
const step = async (messages) => governor.onPreStep({ agent: { session } }, async () => ({ kind: 'enter', messages }))
const injected = (decision) => decision.messages.filter((message) => message.source?.kind === 'plugin:hindsight')

const base = Array.from({ length: 12 }, (_, index) => `- base convention ${index}: keep diffs small and update the changelog`).join('\n')
const factB = '- new fact B: freeze the bank fingerprint before a benchmark run'
const factC = '- new fact C: compare the paired token cost before shipping'

const first = injected(await step([human('start'), recall('r1', base)]))
assert.equal(first.length, 1)
assert.ok(first[0].content[0].text.includes('base convention 0'), 'first turn delivers the base')

const second = injected(await step([human('again'), recall('r2', `${base}\n\n${factB}`)]))
assert.equal(second.length, 1)
assert.ok(second[0].content[0].text.includes('new fact B'), 'second turn delivers the new block')
assert.equal(second[0].content[0].text.includes('base convention 0'), false, 'second turn is a delta')
assert.ok(second[0].content[0].text.includes('new-facts delta'))

const third = injected(await step([human('again'), recall('r3', `${base}\n\n${factC}`)]))
assert.equal(third.length, 1)
const thirdText = third[0].content[0].text
assert.ok(thirdText.includes('new fact C'), 'third turn delivers its new block')
assert.equal(thirdText.includes('base convention 0'), false, 'the base seen two turns ago is not re-injected through the delta path')
assert.equal(thirdText.includes('new fact B'), false, 'an old delta not in this recall is not treated as the whole history')
assert.ok(thirdText.includes('new-facts delta'))
governor.dispose()

// The adaptive tier also reads the cumulative seen set when a delta replaced
// lastInjectedText with a fragment.
const cumulative = new Set(base.split('\n'))
const extra = ['- extra fact 1: alpha detail', '- extra fact 2: beta detail', '- extra fact 3: gamma detail', '- extra fact 4: delta detail']
const fresh = `${base}\n${extra.join('\n')}`
const tier = chooseTier({ light: 800, normal: 1400, deep: 2400 }, {
  turns: 2,
  lastCapped: false,
  cutCooldowns: 0,
  lastInjectedText: factB,
  seenSubstantiveSet: cumulative,
}, fresh, 500, { shadowed: null })
assert.equal(tier.name, 'light', '12 of 16 fresh lines known from base+deltas is 75% overlap')
assert.match(tier.reason, /75% of this recall repeats what is in context/)

console.log('delta-baseline: all checks passed')

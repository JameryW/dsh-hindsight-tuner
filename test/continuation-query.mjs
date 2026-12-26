/**
 * Regression: short continuation prompts reuse the task being continued.
 *
 * A bare "继续" in a new pre-step batch has no topic by itself. Without a
 * carry-over, Hindsight is searched for the literal word "继续", and the view
 * compiler scores every candidate against it too. The governor must keep
 * ordinary prompts batch-only, keep tool-continuation steps empty, and only
 * enrich a bare continuation/acknowledgement from prior substantive user
 * prompts in the session log.
 *
 * Zero dependencies. Run with `node test/continuation-query.mjs`.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const scratch = mkdtempSync(join(tmpdir(), 'dsh-hindsight-continuation-'))
process.env.DSH_HOME = scratch

const { createGovernor, isContinuationPrompt, resolveTurnQuery } = await import('../lib/governor.js')
const { estimateTokens } = await import('../lib/tokens.js')
const { flushJournal } = await import('../lib/log.js')

process.on('exit', () => {
  try { flushJournal() } catch { /* diagnostics only */ }
  rmSync(scratch, { recursive: true, force: true })
})

// --- prompt classification ---------------------------------------------------
for (const text of [
  '继续',
  '继续吧',
  '继续优化',
  '继续优化和提升',
  '继续优化提升',
  '继续优化、提升',
  '继续改进和优化',
  '请继续优化和完善一下',
  '继续修复并测试',
  'continue fix and test',
  '继续剩余',
  '继续剩下的',
  '继续余下的',
  '继续收尾',
  '继续跟进',
  '请继续',
  '继续分析',
  '继续优化一下',
  '继续，优化',
  'go on',
  'continue',
  'continue working',
  'keep going',
  '好的',
  'OK',
  '需要',
]) {
  assert.equal(isContinuationPrompt(text), true, `"${text}" is a bare continuation/ack`)
}
for (const text of [
  '',
  '分析层级索引效果',
  '继续优化层级索引效果',
  '继续优化和提升层级索引效果',
  '继续修复并测试登录流程',
  '继续分析 legacy 的 token 用量',
  '继续优化 Hindsight 的层级检索并跑回归',
  '需要，然后做全面优化',
  'Fix the failing test in budget accounting',
]) {
  assert.equal(isContinuationPrompt(text), false, `"${text}" carries its own topic`)
}

// --- query resolution --------------------------------------------------------
function userEvent(seq, text) {
  return { type: 'user/message', seq, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } }
}

function injectedEvent(seq, text) {
  return { type: 'user/message', seq, data: { source: { kind: 'plugin:hindsight' }, content: [{ type: 'text', text }] } }
}

function sessionOf(events, id = 'continuation-session') {
  return { header: { id, cwd: scratch }, snapshotEvents: () => events }
}

const human = (text, id = 'human-current') => ({
  id,
  role: 'user',
  source: { kind: 'user' },
  content: [{ type: 'text', text }],
})

const priorEvents = [
  userEvent(1, '分析层级索引效果'),
  injectedEvent(2, 'old injected memory that must never be a query'),
  userEvent(3, '继续优化'),
  userEvent(4, '继续'),
]
const bare = resolveTurnQuery([human('继续')], sessionOf(priorEvents))
assert.equal(bare.continuation, true, 'a bare continuation is enriched')
assert.equal(bare.queryText, '分析层级索引效果\n继续', 'prior substantive prompt leads the continuation')
assert.equal(bare.grainText, bare.queryText, 'grain follows the continued task')
assert.deepEqual(bare.prior, ['分析层级索引效果'], 'continuation prompts and injected memory are skipped')

const twoPrior = resolveTurnQuery(
  [human('继续')],
  sessionOf([userEvent(1, 'Fix the budget accounting'), userEvent(2, '继续'), userEvent(3, '分析层级索引效果')]),
)
assert.equal(twoPrior.queryText, 'Fix the budget accounting\n分析层级索引效果\n继续', 'two prior substantive prompts keep chronological order')
assert.deepEqual(twoPrior.prior, ['Fix the budget accounting', '分析层级索引效果'])

const ack = resolveTurnQuery([human('好的')], sessionOf([userEvent(1, 'Fix the budget accounting')]))
assert.equal(ack.continuation, true, 'an acknowledgement is enriched')
assert.equal(ack.queryText, 'Fix the budget accounting\n好的')

const compound = resolveTurnQuery([human('继续优化和提升')], sessionOf([userEvent(1, '分析层级索引效果')]))
assert.equal(compound.continuation, true, 'a compound generic improvement prompt is enriched')
assert.deepEqual(compound.prior, ['分析层级索引效果'], 'the compound prompt carries the prior task, not the literal words')
assert.equal(compound.queryText, '分析层级索引效果\n继续优化和提升')

const ordinary = resolveTurnQuery([human('分析层级索引效果')], sessionOf([userEvent(1, 'Fix the budget accounting')]))
assert.equal(ordinary.continuation, false, 'an ordinary prompt is not enriched')
assert.equal(ordinary.queryText, '分析层级索引效果', 'ordinary prompt stays batch-only')
assert.deepEqual(ordinary.prior, [])

const topicPrompt = resolveTurnQuery([human('继续优化层级索引效果')], sessionOf([userEvent(1, 'Fix the budget accounting')]))
assert.equal(topicPrompt.continuation, false, 'a prompt that names its own topic keeps its own query')
assert.equal(topicPrompt.queryText, '继续优化层级索引效果')

const noPrior = resolveTurnQuery([human('继续')], sessionOf([userEvent(1, '继续'), userEvent(2, '继续优化')]))
assert.equal(noPrior.continuation, false, 'nothing substantive to carry over')
assert.equal(noPrior.queryText, '继续', 'falls back to the literal prompt')

const toolStep = resolveTurnQuery([injectedEvent(1, 'memory'), { id: 'a', role: 'assistant', content: [{ type: 'text', text: 'working' }] }], sessionOf(priorEvents))
assert.equal(toolStep.queryText, '', 'a tool step with no user message stays empty')
assert.equal(toolStep.continuation, false)

// --- governor integration: fetched query and view context --------------------
function makeStats() {
  return {
    sources: {}, stackTurns: 0, preSteps: 0, prestepErrors: 0, totalChars: 0, totalTokens: 0,
    turns: 0, seen: 0, lastTurnTokens: 0, maxTurnTokens: 0, scenarios: {}, tiers: {},
    capped: 0, dropped: 0, trimmedTokens: 0, viewTurns: 0, viewKept: 0, viewOmitted: 0,
    reentered: 0, deltas: 0, deltaSaved: 0, repeatSkips: 0, savedTokens: 0,
    globalPrefCapped: 0, globalPrefSavedTokens: 0, lastRepeat: 0, ratios: [],
  }
}

function makeGovernor(fetchRecall, settings = {}) {
  const stats = makeStats()
  const meter = { mode: 'fast', measure: estimateTokens, count: estimateTokens, fastCount: estimateTokens }
  const governor = createGovernor({
    maxInjectTokens: 2400,
    budgetPolicy: 'off',
    repeatPolicy: 'inject',
    repeatThreshold: 0.9,
    verifyReminder: false,
    viewPolicy: 'truncate',
    sourceKind: 'plugin:hindsight',
    decisionTrace: false,
    ...settings,
  }, stats, meter, { fetchRecall })
  return { governor, stats }
}

async function step(governor, session, messages) {
  return governor.onPreStep({ agent: { session } }, async () => ({ kind: 'enter', messages }))
}

const calls = []
const { governor } = makeGovernor(async (input) => {
  calls.push(input)
  return '- [observation] prior task recall'
})
const session = { header: { id: 'continuation-gov-1', cwd: scratch }, snapshotEvents: () => priorEvents }
const decision = await step(governor, session, [human('继续')])
assert.equal(calls.length, 1, 'built-in recall is fetched once')
assert.equal(calls[0].promptText, '分析层级索引效果\n继续', 'the lane receives the carried-over query, not "继续"')
assert.equal(calls[0].firstTurn, true, 'first-turn state is unchanged')
assert.ok(decision.messages.some((message) => message?.source?.kind === 'plugin:hindsight'), 'recall is injected')

const ordinaryCalls = []
const ordinaryGov = makeGovernor(async (input) => {
  ordinaryCalls.push(input)
  return '- [observation] ordinary recall'
})
await step(ordinaryGov.governor, session, [human('分析层级索引效果')])
assert.equal(ordinaryCalls[0].promptText, '分析层级索引效果', 'ordinary prompts reach the lane unchanged')

const literalCalls = []
const literalGov = makeGovernor(async (input) => {
  literalCalls.push(input)
  return '- [observation] literal recall'
})
const bareSession = { header: { id: 'continuation-gov-bare', cwd: scratch }, snapshotEvents: () => [userEvent(1, '继续'), userEvent(2, '继续优化')] }
await step(literalGov.governor, bareSession, [human('继续')])
assert.equal(literalCalls[0].promptText, '继续', 'a continuation with no prior substantive prompt stays literal')

let toolFetches = 0
const toolGov = makeGovernor(async () => {
  toolFetches += 1
  return '- [observation] should not be fetched'
})
const toolDecision = await step(toolGov.governor, session, [
  injectedEvent(1, 'old memory'),
  { id: 'assistant-1', role: 'assistant', content: [{ type: 'text', text: 'working' }] },
])
assert.equal(toolFetches, 0, 'a tool-continuation step never fetches memory')
assert.equal(toolDecision.messages.filter((message) => message?.source?.kind === 'plugin:hindsight').length, 0)

// View context: the hierarchy view ranks against the turned-around context,
// not the literal "继续". With a tight budget only the prior-topic page can survive.
const pageRecall = [
  '## Alpha budget accounting',
  '',
  'The budget accounting uses light 800 and normal 1400.' + ' filler'.repeat(80),
  '',
  '## Beta deployment notes',
  '',
  'The deployment notes describe unrelated rollout history.' + ' filler'.repeat(80),
].join('\n')
const { governor: viewGov } = makeGovernor(async () => pageRecall, {
  viewPolicy: 'hierarchy',
  maxInjectTokens: 140,
})
const viewDecision = await step(viewGov, { header: { id: 'continuation-gov-view', cwd: scratch }, snapshotEvents: () => [userEvent(1, 'Fix the budget accounting')] }, [human('继续')])
const viewText = viewDecision.messages
  .filter((message) => message?.source?.kind === 'plugin:hindsight')
  .map((message) => message.content.map((block) => block.text ?? '').join('\n'))
  .join('\n')
assert.ok(viewText.includes('budget accounting'), 'the continued task survives the hierarchy view budget')
assert.ok(!viewText.includes('unrelated rollout history'), 'unrelated page bodies are not selected by the literal "继续"')

console.log('continuation-query: all checks passed')

/**
 * Tests for the v0.26.0 Utility Context Compiler (roadmap PR-11).
 *
 * Two layers, deliberately separate:
 *   1. the pure policy in `lib/governor/utility.js` — features, the utility
 *      formula, size-normalized priority, greedy selection, heading mounting,
 *      the footer/hard-ceiling re-check and the config normalizers;
 *   2. the config surface every layer shares (`normalizeConfig` defaults/env,
 *      `validateSettings` reporting) and one governor integration through a
 *      fake payload, so a regression in the wiring is distinguishable from a
 *      regression in the ranking rules.
 *
 * The important properties pinned here are the ones a future ablation depends
 * on: the default policy is still `truncate`, `budgeted` output is untouched,
 * freshness/historical are reported as 0 (reserved, never fabricated), the hard
 * ceiling includes the footer, and nothing fills the budget for its own sake.
 * Scratch DSH_HOME/HINDSIGHT_CONFIG keep the live profile untouched. Zero
 * dependencies; run with `node test/utility-view.mjs`.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'

const scratch = mkdtempSync(join(tmpdir(), 'dsh-hindsight-utility-'))
process.env.DSH_HOME = scratch
process.env.HINDSIGHT_CONFIG = join(scratch, 'coding-agent.json')
// A developer's shell must not pin the policy this suite is exercising; the
// env checks below set these explicitly and restore the previous state.
const SAVED_ENV = {}
for (const key of [
  'HINDSIGHT_TUNER_VIEW_POLICY',
  'HINDSIGHT_TUNER_UTILITY_ALPHA',
  'HINDSIGHT_TUNER_UTILITY_WEIGHTS',
]) {
  SAVED_ENV[key] = process.env[key]
  delete process.env[key]
}

const {
  DEFAULT_UTILITY_ALPHA,
  DEFAULT_UTILITY_MIN_PRIORITY,
  DEFAULT_UTILITY_WEIGHTS,
  UTILITY_LIMITS,
  UTILITY_VIEW_VERSION,
  UTILITY_WEIGHT_KEYS,
  VIEW_POLICY_VALUES,
  normalizeUtilityAlpha,
  normalizeUtilityWeights,
  scoreUtilityBlocks,
  utilityView,
} = await import('../lib/governor/utility.js')
const { createRedundancyTracker, estimateTokens, repetitionRatio } = await import('../lib/tokens.js')
const { flushJournal } = await import('../lib/log.js')
const { createGovernor } = await import('../lib/governor.js')
const { apply, normalizeConfig, parseUtilityWeightsEnv, TUNER_ENV_KEYS } = await import('../index.js')
const { validateSettings } = await import('../lib/validate.js')

process.on('exit', () => {
  try { flushJournal() } catch { /* diagnostics only */ }
  for (const [key, value] of Object.entries(SAVED_ENV)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(scratch, { recursive: true, force: true })
})

function check(name, body) {
  try {
    body()
    console.log(`ok   ${name}`)
  } catch (error) {
    console.error(`FAIL ${name}`)
    throw error
  }
}

async function checkAsync(name, body) {
  try {
    await body()
    console.log(`ok   ${name}`)
  } catch (error) {
    console.error(`FAIL ${name}`)
    throw error
  }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
const CONTEXT = 'Fix the token budget bug in lib/governor.js'

const MULTI_BLOCK = [
  '## Alpha section',
  '',
  '- alpha fact about lib/governor.js and the token budget bug that is long enough to count here',
  '',
  '## Beta section',
  '',
  '- beta fact about unrelated gardening tomatoes and soil that is long enough to count here',
  '',
  '## Gamma section',
  '',
  '- gamma fact with commit 3f8a1c9 about lib/tokens.js budget accounting that is long enough',
  '',
  '## Delta section',
  '',
  '- delta fact about cooking pasta recipes and sauce that is long enough to count here',
].join('\n')

/** Weights that isolate exactly one feature, so the expected utility is exact. */
function onlyWeights(overrides) {
  return {
    relevance: 0,
    evidence: 0,
    freshness: 0,
    historical: 0,
    redundancy: 0,
    risk: 0,
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// Constants and contract
// ---------------------------------------------------------------------------
check('utility view constants are pinned and frozen', () => {
  assert.equal(UTILITY_VIEW_VERSION, 'dsh-hindsight-tuner/utility-view@1')
  assert.deepEqual(UTILITY_WEIGHT_KEYS, [
    'relevance',
    'evidence',
    'freshness',
    'historical',
    'redundancy',
    'risk',
  ])
  assert.deepEqual({ ...DEFAULT_UTILITY_WEIGHTS }, {
    relevance: 1.0,
    evidence: 0.5,
    freshness: 0,
    historical: 0,
    redundancy: 0.35,
    risk: 0.25,
  })
  assert.equal(DEFAULT_UTILITY_ALPHA, 0.75)
  assert.equal(DEFAULT_UTILITY_MIN_PRIORITY, 0)
  assert.deepEqual({ ...UTILITY_LIMITS.weights }, { min: 0, max: 5 })
  assert.deepEqual({ ...UTILITY_LIMITS.alpha }, { min: 0.1, max: 2 })
  assert.deepEqual({ ...UTILITY_LIMITS.minPriority }, { min: 0, max: 1 })
  assert.deepEqual([...VIEW_POLICY_VALUES], ['truncate', 'budgeted', 'utility', 'hierarchy'])
  assert.equal(Object.isFrozen(DEFAULT_UTILITY_WEIGHTS), true)
  assert.equal(Object.isFrozen(UTILITY_WEIGHT_KEYS), true)
})

// ---------------------------------------------------------------------------
// Deterministic scoring
// ---------------------------------------------------------------------------
check('scoreUtilityBlocks is deterministic and reports the documented keys', () => {
  const first = scoreUtilityBlocks({ text: MULTI_BLOCK, contextText: CONTEXT })
  const second = scoreUtilityBlocks({ text: MULTI_BLOCK, contextText: CONTEXT })
  assert.deepEqual(first, second, 'the same input always produces the same scores')
  const blocks = MULTI_BLOCK.split('\n\n')
  assert.equal(first.length, blocks.length, 'one record per split block')
  assert.deepEqual(Object.keys(first[0]), ['index', 'tokens', 'features', 'utility', 'priority'])
  assert.deepEqual(Object.keys(first[0].features), [...UTILITY_WEIGHT_KEYS])
  first.forEach((record, index) => {
    assert.equal(record.index, index, 'records stay in document order')
    assert.equal(record.tokens, estimateTokens(blocks[index]), 'tokens are the measured block cost')
    assert.equal(Number.isFinite(record.utility), true)
    assert.equal(Number.isFinite(record.priority), true)
  })
})

check('utility and priority follow the documented formula exactly', () => {
  const anchored = '- fix recorded as commit 3f8a1c9 in lib/tokens.js and long enough to count'
  const plain = '- plain note about the same area that is still long enough to count here'
  const text = [anchored, plain].join('\n\n')
  const weights = onlyWeights({ evidence: 1 })
  const records = scoreUtilityBlocks({ text, contextText: 'unrelated query', weights, alpha: 1 })
  for (const record of records) {
    assert.equal(record.features.relevance, 0, 'zero weight/fixture keeps relevance out of the way')
    assert.equal(record.utility, record.features.evidence * 1, 'U = we*E when only evidence has weight')
    assert.equal(record.priority, record.utility / Math.max(1, record.tokens), 'priority = U / tokens^alpha')
  }
  assert.equal(records[0].features.evidence, 1, 'commit anchor counts as evidence')
  assert.equal(records[1].features.evidence, 0, 'plain prose has no evidence anchor')
  assert.ok(records[0].utility > records[1].utility)
})

check('freshness and historical are reserved zeros, never fabricated', () => {
  const records = scoreUtilityBlocks({
    text: MULTI_BLOCK,
    contextText: CONTEXT,
    weights: onlyWeights({ freshness: 5, historical: 5 }),
  })
  for (const record of records) {
    assert.equal(record.features.freshness, 0, 'no page/commit metadata is available, so freshness stays 0')
    assert.equal(record.features.historical, 0, 'no history metadata is available, so historical stays 0')
    assert.equal(record.utility, 0, 'reserved features cannot inflate utility today')
  }
})

check('an unanchored failure lesson is flagged as risk and penalized', () => {
  const unanchored = '- tests failed before because the ceiling was not rechecked and this is long enough'
  const plain = '- tests passed before because the ceiling was rechecked carefully and this is long enough'
  const records = scoreUtilityBlocks({
    text: [unanchored, plain].join('\n\n'),
    contextText: 'unrelated query',
    weights: onlyWeights({ risk: 0.25 }),
  })
  assert.equal(records[0].features.risk, 1, 'failure wording with no commit/page/path sets risk')
  assert.equal(records[1].features.risk, 0, 'a neutral sentence is not a failure lesson')
  assert.equal(records[0].utility, -0.25, 'risk is subtracted from utility')
  assert.equal(records[1].utility, 0)
})

check('evidence anchors satisfy verification, so the same lesson is not penalized', () => {
  const anchored = '- tests failed before because commit 3f8a1c9 did not recheck the ceiling and this is long enough'
  const [record] = scoreUtilityBlocks({
    text: [anchored, '- another fact that is long enough to count'].join('\n\n'),
    contextText: CONTEXT,
  })
  assert.equal(record.features.risk, 0, 'an anchored failure lesson is verifiable, not risky')
  assert.equal(record.features.evidence, 1)
})

check('redundancy is the max overlap with already-selected blocks and suppresses a near-duplicate', () => {
  const duplicate = [
    '- alpha fact about lib/governor.js and the token budget accounting here',
    '- second line about lib/governor.js budget ceilings and limits here',
  ].join('\n')
  const distinct = '- distinct fact about lib/governor.js token ceilings and accounting is different'
  const text = [duplicate, duplicate, distinct].join('\n\n')
  const weights = onlyWeights({ relevance: 1, redundancy: 2 })
  const scores = scoreUtilityBlocks({ text, contextText: 'Fix lib/governor.js token budget', weights })
  assert.equal(scores[0].features.redundancy, 0, 'the first occurrence has nothing to repeat yet')
  assert.equal(scores[1].features.redundancy, 1, 'the exact duplicate is fully redundant')
  assert.ok(scores[1].utility < scores[0].utility, 'redundancy lowers utility')
  const view = utilityView({ text, contextText: 'Fix lib/governor.js token budget', budget: 400, weights })
  assert.ok(view)
  assert.equal(view.kept, 2, 'only one copy of the duplicate plus the distinct block is kept')
  assert.equal(view.omitted, 1, 'the redundant copy is omitted even though the budget has room')
})

check('alpha trades raw utility for block size in the constructed fixture', () => {
  const terms = Array.from({ length: 40 }, (_, index) => `termword${String.fromCharCode(97 + (index % 26))}${index}`)
  const contextText = terms.join(' ')
  const longBlock = `${terms.join(' ')}\n${'filler '.repeat(400)}`
  const shortBlock = '- short note about termworda0 that is long enough'
  const text = [longBlock, shortBlock].join('\n\n')
  const low = scoreUtilityBlocks({ text, contextText, alpha: 0.1 })
  const high = scoreUtilityBlocks({ text, contextText, alpha: 2 })
  assert.ok(low[0].utility > low[1].utility, 'the long block is more useful in total')
  assert.ok(low[0].priority > low[1].priority, 'low alpha lets the high-utility long block win')
  assert.ok(high[0].priority < high[1].priority, 'high alpha favors the much smaller block')
  assert.equal(low[0].features.relevance, high[0].features.relevance, 'alpha changes priority only, not features')
})

// ---------------------------------------------------------------------------
// Selection and rendering
// ---------------------------------------------------------------------------
check('a single block or a non-positive budget is not a selection problem', () => {
  assert.equal(utilityView({ text: 'only one block here', contextText: CONTEXT, budget: 100 }), null)
  assert.equal(utilityView({ text: MULTI_BLOCK, contextText: CONTEXT, budget: 0 }), null)
  assert.equal(utilityView({ text: MULTI_BLOCK, contextText: CONTEXT, budget: -5 }), null)
  assert.equal(utilityView({ text: MULTI_BLOCK, contextText: CONTEXT, budget: Number.NaN }), null)
})

check('zero weights score nothing and return null instead of a prefix', () => {
  const zero = onlyWeights({})
  assert.equal(utilityView({ text: MULTI_BLOCK, contextText: CONTEXT, budget: 500, weights: zero }), null)
  for (const record of scoreUtilityBlocks({ text: MULTI_BLOCK, contextText: CONTEXT, weights: zero })) {
    assert.equal(record.utility, 0)
    assert.equal(record.priority, 0)
  }
})

check('budget is never filled for its own sake', () => {
  const text = [
    '## Relevant',
    '',
    '- alpha fact about lib/governor.js token budget that is long enough to count here',
    '',
    '- unrelated cooking pasta recipe with tomato sauce that is long enough to count',
    '',
    '- unrelated gardening tomatoes soil compost that is long enough to count here',
  ].join('\n')
  const view = utilityView({ text, contextText: 'Fix lib/governor.js token budget', budget: 900 })
  assert.ok(view)
  assert.equal(view.kept, 2, 'the relevant block plus its mounted heading')
  assert.equal(view.omitted, 2, 'the irrelevant blocks score 0 and are not bought')
  assert.ok(view.tokens < 200, 'a 900-token budget is not spent on blocks that do not match')
  assert.equal(view.verificationNeeded, false)
})

check('the hard ceiling includes the footer and drops the lowest-priority block', () => {
  const text = [
    '## One',
    '',
    '- alpha fact about lib/governor.js token budget that is long enough to count here',
    '',
    '## Two',
    '',
    '- beta fact about lib/tokens.js token budget that is long enough to count here',
    '',
    '## Three',
    '',
    '- gamma fact about lib/governor.js ceilings that is long enough to count here',
  ].join('\n')
  const contextText = 'Fix the token budget in lib/governor.js and lib/tokens.js'
  const full = utilityView({ text, contextText, budget: 400 })
  assert.ok(full)
  const tight = utilityView({ text, contextText, budget: 120 })
  assert.ok(tight, 'a tight budget should still deliver at least the best block')
  assert.ok(tight.tokens <= 120, `the footer counts (${tight.tokens} <= 120)`)
  assert.ok(tight.kept < full.kept, 'the re-check gave up the lowest-priority blocks')
  assert.ok(tight.tokens < tight.text.length, 'the footer itself is part of the measured payload')
})

check('parent headings are mounted and document order is preserved', () => {
  const text = [
    '## Alpha section',
    '',
    '- alpha fact about lib/governor.js token budget that is long enough to count here',
    '',
    '## Beta section',
    '',
    '- beta fact about lib/tokens.js token budget that is long enough to count here',
    '',
    '## Gamma section',
    '',
    '- gamma fact about gardening tomatoes that is long enough to count here',
  ].join('\n')
  const view = utilityView({
    text,
    contextText: 'Fix the token budget in lib/governor.js and lib/tokens.js',
    budget: 400,
  })
  assert.ok(view)
  const rendered = view.text
  assert.ok(rendered.includes('## Alpha section'), 'the matching child mounts its parent heading')
  assert.ok(rendered.includes('## Beta section'))
  assert.equal(rendered.includes('## Gamma section'), false, 'an unmatched section is not emitted')
  assert.ok(rendered.indexOf('## Alpha section') < rendered.indexOf('alpha fact'))
  assert.ok(rendered.indexOf('alpha fact') < rendered.indexOf('## Beta section'))
  assert.ok(rendered.indexOf('## Beta section') < rendered.indexOf('beta fact'))
})

check('footer names the policy parameters, sources and kept/total tokens', () => {
  const text = [
    '## Notes',
    '',
    '- fixed the budget bug per commit 3f8a1c9 in lib/tokens.js and it is long enough',
    '',
    '## Lessons',
    '',
    '- tests failed before because the ceiling was not rechecked and this is long enough',
  ].join('\n')
  const view = utilityView({ text, contextText: 'token budget ceiling commit lib/tokens.js', budget: 400 })
  assert.ok(view)
  assert.match(view.text, /utility view kept \d+ of \d+ blocks/)
  assert.match(view.text, /alpha 0\.75/)
  assert.match(view.text, /weights \{relevance: 1, evidence: 0\.5, freshness: 0, historical: 0, redundancy: 0\.35, risk: 0\.25\}/)
  assert.match(view.text, /Sources: commit 3f8a1c9/)
  assert.match(view.text, /Verify: an unanchored failure lesson is included/)
  assert.deepEqual(view.sources, ['commit 3f8a1c9'])
  assert.equal(view.verificationNeeded, true)
  assert.equal(view.policyVersion, UTILITY_VIEW_VERSION)
  assert.deepEqual(view.weights, { ...DEFAULT_UTILITY_WEIGHTS })
  assert.equal(view.alpha, DEFAULT_UTILITY_ALPHA)
  assert.equal('Sources:' in view, false, 'sources are a footer detail, not a field of their own')
})

check('a weight override changes scoring and a partial map keeps other defaults', () => {
  const text = [
    '- fix recorded as commit 3f8a1c9 in lib/tokens.js and long enough to count',
    '- plain note about the same area that is still long enough to count here',
  ].join('\n\n')
  const view = utilityView({ text, contextText: 'unrelated', budget: 300, weights: { evidence: 2 } })
  assert.ok(view)
  assert.equal(view.weights.evidence, 2, 'the override wins')
  assert.equal(view.weights.relevance, 1, 'unset keys keep the defaults')
  assert.equal(view.weights.risk, 0.25)
  const strict = utilityView({ text, contextText: CONTEXT, budget: 300, weights: onlyWeights({}) })
  assert.equal(strict, null, 'weighting everything to zero is an explicit no-op, not a prefix fallback')
})

// ---------------------------------------------------------------------------
// Normalizers (shared with config validation)
// ---------------------------------------------------------------------------
check('normalizeUtilityWeights clamps, reports and fills defaults', () => {
  const normalized = normalizeUtilityWeights({ relevance: 9, risk: -2, bogus: 1, evidence: 'high' })
  assert.deepEqual({ ...normalized.weights }, {
    relevance: 5,
    evidence: 0.5,
    freshness: 0,
    historical: 0,
    redundancy: 0.35,
    risk: 0,
  }, 'valid values clamp to 0..5, invalid ones keep the default')
  const messages = normalized.issues.map((issue) => issue.message).join('\n')
  assert.match(messages, /outside 0\.\.5/)
  assert.match(messages, /bogus/)
  assert.match(messages, /finite number/)
  assert.equal(Object.isFrozen(normalized.weights), true)
  assert.deepEqual(normalizeUtilityWeights(undefined), {
    weights: { ...DEFAULT_UTILITY_WEIGHTS },
    issues: [],
  })
  assert.equal(normalizeUtilityWeights('nope').issues.length, 1, 'a non-object is reported')
})

check('normalizeUtilityAlpha clamps and reports', () => {
  assert.deepEqual(normalizeUtilityAlpha(1.25), { alpha: 1.25, issues: [] })
  assert.equal(normalizeUtilityAlpha(5).alpha, 2)
  assert.equal(normalizeUtilityAlpha(0.01).alpha, 0.1)
  assert.match(normalizeUtilityAlpha(5).issues[0].message, /using 2/)
  assert.deepEqual(normalizeUtilityAlpha(undefined), { alpha: DEFAULT_UTILITY_ALPHA, issues: [] })
  const invalid = normalizeUtilityAlpha('fast')
  assert.equal(invalid.alpha, DEFAULT_UTILITY_ALPHA)
  assert.match(invalid.issues[0].message, /expected a number/)
  assert.equal(utilityView({ text: MULTI_BLOCK, contextText: CONTEXT, budget: 400, alpha: 9 }).alpha, 2)
})

// ---------------------------------------------------------------------------
// Config surface
// ---------------------------------------------------------------------------
check('config defaults stay truncate with the documented utility values', () => {
  const defaults = normalizeConfig({}, {})
  assert.equal(defaults.viewPolicy, 'truncate', 'no model-visible change without opt-in')
  assert.equal(defaults.utilityAlpha, DEFAULT_UTILITY_ALPHA)
  assert.deepEqual(defaults.utilityWeights, { ...DEFAULT_UTILITY_WEIGHTS })
  assert.deepEqual(validateSettings(defaults).issues, [], 'the defaults validate cleanly')
})

check('utilityAlpha and utilityWeights env overrides parse and merge', () => {
  assert.equal(TUNER_ENV_KEYS.utilityAlpha, 'HINDSIGHT_TUNER_UTILITY_ALPHA')
  assert.equal(TUNER_ENV_KEYS.utilityWeights, 'HINDSIGHT_TUNER_UTILITY_WEIGHTS')
  assert.deepEqual(parseUtilityWeightsEnv('{"relevance":2,"risk":0}'), { relevance: 2, risk: 0 })
  assert.equal(parseUtilityWeightsEnv('[1,2]'), null)
  assert.equal(parseUtilityWeightsEnv('not json'), null)
  const settings = normalizeConfig({}, {
    [TUNER_ENV_KEYS.viewPolicy]: 'utility',
    [TUNER_ENV_KEYS.utilityAlpha]: '1.25',
    [TUNER_ENV_KEYS.utilityWeights]: '{"relevance":2,"risk":0}',
  })
  assert.equal(settings.viewPolicy, 'utility', 'viewPolicy env override selects the utility policy')
  assert.equal(settings.utilityAlpha, 1.25)
  assert.deepEqual(settings.utilityWeights, {
    relevance: 2,
    evidence: 0.5,
    freshness: 0,
    historical: 0,
    redundancy: 0.35,
    risk: 0,
  }, 'a partial env map is merged over the defaults')
  assert.deepEqual(validateSettings(settings).issues, [])
})

check('unparseable utility env values stay visible and are reported', () => {
  const settings = normalizeConfig({}, {
    [TUNER_ENV_KEYS.utilityAlpha]: 'fast',
    [TUNER_ENV_KEYS.utilityWeights]: 'relevance=2',
  })
  assert.equal(settings.utilityAlpha, 'fast', 'the raw text is kept for validation, not defaulted')
  assert.equal(settings.utilityWeights, 'relevance=2')
  const fields = validateSettings(settings).issues.map((issue) => issue.field)
  assert.ok(fields.includes('utilityAlpha'))
  assert.ok(fields.includes('utilityWeights'))
})

check('invalid utility weights and alpha are reported by validateSettings', () => {
  const settings = normalizeConfig({ viewPolicy: 'utility', utilityAlpha: 5, utilityWeights: { relevance: 9, bogus: 1 } }, {})
  const issues = validateSettings(settings).issues
  const alphaIssue = issues.find((issue) => issue.field === 'utilityAlpha')
  const weightIssues = issues.filter((issue) => issue.field === 'utilityWeights')
  assert.ok(alphaIssue, 'an out-of-range alpha is reported')
  assert.ok(weightIssues.length >= 2, 'both the clamped value and the unknown key are reported')
  assert.ok(weightIssues.some((issue) => /bogus/.test(issue.message)))
  assert.ok(weightIssues.some((issue) => /relevance/.test(issue.message)))
})

check('viewPolicy accepts utility while truncate and budgeted remain valid', () => {
  for (const policy of ['truncate', 'budgeted', 'utility', 'hierarchy']) {
    const issues = validateSettings(normalizeConfig({ viewPolicy: policy }, {})).issues
    assert.deepEqual(issues, [], `${policy} is a valid view policy`)
  }
  const invalid = validateSettings(normalizeConfig({ viewPolicy: 'magic' }, {})).issues
  assert.deepEqual(invalid.map((issue) => issue.field), ['viewPolicy'])
  assert.match(invalid[0].message, /truncate, budgeted, utility or hierarchy/)
})

// ---------------------------------------------------------------------------
// Governor integration: fake DSH payload/session
// ---------------------------------------------------------------------------
const RECALL = [
  '## Alpha section',
  '',
  '- alpha fact about lib/governor.js and the token budget bug that is long enough to count here',
  '',
  '## Beta section',
  '',
  '- beta fact about unrelated gardening tomatoes and soil that is long enough to count here',
  '',
  '## Gamma section',
  '',
  '- gamma fact with commit 3f8a1c9 about lib/tokens.js budget accounting that is long enough',
  '',
  '## Delta section',
  '',
  '- delta fact about cooking pasta recipes and sauce that is long enough to count here',
  '',
  '## Epsilon section',
  '',
  '- epsilon fact about lib/governor.js token budget ceilings that is long enough to count here',
].join('\n')
const PROMPT = 'Fix the token budget bug in lib/governor.js'
const METER = { mode: 'fast', measure: estimateTokens, count: estimateTokens, fastCount: estimateTokens }
const BASE_SETTINGS = {
  maxInjectTokens: 150,
  budgetPolicy: 'off',
  repeatPolicy: 'inject',
  repeatThreshold: 0.9,
  verifyReminder: false,
  viewContextMessages: 8,
  sourceKind: 'plugin:hindsight',
  decisionTrace: false,
}
const JOURNAL_FILE = join(scratch, 'storages', 'dsh-hindsight-tuner', 'tuner.jsonl')

function makeStats() {
  return {
    sources: {},
    stackTurns: 0,
    preSteps: 0,
    prestepErrors: 0,
    totalChars: 0,
    totalTokens: 0,
    turns: 0,
    seen: 0,
    lastTurnTokens: 0,
    maxTurnTokens: 0,
    scenarios: {},
    tiers: {},
    capped: 0,
    dropped: 0,
    trimmedTokens: 0,
    viewTurns: 0,
    viewKept: 0,
    viewOmitted: 0,
    reentered: 0,
    deltas: 0,
    deltaSaved: 0,
    repeatSkips: 0,
    savedTokens: 0,
    lastRepeat: 0,
  }
}

function humanMessage(id) {
  return { id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: PROMPT }] }
}

function recallMessage(id) {
  return { id, role: 'user', source: { kind: 'plugin:hindsight', form: 'recall' }, content: [{ type: 'text', text: RECALL }] }
}

function payloadFor(sessionId) {
  return { agent: { session: { header: { id: sessionId, cwd: scratch } } } }
}

function deliveredRecallText(decision) {
  const message = decision?.messages?.find(
    (entry) => entry?.source?.kind === 'plugin:hindsight' && entry?.source?.form === 'recall',
  )
  if (!message) return ''
  return Array.isArray(message.content)
    ? (message.content.find((block) => block?.type === 'text')?.text ?? '')
    : message.content
}

function journalEvents(sessionId) {
  flushJournal()
  if (!existsSync(JOURNAL_FILE)) return []
  return readFileSync(JOURNAL_FILE, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => {
      try {
        return JSON.parse(line)
      } catch {
        return null
      }
    })
    .filter((entry) => entry?.session === sessionId)
}

async function governOnce(settings, sessionId) {
  const stats = makeStats()
  const governor = createGovernor({ ...BASE_SETTINGS, ...settings }, stats, METER, {})
  const decision = await governor.onPreStep(
    payloadFor(sessionId),
    async () => ({ kind: 'enter', messages: [humanMessage(`${sessionId}-h`), recallMessage(`${sessionId}-r`)] }),
  )
  return { stats, governor, decision, text: deliveredRecallText(decision) }
}

// The last config layer is `apply()`: an invalid ablation value must be reset to
// the documented default before the governor ever scores a block. Driving the
// real registered pre-step hook is the only way to prove the reset reaches the
// scoring path (status does not expose the weights).
function makeHarness() {
  const handlers = new Map()
  const harness = { handlers, tools: [], commands: [], disposers: [] }
  harness.ctx = {
    on(event, handler, options) {
      if (!handlers.has(event)) handlers.set(event, [])
      const list = handlers.get(event)
      const entry = { handler, prepend: options === true || options?.prepend === true }
      if (entry.prepend) list.unshift(entry)
      else list.push(entry)
      return () => {
        const index = list.indexOf(entry)
        if (index >= 0) list.splice(index, 1)
      }
    },
    effect(factory) {
      const dispose = factory()
      if (typeof dispose === 'function') harness.disposers.push(dispose)
      return () => {}
    },
    inject(services, callback) {
      if (services.includes('tools')) callback({ tools: { register(definition) { harness.tools.push(definition) } } })
      if (services.includes('commands')) callback({ commands: { register(definition) { harness.commands.push(definition); return () => {} } } })
      return () => {}
    },
  }
  return harness
}

function waterfall(harness, event, payload, inner) {
  const list = [...(harness.handlers.get(event) ?? [])]
  const run = (index) => (index >= list.length ? inner() : list[index].handler(payload, () => run(index + 1)))
  return run(0)
}

await checkAsync('apply() resets invalid utility config before the governor scores', async () => {
  const harness = makeHarness()
  try {
    apply(harness.ctx, {
      autoTune: false,
      maxInjectTokens: 150,
      viewPolicy: 'utility',
      utilityAlpha: 5,
      utilityWeights: { relevance: 9, risk: 9 },
      decisionTrace: false,
      verifyReminder: false,
    })
    const decision = await waterfall(
      harness,
      'agent/pre-step',
      { agent: { session: { header: { id: 'apply-utility', cwd: scratch } } } },
      async () => ({
        kind: 'enter',
        messages: [
          { id: 'apply-h', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: PROMPT }] },
          {
            id: 'apply-r',
            role: 'user',
            source: { kind: 'plugin:hindsight', form: 'recall' },
            content: [{ type: 'text', text: RECALL }],
          },
        ],
      }),
    )
    const message = decision.messages.find((entry) => entry?.source?.kind === 'plugin:hindsight')
    const text = Array.isArray(message?.content)
      ? (message.content.find((block) => block?.type === 'text')?.text ?? '')
      : String(message?.content ?? '')
    assert.match(text, /utility view/, 'the opt-in policy still runs after the reset')
    assert.match(text, /alpha 0\.75/, 'an out-of-range alpha is reset to the schema default')
    assert.match(text, /weights \{relevance: 1, evidence: 0\.5,/, 'invalid weights are reset to the schema defaults')
  } finally {
    for (const dispose of harness.disposers.slice().reverse()) {
      try { dispose() } catch { /* test cleanup only */ }
    }
  }
})

await checkAsync('a utility view is delivered and journaled under viewPolicy utility', async () => {
  const sessionId = 'utility-gov'
  const { stats, governor, text } = await governOnce({ viewPolicy: 'utility' }, sessionId)
  try {
    assert.ok(text, 'the governor delivered the recall')
    assert.match(text, /utility view kept \d+ of \d+ blocks/, 'the delivered text is the utility view footer')
    assert.match(text, /weights \{relevance: 1, evidence: 0\.5,/)
    assert.equal(estimateTokens(text) <= BASE_SETTINGS.maxInjectTokens, true, 'the delivered view stays inside the cap')
    assert.equal(stats.viewTurns, 1, 'view stats stay accurate')
    assert.ok(stats.viewKept > 0)
    assert.ok(stats.viewOmitted > 0)
    const rows = journalEvents(sessionId)
    const viewRow = rows.find((entry) => entry.event === 'inject_view')
    assert.ok(viewRow, 'a utility selection writes inject_view')
    assert.equal(viewRow.policy, 'utility')
    assert.equal(viewRow.policyVersion, UTILITY_VIEW_VERSION)
    assert.equal(viewRow.alpha, DEFAULT_UTILITY_ALPHA)
    assert.deepEqual(viewRow.weights, { ...DEFAULT_UTILITY_WEIGHTS })
    assert.equal(viewRow.kept, stats.viewKept)
    assert.equal(viewRow.omitted, stats.viewOmitted)
    assert.ok(Array.isArray(viewRow.sources))
    assert.equal(typeof viewRow.verificationNeeded, 'boolean')
  } finally {
    governor.dispose()
  }
})

await checkAsync('budgeted and truncate governors keep their existing paths', async () => {
  const budgetedSession = 'budgeted-gov'
  const budgeted = await governOnce({ viewPolicy: 'budgeted' }, budgetedSession)
  try {
    assert.match(budgeted.text, /budgeted view kept \d+ of \d+ blocks/)
    assert.equal(budgeted.text.includes('utility view'), false, 'budgeted output is not relabelled')
    assert.equal(budgeted.stats.viewTurns, 1)
    const row = journalEvents(budgetedSession).find((entry) => entry.event === 'inject_view')
    assert.ok(row)
    assert.equal('policy' in row, false, 'the budgeted journal row keeps its pre-v0.26 shape')
    assert.equal('weights' in row, false)
  } finally {
    budgeted.governor.dispose()
  }

  const truncateSession = 'truncate-gov'
  const truncate = await governOnce({ viewPolicy: 'truncate' }, truncateSession)
  try {
    assert.equal(truncate.text.includes('utility view'), false, 'truncate is not a utility view')
    assert.equal(truncate.text.includes('budgeted view'), false)
    assert.match(truncate.text, /cut from ~\d+ tokens/, 'truncate still uses its recoverable marker')
    assert.equal(truncate.stats.viewTurns, 0, 'truncate never counts a view turn')
    assert.equal(journalEvents(truncateSession).some((entry) => entry.event === 'inject_view'), false)
  } finally {
    truncate.governor.dispose()
  }
})

check('createRedundancyTracker matches brute-force repetitionRatio across edge cases', () => {
  const blocks = [
    'ok',
    '---',
    'This deployment controller paragraph repeats twice in the recall payload with enough words.',
    'This deployment controller paragraph repeats twice in the recall payload with enough words.',
    'This deployment controller paragraph repeats twice in the recall payload with enough words.\nExtra substantive validation line for commit abcdef12 in service/deploy-controller.js.',
    '分层检索预算治理需要保留高优先级中文事实并且过滤重复段落。',
    '分层检索预算治理需要保留高优先级中文事实并且过滤重复段落。\n补充一条独立的中文参数说明确保重合率低于一。',
  ]
  const tracker = createRedundancyTracker(blocks, (item) => item)
  const selected = []
  for (const idx of [0, 2, 5]) {
    selected.push(blocks[idx])
    tracker.select(idx)
    for (let i = 0; i < blocks.length; i += 1) {
      let brute = 0
      for (const prev of selected) {
        const ratio = repetitionRatio(prev, blocks[i])
        if (ratio > brute) brute = ratio
      }
      assert.equal(tracker.redundancy[i], Math.min(1, Math.max(0, brute)), `block ${i} matches after selecting ${idx}`)
    }
  }
})

check('utilityView and scoreUtilityBlocks handle duplicates, bare headings, empty blocks, and scale cleanly on 200 blocks', () => {
  const edgeText = [
    '## Bare Section',
    '',
    'page:p1',
    '',
    'ok',
    '',
    '---',
    '',
    'This deployment controller line for lib/tokens.js commit 3f8a1c9 repeats in the recall.',
    '',
    'This deployment controller line for lib/tokens.js commit 3f8a1c9 repeats in the recall.',
    '',
    'This deployment controller line for lib/tokens.js commit 3f8a1c9 repeats in the recall.\nExtra unshared substantive trailing detail.',
    '',
    'Completely unrelated gardening sentence long enough to count as substantive text.',
  ].join('\n')
  const edgeContext = 'Fix deployment controller and lib/tokens.js commit 3f8a1c9'
  const ranked = scoreUtilityBlocks({ text: edgeText, contextText: edgeContext })
  // Index 1 (`page:p1`, <12 chars so 0 substantive lines, but anchored so selected)
  // triggers the empty-substantive-line redundancy path for `ok` (2) and `---` (3).
  assert.equal(ranked[1].priority > 0, true)
  assert.equal(ranked[2].features.redundancy, 1)
  assert.equal(ranked[3].features.redundancy, 1)
  // Duplicates at 4, 5, 6 receive 0, 1, and 0.5 redundancy respectively.
  assert.equal(ranked[4].features.redundancy, 0)
  assert.equal(ranked[5].features.redundancy, 1)
  assert.equal(ranked[6].features.redundancy, 0.5)
  // Zero-priority substantive unrelated block (7) keeps redundancy 0.
  assert.equal(ranked[7].features.redundancy, 0)
  assert.equal(ranked[7].priority <= 0, true)

  const edgeView = utilityView({ text: edgeText, contextText: edgeContext, budget: 350 })
  assert.ok(edgeView)
  assert.equal(edgeView.kept >= 2, true)
  assert.equal(estimateTokens(edgeView.text) <= 350, true)

  const largeBlocks = []
  for (let i = 0; i < 200; i += 1) {
    largeBlocks.push(
      i % 5 === 0
        ? `### Worker Group ${i}\n\nShared deployment invariant for worker retry controller in service/deploy-controller.js.`
        : `- Worker ${i} enforces maxInjectTokens and commit abcdef${i} validation for deployment controller.`,
    )
  }
  const largeText = largeBlocks.join('\n\n')
  const started = performance.now()
  const largeView = utilityView({ text: largeText, contextText: edgeContext, budget: 2400 })
  const largeScores = scoreUtilityBlocks({ text: largeText, contextText: edgeContext })
  const elapsed = performance.now() - started
  assert.ok(largeView && largeView.kept > 0)
  assert.equal(largeScores.length, 240)
  assert.equal(elapsed < 500, true, `200-block utilityView + scoreUtilityBlocks took ${elapsed.toFixed(1)}ms`)
})

console.log('utility-view: all checks passed')

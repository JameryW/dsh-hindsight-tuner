/**
 * Status insights regression test (v0.26.0).
 *
 * `status` aggregates two different journals: the Hindsight integration's
 * `diag.jsonl` (read by summarizeActivity) and this plugin's own `tuner.jsonl`
 * (read by summarizeTunerJournal). The v0.24/v0.25 record-only families
 * (retrieval router, memory views/decision traces, fact registry) are written to
 * the tuner journal. This suite pins the additive bridge built in v0.26.0:
 *
 *   1. `summarizeActivity().insights` exposes bounded counts/last values for
 *      those families with DSH_HOME isolation and bank / eval-session filtering,
 *      and its pre-existing fields never change for old-only journals;
 *   2. `activity.classes` gains `retrieval`/`view`/`decision`/`fact`/
 *      `traceError` only when such events are actually classified, so an
 *      old-only journal still serialises byte-identically;
 *   3. `formatStatus` adds at most three lines when (and only when) the data
 *      exists, in the existing label alignment, and never prints claim text;
 *   4. malformed journal lines are ignored and nothing is written outside the
 *      scratch DSH_HOME.
 *
 * Scratch DSH_HOME/HOME/diag paths only. Zero dependencies; run with
 * `node test/status-insights.mjs`.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const scratch = mkdtempSync(join(tmpdir(), 'dsh-hindsight-status-insights-'))
const fakeHome = join(scratch, 'fake-home')
process.env.DSH_HOME = join(scratch, 'dsh-home')
process.env.HOME = fakeHome
process.env.USERPROFILE = fakeHome
process.env.HINDSIGHT_DIAG_FILE = join(scratch, 'diag.jsonl')

const {
  classifyMoveEvent,
  emptyInsights,
  summarizeActivity,
  summarizeJournalInsights,
  tunerJournalPath,
} = await import('../lib/diagnostics.js')
const { formatStatus, formatStatusInsights } = await import('../lib/format.js')
const { summarizeTunerJournal } = await import('../lib/log.js')

process.on('exit', () => {
  rmSync(scratch, { recursive: true, force: true })
})

const checks = []
function check(name, body) {
  try {
    body()
    checks.push(name)
    console.log(`ok   ${name}`)
  } catch (error) {
    console.error(`FAIL ${name}`)
    throw error
  }
}

const NOW = Date.now()
const iso = (agoMs) => new Date(NOW - agoMs).toISOString()
const TUNER = tunerJournalPath()

function writeJournal(path, rows, extraLines = []) {
  mkdirSync(dirname(path), { recursive: true })
  const lines = rows.map((row) => (typeof row === 'string' ? row : JSON.stringify(row)))
  writeFileSync(path, `${[...lines, ...extraLines].join('\n')}\n`)
}

function appendJournalLine(path, row) {
  writeFileSync(path, `${readFileSync(path, 'utf8')}${JSON.stringify(row)}\n`)
}

// --- fixtures ---------------------------------------------------------------
const OLD_DIAG = [
  { ts: iso(60_000), harness: 'dsh', event: 'inject_ok', chars: 900 },
  { ts: iso(50_000), harness: 'dsh', event: 'pages_ok', count: 3 },
  { ts: iso(40_000), harness: 'dsh', event: 'inject_unchanged' },
  { ts: iso(30_000), harness: 'dsh', event: 'recall_failed', error: 'timeout after 7000ms' },
]
const OLD_TUNER = [
  { ts: iso(55_000), event: 'activated', cap: 3000 },
  { ts: iso(45_000), event: 'inject_capped', session: 'session-1', before: 3000, after: 2000 },
  { ts: iso(35_000), event: 'tier_selected', session: 'session-1', tier: 'normal' },
]
const OLD_CLASSES = {
  injected: 2,
  unchanged: 1,
  fallback: 0,
  timeout: 0,
  cacheHit: 0,
  notRecalled: 0,
  failed: 1,
  other: 0,
}

const VIEW_FULL = '11111111-1111-4111-8111-111111111111'
const VIEW_DELTA = '22222222-2222-4222-8222-222222222222'

const MIXED_DIAG = [
  ...OLD_DIAG,
  // New families also classify correctly when they appear in either journal.
  { ts: iso(20_000), harness: 'dsh', event: 'memory_view', viewId: VIEW_FULL, mode: 'full', tokens: 100, hash: 'abc123', sequence: 1 },
  { ts: iso(19_000), harness: 'dsh', event: 'retrieval_policy', action: 'recall', reason: 'diagnostic prompt', policyVersion: 'p@1', mode: 'pages' },
  { ts: iso(18_000), harness: 'dsh', event: 'memory_decision', traceId: 'trace-x', action: 'inject-full', propensity: 1, viewId: VIEW_FULL },
  { ts: iso(17_000), harness: 'dsh', event: 'fact_added', factId: 'fact-a', status: 'candidate' },
  { ts: iso(16_000), harness: 'dsh', event: 'trace_invalid', errors: ['bad trace'] },
  { ts: iso(15_000), harness: 'dsh', event: 'trace_failed', error: 'disk full' },
  { ts: iso(14_000), harness: 'dsh', event: 'retrieval_deadline', budget: 7000, elapsed: 100, expired: false, source: 'pages' },
]
const MIXED_CLASSES = {
  injected: 2,
  unchanged: 1,
  fallback: 0,
  timeout: 0,
  cacheHit: 0,
  notRecalled: 0,
  failed: 1,
  other: 0,
  retrieval: 2,
  view: 1,
  decision: 1,
  fact: 1,
  traceError: 2,
}

const MIXED_TUNER = [
  { ts: iso(58_000), event: 'retrieval_policy', action: 'recall', reason: 'diagnostic prompt asked for recall', policyVersion: 'dsh-hindsight-tuner/retrieval-policy@1', mode: 'recall', budgetTokens: 2000, deadlineMs: 7000, elapsed: 8, bank: 'project-a' },
  { ts: iso(57_000), event: 'retrieval_policy', action: 'hybrid', reason: 'first turn: pages first with recall fallback', policyVersion: 'dsh-hindsight-tuner/retrieval-policy@1', mode: 'pages', budgetTokens: 3000, deadlineMs: 7000, elapsed: 12, bank: 'project-a' },
  { ts: iso(56_500), event: 'retrieval_policy', action: 'pages', reason: 'another repository', policyVersion: 'v@1', mode: 'pages', bank: 'other-bank' },
  { ts: iso(56_000), event: 'retrieval_policy', action: 'recall', reason: 'eval traffic', policyVersion: 'v@1', mode: 'recall', session: 'eval-20261129' },
  { ts: iso(50_000), event: 'retrieval_deadline', budget: 7000, elapsed: 120, expired: false, source: 'pages' },
  { ts: iso(49_000), event: 'retrieval_deadline', budget: 7000, elapsed: 7400, expired: true, source: 'hybrid', aborted_by: 'deadline' },
  { ts: iso(48_000), event: 'retrieval_deadline', budget: 7000, elapsed: 30, expired: false, source: 'recall', session: 'eval-20261129' },
  { ts: iso(45_000), event: 'memory_view', viewId: VIEW_FULL, session: 'session-1', mode: 'full', tokens: 100, hash: 'abc123def456', sequence: 1 },
  { ts: iso(44_000), event: 'memory_view', viewId: VIEW_DELTA, session: 'session-1', mode: 'delta', tokens: 120, hash: 'def456abc789', sequence: 2 },
  { ts: iso(43_000), event: 'memory_view', viewId: 'eval-view', session: 'eval-20261129', mode: 'full', tokens: 999, hash: 'feedface', sequence: 1 },
  { ts: iso(40_000), event: 'memory_decision', traceId: 'trace-1', action: 'inject-full', propensity: 1, viewId: VIEW_FULL, session: 'session-1' },
  { ts: iso(39_000), event: 'memory_decision', traceId: 'trace-2', action: 'inject-delta', propensity: 1, viewId: VIEW_DELTA, session: 'session-1' },
  { ts: iso(38_000), event: 'trace_invalid', session: 'session-1', errors: ['contextFeatures.prompt is not allowed'] },
  { ts: iso(37_500), event: 'trace_failed', session: 'session-1', error: 'disk full' },
  { ts: iso(37_000), event: 'trace_failed', session: null, error: 'flush failed' },
  { ts: iso(30_000), event: 'fact_added', session: 'session-1', factId: 'fact-aaaa', revision: 1, type: 'convention', status: 'candidate', projectId: 'repo' },
  { ts: iso(29_000), event: 'fact_added', session: 'session-1', factId: 'fact-bbbb', revision: 1, type: 'decision', status: 'candidate', projectId: 'repo' },
  { ts: iso(28_000), event: 'fact_promoted', session: 'session-1', factId: 'fact-aaaa', revision: 2, type: 'convention', status: 'verified', projectId: 'repo' },
  { ts: iso(27_000), event: 'fact_invalidated', session: 'session-1', factId: 'fact-bbbb', revision: 3, type: 'decision', status: 'invalidated', projectId: 'repo' },
  { ts: iso(26_000), event: 'fact_superseded', session: 'session-1', oldFactId: 'fact-old', newFactId: 'fact-bbbb' },
  { ts: iso(25_000), event: 'fact_added', session: 'eval-20261129', factId: 'fact-eval', revision: 1, type: 'hypothesis', status: 'candidate' },
  // Outside the 24h window: must never contribute counts or "last" values.
  { ts: iso(48 * 3_600_000), event: 'memory_view', viewId: 'old-view', session: 'session-1', mode: 'full', tokens: 999, hash: 'old', sequence: 99 },
]

// --- 1. old-only journals: identical classes, empty insights ---------------
writeJournal(process.env.HINDSIGHT_DIAG_FILE, OLD_DIAG)
writeJournal(TUNER, OLD_TUNER, ['{"ts":', 'null'])

check('an old-only journal produces the exact pre-v0.26 classes and empty insights', () => {
  const activity = summarizeActivity({ harness: 'dsh', now: NOW })
  assert.deepEqual(activity.classes, OLD_CLASSES, 'existing class values are untouched and no new buckets appear')
  assert.deepEqual(activity.insights, emptyInsights(), 'the zero insights shape is stable')
  assert.deepEqual(emptyInsights(), {
    retrieval: {
      policyCounts: {},
      lastRetrievalPolicy: null,
      deadlines: { count: 0, expiredCount: 0, maxElapsedMs: 0, last: null },
    },
    views: { count: 0, last: null },
    decisions: { count: 0, last: null },
    traceErrors: { invalid: 0, failed: 0 },
    facts: { added: 0, promoted: 0, invalidated: 0, superseded: 0, last: null },
  })
  assert.equal(activity.exists, true)
  assert.equal(activity.scanned, 4)
  // Malformed tail lines are ignored, not guessed at.
  assert.equal(activity.path, process.env.HINDSIGHT_DIAG_FILE)
})

check('classifyMoveEvent maps the new families without retargeting old events', () => {
  assert.equal(classifyMoveEvent('retrieval_policy'), 'retrieval')
  assert.equal(classifyMoveEvent('retrieval_deadline'), 'retrieval')
  assert.equal(classifyMoveEvent('memory_view'), 'view')
  assert.equal(classifyMoveEvent('memory_decision'), 'decision')
  assert.equal(classifyMoveEvent('fact_added'), 'fact')
  assert.equal(classifyMoveEvent('fact_promoted'), 'fact')
  assert.equal(classifyMoveEvent('fact_invalidated'), 'fact')
  assert.equal(classifyMoveEvent('fact_superseded'), 'fact')
  assert.equal(classifyMoveEvent('trace_invalid'), 'traceError')
  assert.equal(classifyMoveEvent('trace_failed'), 'traceError', 'trace errors beat the generic _failed suffix')
  // Pre-existing mappings are unchanged.
  assert.equal(classifyMoveEvent('pages_ok'), 'injected')
  assert.equal(classifyMoveEvent('inject_unchanged'), 'unchanged')
  assert.equal(classifyMoveEvent('pages_failed'), 'failed')
  assert.equal(classifyMoveEvent('recall_timeout'), 'timeout')
  assert.equal(classifyMoveEvent('pages_cached'), 'cacheHit')
  assert.equal(classifyMoveEvent('retain_ok'), 'other')
})

// --- 2. mixed journal: insights, filtering, classes ------------------------
writeJournal(process.env.HINDSIGHT_DIAG_FILE, MIXED_DIAG)
writeJournal(TUNER, MIXED_TUNER, ['{"ts":', 'null'])

check('insights aggregate the new families with bank and eval-session filtering', () => {
  const insights = summarizeJournalInsights({ bank: 'project-a', now: NOW })
  assert.deepEqual(insights.retrieval.policyCounts, { recall: 1, hybrid: 1 }, 'another bank and eval traffic are filtered')
  assert.deepEqual(insights.retrieval.lastRetrievalPolicy, {
    action: 'hybrid',
    reason: 'first turn: pages first with recall fallback',
    policyVersion: 'dsh-hindsight-tuner/retrieval-policy@1',
    mode: 'pages',
    budgetTokens: 3000,
    deadlineMs: 7000,
    elapsed: 12,
    ts: iso(57_000),
  })
  assert.deepEqual(insights.retrieval.deadlines, {
    count: 2,
    expiredCount: 1,
    maxElapsedMs: 7400,
    last: { budget: 7000, elapsed: 7400, expired: true, source: 'hybrid', ts: iso(49_000) },
  })
  assert.deepEqual(insights.views, {
    count: 2,
    last: { viewId: VIEW_DELTA, mode: 'delta', tokens: 120, hash: 'def456abc789', sequence: 2, ts: iso(44_000) },
  })
  assert.deepEqual(insights.decisions, {
    count: 2,
    last: { traceId: 'trace-2', action: 'inject-delta', propensity: 1, viewId: VIEW_DELTA, ts: iso(39_000) },
  })
  assert.deepEqual(insights.traceErrors, { invalid: 1, failed: 2 })
  assert.deepEqual(insights.facts, {
    added: 2,
    promoted: 1,
    invalidated: 1,
    superseded: 1,
    last: { event: 'fact_superseded', factId: 'fact-bbbb', status: null, ts: iso(26_000) },
  })
})

check('without a bank filter only eval traffic is dropped', () => {
  const insights = summarizeJournalInsights({ now: NOW })
  assert.deepEqual(insights.retrieval.policyCounts, { recall: 1, hybrid: 1, pages: 1 }, 'the other bank is included without a filter')
  assert.equal(insights.views.count, 2, 'eval-* sessions never look like live views')
  assert.equal(insights.decisions.count, 2)
  assert.equal(insights.facts.added, 2, 'the eval fact row is dropped')
})

check('insights are deterministic, windowed and bounded', () => {
  const first = summarizeJournalInsights({ bank: 'project-a', now: NOW })
  const second = summarizeJournalInsights({ bank: 'project-a', now: NOW })
  assert.deepEqual(first, second, 'repeated calls are identical')
  assert.deepEqual(Object.keys(first.retrieval.policyCounts), ['recall', 'hybrid'], 'count order follows the journal')
  // The out-of-window memory_view row contributes neither count nor last.
  assert.equal(first.views.count, 2)
  assert.equal(first.views.last.viewId, VIEW_DELTA)
  // A missing journal is an honest empty result, not an exception.
  assert.deepEqual(summarizeJournalInsights({ now: NOW, path: join(scratch, 'missing', 'tuner.jsonl') }), emptyInsights())
})

check('summarizeActivity carries the same insights additively and classes only gain new buckets when used', () => {
  const activity = summarizeActivity({ harness: 'dsh', now: NOW, bank: 'project-a' })
  assert.deepEqual(activity.insights, summarizeJournalInsights({ bank: 'project-a', now: NOW }))
  assert.deepEqual(activity.classes, MIXED_CLASSES, 'new buckets are added lazily, in addition to the old ones')
  // Pre-existing fields are still exactly what they were before this change.
  assert.equal(activity.scanned, MIXED_DIAG.length)
  assert.equal(activity.recent.inject_ok, 1)
  assert.equal(activity.authFailures, 0)
  assert.equal(activity.foreignFailures, 0)
  assert.equal(activity.lastInject.chars, 900)
})

check('the activity cache notices a tuner-journal change', () => {
  // Default options are cacheable (5s TTL); the cache key must include the tuner
  // journal fingerprint, otherwise status would keep showing stale insights.
  writeJournal(TUNER, OLD_TUNER)
  const before = summarizeActivity({ harness: 'dsh' })
  assert.equal(before.insights.views.count, 0)
  writeJournal(TUNER, [...OLD_TUNER, { ts: new Date().toISOString(), event: 'memory_view', viewId: VIEW_FULL, session: 'session-1', mode: 'full', tokens: 80, hash: 'h', sequence: 1 }])
  const after = summarizeActivity({ harness: 'dsh' })
  assert.equal(after.insights.views.count, 1, 'a new tuner row invalidates the cached activity')
  assert.equal('views' in after, false, 'insights stay under activity.insights, not at the top level')
})

check('summarizeTunerJournal still works on the mixed journal (log.js is unchanged)', () => {
  const summary = summarizeTunerJournal({ windowHours: 24, bank: 'project-a' })
  assert.equal(typeof summary === 'object' && summary !== null, true)
  assert.equal(typeof summary.path, 'string')
  assert.equal(summary.exists, true)
  assert.equal(typeof summary.capped, 'number')
})

// --- 3. additive status lines ---------------------------------------------
function statusStub(activity, overrides = {}) {
  const budget = {
    cap: 3000,
    policy: 'off',
    tiers: { light: 800, normal: 1600, deep: 3000 },
    tier: null,
    tierCounts: {},
    scenarioTiers: {},
    scenarios: {},
    lastScenario: null,
    repeatPolicy: 'inject',
    repeatThreshold: 0.9,
    verifyReminder: false,
    repeatSkips: 0,
    savedTokens: 0,
    reentered: 0,
    deltas: 0,
    deltaSaved: 0,
    viewPolicy: 'truncate',
    viewContextMessages: 8,
    viewTurns: 0,
    viewKept: 0,
    viewOmitted: 0,
    globalPrefCapped: 0,
    globalPrefSavedTokens: 0,
    trimmedTokens: 0,
    charRatio: null,
    lastRepeat: 0,
    preSteps: 0,
    prestepErrors: 0,
    injectSinceBoot: false,
    turns: 0,
    seen: 0,
    lastTurnTokens: 0,
    maxTurnTokens: 0,
    capped: 0,
    dropped: 0,
    last: null,
    session: null,
  }
  return {
    lane: { active: 'builtin', configured: 'builtin', tools: true },
    integration: { version: null },
    server: { apiUrl: 'http://127.0.0.1:9', mode: 'self-hosted', disabled: false, tokenSet: false, tokenSource: null },
    probe: { ok: true },
    stale: null,
    bank: 'project-a',
    bankSource: 'default',
    bankBase: null,
    project: { source: 'git' },
    health: null,
    sync: null,
    bundles: [],
    bundleProfile: 'default',
    bundleRoots: [join(scratch, 'profiles')],
    compat: { version: null, compatible: null, tested: '0.9' },
    runtime: null,
    legacyTools: [],
    file: { path: join(scratch, 'config.json'), kind: 'ok', error: null },
    autoTune: false,
    tuneError: null,
    preset: { autoInject: 'pages', injectTimeoutMs: 7000, observationScopes: 'per_source', recallMaxTokens: 2000 },
    desired: { autoInject: 'pages', injectTimeoutMs: 7000, observationScopes: 'per_source', recallMaxTokens: 2000 },
    settingsIssues: [],
    configIssues: [],
    applied: [],
    appliedDrift: [],
    effective: { autoInject: 'pages', injectTimeoutMs: 7000, observationScopes: 'per_source', recallMaxTokens: 2000, pageSearchLimit: 5 },
    layers: { env: [], harness: [], sections: [] },
    budget,
    sources: {},
    stackTurns: 0,
    lastStack: [],
    history: { path: TUNER, exists: false, builtin: {} },
    activity,
    memory: null,
    hint: 'nothing to do',
    injection: null,
    tokens: { mode: 'fast', name: null, ready: false, p50: null, p95: null, samples: 0 },
    ...overrides,
  }
}

check('formatStatusInsights emits three aligned additive lines only when data exists', () => {
  writeJournal(process.env.HINDSIGHT_DIAG_FILE, MIXED_DIAG)
  writeJournal(TUNER, MIXED_TUNER)
  const insights = summarizeJournalInsights({ bank: 'project-a', now: NOW })
  assert.deepEqual(formatStatusInsights(insights), [
    '  routing  last hybrid first turn: pages first with recall fallback (dsh-hindsight-tuner/retrieval-policy@1) · 2 routed · 2 deadline(s), 1 expired, max ~7400ms',
    `  views    2 (last delta, ~120 tok, ${VIEW_DELTA.slice(0, 8)}) · decisions 2 (last inject-delta, propensity 1)`,
    '  facts    +2 added · 1 verified · 1 invalidated · 1 superseded',
  ])
  assert.deepEqual(formatStatusInsights(emptyInsights()), [], 'zero shape prints nothing')
  assert.deepEqual(formatStatusInsights(null), [])
  assert.deepEqual(formatStatusInsights(undefined), [])
})

check('formatStatusInsights degrades gracefully for partial data and sanitises text', () => {
  const deadlineOnly = emptyInsights()
  deadlineOnly.retrieval.deadlines = {
    count: 1,
    expiredCount: 0,
    maxElapsedMs: 30.4,
    last: { budget: 7000, elapsed: 30.4, expired: false, source: 'pages', ts: iso(1000) },
  }
  assert.deepEqual(formatStatusInsights(deadlineOnly), ['  routing  1 deadline(s), max ~30ms'])

  const decisionOnly = emptyInsights()
  decisionOnly.decisions = {
    count: 1,
    last: { traceId: 'trace-1', action: 'inject-full', propensity: 0.5, viewId: VIEW_FULL, ts: iso(1000) },
  }
  assert.deepEqual(formatStatusInsights(decisionOnly), ['  views    decisions 1 (last inject-full, propensity 0.5)'])

  const viewOnly = emptyInsights()
  viewOnly.views = { count: 1, last: { viewId: VIEW_FULL, mode: 'reentry', tokens: 42.4, hash: 'h', sequence: 3, ts: iso(1000) } }
  assert.deepEqual(formatStatusInsights(viewOnly), [`  views    1 (last reentry, ~42 tok, ${VIEW_FULL.slice(0, 8)})`])

  const supersededOnly = emptyInsights()
  supersededOnly.facts.superseded = 1
  assert.deepEqual(formatStatusInsights(supersededOnly), ['  facts    +0 added · 0 verified · 0 invalidated · 1 superseded'])

  // Journal-derived labels are untrusted input: control characters and line
  // breaks must never break the status layout.
  const hostile = emptyInsights()
  hostile.retrieval.policyCounts = { recall: 1 }
  hostile.retrieval.lastRetrievalPolicy = {
    action: 'recall',
    reason: 'line one\nline two\u0000',
    policyVersion: 'v@1',
    mode: 'pages',
    budgetTokens: 2000,
    deadlineMs: 7000,
    elapsed: 1,
    ts: iso(1000),
  }
  const [line] = formatStatusInsights(hostile)
  assert.equal(line.includes('\n'), false, 'a hostile reason cannot inject a new status line')
  assert.equal(line.includes('\u0000'), false, 'control characters are stripped')
  assert.match(line, /line one line two/)
})

check('formatStatus is byte-identical for journals without the new families', () => {
  writeJournal(process.env.HINDSIGHT_DIAG_FILE, OLD_DIAG)
  writeJournal(TUNER, OLD_TUNER)
  const oldActivity = summarizeActivity({ harness: 'dsh', now: NOW })
  const withShape = formatStatus(statusStub(oldActivity))
  const withoutInsights = formatStatus(statusStub({ ...oldActivity, insights: undefined }))
  assert.equal(withShape, withoutInsights, 'a zero insights object adds no output')
  assert.equal(/\n  routing  /.test(`\n${withShape}`), false)
  assert.equal(/\n  views    /.test(`\n${withShape}`), false)
  assert.equal(/\n  facts    /.test(`\n${withShape}`), false)
})

check('formatStatus inserts the three insights lines after the activity line', () => {
  writeJournal(process.env.HINDSIGHT_DIAG_FILE, MIXED_DIAG)
  writeJournal(TUNER, MIXED_TUNER)
  const activity = summarizeActivity({ harness: 'dsh', now: NOW, bank: 'project-a' })
  const insights = formatStatusInsights(activity.insights)
  assert.equal(insights.length, 3)

  const baseStatus = statusStub({ ...activity, insights: undefined })
  const baseLines = formatStatus(baseStatus).split('\n')
  const lines = formatStatus(statusStub(activity)).split('\n')
  const activityIndex = lines.findIndex((line) => line.startsWith('  activity '))
  assert.ok(activityIndex > 0, 'the activity line is present')
  assert.deepEqual(lines.slice(activityIndex + 1, activityIndex + 4), insights, 'insights sit directly after activity')
  assert.equal(lines[activityIndex + 4].startsWith('  next '), true, 'the hint stays the last line')
  assert.deepEqual(lines.filter((line) => !insights.includes(line)), baseLines, 'removing the insight lines reproduces the old output exactly')
})

check('the status output never contains a fact claim or recall body', () => {
  writeJournal(process.env.HINDSIGHT_DIAG_FILE, MIXED_DIAG)
  writeJournal(TUNER, MIXED_TUNER)
  const activity = summarizeActivity({ harness: 'dsh', now: NOW, bank: 'project-a' })
  const output = formatStatus(statusStub(activity))
  for (const forbidden of ['claim', 'prefer tabs', 'evidence', 'recall body']) {
    assert.equal(output.toLowerCase().includes(forbidden), false, `status never prints ${forbidden}`)
  }
  // Only documented counters/labels reached the insights block.
  assert.match(output, /  facts    \+2 added · 1 verified · 1 invalidated · 1 superseded/)
})

// --- 4. isolation ----------------------------------------------------------
check('insights reads honour DSH_HOME and never write to the user home', () => {
  assert.equal(TUNER.startsWith(process.env.DSH_HOME), true, 'the tuner journal resolves under DSH_HOME')
  assert.equal(existsSync(fakeHome), false, 'nothing was written under the fake HOME')
  assert.equal(existsSync(join(scratch, 'dsh-home', 'storages', 'dsh-hindsight-tuner', 'tuner.jsonl')), true)
  // The default journal path is the plugin's own tuner journal, not diag.jsonl.
  assert.notEqual(TUNER, process.env.HINDSIGHT_DIAG_FILE)
})

check('malformed lines are ignored everywhere', () => {
  writeJournal(TUNER, [
    { ts: iso(5_000), event: 'memory_view', viewId: VIEW_FULL, session: 'session-1', mode: 'full', tokens: 80, hash: 'h', sequence: 1 },
  ], ['not json at all', '{"ts":', '[]', 'null', '{"event":null}'])
  const insights = summarizeJournalInsights({ now: NOW })
  assert.equal(insights.views.count, 1, 'only the well-formed row counts')
  assert.equal(insights.views.last.viewId, VIEW_FULL)
})

writeJournal(TUNER, OLD_TUNER)
console.log(`status insights: ${checks.length} checks passed`)

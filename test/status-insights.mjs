/**
 * Status insights regression test (v0.26.0, extended v0.28.0).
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
 *   4. the v0.28 seed/reconcile lifecycle (fact_seed_ok/dry_run/failed/
 *      reconcile) is counted additively in `insights.facts.{seeded,removed,
 *      seedFailed,dryRuns,lastSeed}` and appended to the facts line;
 *   5. malformed journal lines are ignored and nothing is written outside the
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
  { ts: iso(13_500), harness: 'dsh', event: 'fact_seed_ok', count: 2 },
  { ts: iso(13_000), harness: 'dsh', event: 'fact_seed_reconcile', upserted: 1, removed: 1 },
  { ts: iso(12_500), harness: 'dsh', event: 'fact_seed_failed', status: 500 },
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
  fact: 4,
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
  // v0.27/v0.28 seed + reconcile lifecycle (bank-scoped, never claim text).
  { ts: iso(24_000), event: 'fact_seed_ok', bank: 'project-a', count: 3, bytes: 1200, status: 200, operationId: 'op-1' },
  { ts: iso(23_500), event: 'fact_seed_ok', bank: 'project-a', count: 2, bytes: 800, status: 200 },
  { ts: iso(23_000), event: 'fact_seed_dry_run', bank: 'project-a', count: 4, bytes: 1500 },
  { ts: iso(22_500), event: 'fact_seed_failed', bank: 'project-a', status: 500, error: 'claim text should never leak' },
  { ts: iso(22_000), event: 'fact_seed_reconcile', bank: 'project-a', upserted: 2, unchanged: 5, removed: 1, failed: 0, bytes: 900 },
  { ts: iso(30_500), event: 'fact_seed_reconcile', bank: 'project-a', upserted: 9, removed: 9, dryRun: true },
  { ts: iso(21_500), event: 'fact_seed_ok', bank: 'other-bank', count: 99, bytes: 9999, status: 200 },
  { ts: iso(21_400), event: 'fact_seed_ok', session: 'eval-20261129', count: 99, bytes: 9999, status: 200 },
  { ts: iso(25_000), event: 'fact_added', session: 'eval-20261129', factId: 'fact-eval', revision: 1, type: 'hypothesis', status: 'candidate' },
  // Outside the 24h window: must never contribute counts or "last" values.
  { ts: iso(48 * 3_600_000), event: 'memory_view', viewId: 'old-view', session: 'session-1', mode: 'full', tokens: 999, hash: 'old', sequence: 99 },
  { ts: iso(48 * 3_600_000), event: 'fact_seed_ok', bank: 'project-a', count: 50, bytes: 10, status: 200 },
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
      hierarchy: { turns: 0, attached: 0, unattached: 0, grains: {}, views: 0, hits: 0, evidenceKept: 0, evidenceDropped: 0, last: null },
    },
    views: { count: 0, last: null },
    decisions: { count: 0, last: null },
    traceErrors: { invalid: 0, failed: 0 },
    facts: {
      added: 0,
      promoted: 0,
      invalidated: 0,
      superseded: 0,
      seeded: 0,
      removed: 0,
      seedFailed: 0,
      dryRuns: 0,
      last: null,
      lastSeed: null,
    },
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
  assert.equal(classifyMoveEvent('fact_seed_ok'), 'fact')
  assert.equal(classifyMoveEvent('fact_seed_dry_run'), 'fact')
  assert.equal(classifyMoveEvent('fact_seed_failed'), 'fact', 'seed failures are fact-family, not generic failed')
  assert.equal(classifyMoveEvent('fact_seed_reconcile'), 'fact')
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
    seeded: 7,
    removed: 1,
    seedFailed: 1,
    dryRuns: 2,
    last: { event: 'fact_superseded', factId: 'fact-bbbb', status: null, ts: iso(26_000) },
    lastSeed: {
      event: 'fact_seed_reconcile',
      count: null,
      upserted: 2,
      unchanged: 5,
      removed: 1,
      failed: 0,
      bytes: 900,
      status: null,
      dryRun: false,
      ts: iso(22_000),
    },
  })
})

check('the seed/reconcile lifecycle is counted additively and stays claim-free', () => {
  for (const event of ['fact_seed_ok', 'fact_seed_dry_run', 'fact_seed_failed', 'fact_seed_reconcile']) {
    assert.equal(classifyMoveEvent(event), 'fact')
  }
  const insights = summarizeJournalInsights({ bank: 'project-a', now: NOW })
  assert.equal(insights.facts.seeded, 7, 'successful seed counts sum (fact_seed_ok + reconcile upserted)')
  assert.equal(insights.facts.removed, 1, 'reconcile removals sum')
  assert.equal(insights.facts.seedFailed, 1, 'failed runs are counted')
  assert.equal(insights.facts.dryRuns, 2, 'dry runs are counted; a dry-run reconcile plans but never seeds or removes')
  assert.deepEqual(insights.facts.lastSeed, {
    event: 'fact_seed_reconcile',
    count: null,
    upserted: 2,
    unchanged: 5,
    removed: 1,
    failed: 0,
    bytes: 900,
    status: null,
    dryRun: false,
    ts: iso(22_000),
  }, 'the newest seed/reconcile event is exposed with its bounded fields')
  assert.equal(insights.facts.last.event, 'fact_superseded', 'registry `last` is not replaced by seed events')
  // A seeded fact count is journal-derived bookkeeping, never claim text.
  const serialized = JSON.stringify(insights)
  assert.equal(serialized.includes('claim text should never leak'), false, 'seed error text is never exposed')
  assert.equal(serialized.includes('verified fact claim'), false)
})

check('without a bank filter only eval traffic is dropped', () => {
  const insights = summarizeJournalInsights({ now: NOW })
  assert.deepEqual(insights.retrieval.policyCounts, { recall: 1, hybrid: 1, pages: 1 }, 'the other bank is included without a filter')
  assert.equal(insights.views.count, 2, 'eval-* sessions never look like live views')
  assert.equal(insights.decisions.count, 2)
  assert.equal(insights.facts.added, 2, 'the eval fact row is dropped')
  assert.equal(insights.facts.seeded, 106, 'the other bank seed row is included without a filter; eval stays dropped')
  assert.equal(insights.facts.removed, 1)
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

check('a dry-run-only journal counts dry runs without claiming seeds', () => {
  writeJournal(TUNER, [
    ...OLD_TUNER,
    { ts: iso(5_000), event: 'fact_seed_dry_run', bank: 'project-a', count: 4, bytes: 1500 },
  ])
  const insights = summarizeJournalInsights({ now: NOW })
  assert.equal(insights.facts.dryRuns, 1)
  assert.equal(insights.facts.seeded, 0, 'a dry run must not claim successful seeds')
  assert.equal(insights.facts.removed, 0)
  assert.equal(insights.facts.seedFailed, 0)
  assert.deepEqual(insights.facts.lastSeed, {
    event: 'fact_seed_dry_run',
    count: 4,
    upserted: null,
    unchanged: null,
    removed: null,
    failed: null,
    bytes: 1500,
    status: null,
    dryRun: true,
    ts: iso(5_000),
  })
  assert.deepEqual(formatStatusInsights(insights), ['  facts    +0 added · 0 verified · 0 invalidated · seeded 0 · dry runs 1'])
})

check('seed failures are counted with a bounded status and no error text', () => {
  const longError = `claim body ${'x'.repeat(500)}`
  writeJournal(TUNER, [
    ...OLD_TUNER,
    { ts: iso(4_000), event: 'fact_seed_failed', bank: 'project-a', status: 503, error: longError },
  ])
  const insights = summarizeJournalInsights({ now: NOW })
  assert.equal(insights.facts.seedFailed, 1)
  assert.equal(insights.facts.seeded, 0)
  assert.equal(insights.facts.lastSeed.event, 'fact_seed_failed')
  assert.equal(insights.facts.lastSeed.status, '503', 'a numeric HTTP status is exposed as bounded text')
  assert.equal(insights.facts.lastSeed.failed, 1)
  assert.equal(insights.facts.lastSeed.bytes, null)
  const serialized = JSON.stringify(insights)
  assert.equal(serialized.includes('claim body'), false, 'failure error text never reaches status')
  assert.deepEqual(formatStatusInsights(insights), ['  facts    +0 added · 0 verified · 0 invalidated · seeded 0 · seed failed 1'])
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
    '  facts    +2 added · 1 verified · 1 invalidated · 1 superseded · seeded 7 · removed 1 · dry runs 2 · seed failed 1',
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

  const seedOnly = emptyInsights()
  seedOnly.facts.seeded = 3
  seedOnly.facts.lastSeed = { event: 'fact_seed_ok', count: 3, upserted: null, unchanged: null, removed: null, failed: null, bytes: 1200, status: '200', dryRun: false, ts: iso(1000) }
  assert.deepEqual(formatStatusInsights(seedOnly), ['  facts    +0 added · 0 verified · 0 invalidated · seeded 3'])

  const reconcileOnly = emptyInsights()
  reconcileOnly.facts.removed = 2
  reconcileOnly.facts.lastSeed = { event: 'fact_seed_reconcile', count: null, upserted: 0, unchanged: 4, removed: 2, failed: 0, bytes: 700, status: null, dryRun: false, ts: iso(1000) }
  assert.deepEqual(formatStatusInsights(reconcileOnly), ['  facts    +0 added · 0 verified · 0 invalidated · seeded 0 · removed 2'])

  const dryRunOnly = emptyInsights()
  dryRunOnly.facts.dryRuns = 1
  dryRunOnly.facts.lastSeed = { event: 'fact_seed_dry_run', count: 4, upserted: null, unchanged: null, removed: null, failed: null, bytes: 1500, status: null, dryRun: true, ts: iso(1000) }
  assert.deepEqual(formatStatusInsights(dryRunOnly), ['  facts    +0 added · 0 verified · 0 invalidated · seeded 0 · dry runs 1'])

  const seedFailedOnly = emptyInsights()
  seedFailedOnly.facts.seedFailed = 1
  seedFailedOnly.facts.lastSeed = { event: 'fact_seed_failed', count: null, upserted: null, unchanged: null, removed: null, failed: 1, bytes: null, status: '500', dryRun: false, ts: iso(1000) }
  assert.deepEqual(formatStatusInsights(seedFailedOnly), ['  facts    +0 added · 0 verified · 0 invalidated · seeded 0 · seed failed 1'])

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

check('hierarchy turns are summarised without touching the routing line', () => {
  writeJournal(TUNER, [
    { ts: iso(9_000), event: 'retrieval_policy', action: 'hierarchy', grain: 'fact', channels: ['recall', 'pages'], attached: 3, unattached: 1, recallBudget: 2000, policyVersion: 'dsh-hindsight-tuner/hierarchy-retrieval@1', bank: 'project-a' },
    { ts: iso(8_000), event: 'retrieval_policy', action: 'hierarchy', grain: 'summary', channels: ['pages', 'recall'], attached: 0, unattached: 2, recallBudget: 1000, policyVersion: 'dsh-hindsight-tuner/hierarchy-retrieval@1', bank: 'project-a' },
    { ts: iso(7_000), event: 'retrieval_policy', action: 'hierarchy', grain: 'fact', channels: ['recall'], attached: 1, unattached: 0, policyVersion: 'dsh-hindsight-tuner/hierarchy-retrieval@1', bank: 'project-a' },
    { ts: iso(6_000), event: 'retrieval_policy', action: 'legacy', reason: 'debug prompt', bank: 'project-a' },
  ])
  const insights = summarizeJournalInsights({ bank: 'project-a', now: NOW })
  assert.deepEqual(insights.retrieval.hierarchy.grains, { fact: 2, summary: 1 }, 'grain counts follow the journal')
  assert.equal(insights.retrieval.hierarchy.turns, 3)
  assert.equal(insights.retrieval.hierarchy.attached, 4, 'attached totals only count hierarchy turns')
  assert.equal(insights.retrieval.hierarchy.unattached, 3)
  assert.deepEqual(insights.retrieval.hierarchy.last, {
    grain: 'fact',
    channels: ['recall'],
    attached: 1,
    unattached: 0,
    recallBudget: null,
    ts: iso(7_000),
  })
  assert.deepEqual(insights.retrieval.policyCounts, { hierarchy: 3, legacy: 1 }, 'the routing counts still see every action')
  const lines = formatStatusInsights(insights)
  assert.equal(lines.some((line) => line.startsWith('  routing ')), true)
  const hierarchyLine = lines.find((line) => line.startsWith('  hierarchy '))
  assert.match(hierarchyLine, /3 turn\(s\)/)
  assert.match(hierarchyLine, /fact 2 \/ summary 1/)
  assert.match(hierarchyLine, /attached 4 · unattached 3/)
  // A journal with no hierarchy turn prints no hierarchy line at all.
  const zero = formatStatusInsights({ ...emptyInsights(), retrieval: { ...emptyInsights().retrieval, policyCounts: { legacy: 2 } } })
  assert.equal(zero.some((line) => line.startsWith('  hierarchy ')), false)
})

check('hierarchy views report how much the bank search supplied', () => {
  writeJournal(TUNER, [
    { ts: iso(9_000), event: 'retrieval_policy', action: 'hierarchy', grain: 'fact', channels: ['recall', 'pages'], attached: 3, unattached: 1, bank: 'project-a' },
    { ts: iso(8_500), event: 'inject_view', policy: 'hierarchy', grain: 'fact', kept: 4, omitted: 9, hits: 3, reasons: { seed: 2, ancestor: 2 }, evidence: { kept: 2, rescued: 1 }, bank: 'project-a' },
    { ts: iso(8_000), event: 'inject_view', policy: 'hierarchy', grain: 'fact', kept: 2, omitted: 5, hits: 1, reasons: { seed: 2 }, evidence: { kept: 1, rescued: 0, dropped: 2 }, bank: 'project-a' },
    { ts: iso(7_500), event: 'inject_view', policy: 'budgeted', kept: 2, omitted: 5, bank: 'project-a' },
  ])
  const insights = summarizeJournalInsights({ bank: 'project-a', now: NOW })
  assert.equal(insights.retrieval.hierarchy.views, 2, 'only hierarchy views are counted')
  assert.equal(insights.retrieval.hierarchy.hits, 4)
  assert.equal(insights.retrieval.hierarchy.evidenceKept, 3)
  const line = formatStatusInsights(insights).find((row) => row.startsWith('  hierarchy '))
  assert.match(line, /hits 4\/2 view\(s\)/)
  assert.match(line, /evidence 3\/5/, 'kept over total when lines were left out')
  // A journal with views but no hits prints neither.
  const noHits = emptyInsights()
  noHits.retrieval.hierarchy.turns = 1
  noHits.retrieval.hierarchy.views = 1
  const plain = formatStatusInsights(noHits).find((row) => row.startsWith('  hierarchy '))
  assert.equal(plain.includes('hits'), false)
  assert.equal(plain.includes('evidence'), false)
  assert.match(plain, /1 view\(s\)/, 'a view that kept no search hits still reports itself')

  const viewOnly = emptyInsights()
  viewOnly.retrieval.hierarchy.views = 2
  viewOnly.retrieval.hierarchy.hits = 1
  const viewOnlyLine = formatStatusInsights(viewOnly).find((row) => row.startsWith('  hierarchy '))
  assert.ok(viewOnlyLine, 'view-only hierarchy still renders the status line')
  assert.equal(viewOnlyLine.includes('0 turn(s)'), false, 'does not print 0 turn(s)')
  assert.match(viewOnlyLine, /hits 1\/2 view\(s\)/)
})

check('out-of-order hierarchy retrieval timestamps keep the newest entry in last', () => {
  writeJournal(TUNER, [
    { ts: iso(2_000), event: 'retrieval_policy', action: 'hierarchy', grain: 'summary', channels: ['pages', 'recall'], attached: 2, unattached: 0, bank: 'project-a' },
    { ts: iso(9_000), event: 'retrieval_policy', action: 'hierarchy', grain: 'fact', channels: ['recall'], attached: 1, unattached: 3, bank: 'project-a' },
  ])
  const insights = summarizeJournalInsights({ bank: 'project-a', now: NOW })
  assert.equal(insights.retrieval.hierarchy.last.grain, 'summary', 'newer timestamp wins over later file line')
})

check('adaptive tail window matches full-budget reads on large journals and falls back when sparse', () => {
  const pad = 'p'.repeat(400)
  // > 400KB of diag events where older 'dsh' hits sit beyond the initial 256KB tail behind 'other' harness noise
  const diagRows = [
    ...Array.from({ length: 12 }, (_, i) => ({ ts: iso(50_000 - i * 100), harness: 'dsh', event: 'inject_ok', chars: 1000 + i, pad })),
    ...Array.from({ length: 900 }, (_, i) => ({ ts: iso(20_000 - i * 10), harness: 'other-harness', event: 'pages_ok', count: 1, pad })),
  ]
  writeJournal(process.env.HINDSIGHT_DIAG_FILE, diagRows)
  const act = summarizeActivity({ now: NOW, lines: 500, harness: 'dsh', insights: false })
  assert.equal(act.recent.inject_ok, 12, 'adaptive tail reader falls back to full budget when sparse matches sit past 256KB')
  assert.equal(act.injectSizes.length, 12)
  writeJournal(process.env.HINDSIGHT_DIAG_FILE, OLD_DIAG)

  // > 350KB of tuner events where newest 50 rows fit inside initial window
  const tunerRows = Array.from({ length: 800 }, (_, i) => ({
    ts: iso(60_000 - i * 50),
    event: 'memory_view',
    viewId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    mode: 'hierarchy',
    tokens: 500,
    hash: pad.slice(0, 16),
    sequence: i,
    pad,
  }))
  writeJournal(TUNER, tunerRows)
  const ins = summarizeJournalInsights({ now: NOW, lines: 50 })
  assert.equal(ins.views.count, 50, 'adaptive tail window keeps exact newest lines limit')
  assert.equal(ins.views.last.sequence, 799)
})

writeJournal(TUNER, OLD_TUNER)
console.log(`status insights: ${checks.length} checks passed`)

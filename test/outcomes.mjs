#!/usr/bin/env node
/**
 * Outcome-attribution regression test (v0.29.0, observational join).
 *
 * What this pins:
 *
 * - `loadDecisionTraces()`: a directory's bounded rotation window
 *   (`decisions.jsonl.9` ... `.1` + active, oldest first, gaps tolerated), a
 *   single JSONL file, `limit` keeping the newest N, tolerant parsing
 *   (torn/malformed lines counted, schema-invalid traces skipped with reasons),
 *   actionable failures for a missing path / empty trace directory, the 1 MB
 *   per-segment cap and the overall read budget with explicit
 *   `segments:{read,available,truncated}` coverage.
 * - `joinAttempts()`: a unique trace attaches exactly
 *   `{traceId, action, viewId, propensity, policyVersion}` without mutating the
 *   report rows or traces; rows with a sessionId but no trace are counted as
 *   missing; rows without a usable sessionId are listed as unjoined; duplicate
 *   traces make a row ambiguous with every candidate listed — never an arbitrary
 *   pick.
 * - `summarizeOutcomes()`: arm -> action groups with deterministic rounding,
 *   attempt/token/cost/duration averages, per-group coverage notes, totals and
 *   unmatched counts, explicit observational caveats (`propensity-fixed-one`,
 *   `no-randomization`) and `counterfactual: false`; optional view-presence
 *   split; empty-join handling.
 * - The CLI: `--help`, text table, `--json` (`outcomes@1` schema), `--out`,
 *   auto-discovery of `report.trace.dir`, and exit-1 refusals for a report with
 *   no sessionId rows, no matching traces, missing/invalid reports and bad
 *   flags.
 * - `--journal` view integrity: absent => `viewIntegrity: null` and no view
 *   line; matched/missing/sessionMismatch/unverifiable/duplicate counts and the
 *   `views verified M/N (...)` line; warnings keep exit 0; an unreadable
 *   journal exits 1; an empty journal is a valid all-zero cross-check; output is
 *   deterministic and aggregate-only (never trace/view/session ids).
 *
 * Everything runs offline in a scratch directory; the real user home is never
 * touched and no network is used. Zero dependencies. Run:
 * `node test/outcomes.mjs`.
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const HERE = import.meta.dirname
const ROOT = resolve(HERE, '..')
const CLI = join(ROOT, 'eval', 'outcomes.mjs')
const scratch = mkdtempSync(join(tmpdir(), 'dsh-hindsight-outcomes-'))

const ENV_KEYS = ['DSH_HOME', 'HINDSIGHT_TUNER_TRACE_DIR', 'HINDSIGHT_TUNER_DECISION_TRACE']
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]))
process.env.DSH_HOME = join(scratch, 'dsh-home')
delete process.env.HINDSIGHT_TUNER_TRACE_DIR
delete process.env.HINDSIGHT_TUNER_DECISION_TRACE

const {
  DEFAULT_TRACE_LIMIT,
  MAX_TRACE_SEGMENT_BYTES,
  MAX_TRACE_SEGMENTS,
  MAX_TRACE_TOTAL_BYTES,
  OUTCOMES_SCHEMA,
  formatOutcomesText,
  joinAttempts,
  loadDecisionTraces,
  summarizeOutcomes,
} = await import('../eval/outcomes.mjs')

process.on('exit', () => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(scratch, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let checks = 0

function check(name, body) {
  try {
    body()
    checks += 1
    console.log(`ok   ${name}`)
  } catch (error) {
    console.error(`FAIL ${name}`)
    throw error
  }
}

const POLICY_VERSION = 'dsh-hindsight-tuner/policy@1'
const ACTIONS = ['reentry', 'inject-view', 'inject-delta', 'skip-repeat', 'inject-full', 'none']

/** One schema-valid persisted decision trace. */
function makeTrace(overrides = {}) {
  return {
    traceId: randomUUID(),
    sessionId: 'eval-session-1',
    contextFeatures: { turn: 1, firstTurn: 1 },
    availableActions: [...ACTIONS],
    selectedAction: 'inject-view',
    propensity: 1,
    policyVersion: POLICY_VERSION,
    deliveredViewId: randomUUID(),
    retrievalLatencyMs: 10,
    injectedTokens: 100,
    outcome: null,
    createdAt: '2026-01-02T03:04:05.000Z',
    ...overrides,
  }
}

/** One report attempt row (shape of eval/harness.mjs buildRow + optional sessionId). */
function makeRow(overrides = {}) {
  return {
    taskId: 't1',
    arm: 'A3',
    repeat: 0,
    attempt: 1,
    passed: false,
    tokens: 100,
    usage: null,
    durationMs: 10,
    cost: 1,
    failureSignature: null,
    error: null,
    sessionId: 'eval-session-1',
    ...overrides,
  }
}

function uniqueDir(name) {
  const dir = join(scratch, name)
  mkdirSync(dir, { recursive: true })
  return dir
}

function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  return file
}

function writeTraceDir(name, { rotated = [], active = [], rawActive = null } = {}) {
  const dir = uniqueDir(`traces/${name}`)
  if (rotated.length > 0) {
    writeFileSync(join(dir, 'decisions.jsonl.1'), rotated.map((trace) => JSON.stringify(trace)).join('\n') + '\n', 'utf8')
  }
  if (rawActive !== null) writeFileSync(join(dir, 'decisions.jsonl'), rawActive, 'utf8')
  else writeFileSync(join(dir, 'decisions.jsonl'), active.map((trace) => JSON.stringify(trace)).join('\n') + '\n', 'utf8')
  return dir
}

function writeReport(name, rows, extra = {}) {
  return writeJson(join(scratch, 'reports', `${name}.json`), {
    generatedAt: '2026-01-02T03:04:05.000Z',
    rows,
    ...extra,
  })
}

/** Deterministic version-4 UUID for journal/view fixtures. */
function uuid(n) {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
}

/** One valid tuner-journal `memory_view` row (v0.38 schema). */
function makeViewRow(overrides = {}) {
  return {
    event: 'memory_view',
    session: 'eval-session-1',
    viewId: uuid(1),
    mode: 'full',
    tokens: 120,
    hash: '0123456789ab',
    sequence: 1,
    ts: '2026-01-02T03:04:05.000Z',
    ...overrides,
  }
}

function writeJournal(name, rows, { raw = null } = {}) {
  const file = join(scratch, 'journals', `${name}.jsonl`)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, raw === null ? rows.map((row) => JSON.stringify(row)).join('\n') + '\n' : raw, 'utf8')
  return file
}

/**
 * Trace/report/journal fixture for the view-integrity checks:
 *   a = matched, b = missing view row, c = recorded under a different session,
 *   d = no delivered view id (unverifiable). Each trace has a unique session so
 *   the join succeeds for all four rows.
 */
function journalFixture(name, { duplicate = false } = {}) {
  const sessions = ['eval-journal-a', 'eval-journal-b', 'eval-journal-c', 'eval-journal-d']
  const views = {
    a: uuid(11),
    b: uuid(12),
    c: uuid(13),
    d: uuid(14),
  }
  const traces = [
    makeTrace({ sessionId: sessions[0], deliveredViewId: views.a }),
    makeTrace({ sessionId: sessions[1], deliveredViewId: views.b }),
    makeTrace({ sessionId: sessions[2], deliveredViewId: views.c }),
    makeTrace({ sessionId: sessions[3], deliveredViewId: undefined }),
  ]
  const traceDir = writeTraceDir(name, { active: traces })
  const rows = traces.map((trace, index) =>
    makeRow({ taskId: `t${index + 1}`, sessionId: trace.sessionId, passed: index === 0 }))
  const reportPath = writeReport(name, rows, { trace: { dir: traceDir } })
  const viewRows = [
    makeViewRow({ session: sessions[0], viewId: views.a }),
    // `c`'s view id exists, but only under `d`'s session -> sessionMismatch.
    makeViewRow({ session: sessions[3], viewId: views.c }),
  ]
  if (duplicate) viewRows.push(makeViewRow({ session: sessions[0], viewId: views.a, sequence: 2 }))
  const journalPath = writeJournal(name, viewRows)
  return { sessions, views, traces, traceDir, reportPath, journalPath }
}

/** Fixture where every loaded trace has an exactly matching journal view row. */
function matchedJournalFixture(name) {
  const sessions = ['eval-journal-matched-a', 'eval-journal-matched-b']
  const views = { a: uuid(21), b: uuid(22) }
  const traces = [
    makeTrace({ sessionId: sessions[0], deliveredViewId: views.a }),
    makeTrace({ sessionId: sessions[1], deliveredViewId: views.b }),
  ]
  const traceDir = writeTraceDir(name, { active: traces })
  const rows = traces.map((trace, index) => makeRow({ taskId: `m${index + 1}`, sessionId: trace.sessionId }))
  const reportPath = writeReport(name, rows, { trace: { dir: traceDir } })
  const journalPath = writeJournal(name, [
    makeViewRow({ session: sessions[0], viewId: views.a }),
    makeViewRow({ session: sessions[1], viewId: views.b, sequence: 2 }),
  ])
  return { sessions, views, traces, traceDir, reportPath, journalPath }
}

function runCli(args) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 120_000,
    windowsHide: true,
    env: {
      ...process.env,
      DSH_HOME: join(scratch, 'dsh-home'),
      HINDSIGHT_TUNER_TRACE_DIR: join(scratch, 'unused-trace-env'),
    },
  })
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

// ---------------------------------------------------------------------------
// loadDecisionTraces
// ---------------------------------------------------------------------------

check('loadDecisionTraces reads a directory oldest-first across .1 and active, keeping the newest limit', () => {
  const first = makeTrace({ sessionId: 'eval-1', selectedAction: 'inject-view' })
  const second = makeTrace({ sessionId: 'eval-2', selectedAction: 'inject-full' })
  const third = makeTrace({ sessionId: 'eval-3', selectedAction: 'none' })
  const dir = writeTraceDir('order', { rotated: [first, second], active: [third] })
  const loaded = loadDecisionTraces({ path: dir })
  assert.equal(loaded.ok, true)
  assert.deepEqual(loaded.traces.map((trace) => trace.traceId), [first.traceId, second.traceId, third.traceId])
  assert.equal(loaded.skipped, 0)
  assert.deepEqual(loaded.errors, [])
  assert.equal(loaded.path, resolve(dir))
  assert.deepEqual(loaded.segments, { read: 2, available: 2, truncated: false })
  const limited = loadDecisionTraces({ path: dir, limit: 2 })
  assert.deepEqual(limited.traces.map((trace) => trace.traceId), [second.traceId, third.traceId])
  assert.equal(DEFAULT_TRACE_LIMIT, 5000)
  assert.throws(() => loadDecisionTraces({ path: dir, limit: 0 }), /positive safe integer/)
})

check('loadDecisionTraces reads one JSONL file directly', () => {
  const trace = makeTrace({ sessionId: 'eval-file' })
  const file = join(scratch, 'single-decisions.jsonl')
  writeFileSync(file, `${JSON.stringify(trace)}\n`, 'utf8')
  const loaded = loadDecisionTraces({ path: file })
  assert.equal(loaded.ok, true)
  assert.equal(loaded.traces.length, 1)
  assert.equal(loaded.traces[0].traceId, trace.traceId)
  assert.equal(loaded.path, resolve(file))
  assert.deepEqual(loaded.segments, { read: 1, available: 1, truncated: false })
})

check('loadDecisionTraces counts torn and malformed lines without failing', () => {
  const first = makeTrace({ sessionId: 'eval-torn-1' })
  const second = makeTrace({ sessionId: 'eval-torn-2' })
  const dir = writeTraceDir('torn', {
    rawActive: `${JSON.stringify(first)}\n{"torn":\nnot-json\n\n${JSON.stringify(second)}\n`,
  })
  const loaded = loadDecisionTraces({ path: dir })
  assert.equal(loaded.ok, true, 'one valid trace makes the load usable')
  assert.deepEqual(loaded.traces.map((trace) => trace.traceId), [first.traceId, second.traceId])
  assert.equal(loaded.skipped, 2)
  assert.equal(loaded.errors.length, 2)
  assert.match(loaded.errors.join('\n'), /torn or malformed JSON line/)
  assert.deepEqual(loaded.segments, { read: 1, available: 1, truncated: false })
})

check('loadDecisionTraces skips schema-invalid traces and reports why', () => {
  const valid = makeTrace({ sessionId: 'eval-valid' })
  const renderedText = { ...makeTrace({ sessionId: 'eval-rendered' }), renderedText: 'recalled page body' }
  const badId = { ...makeTrace({ sessionId: 'eval-bad-id' }), traceId: 'not-a-uuid' }
  const dir = writeTraceDir('invalid', {
    active: [],
    rawActive:
      [JSON.stringify(valid), JSON.stringify(renderedText), JSON.stringify(badId)].join('\n') + '\n',
  })
  const loaded = loadDecisionTraces({ path: dir })
  assert.equal(loaded.ok, true)
  assert.equal(loaded.traces.length, 1)
  assert.equal(loaded.traces[0].traceId, valid.traceId)
  assert.equal(loaded.skipped, 2)
  assert.match(loaded.errors.join('\n'), /invalid decision trace/)
})

check('loadDecisionTraces fails actionably for a missing path or an empty trace directory', () => {
  const missing = loadDecisionTraces({ path: join(scratch, 'no-such-trace-dir') })
  assert.equal(missing.ok, false)
  assert.match(missing.errors.join('\n'), /not found or unreadable/)
  assert.deepEqual(missing.traces, [])
  assert.deepEqual(missing.segments, { read: 0, available: 0, truncated: false })

  const emptyDir = uniqueDir('empty-traces')
  const empty = loadDecisionTraces({ path: emptyDir })
  assert.equal(empty.ok, false)
  assert.match(empty.errors.join('\n'), /no decision traces found/)
  assert.match(empty.errors.join('\n'), /capture traces with --trace-dir/)
  assert.deepEqual(empty.segments, { read: 0, available: 0, truncated: false })
})

check('loadDecisionTraces bounds each segment to 1 MB', () => {
  assert.equal(MAX_TRACE_SEGMENT_BYTES, 1_000_000)
  const first = makeTrace({ sessionId: 'eval-bounded-1' })
  const beyondBound = makeTrace({ sessionId: 'eval-bounded-2' })
  const dir = writeTraceDir('bounded', {
    rawActive:
      `${JSON.stringify(first)}\n` +
      `{"junk":"${'x'.repeat(MAX_TRACE_SEGMENT_BYTES)}"}\n` +
      `${JSON.stringify(beyondBound)}\n`,
  })
  const loaded = loadDecisionTraces({ path: dir })
  assert.equal(loaded.ok, true)
  assert.deepEqual(loaded.traces.map((trace) => trace.sessionId), ['eval-bounded-1'])
  assert.equal(loaded.skipped, 1, 'the line cut by the 1 MB bound is counted as torn')
  assert.deepEqual(
    loaded.segments,
    { read: 1, available: 1, truncated: true },
    'a segment over the per-segment cap reports truncation instead of silently dropping its tail',
  )
})

check('loadDecisionTraces reads .1/.2/.3 oldest-first and keeps the newest limit', () => {
  const seg3 = makeTrace({ sessionId: 'eval-seg-3' })
  const seg2 = makeTrace({ sessionId: 'eval-seg-2' })
  const seg1 = makeTrace({ sessionId: 'eval-seg-1' })
  const active = makeTrace({ sessionId: 'eval-seg-0' })
  const dir = uniqueDir('traces/multiseg')
  writeFileSync(join(dir, 'decisions.jsonl.3'), `${JSON.stringify(seg3)}\n`, 'utf8')
  writeFileSync(join(dir, 'decisions.jsonl.2'), `${JSON.stringify(seg2)}\n`, 'utf8')
  writeFileSync(join(dir, 'decisions.jsonl.1'), `${JSON.stringify(seg1)}\n`, 'utf8')
  writeFileSync(join(dir, 'decisions.jsonl'), `${JSON.stringify(active)}\n`, 'utf8')
  const loaded = loadDecisionTraces({ path: dir })
  assert.deepEqual(
    loaded.traces.map((trace) => trace.sessionId),
    ['eval-seg-3', 'eval-seg-2', 'eval-seg-1', 'eval-seg-0'],
    'segments concatenate oldest-first',
  )
  assert.deepEqual(loaded.segments, { read: 4, available: 4, truncated: false })
  const newest = loadDecisionTraces({ path: dir, limit: 2 })
  assert.deepEqual(newest.traces.map((trace) => trace.sessionId), ['eval-seg-1', 'eval-seg-0'])
})

check('loadDecisionTraces tolerates gaps in the rotated segments', () => {
  const seg3 = makeTrace({ sessionId: 'eval-gap-3' })
  const seg1 = makeTrace({ sessionId: 'eval-gap-1' })
  const active = makeTrace({ sessionId: 'eval-gap-active' })
  const dir = uniqueDir('traces/gaps')
  writeFileSync(join(dir, 'decisions.jsonl.3'), `${JSON.stringify(seg3)}\n`, 'utf8')
  writeFileSync(join(dir, 'decisions.jsonl.1'), `${JSON.stringify(seg1)}\n`, 'utf8')
  writeFileSync(join(dir, 'decisions.jsonl'), `${JSON.stringify(active)}\n`, 'utf8')
  const loaded = loadDecisionTraces({ path: dir })
  assert.deepEqual(loaded.traces.map((trace) => trace.sessionId), ['eval-gap-3', 'eval-gap-1', 'eval-gap-active'])
  assert.deepEqual(loaded.segments, { read: 3, available: 3, truncated: false })
})

check('loadDecisionTraces reports overall-budget truncation instead of dropping evidence silently', () => {
  assert.equal(MAX_TRACE_TOTAL_BYTES, 10_000_000)
  const dir = uniqueDir('traces/budget')
  const files = [
    ['decisions.jsonl.3', makeTrace({ sessionId: 'eval-b3' })],
    ['decisions.jsonl.2', makeTrace({ sessionId: 'eval-b2' })],
    ['decisions.jsonl.1', makeTrace({ sessionId: 'eval-b1' })],
    ['decisions.jsonl', makeTrace({ sessionId: 'eval-b0' })],
  ]
  for (const [name, trace] of files) writeFileSync(join(dir, name), `${JSON.stringify(trace)}\n`, 'utf8')
  const size = (name) => statSync(join(dir, name)).size
  const newestTwo = size('decisions.jsonl') + size('decisions.jsonl.1')
  const capped = loadDecisionTraces({ path: dir, maxSegmentBytes: 100_000, maxTotalBytes: newestTwo })
  assert.deepEqual(capped.segments, { read: 2, available: 4, truncated: true })
  assert.deepEqual(
    capped.traces.map((trace) => trace.sessionId),
    ['eval-b1', 'eval-b0'],
    'the newest contiguous window is kept (the report limit is newest-N anyway)',
  )
  const tiny = loadDecisionTraces({ path: dir, maxSegmentBytes: 100_000, maxTotalBytes: 1 })
  assert.equal(tiny.segments.read, 1)
  assert.equal(tiny.segments.truncated, true)
  assert.deepEqual(tiny.traces.map((trace) => trace.sessionId), ['eval-b0'], 'the newest segment is always read')
  assert.throws(
    () => loadDecisionTraces({ path: dir, maxSegmentBytes: 0 }),
    /maxSegmentBytes must be a positive safe integer/,
  )
  assert.throws(
    () => loadDecisionTraces({ path: dir, maxTotalBytes: 0 }),
    /maxTotalBytes must be a positive safe integer/,
  )
})

check('loadDecisionTraces reads the .9 boundary and ignores .10', () => {
  assert.equal(MAX_TRACE_SEGMENTS, 9)
  const nine = makeTrace({ sessionId: 'eval-bound-9' })
  const ten = makeTrace({ sessionId: 'eval-bound-10' })
  const active = makeTrace({ sessionId: 'eval-bound-active' })
  const dir = uniqueDir('traces/boundary')
  writeFileSync(join(dir, 'decisions.jsonl.10'), `${JSON.stringify(ten)}\n`, 'utf8')
  writeFileSync(join(dir, 'decisions.jsonl.9'), `${JSON.stringify(nine)}\n`, 'utf8')
  writeFileSync(join(dir, 'decisions.jsonl'), `${JSON.stringify(active)}\n`, 'utf8')
  const loaded = loadDecisionTraces({ path: dir })
  assert.deepEqual(loaded.segments, { read: 2, available: 2, truncated: false })
  assert.deepEqual(loaded.traces.map((trace) => trace.sessionId), ['eval-bound-9', 'eval-bound-active'])
  assert.equal(
    loaded.traces.some((trace) => trace.sessionId === 'eval-bound-10'),
    false,
    '.10 is outside the bounded read window',
  )
})

// ---------------------------------------------------------------------------
// joinAttempts
// ---------------------------------------------------------------------------

check('joinAttempts attaches exactly one trace and never mutates its inputs', () => {
  const trace = makeTrace({ sessionId: 'eval-one', selectedAction: 'inject-delta', deliveredViewId: 'view-abc' })
  const rows = [makeRow({ taskId: 'joined-task', sessionId: 'eval-one' }), makeRow({ sessionId: undefined })]
  const rowsSnapshot = rows.map((row) => ({ ...row }))
  const tracesSnapshot = JSON.parse(JSON.stringify([trace]))
  const joined = joinAttempts({ rows, traces: [trace] })
  assert.deepEqual(rows, rowsSnapshot, 'rows are untouched')
  assert.deepEqual([trace], tracesSnapshot, 'traces are untouched')
  assert.equal(joined.ok, true)
  assert.equal(joined.joined.length, 1)
  const entry = joined.joined[0]
  assert.equal(entry.taskId, 'joined-task')
  assert.equal(entry.traceId, trace.traceId)
  assert.equal(entry.action, 'inject-delta')
  assert.equal(entry.viewId, 'view-abc')
  assert.equal(entry.propensity, 1)
  assert.equal(entry.policyVersion, POLICY_VERSION)
  assert.equal(joined.unjoined.length, 1)
  assert.equal(joined.missingTraces, 0)
  assert.deepEqual(joined.ambiguities, [])
})

check('joinAttempts counts missing traces and unusable sessionIds as unmatched', () => {
  const rows = [
    makeRow({ sessionId: 'eval-missing' }),
    makeRow({ sessionId: '' }),
    makeRow({ sessionId: 'x'.repeat(201) }),
    makeRow({ sessionId: undefined }),
  ]
  const joined = joinAttempts({ rows, traces: [makeTrace({ sessionId: 'eval-other' })] })
  assert.equal(joined.ok, false)
  assert.deepEqual(joined.joined, [])
  assert.equal(joined.missingTraces, 1)
  assert.equal(joined.unjoined.length, 3)
  assert.deepEqual(joined.ambiguities, [])
})

check('joinAttempts reports duplicate traces as ambiguous and never picks one', () => {
  const traceA = makeTrace({ sessionId: 'eval-dup', selectedAction: 'inject-view' })
  const traceB = makeTrace({ sessionId: 'eval-dup', selectedAction: 'inject-full' })
  const unique = makeTrace({ sessionId: 'eval-unique', selectedAction: 'none' })
  const rows = [makeRow({ sessionId: 'eval-dup', taskId: 'ambiguous-task' }), makeRow({ sessionId: 'eval-unique' })]
  const joined = joinAttempts({ rows, traces: [traceA, traceB, unique] })
  assert.equal(joined.ok, true, 'the unique session still joins')
  assert.equal(joined.joined.length, 1)
  assert.equal(joined.joined[0].taskId, 't1')
  assert.equal(joined.ambiguities.length, 1)
  const ambiguity = joined.ambiguities[0]
  assert.equal(ambiguity.ambiguous, true, 'the ambiguity is explicit, never resolved')
  assert.equal(ambiguity.row.taskId, 'ambiguous-task')
  assert.equal(ambiguity.sessionId, 'eval-dup')
  assert.deepEqual(
    ambiguity.traces.map((trace) => trace.traceId).sort(),
    [traceA.traceId, traceB.traceId].sort(),
    'every candidate trace is listed',
  )
  assert.deepEqual(ambiguity.traces.map((trace) => trace.action).sort(), ['inject-full', 'inject-view'])
  assert.equal(joined.missingTraces, 0)

  const none = joinAttempts({ rows: [rows[0]], traces: [traceA, traceB] })
  assert.equal(none.ok, false, 'an ambiguous-only join is not a successful join')
  assert.deepEqual(none.joined, [])
})

// ---------------------------------------------------------------------------
// summarizeOutcomes
// ---------------------------------------------------------------------------

check('summarizeOutcomes groups by arm and action with deterministic rounding', () => {
  const rows = [
    makeRow({ arm: 'A3', sessionId: 's1', passed: true, tokens: 100, cost: 1, durationMs: 10, attempt: 1 }),
    makeRow({ arm: 'A3', sessionId: 's2', passed: false, tokens: 300, cost: 3, durationMs: 30, attempt: 2 }),
    makeRow({ arm: 'A3', sessionId: 's3', passed: true, tokens: 50, cost: 0.5, durationMs: 5, attempt: 1 }),
    makeRow({ arm: 'A0', sessionId: 's4', passed: false, tokens: 10, cost: 0.1, durationMs: 20, attempt: 1 }),
  ]
  const joinedRows = [
    { ...rows[0], action: 'inject-view' },
    { ...rows[1], action: 'inject-view' },
    { ...rows[2], action: 'none' },
    { ...rows[3], action: 'inject-view' },
  ]
  const summary = summarizeOutcomes({ rows, joined: joinedRows })
  assert.deepEqual(summary.groups.map((group) => [group.arm, group.action]), [
    ['A0', 'inject-view'],
    ['A3', 'inject-view'],
    ['A3', 'none'],
  ])
  const viewGroup = summary.groups[1]
  assert.equal(viewGroup.n, 2)
  assert.equal(viewGroup.success, 1)
  assert.equal(viewGroup.successRate, 0.5)
  assert.equal(viewGroup.avgAttempts, 1.5)
  assert.equal(viewGroup.avgTokens, 200)
  assert.equal(viewGroup.avgCost, 2)
  assert.equal(viewGroup.avgDurationMs, 20)
  assert.deepEqual(summary.totals, {
    rows: 4,
    joined: 4,
    groups: 3,
    arms: 2,
    success: 2,
    successRate: 0.5,
  })
  assert.equal(summary.counterfactual, false)
  assert.deepEqual(summary.caveats.map((caveat) => caveat.code), [
    'observational',
    'propensity-fixed-one',
    'no-randomization',
  ])
})

check('summarizeOutcomes rounds averages and names missing metric coverage in notes', () => {
  const rows = [
    makeRow({ sessionId: 'r1', attempt: 1, passed: true, tokens: 100, cost: 0.1, durationMs: 10 }),
    makeRow({ sessionId: 'r2', attempt: 2, passed: true, tokens: null, cost: 0.2, durationMs: 20 }),
    makeRow({ sessionId: 'r3', attempt: 4, passed: false, tokens: 200, cost: null, durationMs: null }),
  ]
  const joinedRows = rows.map((row) => ({ ...row, action: 'inject-view' }))
  const [group] = summarizeOutcomes({ rows, joined: joinedRows }).groups
  assert.equal(group.successRate, 0.6667)
  assert.equal(group.avgAttempts, 2.33)
  assert.equal(group.avgTokens, 150)
  assert.equal(group.avgCost, 0.15)
  assert.equal(group.avgDurationMs, 15)
  assert.equal(group.notes.length, 3)
  assert.match(group.notes.join('\n'), /1 row\(s\) carry no token count/)
  assert.match(group.notes.join('\n'), /1 row\(s\) carry no cost/)
  assert.match(group.notes.join('\n'), /1 row\(s\) carry no duration/)
})

check('summarizeOutcomes exposes unmatched counts, totals and join notes', () => {
  const rows = [makeRow({ sessionId: 'a' }), makeRow({ sessionId: 'b' }), makeRow({ sessionId: 'c' })]
  const joinResult = {
    ok: true,
    joined: [{ ...rows[0], action: 'inject-view' }],
    unjoined: [rows[1], rows[2]],
    ambiguities: [{ row: rows[0], sessionId: 'dup', traces: [] }],
    missingTraces: 2,
  }
  const summary = summarizeOutcomes({ rows, joined: joinResult })
  assert.deepEqual(summary.unmatched, { unjoined: 2, ambiguous: 1, missingTraces: 2 })
  assert.equal(summary.totals.rows, 3)
  assert.equal(summary.totals.joined, 1)
  assert.match(summary.notes.join('\n'), /2 attempt row\(s\) have no usable sessionId/)
  assert.match(summary.notes.join('\n'), /1 row\(s\) have an ambiguous sessionId/)
  assert.match(summary.notes.join('\n'), /2 row\(s\) carry a sessionId with no matching decision trace/)
  assert.match(summary.notes.join('\n'), /never read them as causal/)
})

check('summarizeOutcomes handles an empty join and keeps the report totals', () => {
  const rows = [makeRow({ sessionId: 'a' }), makeRow({ sessionId: 'b' }), makeRow({ sessionId: undefined })]
  const summary = summarizeOutcomes({
    rows,
    joined: { ok: false, joined: [], unjoined: [rows[2]], ambiguities: [], missingTraces: 2 },
  })
  assert.deepEqual(summary.groups, [])
  assert.deepEqual(summary.totals, { rows: 3, joined: 0, groups: 0, arms: 0, success: 0, successRate: null })
  assert.deepEqual(summary.unmatched, { unjoined: 1, ambiguous: 0, missingTraces: 2 })
  assert.equal(summary.counterfactual, false)
})

check('summarizeOutcomes can optionally split by delivered-view presence', () => {
  const rows = [makeRow({ sessionId: 'a' }), makeRow({ sessionId: 'b' })]
  const joinedRows = [
    { ...rows[0], action: 'inject-view', viewId: 'view-1' },
    { ...rows[1], action: 'inject-view', viewId: null },
  ]
  const plain = summarizeOutcomes({ rows, joined: joinedRows })
  assert.equal(plain.groups.length, 1)
  assert.equal('view' in plain.groups[0], false)
  const split = summarizeOutcomes({ rows, joined: joinedRows, byView: true })
  assert.deepEqual(split.groups.map((group) => group.view), ['none', 'view'])
  assert.equal(split.byView, true)
})

check('summarizeOutcomes echoes deterministic trace-source coverage additively', () => {
  const rows = [makeRow({ sessionId: 'a' })]
  const joinedResult = joinAttempts({ rows, traces: [makeTrace({ sessionId: 'a' })] })
  const coverage = { loaded: 7, segments: { read: 3, available: 5, truncated: true }, skippedLines: 2 }
  const summary = summarizeOutcomes({ rows, joined: joinedResult, coverage })
  assert.deepEqual(summary.traces, {
    loaded: 7,
    segments: { read: 3, available: 5, truncated: true },
    skippedLines: 2,
  })
  assert.deepEqual(
    summarizeOutcomes({ rows, joined: joinedResult, coverage }).traces,
    summary.traces,
    'coverage is deterministic',
  )
  assert.deepEqual(
    summarizeOutcomes({ rows, joined: joinedResult }).traces,
    null,
    'no coverage supplied is distinguishable from complete coverage',
  )
  assert.deepEqual(summary.groups.map((group) => [group.arm, group.action, group.n]), [['A3', 'inject-view', 1]])
  assert.deepEqual(summary.caveats.map((caveat) => caveat.code), [
    'observational',
    'propensity-fixed-one',
    'no-randomization',
  ])
  assert.equal(summary.counterfactual, false)
  assert.equal(summary.totals.joined, 1)

  // A raw loader result is accepted too, so callers can pass `loaded` straight
  // through without rebuilding the coverage object.
  const dir = uniqueDir('traces/coverage')
  writeFileSync(join(dir, 'decisions.jsonl.1'), `${JSON.stringify(makeTrace({ sessionId: 'cov-1' }))}\n`, 'utf8')
  writeFileSync(join(dir, 'decisions.jsonl'), `${JSON.stringify(makeTrace({ sessionId: 'cov-0' }))}\n`, 'utf8')
  const loaded = loadDecisionTraces({ path: dir })
  const fromLoader = summarizeOutcomes({ rows: [], joined: [], coverage: loaded })
  assert.deepEqual(fromLoader.traces, {
    loaded: 2,
    segments: { read: 2, available: 2, truncated: false },
    skippedLines: 0,
  })
})

check('formatOutcomesText always states the observational caveats', () => {
  const rows = [makeRow({ sessionId: 'a' })]
  const joinedResult = joinAttempts({ rows, traces: [makeTrace({ sessionId: 'a' })] })
  const summary = summarizeOutcomes({ rows, joined: joinedResult })
  const text = formatOutcomesText({
    ...summary,
    schema: OUTCOMES_SCHEMA,
    report: { path: '/tmp/report.json', rows: 1 },
    traces: { path: '/tmp/traces', loaded: 1, skipped: 0, errors: [] },
    limit: DEFAULT_TRACE_LIMIT,
    join: {
      joined: joinedResult.joined.length,
      ambiguities: joinedResult.ambiguities.length,
      unjoined: joinedResult.unjoined.length,
      missingTraces: joinedResult.missingTraces,
    },
  })
  assert.match(text, /observational only — not causal/)
  assert.match(text, /counterfactual: false/)
  assert.match(text, /propensity-fixed-one/)
  assert.match(text, /inject-view/)
})

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

check('the CLI --help prints usage and exits 0', () => {
  const result = runCli(['--help'])
  assert.equal(result.status, 0)
  assert.match(result.stdout, /Usage: node eval\/outcomes\.mjs/)
  assert.match(result.stdout, /--traces/)
  assert.match(result.stdout, /--journal/)
  assert.match(result.stdout, /observational/i)
  const short = runCli(['-h'])
  assert.equal(short.status, 0)
  assert.match(short.stdout, /Exit codes: 0/)
})

check('the CLI text report joins a report to a trace directory', () => {
  const rotatedTrace = makeTrace({ sessionId: 'eval-cli-a', selectedAction: 'inject-view' })
  const activeTrace = makeTrace({ sessionId: 'eval-cli-b', selectedAction: 'none' })
  const traceDir = writeTraceDir('cli-text', {
    rotated: [rotatedTrace],
    rawActive: `${JSON.stringify(activeTrace)}\n{"torn":\n`,
  })
  const rows = [
    makeRow({ sessionId: 'eval-cli-a', passed: true, tokens: 100 }),
    makeRow({ sessionId: 'eval-cli-b', passed: false, tokens: 200 }),
    makeRow({ sessionId: undefined, taskId: 'no-session' }),
  ]
  const reportPath = writeReport('cli-text', rows, { trace: { dir: traceDir, env: 'HINDSIGHT_TUNER_TRACE_DIR' } })
  const result = runCli(['--report', reportPath])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /eval outcomes join \(observational only — not causal\)/)
  assert.match(result.stdout, /inject-view/)
  assert.match(result.stdout, /\bnone\b/)
  assert.match(result.stdout, /caveats: observational, propensity-fixed-one, no-randomization · counterfactual: false/)
  assert.match(result.stdout, /1 without sessionId/)
  assert.match(result.stdout, /segments 2\/2 read/)
  assert.match(result.stderr, /skipped 1 malformed or invalid trace entry/)
  assert.match(result.stderr, /1 attempt row\(s\) have no usable sessionId/)
})

check('the CLI --json emits the outcomes@1 schema and counts', () => {
  const traceA = makeTrace({ sessionId: 'eval-json-a', selectedAction: 'inject-view' })
  const traceB = makeTrace({ sessionId: 'eval-json-b', selectedAction: 'inject-full' })
  const traceDir = writeTraceDir('cli-json', { active: [traceA, traceB] })
  const rows = [
    makeRow({ sessionId: 'eval-json-a', passed: true }),
    makeRow({ sessionId: 'eval-json-b', passed: false, tokens: null }),
    makeRow({ sessionId: undefined }),
  ]
  const reportPath = writeReport('cli-json', rows, { trace: { dir: traceDir } })
  const result = runCli(['--report', reportPath, '--json'])
  assert.equal(result.status, 0, result.stderr)
  const parsed = JSON.parse(result.stdout)
  assert.equal(parsed.schema, 'dsh-hindsight-tuner/outcomes@1')
  assert.equal(parsed.report.path, resolve(reportPath))
  assert.equal(parsed.report.rows, 3)
  assert.equal(parsed.traces.path, resolve(traceDir))
  assert.equal(parsed.traces.loaded, 2)
  assert.equal(parsed.traces.skipped, 0)
  assert.deepEqual(parsed.traces.segments, { read: 1, available: 1, truncated: false })
  assert.deepEqual(parsed.coverage, {
    loaded: 2,
    segments: { read: 1, available: 1, truncated: false },
    skippedLines: 0,
  })
  assert.equal(parsed.limit, DEFAULT_TRACE_LIMIT)
  assert.deepEqual(parsed.join, { joined: 2, ambiguities: 0, unjoined: 1, missingTraces: 0 })
  assert.deepEqual(parsed.totals, { rows: 3, joined: 2, groups: 2, arms: 1, success: 1, successRate: 0.5 })
  assert.equal(parsed.groups.length, 2)
  assert.deepEqual(parsed.caveats.map((caveat) => caveat.code), [
    'observational',
    'propensity-fixed-one',
    'no-randomization',
  ])
  assert.equal(parsed.counterfactual, false)
  const repeat = runCli(['--report', reportPath, '--json'])
  assert.equal(repeat.status, 0, repeat.stderr)
  assert.deepEqual(JSON.parse(repeat.stdout).coverage, parsed.coverage, 'coverage is deterministic across runs')
})

check('the CLI --out writes the same JSON result and creates parent directories', () => {
  const trace = makeTrace({ sessionId: 'eval-out' })
  const traceDir = writeTraceDir('cli-out', { active: [trace] })
  const reportPath = writeReport('cli-out', [makeRow({ sessionId: 'eval-out', passed: true })], {
    trace: { dir: traceDir },
  })
  const outPath = join(scratch, 'nested', 'deep', 'outcomes.json')
  const result = runCli(['--report', reportPath, '--json', '--out', outPath])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(existsSync(outPath), true, 'the --out file is written')
  const written = JSON.parse(readFileSync(outPath, 'utf8'))
  assert.deepEqual(written, JSON.parse(result.stdout), 'the file is the same result as --json')
})

check('the CLI without --journal keeps viewIntegrity null and prints no view line', () => {
  const fixture = journalFixture('cli-no-journal')
  const json = runCli(['--report', fixture.reportPath, '--json'])
  assert.equal(json.status, 0, json.stderr)
  const parsed = JSON.parse(json.stdout)
  assert.equal(Object.prototype.hasOwnProperty.call(parsed, 'viewIntegrity'), true, 'the additive field is stable')
  assert.equal(parsed.viewIntegrity, null, 'no journal request means no audit')
  const text = runCli(['--report', fixture.reportPath])
  assert.equal(text.status, 0, text.stderr)
  assert.equal(text.stdout.includes('views verified'), false)
  assert.equal(text.stderr.includes('memory_view'), false)
  const repeat = runCli(['--report', fixture.reportPath, '--json'])
  assert.deepEqual(JSON.parse(repeat.stdout), parsed, 'the no-journal result is deterministic')
})

check('the CLI --journal reports exact matched view coverage and the canonical line', () => {
  const fixture = matchedJournalFixture('cli-journal-matched')
  const json = runCli(['--report', fixture.reportPath, '--journal', fixture.journalPath, '--json'])
  assert.equal(json.status, 0, json.stderr)
  const parsed = JSON.parse(json.stdout)
  assert.deepEqual(parsed.viewIntegrity, {
    checked: 2,
    matched: 2,
    missing: 0,
    sessionMismatch: 0,
    unverifiable: 0,
    duplicateViews: 0,
  })
  assert.equal(json.stderr.includes('memory_view'), false, 'a clean match warns about nothing')
  const text = runCli(['--report', fixture.reportPath, '--journal', fixture.journalPath])
  assert.equal(text.status, 0, text.stderr)
  assert.match(text.stdout, /views verified 2\/2 \(missing 0, session mismatch 0, unverifiable 0\)/)
  for (const leaked of [...Object.values(fixture.views), ...fixture.sessions, ...fixture.traces.map((trace) => trace.traceId)]) {
    assert.equal(text.stdout.includes(leaked), false, 'text output is aggregate-only')
    assert.equal(text.stderr.includes(leaked), false, 'stderr warnings are aggregate-only')
    assert.equal(json.stdout.includes(leaked), false, 'JSON output is aggregate-only')
  }
})

check('the CLI --journal counts missing views and session mismatches, warns, and keeps exit 0', () => {
  const fixture = journalFixture('cli-journal-mixed')
  const json = runCli(['--report', fixture.reportPath, '--journal', fixture.journalPath, '--json'])
  assert.equal(json.status, 0, json.stderr)
  const parsed = JSON.parse(json.stdout)
  assert.deepEqual(parsed.viewIntegrity, {
    checked: 4,
    matched: 1,
    missing: 1,
    sessionMismatch: 1,
    unverifiable: 1,
    duplicateViews: 0,
  })
  assert.match(json.stderr, /outcomes: warning: 1 trace\(s\) have no matching memory_view journal row/)
  assert.match(json.stderr, /outcomes: warning: 1 trace\(s\) name a view recorded under a different session/)
  const text = runCli(['--report', fixture.reportPath, '--journal', fixture.journalPath])
  assert.equal(text.status, 0, text.stderr)
  assert.match(text.stdout, /views verified 1\/4 \(missing 1, session mismatch 1, unverifiable 1\)/)
})

check('the CLI --journal counts duplicate view rows for a matched trace', () => {
  const fixture = journalFixture('cli-journal-duplicate', { duplicate: true })
  const json = runCli(['--report', fixture.reportPath, '--journal', fixture.journalPath, '--json'])
  assert.equal(json.status, 0, json.stderr)
  const parsed = JSON.parse(json.stdout)
  assert.equal(parsed.viewIntegrity.matched, 1)
  assert.equal(parsed.viewIntegrity.missing, 1)
  assert.equal(parsed.viewIntegrity.duplicateViews, 1)
  assert.match(json.stderr, /outcomes: warning: 1 trace\(s\) match more than one memory_view row/)
  const text = runCli(['--report', fixture.reportPath, '--journal', fixture.journalPath])
  assert.equal(text.status, 0, text.stderr)
  assert.match(text.stdout, /views verified 1\/4 \(missing 1, session mismatch 1, unverifiable 1\) · duplicate views 1/)
})

check('the CLI exits 1 with an actionable message for an unreadable --journal', () => {
  const fixture = journalFixture('cli-journal-bad')
  const missingJournal = join(scratch, 'journals', 'not-there.jsonl')
  const result = runCli(['--report', fixture.reportPath, '--journal', missingJournal])
  assert.equal(result.status, 1)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, /outcomes: could not read --journal/)
  assert.match(result.stderr, /journal not found/)
  assert.match(result.stderr, /may be disabled, rotated, or never written/)
})

check('the CLI treats an empty journal as a valid empty cross-check', () => {
  const fixture = journalFixture('cli-journal-empty')
  const emptyJournal = writeJournal('cli-journal-empty', [], { raw: '' })
  const json = runCli(['--report', fixture.reportPath, '--journal', emptyJournal, '--json'])
  assert.equal(json.status, 0, json.stderr)
  const parsed = JSON.parse(json.stdout)
  assert.deepEqual(parsed.viewIntegrity, {
    checked: 0,
    matched: 0,
    missing: 0,
    sessionMismatch: 0,
    unverifiable: 0,
    duplicateViews: 0,
  })
  assert.match(json.stderr, /0 memory_view rows/)
  const text = runCli(['--report', fixture.reportPath, '--journal', emptyJournal])
  assert.equal(text.status, 0, text.stderr)
  assert.match(text.stdout, /views verified 0\/0 \(missing 0, session mismatch 0, unverifiable 0\)/)
})

check('the CLI --journal view integrity is deterministic and aggregate-only', () => {
  const fixture = journalFixture('cli-journal-determinism', { duplicate: true })
  const first = runCli(['--report', fixture.reportPath, '--journal', fixture.journalPath, '--json'])
  const second = runCli(['--report', fixture.reportPath, '--journal', fixture.journalPath, '--json'])
  assert.equal(first.status, 0, first.stderr)
  assert.equal(second.status, 0, second.stderr)
  const parsed = JSON.parse(first.stdout)
  assert.deepEqual(Object.keys(parsed.viewIntegrity).sort(), [
    'checked',
    'duplicateViews',
    'matched',
    'missing',
    'sessionMismatch',
    'unverifiable',
  ])
  assert.deepEqual(JSON.parse(second.stdout), parsed, 'deterministic JSON across runs')
})

check('the CLI with --journal still refuses a report with no sessionId rows cleanly', () => {
  const fixture = journalFixture('cli-journal-no-session')
  const reportPath = writeReport('cli-journal-no-session', [makeRow({ sessionId: undefined })], {
    trace: { dir: fixture.traceDir },
  })
  const result = runCli(['--report', reportPath, '--journal', fixture.journalPath])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /no attempt rows carry a sessionId/)
  assert.equal(result.stderr.includes('TypeError'), false, 'no crash traceback')
})

check('the CLI auto-discovers report.trace.dir when --traces is omitted', () => {
  const trace = makeTrace({ sessionId: 'eval-auto' })
  const traceDir = writeTraceDir('cli-auto', { active: [trace] })
  const reportPath = writeReport('cli-auto', [makeRow({ sessionId: 'eval-auto', passed: true })], {
    trace: { dir: traceDir },
  })
  const result = runCli(['--report', reportPath])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /1 joined/)

  const orphanReport = writeReport('cli-no-trace', [makeRow({ sessionId: 'eval-auto' })], { trace: null })
  const noTrace = runCli(['--report', orphanReport])
  assert.equal(noTrace.status, 1)
  assert.match(noTrace.stderr, /no --traces path given and the report has no trace\.dir/)
  assert.match(noTrace.stderr, /capture traces with --trace-dir/)
})

check('the CLI refuses a report whose rows carry no sessionId with a capture hint', () => {
  const traceDir = writeTraceDir('cli-no-session', { active: [makeTrace({ sessionId: 'eval-cli-a' })] })
  const reportPath = writeReport('cli-no-session', [makeRow({ sessionId: undefined })], {
    trace: { dir: traceDir },
  })
  const result = runCli(['--report', reportPath])
  assert.equal(result.status, 1)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, /capture traces with --trace-dir and the openai-compatible agent/)
})

check('the CLI refuses when no report row matches a decision trace', () => {
  const traceDir = writeTraceDir('cli-no-match', { active: [makeTrace({ sessionId: 'eval-other' })] })
  const reportPath = writeReport('cli-no-match', [
    makeRow({ sessionId: 'eval-unrelated-1' }),
    makeRow({ sessionId: 'eval-unrelated-2' }),
  ], { trace: { dir: traceDir } })
  const result = runCli(['--report', reportPath])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /no attempt rows matched a decision trace/)
  assert.match(result.stderr, /missing traces: 2/)
})

check('the CLI refuses missing or invalid report files', () => {
  const missing = runCli(['--report', join(scratch, 'reports', 'does-not-exist.json')])
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /report not found/)

  const brokenPath = join(scratch, 'reports', 'broken.json')
  writeFileSync(brokenPath, '{"rows": [', 'utf8')
  const broken = runCli(['--report', brokenPath])
  assert.equal(broken.status, 1)
  assert.match(broken.stderr, /report is not valid JSON/)

  const noRows = writeJson(join(scratch, 'reports', 'no-rows.json'), { generatedAt: '2026-01-02T03:04:05.000Z' })
  const shape = runCli(['--report', noRows])
  assert.equal(shape.status, 1)
  assert.match(shape.stderr, /report has no rows array/)
})

check('the CLI validates --limit and unknown options with exit 1', () => {
  const traceDir = writeTraceDir('cli-args', { active: [makeTrace({ sessionId: 'eval-args' })] })
  const reportPath = writeReport('cli-args', [makeRow({ sessionId: 'eval-args' })], {
    trace: { dir: traceDir },
  })
  const badLimit = runCli(['--report', reportPath, '--limit', '0'])
  assert.equal(badLimit.status, 1)
  assert.match(badLimit.stderr, /--limit must be a positive integer/)
  const unknown = runCli(['--report', reportPath, '--nope'])
  assert.equal(unknown.status, 1)
  assert.match(unknown.stderr, /unknown option "--nope"/)
  const missingValue = runCli(['--report'])
  assert.equal(missingValue.status, 1)
  assert.match(missingValue.stderr, /--report requires a value/)
})

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

console.log(`\n${checks} checks passed`)

/**
 * Trace-storage status tests (v0.31).
 *
 * `status` is expected to answer "is decision-trace capture working, how much
 * evidence is retained, and where does it live" without parsing or exposing
 * trace content. This suite pins the read-only half:
 *
 *   1. `traceDirectory()` resolves explicit dir > HINDSIGHT_TUNER_TRACE_DIR >
 *      tuner dir;
 *   2. `summarizeTraceStorage()` stats the active `decisions.jsonl` plus up to
 *      `maxSegments` rotated files, never throws, and reports bounded counts /
 *      sizes / newest mtime with no row parsing;
 *   3. `formatStatusTrace()` adds one aligned additive line only when evidence
 *      exists, sanitizes the operator-supplied path, and leaves old status
 *      output byte-identical when there is no trace data;
 *   4. absent/empty/error summaries and non-regular files degrade to no line or
 *      to zero counts without changing anything else.
 *
 * Scratch DSH_HOME/trace directories only; Windows-safe; run with
 * `node test/status-trace.mjs`.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const scratch = mkdtempSync(join(tmpdir(), 'dsh-hindsight-status-trace-'))
process.env.DSH_HOME = join(scratch, 'dsh-home')
delete process.env.HINDSIGHT_TUNER_TRACE_DIR

const {
  DECISIONS_FILE,
  DEFAULT_TRACE_MAX_SEGMENTS,
  MAX_TRACE_SEGMENTS,
  summarizeTraceStorage,
  traceDirectory,
} = await import('../lib/observability/trace.js')
const { formatStatus, formatStatusTrace } = await import('../lib/format.js')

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

const TUNER = join(scratch, 'dsh-home', 'storages', 'dsh-hindsight-tuner')

/** Write active/N rotated trace files with exact byte sizes and optional mtimes. */
function writeTraceFiles(dir, { active = 0, rotated = [], mtimes = null } = {}) {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, DECISIONS_FILE)
  writeFileSync(file, 'a'.repeat(active))
  rotated.forEach((size, index) => writeFileSync(`${file}.${index + 1}`, 'r'.repeat(size)))
  if (mtimes) {
    utimesSync(file, mtimes.active, mtimes.active)
    rotated.forEach((_, index) => {
      const date = mtimes.rotated[index]
      if (date) utimesSync(`${file}.${index + 1}`, date, date)
    })
  }
  return file
}

function mtimeIso(path) {
  return new Date(statSync(path).mtimeMs).toISOString()
}

/** Minimal valid status object for formatStatus (copied shape from the v0.26 suite). */
function statusStub(overrides = {}) {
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
    history: { path: join(TUNER, 'tuner.jsonl'), exists: false, builtin: {} },
    activity: { exists: false, scanned: 0, path: join(scratch, 'diag.jsonl'), recent: {}, injectSizes: [], classes: {}, authFailures: 0, foreignFailures: 0, banks: {}, pages: { events: 0 } },
    memory: null,
    hint: 'nothing to do',
    injection: null,
    tokens: { mode: 'fast', name: null, ready: false, p50: null, p95: null, samples: 0 },
    ...overrides,
  }
}

// --- 1. directory resolution ------------------------------------------------
check('traceDirectory resolves explicit dir then env override then the tuner dir', () => {
  const explicit = join(scratch, 'explicit')
  assert.equal(traceDirectory({ dir: explicit }), explicit)
  process.env.HINDSIGHT_TUNER_TRACE_DIR = join(scratch, 'env-override')
  try {
    assert.equal(traceDirectory(), join(scratch, 'env-override'))
    assert.equal(traceDirectory({ dir: explicit }), explicit, 'an explicit dir wins over the env override')
  } finally {
    delete process.env.HINDSIGHT_TUNER_TRACE_DIR
  }
  assert.equal(traceDirectory(), TUNER, 'the default is the plugin tuner dir under DSH_HOME')
  assert.equal(traceDirectory({ dir: '' }), TUNER, 'an empty dir falls through to the default')
})

// --- 2. storage summary -----------------------------------------------------
const MISSING = join(scratch, 'missing-dir')
check('a missing directory is an honest zero summary with no error', () => {
  assert.deepEqual(summarizeTraceStorage({ dir: MISSING }), {
    dir: MISSING,
    file: join(MISSING, DECISIONS_FILE),
    exists: false,
    segments: 0,
    activeBytes: 0,
    rotatedBytes: 0,
    totalBytes: 0,
    newestMtime: null,
    maxSegments: MAX_TRACE_SEGMENTS,
    error: null,
  })
})

check('an active-only trace file reports its bytes and mtime', () => {
  const dir = join(scratch, 'active-only')
  const fixed = new Date(Date.UTC(2026, 0, 2, 3, 4, 5))
  const file = writeTraceFiles(dir, { active: 100, mtimes: { active: fixed, rotated: [] } })
  const summary = summarizeTraceStorage({ dir })
  assert.equal(summary.exists, true)
  assert.equal(summary.segments, 0)
  assert.equal(summary.activeBytes, 100)
  assert.equal(summary.rotatedBytes, 0)
  assert.equal(summary.totalBytes, 100)
  assert.equal(summary.newestMtime, mtimeIso(file))
  assert.equal(summary.maxSegments, MAX_TRACE_SEGMENTS)
  assert.equal(summary.error, null)
  for (const key of ['segments', 'activeBytes', 'rotatedBytes', 'totalBytes', 'maxSegments']) {
    assert.equal(Number.isInteger(summary[key]), true, `${key} is a bounded integer`)
  }
})

check('active plus rotated segments report per-part and total bytes and the newest mtime', () => {
  const dir = join(scratch, 'segmented')
  const activeTime = new Date(Date.UTC(2026, 0, 3, 0, 0, 0))
  const oneTime = new Date(Date.UTC(2026, 0, 4, 0, 0, 0))
  const twoTime = new Date(Date.UTC(2026, 0, 5, 0, 0, 0))
  writeTraceFiles(dir, {
    active: 10,
    rotated: [20, 30],
    mtimes: { active: activeTime, rotated: [oneTime, twoTime] },
  })
  const summary = summarizeTraceStorage({ dir })
  assert.equal(summary.exists, true)
  assert.equal(summary.segments, 2)
  assert.equal(summary.activeBytes, 10)
  assert.equal(summary.rotatedBytes, 50)
  assert.equal(summary.totalBytes, 60)
  assert.equal(summary.newestMtime, twoTime.toISOString(), 'newest mtime comes from the youngest segment')
  assert.equal(summary.file, join(dir, DECISIONS_FILE))
})

check('the summary inspects at most maxSegments rotated files (cap 10)', () => {
  const dir = join(scratch, 'segments-boundary')
  const file = writeTraceFiles(dir, { active: 1, rotated: Array.from({ length: 11 }, () => 1) })
  const byDefault = summarizeTraceStorage({ dir })
  assert.equal(byDefault.segments, MAX_TRACE_SEGMENTS, 'the default summary inspects up to the hard cap')
  assert.equal(byDefault.rotatedBytes, MAX_TRACE_SEGMENTS, 'the .11 file beyond the cap is ignored')
  assert.equal(byDefault.totalBytes, 1 + MAX_TRACE_SEGMENTS)
  const narrow = summarizeTraceStorage({ dir, maxSegments: 2 })
  assert.equal(narrow.segments, 2)
  assert.equal(narrow.rotatedBytes, 2)
  assert.equal(narrow.totalBytes, 3)
  assert.equal(narrow.maxSegments, 2)
  const clamp = [
    [{ maxSegments: 0 }, 1],
    [{ maxSegments: -5 }, 1],
    [{ maxSegments: 99 }, MAX_TRACE_SEGMENTS],
    [{ maxSegments: 2.5 }, MAX_TRACE_SEGMENTS],
    [{ maxSegments: '3' }, MAX_TRACE_SEGMENTS],
    [{}, MAX_TRACE_SEGMENTS],
  ]
  for (const [options, expected] of clamp) {
    assert.equal(summarizeTraceStorage({ dir, ...options }).maxSegments, expected, JSON.stringify(options))
  }
  assert.equal(DEFAULT_TRACE_MAX_SEGMENTS, 5, 'the writer default is unchanged by the summary cap')
  assert.equal(MAX_TRACE_SEGMENTS, 10)
  assert.equal(statSync(`${file}.11`).size, 1)
})

check('non-regular files and weird inputs are ignored without throwing', () => {
  const dir = join(scratch, 'ignored')
  const file = writeTraceFiles(dir, { active: 5, rotated: [7] })
  mkdirSync(`${file}.2`, { recursive: true }) // a directory posing as a segment
  const summary = summarizeTraceStorage({ dir, maxSegments: 3 })
  assert.equal(summary.segments, 1, 'the directory segment is skipped')
  assert.equal(summary.rotatedBytes, 7)
  assert.equal(summary.exists, true)
  assert.equal(summary.error, null)
  // A file-based trace directory is unreadable as a directory: zero summary, no throw.
  const fileAsDir = join(scratch, 'file-as-dir')
  writeFileSync(fileAsDir, 'not a directory')
  assert.doesNotThrow(() => summarizeTraceStorage({ dir: fileAsDir }))
  // Non-string dir / invalid maxSegments fall back to the defaults, still no throw.
  const fallback = summarizeTraceStorage({ dir: 42, maxSegments: 'x' })
  assert.equal(fallback.dir, TUNER)
  assert.equal(fallback.maxSegments, MAX_TRACE_SEGMENTS)
  assert.equal(fallback.exists, false)
})

check('summaries are deterministic and never parse or expose trace content', () => {
  const dir = join(scratch, 'deterministic')
  writeTraceFiles(dir, { active: 12, rotated: [34] })
  const first = summarizeTraceStorage({ dir })
  const second = summarizeTraceStorage({ dir })
  assert.deepEqual(first, second)
  // The summary only has the documented keys: no rows, ids, prompt or claim text.
  assert.deepEqual(Object.keys(first).sort(), [
    'activeBytes',
    'dir',
    'error',
    'exists',
    'file',
    'maxSegments',
    'newestMtime',
    'rotatedBytes',
    'segments',
    'totalBytes',
  ])
  assert.equal(JSON.stringify(first).includes('"rows"'), false)
})

// --- 3. status line ---------------------------------------------------------
check('formatStatusTrace renders the exact aligned line', () => {
  const storage = summarizeTraceStorage({ dir: join(scratch, 'deterministic') })
  assert.deepEqual(formatStatusTrace(storage), [
    `  trace    ${storage.segments} segment(s) · 46 B (max ${storage.maxSegments}) · ${storage.dir}`,
  ])
  // Human size units and the storage-shaped input contract.
  assert.deepEqual(
    formatStatusTrace({ exists: true, segments: 2, totalBytes: 1536, maxSegments: 5, dir: join(scratch, 'kb') }),
    [`  trace    2 segment(s) · 1.5 KB (max 5) · ${join(scratch, 'kb')}`],
  )
  assert.deepEqual(
    formatStatusTrace({ exists: true, segments: 0, totalBytes: 2048, maxSegments: 10, dir: join(scratch, 'two-kb') }),
    [`  trace    0 segment(s) · 2 KB (max 10) · ${join(scratch, 'two-kb')}`],
  )
  assert.deepEqual(
    formatStatusTrace({ exists: true, segments: 1, totalBytes: Math.round(3.5 * 1024 * 1024), maxSegments: 5, dir: join(scratch, 'mb') }),
    [`  trace    1 segment(s) · 3.5 MB (max 5) · ${join(scratch, 'mb')}`],
  )
  // A { storage } wrapper is accepted for a nested future status shape.
  assert.deepEqual(
    formatStatusTrace({ storage: { exists: true, segments: 0, totalBytes: 4, maxSegments: 5, dir: '/tmp/x' } }),
    ['  trace    0 segment(s) · 4 B (max 5) · /tmp/x'],
  )
})

check('empty, absent and error-only storage adds no line', () => {
  for (const value of [
    null,
    undefined,
    {},
    { exists: false },
    { exists: false, totalBytes: 0, segments: 0, error: 'boom' },
    { exists: true, totalBytes: 0, segments: 0 },
    { exists: true, totalBytes: 0, segments: 2 },
    { storage: null },
  ]) {
    assert.deepEqual(formatStatusTrace(value), [], `no line for ${JSON.stringify(value)}`)
  }
})

check('status output is byte-identical when no trace block or no evidence exists', () => {
  const baseline = formatStatus(statusStub())
  assert.equal(formatStatus(statusStub({ trace: null })), baseline, 'trace:null adds nothing')
  assert.equal(formatStatus(statusStub({ trace: summarizeTraceStorage({ dir: MISSING }) })), baseline, 'a zero summary adds nothing')
  const emptyFileDir = join(scratch, 'empty-file')
  writeTraceFiles(emptyFileDir, { active: 0 })
  assert.equal(
    formatStatus(statusStub({ trace: summarizeTraceStorage({ dir: emptyFileDir }) })),
    baseline,
    'a zero-byte active file adds nothing',
  )
  assert.equal(
    formatStatus(statusStub({ trace: { exists: false, error: 'boom', totalBytes: 0, segments: 0 } })),
    baseline,
    'an error-only summary adds nothing',
  )
})

check('the trace line is inserted with the observability lines and nothing else changes', () => {
  const storage = summarizeTraceStorage({ dir: join(scratch, 'deterministic') })
  const baseline = formatStatus(statusStub())
  const withTrace = formatStatus(statusStub({ trace: storage }))
  const inserted = formatStatusTrace(storage)
  assert.equal(inserted.length, 1)
  const baselineLines = baseline.split('\n')
  const lines = withTrace.split('\n')
  assert.deepEqual(lines.filter((line) => !inserted.includes(line)), baselineLines, 'only the trace line was added')
  const activityIndex = lines.findIndex((line) => line.startsWith('  activity '))
  assert.ok(activityIndex > 0)
  assert.equal(lines[activityIndex + 1], inserted[0], 'the trace line follows the activity/insights block')
  const journalIndex = lines.findIndex((line) => line.startsWith('  journal '))
  assert.ok(journalIndex > 0 && journalIndex < activityIndex)
})

check('operator-supplied trace paths are sanitized and bounded', () => {
  const hostile = formatStatusTrace({
    exists: true,
    segments: 1,
    totalBytes: 10,
    maxSegments: 5,
    dir: '/tmp/trace\nline\u0000with\tcontrol chars',
  })
  assert.equal(hostile.length, 1)
  assert.equal(hostile[0].includes('\n'), false, 'no injected new status line')
  assert.equal(hostile[0].includes('\u0000'), false, 'control characters are stripped')
  assert.equal(hostile[0].includes('\t'), false)
  assert.match(hostile[0], /\/tmp\/trace line with control chars/)
  const longDir = `/tmp/${'deep/'.repeat(80)}trace-dir`
  const clipped = formatStatusTrace({ exists: true, segments: 0, totalBytes: 1, maxSegments: 5, dir: longDir })
  assert.equal(clipped.length, 1)
  assert.ok(clipped[0].length < 180, `the path is bounded (line length ${clipped[0].length})`)
  assert.match(clipped[0], /…/)
  // A missing path degrades to a placeholder rather than crashing status.
  assert.match(formatStatusTrace({ exists: true, segments: 0, totalBytes: 1, maxSegments: 5 })[0], / · \?$/)
})

console.log(`status trace: ${checks.length} checks passed`)

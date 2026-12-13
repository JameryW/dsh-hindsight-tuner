/**
 * Trace ↔ memory_view journal cross-check tests (v0.38).
 *
 * Pins the read-only audit library:
 *   1. `readMemoryViewRows` tails the tuner journal, tolerates torn/malformed
 *      lines and foreign event types, keeps only validated `memory_view` rows,
 *      bounds lines/bytes/errors, and reports a missing journal as `ok:false`
 *      without throwing;
 *   2. `auditTracesAgainstViews` classifies traces as matched / missing /
 *      sessionMismatch / unverifiable, flags duplicate view rows, bounds
 *      details, is deterministic, and never mutates its inputs or reads
 *      content;
 *   3. `formatTraceAudit` is a short claim-free line;
 *   4. nothing is written and the audit never leaks row bodies.
 *
 * Scratch DSH_HOME/journal files only; Windows-safe; run with
 * `node test/trace-audit.mjs`.
 */
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const scratch = mkdtempSync(join(tmpdir(), 'dsh-hindsight-trace-audit-'))
const fakeHome = join(scratch, 'fake-home')
process.env.DSH_HOME = join(scratch, 'dsh-home')
process.env.HOME = fakeHome
process.env.USERPROFILE = fakeHome

const {
  MAX_AUDIT_DETAILS,
  MAX_AUDIT_ERRORS,
  MAX_AUDIT_ROWS,
  MAX_AUDIT_TAIL_BYTES,
  TRACE_VIEW_AUDIT_SCHEMA,
  auditTracesAgainstViews,
  formatTraceAudit,
  readMemoryViewRows,
} = await import('../lib/observability/trace-audit.js')
const { tunerJournalPath } = await import('../lib/diagnostics.js')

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

/** Deterministic version-4 UUIDs (variant/version bits are valid). */
function uuid(n) {
  const tail = String(n).padStart(12, '0')
  return `00000000-0000-4000-8000-${tail}`
}

function writeLines(path, lines) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${lines.join('\n')}\n`)
  return path
}

function viewRow(overrides = {}) {
  return {
    event: 'memory_view',
    session: 'session-alpha',
    viewId: uuid(1),
    mode: 'full',
    tokens: 320,
    hash: '0123456789ab',
    sequence: 1,
    ts: '2026-01-02T03:04:05.000Z',
    ...overrides,
  }
}

function journalFile(name) {
  return join(scratch, name, 'tuner.jsonl')
}

// --- 1. reader: missing / unreadable --------------------------------------
check('a missing journal is ok:false with an actionable error and never throws', () => {
  const missing = join(scratch, 'no-such-dir', 'tuner.jsonl')
  const result = readMemoryViewRows({ path: missing })
  assert.deepEqual(result, {
    ok: false,
    rows: [],
    scanned: 0,
    skipped: 0,
    errors: [result.errors[0]],
    path: missing,
  })
  assert.equal(result.errors.length, 1)
  assert.match(result.errors[0], /journal not found/)
  assert.match(result.errors[0], /disabled, rotated away, or never written/)
  // Non-string paths and a directory path are also non-throwing, ok:false cases.
  assert.doesNotThrow(() => readMemoryViewRows({ path: 42 }))
  assert.equal(readMemoryViewRows({ path: 42 }).ok, false)
  const asDirectory = join(scratch, 'as-directory')
  mkdirSync(asDirectory, { recursive: true })
  const directoryResult = readMemoryViewRows({ path: asDirectory })
  assert.equal(directoryResult.ok, false)
  assert.equal(directoryResult.rows.length, 0)
  assert.equal(directoryResult.errors.length, 1)
  assert.match(directoryResult.errors[0], /not a regular file/)
})

// --- 2. reader: filtering and counting ------------------------------------
check('torn, malformed, foreign-event and invalid rows are skipped and counted, not fatal', () => {
  const path = journalFile('mixed')
  writeLines(path, [
    JSON.stringify(viewRow({ sequence: 1 })),
    '{"torn":', // malformed JSON
    JSON.stringify({ event: 'activated', session: 'session-alpha' }), // foreign event
    JSON.stringify(null), // valid JSON, not an object
    JSON.stringify([viewRow()]), // valid JSON, array
    JSON.stringify(viewRow({ sequence: 2, viewId: uuid(2) })),
    JSON.stringify({ event: 'memory_decision', session: 'session-alpha' }), // foreign
    // Invalid memory_view rows (one broken field each):
    JSON.stringify(viewRow({ viewId: 'not-a-uuid', sequence: 3 })),
    JSON.stringify(viewRow({ mode: 'partial', sequence: 4 })),
    JSON.stringify(viewRow({ tokens: -1, sequence: 5 })),
    JSON.stringify(viewRow({ hash: 'abc', sequence: 6 })),
    JSON.stringify(viewRow({ session: 'bad\nsession', sequence: 7 })),
    JSON.stringify(viewRow({ ts: 'yesterday', sequence: 8 })),
    JSON.stringify(viewRow({ sequence: -2 })),
    JSON.stringify({ event: 'memory_view' }), // missing every field
    JSON.stringify(viewRow({ sequence: 9, viewId: uuid(9) })),
  ])
  const result = readMemoryViewRows({ path })
  assert.equal(result.ok, true)
  assert.equal(result.path, path)
  // All 16 lines inspected; three valid memory_view rows kept (the two foreign
  // events are scanned but are not "skipped" rows).
  assert.equal(result.scanned, 16)
  assert.equal(result.rows.length, 3)
  assert.deepEqual(result.rows.map((row) => row.sequence), [1, 2, 9])
  // 16 lines: 3 valid rows kept, 2 foreign events scanned-but-not-kept, the
  // other 11 are malformed lines / non-objects / invalid memory_view rows.
  assert.equal(result.skipped, 11, 'malformed lines + non-objects + invalid memory_view rows (2 foreign excluded)')
  assert.ok(result.errors.length > 0 && result.errors.length <= MAX_AUDIT_ERRORS)
  for (const message of result.errors) {
    assert.match(message, /line \d+: /)
    assert.equal(message.includes('torn'), false, 'error text never echoes raw journal bytes')
  }
  assert.equal(readMemoryViewRows({ path }).ok, true)
  assert.equal(MAX_AUDIT_ROWS, 5000)
  assert.equal(MAX_AUDIT_TAIL_BYTES, 1_000_000)
  assert.equal(MAX_AUDIT_ERRORS, 10)
})

check('valid rows are normalized to the documented fields only', () => {
  const path = journalFile('normalize')
  writeLines(path, [
    JSON.stringify(
      viewRow({
        session: 'session-beta',
        viewId: uuid(42),
        mode: 'delta',
        tokens: 0,
        hash: 'ABCDEF0123456789',
        sequence: 0,
        ts: '2026-02-03T04:05:06Z',
        // Content-like keys a buggy journal must never leak into the audit:
        renderedText: 'SECRET RECALL TEXT',
        prompt: 'SECRET PROMPT',
        factIds: ['SECRET-FACT'],
      }),
    ),
  ])
  const [row] = readMemoryViewRows({ path }).rows
  assert.deepEqual(row, {
    session: 'session-beta',
    viewId: uuid(42),
    mode: 'delta',
    tokens: 0,
    hash: 'abcdef0123456789',
    sequence: 0,
    ts: '2026-02-03T04:05:06Z',
  })
  assert.equal(JSON.stringify(row).includes('SECRET'), false, 'row bodies are never copied into the audit row')
  assert.deepEqual(Object.keys(row).sort(), ['hash', 'mode', 'sequence', 'session', 'tokens', 'ts', 'viewId'])
})

// --- 3. reader: bounds ----------------------------------------------------
check('only the newest limit lines are inspected, oldest-first in the result', () => {
  const path = journalFile('limit')
  writeLines(path, Array.from({ length: 10 }, (_, index) => JSON.stringify(viewRow({ sequence: index, viewId: uuid(index + 1) }))))
  const newest = readMemoryViewRows({ path, limit: 3 })
  assert.equal(newest.scanned, 3)
  assert.equal(newest.rows.length, 3)
  assert.deepEqual(newest.rows.map((row) => row.sequence), [7, 8, 9], 'rows come back oldest-first within the inspected tail')
  // An invalid limit falls back to the default cap instead of throwing.
  const fallback = readMemoryViewRows({ path, limit: 0 })
  assert.equal(fallback.rows.length, 10)
  assert.equal(fallback.scanned, 10)
  const clamped = readMemoryViewRows({ path, limit: 10_000 })
  assert.equal(clamped.rows.length, 10)
})

check('a maxBytes tail read drops a split first line and stays bounded', () => {
  const path = journalFile('tail')
  const filler = JSON.stringify(viewRow({ sequence: 0, viewId: uuid(1), tokens: 0 }))
  // 4000-byte lines: a 2000-byte tail is guaranteed to start mid-line.
  const line = JSON.stringify(viewRow({ sequence: 1, viewId: uuid(2) }))
  const padded = JSON.stringify(viewRow({ sequence: 2, viewId: uuid(3), hash: 'ab'.repeat(32) }))
  writeLines(path, [filler, line, padded])
  const size = statSync(path).size
  const result = readMemoryViewRows({ path, maxBytes: 300 })
  assert.equal(result.ok, true)
  assert.ok(size > 300)
  assert.ok(result.rows.length >= 1, 'the newest complete line survives the tail cut')
  for (const row of result.rows) assert.equal(Number.isInteger(row.sequence), true)
  const capped = readMemoryViewRows({ path, maxBytes: MAX_AUDIT_TAIL_BYTES * 5 })
  assert.equal(capped.ok, true, 'an oversized maxBytes request is clamped, not rejected')
})

// --- 4. reader: default path ---------------------------------------------
check('the default path is tunerJournalPath() under DSH_HOME', () => {
  const expected = tunerJournalPath()
  assert.equal(expected.startsWith(scratch), true, 'scratch DSH_HOME is honored')
  writeLines(expected, [JSON.stringify(viewRow({ session: 'session-default' }))])
  const result = readMemoryViewRows()
  assert.equal(result.ok, true)
  assert.equal(result.path, expected)
  assert.equal(result.rows.length, 1)
  assert.equal(result.rows[0].session, 'session-default')
})

// --- 5. audit classification ---------------------------------------------
const TRACE_ID = '00000000-0000-4000-8000-00000000aaaa'

function trace(overrides = {}) {
  return {
    traceId: TRACE_ID,
    sessionId: 'session-alpha',
    deliveredViewId: uuid(1),
    selectedAction: 'inject-full',
    createdAt: '2026-01-02T03:04:05.000Z',
    ...overrides,
  }
}

check('exact viewId + session match is matched; duplicates are flagged but still matched', () => {
  const result = auditTracesAgainstViews({
    traces: [trace()],
    viewRows: [{ session: 'session-alpha', viewId: uuid(1) }],
  })
  assert.equal(result.schema, TRACE_VIEW_AUDIT_SCHEMA)
  assert.equal(TRACE_VIEW_AUDIT_SCHEMA, 'dsh-hindsight-tuner/trace-view-audit@1')
  assert.deepEqual(
    {
      checked: result.checked,
      matched: result.matched,
      missing: result.missing,
      sessionMismatch: result.sessionMismatch,
      unverifiable: result.unverifiable,
      duplicateViews: result.duplicateViews,
    },
    { checked: 1, matched: 1, missing: 0, sessionMismatch: 0, unverifiable: 0, duplicateViews: 0 },
  )
  assert.deepEqual(result.details, [{ traceId: TRACE_ID, sessionId: 'session-alpha', viewId: uuid(1), status: 'matched' }])
  assert.deepEqual(result.errors, [])
  const duplicate = auditTracesAgainstViews({
    traces: [trace()],
    viewRows: [
      { session: 'session-alpha', viewId: uuid(1) },
      { session: 'session-alpha', viewId: uuid(1) },
    ],
  })
  assert.equal(duplicate.matched, 1)
  assert.equal(duplicate.duplicateViews, 1)
})

check('a viewId recorded only under another session is sessionMismatch, not matched', () => {
  const result = auditTracesAgainstViews({
    traces: [trace()],
    viewRows: [{ session: 'session-other', viewId: uuid(1) }],
  })
  assert.equal(result.matched, 0)
  assert.equal(result.sessionMismatch, 1)
  assert.equal(result.details[0].status, 'sessionMismatch')
  // Same viewId under both sessions matches the trace's own session.
  const both = auditTracesAgainstViews({
    traces: [trace()],
    viewRows: [
      { session: 'session-other', viewId: uuid(1) },
      { session: 'session-alpha', viewId: uuid(1) },
    ],
  })
  assert.equal(both.matched, 1)
  assert.equal(both.sessionMismatch, 0)
})

check('a trace without a delivered viewId is unverifiable, and an absent viewId is missing', () => {
  const unverifiable = auditTracesAgainstViews({
    traces: [
      trace({ deliveredViewId: undefined }),
      trace({ deliveredViewId: null }),
      trace({ deliveredViewId: '' }),
      trace({ deliveredViewId: 'not-a-uuid' }),
      trace({ sessionId: 'bad session\u0000' }),
    ],
    viewRows: [],
  })
  assert.equal(unverifiable.checked, 5)
  assert.equal(unverifiable.unverifiable, 5)
  assert.equal(unverifiable.matched + unverifiable.missing + unverifiable.sessionMismatch, 0)
  assert.ok(unverifiable.errors.length >= 2, 'invalid id/session are reported as input errors')
  assert.ok(unverifiable.errors.every((message) => !message.includes('not-a-uuid')), 'error text is not echo of the value')

  const missing = auditTracesAgainstViews({ traces: [trace()], viewRows: [{ session: 'session-alpha', viewId: uuid(2) }] })
  assert.equal(missing.checked, 1)
  assert.equal(missing.missing, 1)
  assert.equal(missing.details[0].status, 'missing')
})

check('invalid view rows are ignored with bounded input errors; non-array inputs do not throw', () => {
  const result = auditTracesAgainstViews({
    traces: [trace()],
    viewRows: [
      { session: 'session-alpha', viewId: 'not-a-uuid' },
      { session: '', viewId: uuid(1) },
      null,
      'row',
      { session: 'session-alpha', viewId: uuid(1) }, // only this one is usable
    ],
  })
  assert.equal(result.matched, 1)
  assert.ok(result.errors.length >= 1 && result.errors.length <= MAX_AUDIT_ERRORS)
  assert.match(result.errors[0], /view row\(s\) ignored/)

  const weird = auditTracesAgainstViews({ traces: 'nope', viewRows: 42 })
  assert.deepEqual(
    { checked: weird.checked, matched: weird.matched, details: weird.details },
    { checked: 0, matched: 0, details: [] },
  )
  assert.equal(weird.errors.length, 2)
  assert.deepEqual(auditTracesAgainstViews(), {
    schema: TRACE_VIEW_AUDIT_SCHEMA,
    checked: 0,
    matched: 0,
    missing: 0,
    sessionMismatch: 0,
    unverifiable: 0,
    duplicateViews: 0,
    details: [],
    errors: [],
  })
})

check('details are bounded to 200 while the counters cover every trace', () => {
  const traces = Array.from({ length: MAX_AUDIT_DETAILS + 50 }, (_, index) => trace({ traceId: `trace-${index}` }))
  const result = auditTracesAgainstViews({ traces, viewRows: [] })
  assert.equal(result.checked, MAX_AUDIT_DETAILS + 50)
  assert.equal(result.missing, MAX_AUDIT_DETAILS + 50)
  assert.equal(result.details.length, MAX_AUDIT_DETAILS)
  assert.equal(result.details[0].traceId, 'trace-0')
  assert.equal(result.details[MAX_AUDIT_DETAILS - 1].traceId, `trace-${MAX_AUDIT_DETAILS - 1}`)
  assert.equal(MAX_AUDIT_DETAILS, 200)
})

check('the audit is deterministic and never mutates its inputs', () => {
  const traces = [trace(), trace({ traceId: 'trace-2', deliveredViewId: uuid(2), sessionId: 'session-beta' })]
  const viewRows = [{ session: 'session-alpha', viewId: uuid(1) }]
  const traceSnapshot = JSON.stringify(traces)
  const rowSnapshot = JSON.stringify(viewRows)
  const first = auditTracesAgainstViews({ traces, viewRows })
  const second = auditTracesAgainstViews({ traces, viewRows })
  assert.deepEqual(first, second)
  assert.equal(JSON.stringify(traces), traceSnapshot)
  assert.equal(JSON.stringify(viewRows), rowSnapshot)
  // Claim-free: ids/counts/status only, no trace features or journal bodies.
  const serialized = JSON.stringify(first)
  for (const forbidden of ['renderedText', 'contextFeatures', 'prompt', 'SECRET']) {
    assert.equal(serialized.includes(forbidden), false, `audit output contains no ${forbidden}`)
  }
})

// --- 6. text formatter ----------------------------------------------------
check('formatTraceAudit prints one short, claim-free count line', () => {
  const result = auditTracesAgainstViews({
    traces: [trace(), trace({ deliveredViewId: uuid(2), sessionId: 'session-beta' }), trace({ deliveredViewId: undefined })],
    viewRows: [
      { session: 'session-alpha', viewId: uuid(1) },
      { session: 'session-beta', viewId: uuid(2) },
      { session: 'session-beta', viewId: uuid(2) },
    ],
  })
  assert.equal(
    formatTraceAudit(result),
    'trace↔view audit: checked 3 · matched 2 · missing 0 · session mismatch 0 · unverifiable 1 · duplicate views 1',
  )
  assert.equal(
    formatTraceAudit({ checked: 0, matched: 0, missing: 0, sessionMismatch: 0, unverifiable: 0, duplicateViews: 0, errors: [] }),
    'trace↔view audit: checked 0 · matched 0 · missing 0 · session mismatch 0 · unverifiable 0',
  )
  assert.equal(formatTraceAudit(null), 'trace↔view audit: no result')
  assert.equal(formatTraceAudit(result).includes(TRACE_ID), false, 'the summary never prints ids')
})

// --- 7. read-only guarantees ---------------------------------------------
check('reads and audits write nothing and never read content into results', () => {
  const path = journalFile('read-only')
  writeLines(path, [
    JSON.stringify(viewRow({ session: 'session-alpha', viewId: uuid(1), renderedText: 'SECRET RECALL TEXT' })),
  ])
  const before = { size: statSync(path).size, mtimeMs: statSync(path).mtimeMs, text: readFileSync(path, 'utf8') }
  const read = readMemoryViewRows({ path })
  const audit = auditTracesAgainstViews({ traces: [trace()], viewRows: read.rows })
  assert.equal(audit.matched, 1)
  const after = { size: statSync(path).size, mtimeMs: statSync(path).mtimeMs, text: readFileSync(path, 'utf8') }
  assert.deepEqual(after, before, 'the journal is unchanged')
  assert.equal(JSON.stringify(read.rows).includes('SECRET'), false, 'content fields never enter a row')
  assert.equal(existsSync(fakeHome), false, 'nothing was written under HOME')
})

check('error messages scrub all control characters from paths', () => {
  const result = readMemoryViewRows({ path: join(scratch, 'bad\r\npath\x1b[31m', 'tuner.jsonl') })
  assert.equal(result.ok, false)
  assert.equal(result.errors.length, 1)
  assert.equal(/[\u0000-\u001f\u007f]/.test(result.errors[0]), false, 'all control chars replaced')
})

console.log(`trace audit: ${checks.length} checks passed`)

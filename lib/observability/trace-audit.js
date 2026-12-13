/**
 * Decision-trace ↔ memory-view journal cross-check (v0.38).
 *
 * Why this exists: the offline outcomes join trusts a trace's
 * `deliveredViewId` as if the governor had delivered that view. Two independent
 * record-only sources actually describe a governed turn:
 *
 *   - `decisions.jsonl` (lib/observability/trace.js): `traceId`,
 *     `sessionId`, `deliveredViewId`, the decision features;
 *   - `tuner.jsonl` (lib/log.js record + lib/governor.js): one `memory_view`
 *     row per delivered view: `{event, session, viewId, mode, tokens, hash,
 *     sequence, ts}`.
 *
 * This module cross-checks the two so a join can say "this delivered view is
 * backed by a recorded view row" instead of silently assuming it. It is
 * read-only: it tails the journal, keeps only validated `memory_view` rows, and
 * compares ids. It never reads a claim, prompt, or recall body, never writes,
 * and never touches the network.
 *
 * What a result does NOT mean:
 *   - `missing`/`sessionMismatch` are not tampering evidence. The journal can be
 *     disabled (`HINDSIGHT_TUNER_DECISION_TRACE=0` disables tracing, but the
 *     journal also has its own rotation), rotated past the tail we read, or not
 *     flushed yet when the run ended; only the decision-trace side may have
 *     survived. Report these as coverage/observability, never as proof of a
 *     problem.
 *   - `matched` is not backend proof of delivery. Both sources are local,
 *     record-only logs written by the same process; a match says the plugin
 *     recorded a view with that id and session, not that the model received or
 *     used it.
 */

import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs'
import { tunerJournalPath } from '../diagnostics.js'

/** Schema tag for the audit result; additive changes bump this. */
export const TRACE_VIEW_AUDIT_SCHEMA = 'dsh-hindsight-tuner/trace-view-audit@1'

/** Hard bound on rows/lines inspected in one read. */
export const MAX_AUDIT_ROWS = 5000
/** Hard bound on the journal tail read (bytes). */
export const MAX_AUDIT_TAIL_BYTES = 1_000_000
/** Hard bound on the number of error messages returned. */
export const MAX_AUDIT_ERRORS = 10
/** Hard bound on per-trace detail rows returned. */
export const MAX_AUDIT_DETAILS = 200

const MAX_ID_CHARS = 200
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const HASH_RE = /^[0-9a-f]{8,64}$/i
const ISO_LIKE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/
const CONTROL_CHARS_GLOBAL_RE = /[\u0000-\u001f\u007f]/g
const DELIVERY_MODES = new Set(['full', 'delta', 'reentry'])

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isSafeText(value, max = MAX_ID_CHARS) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= max
    && !CONTROL_CHARS_RE.test(value)
}

function isNonNegativeInteger(value) {
  return Number.isInteger(value) && value >= 0
}

function isIsoLike(value) {
  return typeof value === 'string' && ISO_LIKE_RE.test(value) && Number.isFinite(Date.parse(value))
}

function normalizeViewId(value) {
  return typeof value === 'string' && UUID_RE.test(value.trim()) ? value.trim() : null
}

function normalizeSession(value) {
  return isSafeText(value) ? value : null
}

/** Read at most the last `byteBudget` bytes of a file, dropping a torn head line. */
function readTailText(path, byteBudget, knownSize = null) {
  const size = typeof knownSize === 'number' ? knownSize : statSync(path).size
  if (size === 0) return ''
  const start = Math.max(0, size - byteBudget)
  const length = size - start
  const handle = openSync(path, 'r')
  try {
    const buffer = Buffer.allocUnsafe(length)
    let total = 0
    while (total < length) {
      const bytesRead = readSync(handle, buffer, total, length - total, start + total)
      if (bytesRead === 0) break
      total += bytesRead
    }
    const text = buffer.toString('utf8', 0, total)
    if (start > 0) {
      // Drop a partial UTF-8 character or a JSONL line split at the tail boundary.
      const firstNewline = text.indexOf('\n')
      return firstNewline >= 0 ? text.slice(firstNewline + 1) : ''
    }
    return text
  } finally {
    closeSync(handle)
  }
}

function clampInt(value, fallback, max) {
  if (!Number.isInteger(value) || value < 1) return fallback
  return Math.min(value, max)
}

/** Bounded error collector: never grows past MAX_AUDIT_ERRORS messages. */
function makeErrorSink(errors) {
  return (message) => {
    if (errors.length >= MAX_AUDIT_ERRORS) return
    errors.push(String(message).replace(CONTROL_CHARS_GLOBAL_RE, ' ').slice(0, 200))
  }
}

/**
 * Validate and normalize one raw journal `memory_view` row.
 *
 * Returns the seven documented fields only (unknown keys are dropped), or null
 * when the row is malformed. Deliberately strict: an audit that accepted a
 * half-valid row would turn a journal bug into false "verified" coverage. No
 * field beyond these ids/counts is read, so claim/recall text can never enter
 * the audit result.
 */
function normalizeViewRow(raw) {
  if (!isPlainObject(raw) || raw.event !== 'memory_view') return null
  const session = normalizeSession(raw.session)
  const viewId = normalizeViewId(raw.viewId)
  const mode = typeof raw.mode === 'string' && DELIVERY_MODES.has(raw.mode) ? raw.mode : null
  const tokens = isNonNegativeInteger(raw.tokens) ? raw.tokens : null
  const hash = typeof raw.hash === 'string' && HASH_RE.test(raw.hash) ? raw.hash.toLowerCase() : null
  const sequence = isNonNegativeInteger(raw.sequence) ? raw.sequence : null
  const ts = isIsoLike(raw.ts) ? raw.ts : null
  if (session === null || viewId === null || mode === null || tokens === null || hash === null || sequence === null || ts === null) {
    return null
  }
  return { session, viewId, mode, tokens, hash, sequence, ts }
}

/**
 * Read recent `memory_view` rows from the tuner journal, newest tail first.
 *
 * Bounds: at most `limit` JSONL lines are inspected (default/hard cap 5000), at
 * most `maxBytes` tail bytes are read (default/hard cap 1 MB), and at most
 * MAX_AUDIT_ERRORS messages are returned. Torn or malformed lines and
 * `memory_view` rows with invalid fields are counted in `skipped`, not fatal;
 * other event types are simply not kept. A missing, unreadable or non-regular
 * path (a directory, device or socket) yields `ok:false` with one actionable
 * error; a directory is rejected on every platform, including Windows where a
 * directory's stat size is 0 and a tail read would otherwise look empty and
 * successful. Never throws, never writes, never reads content fields.
 *
 * @param {{path?: string, limit?: number, maxBytes?: number}} [options]
 * @returns {{ok: boolean, rows: Array<object>, scanned: number, skipped: number,
 *   errors: string[], path: string}}
 */
export function readMemoryViewRows({ path = tunerJournalPath(), limit = MAX_AUDIT_ROWS, maxBytes = MAX_AUDIT_TAIL_BYTES } = {}) {
  const result = { ok: false, rows: [], scanned: 0, skipped: 0, errors: [], path: '' }
  const addError = makeErrorSink(result.errors)
  const journalPath = typeof path === 'string' ? path : ''
  result.path = journalPath
  if (!journalPath) {
    addError('journal path must be a non-empty string')
    return result
  }
  const lineLimit = clampInt(limit, MAX_AUDIT_ROWS, MAX_AUDIT_ROWS)
  const byteLimit = clampInt(maxBytes, MAX_AUDIT_TAIL_BYTES, MAX_AUDIT_TAIL_BYTES)
  if (!existsSync(journalPath)) {
    addError(`journal not found: ${journalPath} (the tuner journal may be disabled, rotated away, or never written)`)
    return result
  }
  // A directory is not a journal, but `statSync(dir).size` is 0 on Windows, so
  // `readTailText` would return '' before ever opening it and report an empty,
  // successful read. Reject a non-regular path explicitly on every platform.
  let fileSize
  try {
    const info = statSync(journalPath)
    if (!info.isFile()) {
      addError(`journal path is not a regular file: ${journalPath} (a directory, device or socket cannot be a tuner journal)`)
      return result
    }
    fileSize = info.size
  } catch (error) {
    addError(`journal unreadable: ${journalPath}: ${error?.code ?? error?.message ?? error}`)
    return result
  }
  let text
  try {
    text = readTailText(journalPath, byteLimit, fileSize)
  } catch (error) {
    addError(`journal unreadable: ${journalPath}: ${error?.code ?? error?.message ?? error}`)
    return result
  }
  // Only the newest `lineLimit` non-empty lines are inspected; the tail read may
  // already have dropped a split first line.
  const lines = []
  let end = text.length
  while (end > 0 && lines.length < lineLimit) {
    const nl = text.lastIndexOf('\n', end - 1)
    const start = nl === -1 ? 0 : nl + 1
    const line = text.slice(start, end).trim()
    if (line) lines.push(line)
    end = nl
  }
  lines.reverse()
  const kept = []
  for (const line of lines) {
    result.scanned += 1
    let parsed
    try {
      parsed = JSON.parse(line)
    } catch {
      result.skipped += 1
      addError(`line ${result.scanned}: malformed JSON skipped`)
      continue
    }
    if (!isPlainObject(parsed)) {
      result.skipped += 1
      addError(`line ${result.scanned}: non-object JSON skipped`)
      continue
    }
    if (parsed.event !== 'memory_view') continue
    const row = normalizeViewRow(parsed)
    if (row === null) {
      result.skipped += 1
      addError(`line ${result.scanned}: invalid memory_view row skipped`)
      continue
    }
    kept.push(row)
  }
  result.rows = kept
  result.ok = true
  return result
}

function pushDetail(details, detail) {
  if (details.length < MAX_AUDIT_DETAILS) details.push(detail)
}

/**
 * Audit decision traces against recorded memory-view rows.
 *
 * One trace at a time, deterministic input order:
 *   - no `deliveredViewId` → `unverifiable` (nothing to check);
 *   - an invalid view id / missing trace session → `unverifiable` (cannot be
 *     compared safely) and an input error is recorded;
 *   - exact `deliveredViewId` + same `sessionId` in the view rows → `matched`;
 *     more than one such row → still matched and counted in `duplicateViews`;
 *   - the view id exists only under another session → `sessionMismatch`;
 *   - the view id is absent → `missing`.
 *
 * Details carry ids only (traceId/sessionId/viewId/status), are bounded to
 * MAX_AUDIT_DETAILS in trace order, and never include trace features or journal
 * text. The input arrays are never mutated. This compares two record-only
 * sources — see the module header for what matched/missing do and do not mean.
 *
 * @param {{traces?: Array<object>, viewRows?: Array<object>}} [options]
 * @returns {{schema: string, checked: number, matched: number, missing: number,
 *   sessionMismatch: number, unverifiable: number, duplicateViews: number,
 *   details: Array<object>, errors: string[]}}
 */
export function auditTracesAgainstViews({ traces = [], viewRows = [] } = {}) {
  const result = {
    schema: TRACE_VIEW_AUDIT_SCHEMA,
    checked: 0,
    matched: 0,
    missing: 0,
    sessionMismatch: 0,
    unverifiable: 0,
    duplicateViews: 0,
    details: [],
    errors: [],
  }
  const addError = makeErrorSink(result.errors)
  const traceList = Array.isArray(traces) ? traces : []
  if (!Array.isArray(traces)) addError('traces must be an array')
  const rowList = Array.isArray(viewRows) ? viewRows : []
  if (!Array.isArray(viewRows)) addError('viewRows must be an array')

  /** @type {Map<string, Array<{session: string}>>} */
  const byView = new Map()
  let invalidRows = 0
  for (const raw of rowList) {
    const viewId = isPlainObject(raw) ? normalizeViewId(raw.viewId) : null
    const session = isPlainObject(raw) ? normalizeSession(raw.session) : null
    if (viewId === null || session === null) {
      invalidRows += 1
      continue
    }
    const rows = byView.get(viewId) ?? []
    rows.push({ session })
    byView.set(viewId, rows)
  }
  if (invalidRows > 0) addError(`${invalidRows} view row(s) ignored (invalid session/viewId)`)

  for (const trace of traceList) {
    if (!isPlainObject(trace)) {
      addError('trace entries must be objects')
      continue
    }
    result.checked += 1
    const traceId = isSafeText(trace.traceId, 128) ? trace.traceId : null
    const sessionId = normalizeSession(trace.sessionId)
    const rawDelivered = trace.deliveredViewId
    const viewId = normalizeViewId(rawDelivered)
    const detail = { traceId, sessionId, viewId, status: 'unverifiable' }

    if (rawDelivered === undefined || rawDelivered === null || rawDelivered === '') {
      result.unverifiable += 1
      pushDetail(result.details, detail)
      continue
    }
    if (viewId === null) {
      addError('trace deliveredViewId is not a uuid')
      result.unverifiable += 1
      pushDetail(result.details, detail)
      continue
    }
    if (sessionId === null) {
      addError('trace sessionId is missing or unsafe; cannot compare')
      result.unverifiable += 1
      pushDetail(result.details, detail)
      continue
    }
    const candidates = byView.get(viewId) ?? []
    const exact = candidates.filter((row) => row.session === sessionId)
    if (exact.length > 0) {
      result.matched += 1
      if (exact.length > 1) result.duplicateViews += 1
      detail.status = 'matched'
    } else if (candidates.length > 0) {
      result.sessionMismatch += 1
      detail.status = 'sessionMismatch'
    } else {
      result.missing += 1
      detail.status = 'missing'
    }
    pushDetail(result.details, detail)
  }
  return result
}

/**
 * One short, claim-free line for CLI/tests.
 *
 * Counts only: no trace/view/session ids, no journal text. Intended for a human
 * report summary; callers that need detail fields read the object directly.
 */
export function formatTraceAudit(result) {
  if (!isPlainObject(result)) return 'trace↔view audit: no result'
  const checked = isNonNegativeInteger(result.checked) ? result.checked : 0
  const matched = isNonNegativeInteger(result.matched) ? result.matched : 0
  const missing = isNonNegativeInteger(result.missing) ? result.missing : 0
  const sessionMismatch = isNonNegativeInteger(result.sessionMismatch) ? result.sessionMismatch : 0
  const unverifiable = isNonNegativeInteger(result.unverifiable) ? result.unverifiable : 0
  const duplicateViews = isNonNegativeInteger(result.duplicateViews) ? result.duplicateViews : 0
  const parts = [
    `checked ${checked}`,
    `matched ${matched}`,
    `missing ${missing}`,
    `session mismatch ${sessionMismatch}`,
    `unverifiable ${unverifiable}`,
  ]
  if (duplicateViews > 0) parts.push(`duplicate views ${duplicateViews}`)
  if (Array.isArray(result.errors) && result.errors.length > 0) {
    parts.push(`${result.errors.length} input error(s)`)
  }
  return `trace↔view audit: ${parts.join(' · ')}`
}

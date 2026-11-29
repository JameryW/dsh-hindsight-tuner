#!/usr/bin/env node
/**
 * Offline outcome attribution: join eval attempt rows to governor decision traces.
 *
 * ── Why this exists ─────────────────────────────────────────────────────────
 * The A/B harness measures what an arm achieved (attempt rows: passed, tokens,
 * cost, duration) and `lib/observability/trace.js` records what the governor
 * decided (one content-free MemoryDecisionTrace per governed turn, with
 * `propensity=1`, `outcome=null` and a `sessionId`). Each half is measured
 * without the other, so this module is the missing offline step: group attempt
 * outcomes by the action the governor recorded, keyed strictly by `sessionId`.
 *
 * ── What the numbers are NOT ────────────────────────────────────────────────
 * This is OBSERVATIONAL attribution, never a causal estimate:
 *   - the policy is deterministic (`propensity=1` for the selected action);
 *   - there is no randomized assignment (`availableActions` is a schema
 *     vocabulary, not an experiment), so no inverse-propensity weight exists;
 *   - the action depends on the prompt/state being evaluated, so a difference
 *     between action groups can be selection, not treatment effect.
 * The result carries `counterfactual: false` and the caveats
 * `observational`, `propensity-fixed-one`, `no-randomization`. Do not feed these
 * groups to a promotion gate or describe them as "the effect of inject-view".
 *
 * ── Join rule (deliberately conservative) ───────────────────────────────────
 * A report row joins only when it carries a safe bounded `sessionId` (the
 * parallel eval capture change adds it; rows without it are reported as
 * unjoined, never silently dropped) and exactly ONE decision trace has that
 * sessionId. A session with several traces (a multi-turn session, a trace
 * rotation collision, or a capture bug) is AMBIGUOUS: the row is listed with all
 * candidate traces and excluded from the summary. This module never picks one
 * trace arbitrarily — a wrong attribution is worse than a missing one.
 *
 * ── Trace reading ───────────────────────────────────────────────────────────
 * `loadDecisionTraces({path})` accepts a trace directory or a single JSONL file.
 * A directory is read across a bounded rotation window — `decisions.jsonl.9`
 * ... `.1` then active `decisions.jsonl`, gaps tolerated, `.10` ignored — one
 * segment at a time, oldest-first, so trace order stays chronological. Each
 * segment is capped at MAX_TRACE_SEGMENT_BYTES (1 MB, matching the writer's
 * rotation threshold) and the whole load at MAX_TRACE_TOTAL_BYTES (10 MB); when
 * a crafted/foreign directory does not fit, the reader keeps the newest
 * contiguous segments (the `limit` is newest-N anyway) and returns
 * `segments: {read, available, truncated}` so coverage loss is explicit instead
 * of silent. A line cut by a cap is counted as torn. Parsing is tolerant: a torn
 * or malformed line is skipped and counted, and a parsed object is accepted only
 * if `validateDecisionTrace` (the plugin's own boundary) accepts it. `limit`
 * returns the newest N valid traces. The reader never writes; the CLI echoes the
 * same coverage next to the joined outcome (JSON `traces.segments`/`coverage`,
 * text `segments R/A read`).
 *
 * ── CLI ─────────────────────────────────────────────────────────────────────
 *   node eval/outcomes.mjs --report <report.json> [--traces <dir|file>]
 *                          [--journal <tuner.jsonl>]
 *                          [--out outcomes.json] [--json] [--limit N] [--help]
 * `--traces` defaults to `report.trace.dir` when the report (written by
 * `eval/ab.mjs --trace-dir ...`) records it. Exit 0 on a successful join,
 * 1 with an actionable message for missing/unreadable inputs, a report without
 * session-bearing rows, or a report whose sessions match no trace.
 *
 * `--journal` is an optional read-only integrity cross-check: the loaded decision
 * traces are compared against the recorded `memory_view` rows in the tuner
 * journal (`lib/observability/trace-audit.js`). It adds aggregate coverage
 * (`viewIntegrity`) only. It compares two local record-only sources; a missing
 * view row can mean the journal was disabled, rotated, or not flushed — never
 * proof of tampering, and a match is not backend proof of delivery.
 *
 * Zero-dependency ESM; all functions except `main` are pure (no console, no
 * writes; only the CLI writes the optional --out file).
 */

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { validateDecisionTrace } from '../lib/observability/trace.js'
import { auditTracesAgainstViews, readMemoryViewRows } from '../lib/observability/trace-audit.js'

/** Schema tag carried by the JSON output. */
export const OUTCOMES_SCHEMA = 'dsh-hindsight-tuner/outcomes@1'

/** Default trace limit: enough for a confirmation run, bounded. */
export const DEFAULT_TRACE_LIMIT = 5000

/**
 * Per-segment read bound, matching `DEFAULT_TRACE_MAX_BYTES` in the trace writer:
 * a rotated segment cannot legitimately exceed the rotation threshold, so this
 * is a safety bound, not a truncation policy for normal files.
 */
export const MAX_TRACE_SEGMENT_BYTES = 1_000_000

/**
 * Highest numbered rotated segment the loader will discover (`.1` ... `.9`).
 * Deliberately independent of the writer's own retention setting: a reader can
 * be pointed at a directory written by a newer build (or a hand-assembled trace
 * archive), so it looks through a fixed bounded window and tolerates gaps.
 */
export const MAX_TRACE_SEGMENTS = 9

/**
 * Overall read budget for one load (10 MB). The default writer keeps at most
 * `maxSegments × 1 MB` (~5 MB), so the budget covers a normal full retention
 * window with headroom; when a crafted/foreign directory is larger, the reader
 * keeps the newest contiguous segments and reports `segments.truncated` instead
 * of silently dropping evidence.
 */
export const MAX_TRACE_TOTAL_BYTES = 10_000_000

/** Name of the active trace segment inside a trace directory. */
const DECISIONS_FILE = 'decisions.jsonl'

/** At most this many skipped-entry messages are kept in `errors` (skipped counts all). */
const MAX_REPORTED_ERRORS = 25

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/

/**
 * Fixed caveats: this analysis cannot support causal/counterfactual claims.
 * `propensity-fixed-one` records that every persisted trace has propensity 1
 * (deterministic policy); `no-randomization` records that arms/actions were not
 * assigned at random, so group differences include selection.
 */
const CAVEATS = Object.freeze([
  Object.freeze({ code: 'observational' }),
  Object.freeze({ code: 'propensity-fixed-one' }),
  Object.freeze({ code: 'no-randomization' }),
])

const CAVEAT_TEXT = Object.freeze({
  observational: 'group labels come from observed decisions, not from an experiment',
  'propensity-fixed-one': 'every trace records propensity=1 for the deterministic policy',
  'no-randomization': 'actions were not randomly assigned; group differences include selection',
})

function round(value, digits = 4) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  const factor = 10 ** digits
  const rounded = Math.round((value + Number.EPSILON) * factor) / factor
  return Object.is(rounded, -0) ? 0 : rounded
}

function mean(values) {
  if (values.length === 0) return null
  let total = 0
  for (const value of values) total += value
  return total / values.length
}

/** A safe trace/row sessionId, or null when the value cannot be a correlation key. */
function normalizeSessionId(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > 200 || CONTROL_CHARS_RE.test(trimmed)) return null
  return trimmed
}

function normalizeLabel(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : 'unknown'
}

function normalizeLimit(limit) {
  if (limit === undefined) return DEFAULT_TRACE_LIMIT
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new TypeError(`limit must be a positive safe integer (got ${JSON.stringify(limit)})`)
  }
  return limit
}

/**
 * Normalize the trace-source coverage for `summarizeOutcomes`.
 *
 * `null` means "the caller did not supply coverage" (e.g. a hand-built join), so
 * a report can distinguish "not captured" from "captured and complete". The
 * canonical shape is `{loaded, segments: {read, available, truncated},
 * skippedLines}`; for convenience a raw `loadDecisionTraces()` result is also
 * accepted (its `traces`/`skipped` fields are read), and the returned object is
 * always a fresh copy so the summary cannot alias the loader result.
 */
function normalizeCoverage(coverage) {
  if (!coverage || typeof coverage !== 'object' || Array.isArray(coverage)) return null
  const segments = coverage.segments && typeof coverage.segments === 'object' ? coverage.segments : {}
  const loaded = Number.isSafeInteger(coverage.loaded) && coverage.loaded >= 0
    ? coverage.loaded
    : Array.isArray(coverage.traces)
      ? coverage.traces.length
      : null
  const read = Number.isSafeInteger(segments.read) && segments.read >= 0 ? segments.read : null
  const available = Number.isSafeInteger(segments.available) && segments.available >= 0 ? segments.available : null
  if (loaded === null || read === null || available === null) return null
  const skippedLines = Number.isSafeInteger(coverage.skippedLines) && coverage.skippedLines >= 0
    ? coverage.skippedLines
    : Number.isSafeInteger(coverage.skipped) && coverage.skipped >= 0
      ? coverage.skipped
      : null
  return {
    loaded,
    segments: { read, available, truncated: segments.truncated === true },
    skippedLines,
  }
}

/** Read at most `maxBytes` from the start of a file (bounded-memory segment read). */
function readBoundedText(file, maxBytes) {
  const size = statSync(file).size
  const bytes = Math.min(size, maxBytes)
  if (bytes === 0) return ''
  const descriptor = openSync(file, 'r')
  try {
    const buffer = Buffer.allocUnsafe(bytes)
    let offset = 0
    while (offset < bytes) {
      const read = readSync(descriptor, buffer, offset, bytes - offset, offset)
      if (read <= 0) break
      offset += read
    }
    return buffer.subarray(0, offset).toString('utf8')
  } finally {
    closeSync(descriptor)
  }
}

function errorDetail(error) {
  if (error && typeof error.code === 'string' && error.code) return error.code
  if (error && typeof error.message === 'string') return error.message
  return String(error)
}

/** Positive byte-cap option (per segment / overall read budget). */
function normalizeByteCap(value, label, fallback) {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${label} must be a positive safe integer (got ${JSON.stringify(value)})`)
  }
  return value
}

/**
 * Existing segments for a trace directory, oldest-first: `.9` ... `.1`, active.
 *
 * Gaps are tolerated (a missing `.7` is skipped), `.10` and above are outside
 * the bounded window and never discovered, and the active file is last so the
 * reader's segment order is chronological even when older segments have been
 * evicted by the writer's retention limit.
 */
function discoverDirectorySegments(dir) {
  const found = []
  for (let number = MAX_TRACE_SEGMENTS; number >= 1; number -= 1) {
    const file = join(dir, `${DECISIONS_FILE}.${number}`)
    if (existsSync(file)) found.push({ file, number })
  }
  const active = join(dir, DECISIONS_FILE)
  if (existsSync(active)) found.push({ file: active, number: 0 })
  return found
}

/**
 * Decide which discovered segments fit the overall read budget.
 *
 * Each segment keeps its per-segment bound (`readBytes`); `oversized` flags a
 * file whose tail the cap already drops. The overall budget is applied to the
 * NEWEST contiguous window (active, then `.1`, ...), because `limit` returns the
 * newest traces anyway: dropping old segments loses less evidence than dropping
 * the run's recent decisions. The newest segment is always read (bounded by the
 * per-segment cap) even if it alone exceeds the budget, so a tiny injected
 * budget cannot make a readable directory look empty. `truncated` makes any
 * dropped segment (or per-segment tail) explicit instead of silent.
 */
function planSegments(found, maxSegmentBytes, maxTotalBytes) {
  const descriptors = found.map((segment) => {
    let size = 0
    try {
      size = statSync(segment.file).size
    } catch {
      size = 0
    }
    return {
      ...segment,
      readBytes: Math.min(size, maxSegmentBytes),
      oversized: size > maxSegmentBytes,
    }
  })
  const selected = []
  let remaining = maxTotalBytes
  for (let index = descriptors.length - 1; index >= 0; index -= 1) {
    const segment = descriptors[index]
    if (selected.length === 0) {
      selected.unshift(segment)
      remaining -= segment.readBytes
      continue
    }
    if (segment.readBytes > remaining) break
    selected.unshift(segment)
    remaining -= segment.readBytes
  }
  return {
    selected,
    truncated: selected.length < descriptors.length || descriptors.some((segment) => segment.oversized),
  }
}

/**
 * Load persisted decision traces from a trace directory or a JSONL file.
 *
 * A directory is read oldest-first across the bounded rotation window:
 * `decisions.jsonl.9` ... `.1` (gaps tolerated, `.10` ignored) and finally the
 * active `decisions.jsonl`. A plain file is read as one segment. Each segment is
 * capped at `maxSegmentBytes` (default 1 MB) and the whole load at
 * `maxTotalBytes` (default 10 MB); when not every available segment fits, the
 * newest contiguous window is kept and the result reports
 * `segments: {read, available, truncated}` — never a silent drop. `limit` then
 * keeps the newest N valid traces.
 *
 * Malformed/torn lines and schema-invalid objects are counted in `skipped` and
 * summarized in `errors` (capped), never fatal. A missing/unreadable path or a
 * directory without any decisions file yields `ok: false` with an actionable
 * `errors` entry. The reader never writes.
 *
 * @param {{path: string, limit?: number, maxSegmentBytes?: number,
 *   maxTotalBytes?: number}} options `maxSegmentBytes`/`maxTotalBytes` are
 *   injectable caps for tests and constrained hosts; production uses the
 *   exported defaults.
 * @returns {{ok: boolean, traces: object[], skipped: number, errors: string[],
 *   path: string, segments: {read: number, available: number,
 *   truncated: boolean}}}
 */
export function loadDecisionTraces({
  path,
  limit = DEFAULT_TRACE_LIMIT,
  maxSegmentBytes = MAX_TRACE_SEGMENT_BYTES,
  maxTotalBytes = MAX_TRACE_TOTAL_BYTES,
} = {}) {
  if (typeof path !== 'string' || path.trim() === '') {
    throw new TypeError('loadDecisionTraces: path must be a non-empty string')
  }
  const maxEntries = normalizeLimit(limit)
  const segmentCap = normalizeByteCap(maxSegmentBytes, 'maxSegmentBytes', MAX_TRACE_SEGMENT_BYTES)
  const totalBudget = normalizeByteCap(maxTotalBytes, 'maxTotalBytes', MAX_TRACE_TOTAL_BYTES)
  const target = resolve(path.trim())
  const result = {
    ok: false,
    traces: [],
    skipped: 0,
    errors: [],
    path: target,
    segments: { read: 0, available: 0, truncated: false },
  }

  const pushError = (message) => {
    if (result.errors.length < MAX_REPORTED_ERRORS) result.errors.push(message)
  }
  const countSkipped = (message) => {
    result.skipped += 1
    pushError(message)
  }

  let found
  try {
    const stats = statSync(target)
    if (stats.isDirectory()) {
      found = discoverDirectorySegments(target)
      if (found.length === 0) {
        pushError(
          `no decision traces found in ${target}: expected ${DECISIONS_FILE} or a rotated ` +
            `${DECISIONS_FILE}.1 ... .${MAX_TRACE_SEGMENTS}; capture traces with --trace-dir`,
        )
        return result
      }
    } else if (stats.isFile()) {
      found = [{ file: target, number: null }]
    } else {
      pushError(`traces path is neither a file nor a directory: ${target}`)
      return result
    }
  } catch (error) {
    pushError(`traces path not found or unreadable: ${target} (${errorDetail(error)})`)
    return result
  }

  const plan = planSegments(found, segmentCap, totalBudget)
  const traces = []
  let readSegments = 0
  for (const segment of plan.selected) {
    let text
    try {
      text = readBoundedText(segment.file, segmentCap)
    } catch (error) {
      pushError(`could not read trace segment ${segment.file}: ${errorDetail(error)}`)
      continue
    }
    readSegments += 1
    const lines = text.split('\n')
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]
      if (!line.trim()) continue
      const label = `${segment.file}:${index + 1}`
      let parsed
      try {
        parsed = JSON.parse(line)
      } catch {
        countSkipped(`${label}: torn or malformed JSON line (skipped)`)
        continue
      }
      const validation = validateDecisionTrace(parsed)
      if (!validation.ok) {
        const first = validation.errors.slice(0, 3).join('; ')
        countSkipped(`${label}: invalid decision trace: ${first}`)
        continue
      }
      traces.push(validation.trace)
    }
  }

  const segments = {
    read: readSegments,
    available: found.length,
    // A segment kept but unreadable, a budget-evicted segment, or a per-segment
    // tail dropped by the cap all mean the reader did not see all available
    // bytes; say so instead of pretending the trace set is complete.
    truncated: plan.truncated || readSegments < found.length,
  }
  const newest = maxEntries >= traces.length ? traces : traces.slice(traces.length - maxEntries)
  return { ok: newest.length > 0, traces: newest, skipped: result.skipped, errors: result.errors, path: target, segments }
}

/**
 * Join attempt rows to decision traces by sessionId. Pure: inputs are untouched.
 *
 * Each row with a safe `sessionId` and exactly one matching trace becomes a copy
 * of the row with `{traceId, action, viewId, propensity, policyVersion}` attached
 * (`action` is the trace's `selectedAction`; `viewId` is its `deliveredViewId`).
 * A session with multiple traces is listed in `ambiguities` with every candidate
 * (never resolved arbitrarily); a row without a sessionId is listed in
 * `unjoined`; a row whose session has no trace increments `missingTraces`.
 * `ok` is true only when at least one row joined uniquely.
 *
 * @param {{rows: object[], traces: object[]}} input
 * @returns {{ok: boolean, joined: object[], ambiguities: object[],
 *   unjoined: object[], missingTraces: number}}
 */
export function joinAttempts({ rows, traces } = {}) {
  if (!Array.isArray(rows)) throw new TypeError('joinAttempts: rows must be an array')
  if (!Array.isArray(traces)) throw new TypeError('joinAttempts: traces must be an array')

  const bySession = new Map()
  for (const trace of traces) {
    if (!trace || typeof trace !== 'object' || Array.isArray(trace)) continue
    const sessionId = normalizeSessionId(trace.sessionId)
    if (sessionId === null) continue
    const matches = bySession.get(sessionId) ?? []
    matches.push(trace)
    bySession.set(sessionId, matches)
  }

  const joined = []
  const ambiguities = []
  const unjoined = []
  let missingTraces = 0

  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      unjoined.push(row)
      continue
    }
    const sessionId = normalizeSessionId(row.sessionId)
    if (sessionId === null) {
      unjoined.push({ ...row })
      continue
    }
    const matches = bySession.get(sessionId)
    if (!matches || matches.length === 0) {
      missingTraces += 1
      continue
    }
    if (matches.length > 1) {
      ambiguities.push({
        // Explicit marker: never resolved to a single trace, never attributed.
        ambiguous: true,
        row: { ...row },
        sessionId,
        traces: matches.map((trace) => ({
          traceId: typeof trace.traceId === 'string' ? trace.traceId : null,
          action: typeof trace.selectedAction === 'string' ? trace.selectedAction : null,
          viewId: typeof trace.deliveredViewId === 'string' ? trace.deliveredViewId : null,
          createdAt: typeof trace.createdAt === 'string' ? trace.createdAt : null,
        })),
      })
      continue
    }
    const trace = matches[0]
    joined.push({
      ...row,
      traceId: typeof trace.traceId === 'string' ? trace.traceId : null,
      action: typeof trace.selectedAction === 'string' ? trace.selectedAction : null,
      viewId: typeof trace.deliveredViewId === 'string' ? trace.deliveredViewId : null,
      propensity: typeof trace.propensity === 'number' ? trace.propensity : null,
      policyVersion: typeof trace.policyVersion === 'string' ? trace.policyVersion : null,
    })
  }

  return { ok: joined.length > 0, joined, ambiguities, unjoined, missingTraces }
}

/**
 * Group joined attempt rows by arm -> recorded action.
 *
 * `rows` is the full report.rows array (for the totals); `joined` is the result
 * object of `joinAttempts` (or just its joined array). Per group:
 *   n            joined attempt rows in the group
 *   success      rows with passed === true
 *   successRate  success / n (0..1, 4 decimals; null for an empty group)
 *   avgAttempts  mean `attempt` number over rows that carry one (2 decimals)
 *   avgTokens    mean row tokens over rows that carry one (1 decimal)
 *   avgCost      mean row cost over rows that carry one (6 decimals)
 *   avgDurationMs mean row duration over rows that carry one (1 decimal)
 * Missing values are excluded from that average and named in the group `notes`.
 * Groups sort by arm then action (then view when `byView`), and all numbers are
 * rounded deterministically.
 *
 * `byView` is opt-in: the persisted trace has no delivery-mode field, so the
 * only defensible split is whether a MemoryView was delivered (`view`) or not
 * (`none`); the group carries `view` only then.
 *
 * `coverage` is optional trace-source coverage from `loadDecisionTraces`
 * (`{loaded, segments: {read, available, truncated}, skippedLines}`); when
 * supplied it is echoed additively as `traces` so a report states how complete
 * the trace set was. It never changes grouping, join semantics or caveats.
 *
 * The returned `caveats` and `counterfactual: false` are not decoration: the
 * groups are observational (see the module header) and must never be reported as
 * treatment effects.
 *
 * @param {{rows: object[], joined: object[]|object, byView?: boolean,
 *   coverage?: object}} input
 */
export function summarizeOutcomes({ rows, joined, byView = false, coverage = null } = {}) {
  if (!Array.isArray(rows)) throw new TypeError('summarizeOutcomes: rows must be an array')

  let joinedRows
  let unjoinedCount = 0
  let ambiguousCount = 0
  let missingTraces = 0
  if (Array.isArray(joined)) {
    joinedRows = joined
  } else if (joined && typeof joined === 'object' && Array.isArray(joined.joined)) {
    joinedRows = joined.joined
    unjoinedCount = Array.isArray(joined.unjoined) ? joined.unjoined.length : 0
    ambiguousCount = Array.isArray(joined.ambiguities) ? joined.ambiguities.length : 0
    missingTraces = Number.isInteger(joined.missingTraces) ? joined.missingTraces : 0
  } else {
    throw new TypeError('summarizeOutcomes: joined must be a joinAttempts() result object (or its joined array)')
  }

  const useView = byView === true
  const groupsByKey = new Map()

  for (const row of joinedRows) {
    if (!row || typeof row !== 'object') continue
    const arm = normalizeLabel(row.arm)
    const action = normalizeLabel(row.action)
    const view = useView ? (typeof row.viewId === 'string' && row.viewId !== '' ? 'view' : 'none') : null
    const key = JSON.stringify([arm, action, view])
    let group = groupsByKey.get(key)
    if (!group) {
      group = { arm, action, view, rows: [] }
      if (!useView) delete group.view
      groupsByKey.set(key, group)
    }
    group.rows.push(row)
  }

  const groups = []
  for (const group of groupsByKey.values()) {
    const groupRows = group.rows
    const attempts = []
    const tokens = []
    const costs = []
    const durations = []
    let success = 0
    for (const row of groupRows) {
      if (row.passed === true) success += 1
      if (typeof row.attempt === 'number' && Number.isFinite(row.attempt)) attempts.push(row.attempt)
      if (typeof row.tokens === 'number' && Number.isFinite(row.tokens)) tokens.push(row.tokens)
      if (typeof row.cost === 'number' && Number.isFinite(row.cost)) costs.push(row.cost)
      if (typeof row.durationMs === 'number' && Number.isFinite(row.durationMs)) durations.push(row.durationMs)
    }
    const n = groupRows.length
    const notes = []
    if (attempts.length < n) notes.push(`${n - attempts.length} row(s) carry no attempt number; avgAttempts excludes them`)
    if (tokens.length < n) notes.push(`${n - tokens.length} row(s) carry no token count; avgTokens excludes them`)
    if (costs.length < n) notes.push(`${n - costs.length} row(s) carry no cost; avgCost excludes them`)
    if (durations.length < n) notes.push(`${n - durations.length} row(s) carry no duration; avgDurationMs excludes them`)
    const metrics = {
      arm: group.arm,
      action: group.action,
      n,
      success,
      successRate: n > 0 ? round(success / n, 4) : null,
      avgAttempts: round(mean(attempts), 2),
      avgTokens: round(mean(tokens), 1),
      avgCost: round(mean(costs), 6),
      avgDurationMs: round(mean(durations), 1),
      notes,
    }
    if (useView) metrics.view = group.view
    groups.push(metrics)
  }

  const compare = (left, right) =>
    left < right ? -1 : left > right ? 1 : 0
  groups.sort(
    (a, b) =>
      compare(a.arm, b.arm) ||
      compare(a.action, b.action) ||
      compare(a.view ?? '', b.view ?? ''),
  )

  let totalSuccess = 0
  for (const row of joinedRows) if (row && row.passed === true) totalSuccess += 1
  const arms = new Set()
  for (const row of joinedRows) if (row && typeof row.arm === 'string' && row.arm.trim()) arms.add(row.arm.trim())

  const totals = {
    rows: rows.length,
    joined: joinedRows.length,
    groups: groups.length,
    arms: arms.size,
    success: totalSuccess,
    successRate: joinedRows.length > 0 ? round(totalSuccess / joinedRows.length, 4) : null,
  }
  const unmatched = {
    unjoined: unjoinedCount,
    ambiguous: ambiguousCount,
    missingTraces,
  }

  const notes = []
  if (unjoinedCount > 0) {
    notes.push(
      `${unjoinedCount} attempt row(s) have no usable sessionId and are unjoined; ` +
        'capture traces with --trace-dir and the openai-compatible agent to join them',
    )
  }
  if (ambiguousCount > 0) {
    notes.push(
      `${ambiguousCount} row(s) have an ambiguous sessionId (more than one decision trace); ` +
        'they are listed in ambiguities and excluded from the groups, never attributed arbitrarily',
    )
  }
  if (missingTraces > 0) {
    notes.push(`${missingTraces} row(s) carry a sessionId with no matching decision trace`)
  }
  notes.push('group labels are observed governor actions, not randomized assignments; never read them as causal')

  return {
    schema: OUTCOMES_SCHEMA,
    byView: useView,
    // Additive coverage: null when the caller did not pass loader coverage.
    traces: normalizeCoverage(coverage),
    groups,
    totals,
    unmatched,
    notes,
    caveats: CAVEATS.map((caveat) => ({ ...caveat })),
    counterfactual: false,
  }
}

/**
 * Cross-check the loaded decision traces against recorded memory-view journal
 * rows (optional `--journal`).
 *
 * Read-only: the journal reader tails the file with its own row/byte bounds and
 * keeps only validated `memory_view` rows; this helper then asks it to classify
 * each loaded trace as matched / missing / sessionMismatch / unverifiable and to
 * count duplicate view rows. Only aggregate counts are returned and warned on,
 * never trace/view/session ids or journal text.
 *
 * A supplied journal that cannot be read is an actionable CLI error (the flag
 * promised a cross-check that could not run). A readable journal with zero
 * `memory_view` rows is reported as an empty audit (`0/0`) with a warning: the
 * journal is legitimate local bookkeeping that may be disabled or rotated, so an
 * empty file is not proof of anything and must not be dressed up as coverage.
 *
 * @param {{traces: object[], journalPath: string, warn: Function}} options
 * @returns {{checked: number, matched: number, missing: number,
 *   sessionMismatch: number, unverifiable: number, duplicateViews: number}}
 */
function auditViewIntegrity({ traces, journalPath, warn }) {
  const journal = readMemoryViewRows({ path: journalPath })
  if (!journal.ok) {
    const detail = journal.errors.length > 0 ? journal.errors.join('; ') : 'journal is not readable'
    throw new Error(
      `could not read --journal ${resolve(journalPath)}: ${detail} ` +
        '(the tuner journal may be disabled, rotated, or never written)',
    )
  }
  const zero = {
    checked: 0,
    matched: 0,
    missing: 0,
    sessionMismatch: 0,
    unverifiable: 0,
    duplicateViews: 0,
  }
  if (journal.rows.length === 0) {
    warn(
      'the journal loaded but contains 0 memory_view rows; the trace↔view cross-check has ' +
        'nothing to compare (journal may be disabled, rotated, or not flushed)',
    )
    return zero
  }
  const audit = auditTracesAgainstViews({ traces, viewRows: journal.rows })
  const viewIntegrity = {
    checked: audit.checked,
    matched: audit.matched,
    missing: audit.missing,
    sessionMismatch: audit.sessionMismatch,
    unverifiable: audit.unverifiable,
    duplicateViews: audit.duplicateViews,
  }
  if (viewIntegrity.missing > 0) {
    warn(
      `${viewIntegrity.missing} trace(s) have no matching memory_view journal row ` +
        '(journal may be disabled, rotated, or not flushed; this is coverage, not tampering evidence)',
    )
  }
  if (viewIntegrity.sessionMismatch > 0) {
    warn(
      `${viewIntegrity.sessionMismatch} trace(s) name a view recorded under a different session ` +
        '(journal may be rotated/truncated; this is coverage, not tampering evidence)',
    )
  }
  if (viewIntegrity.duplicateViews > 0) {
    warn(
      `${viewIntegrity.duplicateViews} trace(s) match more than one memory_view row ` +
        '(duplicate view ids in the journal tail)',
    )
  }
  return viewIntegrity
}

/**
 * Render the human-readable outcome table (deterministic, platform-independent).
 *
 * The text always states the observational caveats and `counterfactual: false`
 * so a copied fragment cannot be mistaken for a causal result.
 *
 * @param {object} result object produced by the CLI (see `main`)
 * @returns {string}
 */
export function formatOutcomesText(result) {
  const lines = []
  lines.push('eval outcomes join (observational only — not causal)')
  lines.push(`  report: ${result.report.path} (${result.report.rows} attempt row(s))`)
  const coverage = result.coverage ?? (result.traces ? {
    loaded: result.traces.loaded,
    segments: result.traces.segments,
    skippedLines: result.traces.skipped,
  } : null)
  const segmentText = coverage && coverage.segments
    ? `, segments ${coverage.segments.read}/${coverage.segments.available} read` +
      `${coverage.segments.truncated ? ' (TRUNCATED)' : ''}`
    : ''
  lines.push(
    `  traces: ${result.traces.path} (${result.traces.loaded} trace(s) loaded, ` +
      `${result.traces.skipped} skipped${segmentText})`,
  )
  if (result.viewIntegrity) {
    const views = result.viewIntegrity
    let viewLine = `  views verified ${views.matched}/${views.checked} (missing ${views.missing}, ` +
      `session mismatch ${views.sessionMismatch}, unverifiable ${views.unverifiable})`
    if (views.duplicateViews > 0) viewLine += ` · duplicate views ${views.duplicateViews}`
    lines.push(viewLine)
  }
  lines.push(
    `  join: ${result.join.joined} joined · ${result.join.ambiguities} ambiguous · ` +
      `${result.join.unjoined} without sessionId · ${result.join.missingTraces} missing trace(s)`,
  )
  lines.push(`  totals: ${result.totals.success}/${result.totals.joined} successful joined row(s) · ` +
    `${result.totals.groups} arm/action group(s)`)
  lines.push('')
  if (result.groups.length === 0) {
    lines.push('  (no groups: no attempt row joined to a unique decision trace)')
  } else {
    const headers = ['arm', 'action', 'n', 'success', 'rate', 'attempts', 'tokens', 'cost', 'duration']
    const rows = result.groups.map((group) => [
      group.arm,
      group.action,
      String(group.n),
      String(group.success),
      group.successRate === null ? 'n/a' : group.successRate.toFixed(3),
      group.avgAttempts === null ? 'n/a' : group.avgAttempts.toFixed(2),
      group.avgTokens === null ? 'n/a' : group.avgTokens.toFixed(1),
      group.avgCost === null ? 'n/a' : group.avgCost.toFixed(6),
      group.avgDurationMs === null ? 'n/a' : group.avgDurationMs.toFixed(1),
    ])
    const widths = headers.map((header, column) =>
      Math.max(header.length, ...rows.map((row) => row[column].length)),
    )
    const render = (row) =>
      row.map((cell, column) => (column === 0 ? cell.padEnd(widths[column]) : cell.padStart(widths[column]))).join('  ')
    lines.push(render(headers))
    lines.push(render(widths.map((width) => '-'.repeat(width))))
    for (const row of rows) lines.push(render(row))
  }
  if (result.notes.length > 0) {
    lines.push('')
    lines.push('notes:')
    for (const note of result.notes) lines.push(`  - ${note}`)
  }
  lines.push('')
  lines.push(`caveats: ${result.caveats.map((caveat) => caveat.code).join(', ')} · counterfactual: false`)
  for (const caveat of result.caveats) {
    const text = CAVEAT_TEXT[caveat.code]
    if (text) lines.push(`  - ${caveat.code}: ${text}`)
  }
  return lines.join('\n')
}

const USAGE = `Usage: node eval/outcomes.mjs --report <report.json> [--traces <dir|file>] [options]

Join eval attempt rows (report.rows[].sessionId) to governor decision traces
(decisions.jsonl plus rotated decisions.jsonl.1 ... .9) and summarize outcomes by
arm and the action the governor recorded. Observational only: no counterfactual
claim. The loader reads a bounded segment window and reports coverage
(segments read/available, truncated) with the result.

Options:
  --report <file>   eval report written by \`eval/ab.mjs --report\` (required)
  --traces <path>   trace directory (decisions.jsonl + rotated .1 ... .9) or one
                    JSONL file; defaults to the report's trace.dir metadata
  --journal <path>  optional tuner journal (tuner.jsonl) to cross-check loaded
                    decision traces against recorded memory_view rows; adds
                    aggregate viewIntegrity coverage only (read-only)
  --out <file>      write the JSON result to this file
  --json            print the JSON result instead of the text table
  --limit <n>       newest N valid traces to read (default ${DEFAULT_TRACE_LIMIT})
  --help, -h        show this help

Exit codes: 0 = joined and summarized (with any view-integrity warnings); 1 =
unreadable/invalid inputs (including an unreadable --journal), a report without
session-bearing rows, or a report whose sessions match no trace. The --journal
cross-check compares two local record-only sources: a missing/mismatched view
row can mean the journal was disabled, rotated, or not flushed, and a match is
not backend proof of delivery.

Capture traces for an eval run with:
  node eval/ab.mjs --tasks <tasks.json> --arms <arms> --primary A:B \\
    --trace-dir <dir> --report <report.json>
  (the openai-compatible agent preset is required for an in-process session id)`

const VALUE_FLAGS = new Map([
  ['--report', 'report'],
  ['--traces', 'traces'],
  ['--journal', 'journal'],
  ['--out', 'out'],
  ['--limit', 'limit'],
])

/**
 * Parse CLI argv. Throws `Error` with an actionable message on usage errors; the
 * caller prints it with the usage hint and exits 1.
 */
function parseArgs(argv) {
  const parsed = { help: false, report: null, traces: null, journal: null, out: null, json: false, limit: undefined }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      parsed.help = true
      continue
    }
    if (arg === '--json') {
      if (parsed.json) throw new Error('--json was given more than once')
      parsed.json = true
      continue
    }
    const key = VALUE_FLAGS.get(arg)
    if (key) {
      if (parsed[key] !== null && parsed[key] !== undefined) throw new Error(`${arg} was given more than once`)
      const value = argv[index + 1]
      if (value === undefined) throw new Error(`${arg} requires a value`)
      parsed[key] = value
      index += 1
      continue
    }
    if (arg.startsWith('-')) throw new Error(`unknown option ${JSON.stringify(arg)}`)
    throw new Error(`unexpected argument ${JSON.stringify(arg)}`)
  }
  if (parsed.limit !== undefined && parsed.limit !== null) {
    if (!/^\d+$/.test(String(parsed.limit).trim()) || Number(parsed.limit) < 1) {
      throw new Error(`--limit must be a positive integer (got ${JSON.stringify(parsed.limit)})`)
    }
    parsed.limit = Number(parsed.limit)
  }
  return parsed
}

function readReportFile(reportPath) {
  let text
  try {
    text = readFileSync(reportPath, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') throw new Error(`report not found: ${reportPath}`)
    throw new Error(`report is not readable: ${reportPath} (${errorDetail(error)})`)
  }
  let report
  try {
    report = JSON.parse(text)
  } catch (error) {
    throw new Error(`report is not valid JSON: ${reportPath} (${errorDetail(error)})`)
  }
  if (!report || typeof report !== 'object' || Array.isArray(report) || !Array.isArray(report.rows)) {
    throw new Error(`report has no rows array: ${reportPath} (expected a report written by eval/ab.mjs --report)`)
  }
  if (report.rows.length === 0) throw new Error(`report has no attempt rows: ${reportPath}`)
  return report
}

/** `report.trace.dir` when the report records a capture directory, else null. */
function traceDirFromReport(report, reportPath) {
  const trace = report && typeof report === 'object' ? report.trace : null
  if (!trace || typeof trace !== 'object' || Array.isArray(trace)) return null
  if (typeof trace.dir !== 'string' || trace.dir.trim() === '') return null
  const dir = trace.dir.trim()
  return isAbsolute(dir) ? resolve(dir) : resolve(dirname(reportPath), dir)
}

function writeOutFile(outPath, result) {
  try {
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8')
  } catch (error) {
    throw new Error(`could not write --out file ${outPath}: ${errorDetail(error)}`)
  }
}

/**
 * Join one report to one trace source and build the CLI result object.
 * Pure except for reading the inputs; returns the object printed/`--out` written.
 *
 * @param {{reportPath: string, tracesPath: string|null,
 *   journalPath?: string|null, limit: number, io?: {warn: Function}}} options
 */
function runJoin({ reportPath, tracesPath, journalPath = null, limit, io = {} }) {
  const warn = typeof io.warn === 'function' ? io.warn : () => {}
  const resolvedReport = resolve(reportPath)
  const report = readReportFile(resolvedReport)
  const rows = report.rows

  const rowsWithSession = rows.filter((row) => normalizeSessionId(row && row.sessionId) !== null).length
  const journalRequested = journalPath !== null && journalPath !== undefined
  const noSessionMessage =
    'no attempt rows carry a sessionId; capture traces with --trace-dir and the openai-compatible agent'
  if (rowsWithSession === 0 && !journalRequested) throw new Error(noSessionMessage)

  const resolvedTraces = tracesPath === null || tracesPath === undefined ? traceDirFromReport(report, resolvedReport) : resolve(tracesPath)
  if (!resolvedTraces) {
    throw new Error(
      'no --traces path given and the report has no trace.dir; pass --traces <dir|file> ' +
        '(capture traces with --trace-dir)',
    )
  }

  const loaded = loadDecisionTraces({ path: resolvedTraces, limit })
  if (loaded.skipped > 0) {
    warn(`skipped ${loaded.skipped} malformed or invalid trace entr${loaded.skipped === 1 ? 'y' : 'ies'}`)
  }
  if (loaded.segments.truncated) {
    warn(
      `trace reading was truncated: read ${loaded.segments.read} of ${loaded.segments.available} ` +
        'segment(s); some older decision traces may be missing (see coverage in the report)',
    )
  }
  if (loaded.traces.length === 0) {
    const detail = loaded.errors.length > 0 ? loaded.errors.join('; ') : 'no valid decision traces found'
    throw new Error(`could not load decision traces from ${loaded.path}: ${detail}`)
  }

  // Optional read-only cross-check of the traces actually loaded for the join
  // against the journal's recorded memory_view rows. Aggregate counts only.
  const viewIntegrity = journalRequested
    ? auditViewIntegrity({ traces: loaded.traces, journalPath, warn })
    : null
  // With --journal we deliberately audit the loaded traces even when the report
  // has no session-id rows (the audit then runs on the trace side only), and only
  // afterwards report the join-level capture problem.
  if (rowsWithSession === 0) throw new Error(noSessionMessage)

  const joinResult = joinAttempts({ rows, traces: loaded.traces })
  if (!joinResult.ok) {
    throw new Error(
      `no attempt rows matched a decision trace (rows with sessionId: ${rowsWithSession}, ` +
        `traces loaded: ${loaded.traces.length}, missing traces: ${joinResult.missingTraces}, ` +
        `ambiguous sessions: ${joinResult.ambiguities.length}); ` +
        "check that --traces points at the run's --trace-dir",
    )
  }
  if (joinResult.unjoined.length > 0) {
    warn(
      `${joinResult.unjoined.length} attempt row(s) have no usable sessionId and are unjoined ` +
        '(not dropped from totals)',
    )
  }
  if (joinResult.ambiguities.length > 0) {
    warn(
      `${joinResult.ambiguities.length} row(s) have ambiguous sessionId trace matches; ` +
        'they are listed but excluded from the groups',
    )
  }

  // Loader coverage is echoed in the summary under `traces` and in the CLI
  // result under `coverage`, so a reader can tell a complete trace set from a
  // budget-truncated one without inspecting the reader.
  const coverage = {
    loaded: loaded.traces.length,
    segments: { ...loaded.segments },
    skippedLines: loaded.skipped,
  }
  const summary = summarizeOutcomes({ rows, joined: joinResult, coverage })
  return {
    schema: OUTCOMES_SCHEMA,
    report: { path: resolvedReport, rows: rows.length },
    traces: {
      path: loaded.path,
      loaded: loaded.traces.length,
      skipped: loaded.skipped,
      errors: loaded.errors.slice(),
      segments: { ...loaded.segments },
    },
    coverage: summary.traces,
    viewIntegrity,
    limit,
    join: {
      joined: joinResult.joined.length,
      ambiguities: joinResult.ambiguities.length,
      unjoined: joinResult.unjoined.length,
      missingTraces: joinResult.missingTraces,
    },
    totals: summary.totals,
    unmatched: summary.unmatched,
    groups: summary.groups,
    notes: summary.notes,
    caveats: summary.caveats,
    counterfactual: summary.counterfactual,
  }
}

/**
 * CLI entry point. Returns the process exit code (0 success, 1 failure) and
 * never throws; importing this module has no side effects.
 *
 * @param {string[]} [argv] defaults to process.argv.slice(2)
 * @param {{stdout?: Function, stderr?: Function}} [io] injectable streams for tests
 * @returns {number}
 */
export function main(argv = process.argv.slice(2), io = {}) {
  const stdout = typeof io.stdout === 'function' ? io.stdout : (text) => process.stdout.write(text)
  const stderr = typeof io.stderr === 'function' ? io.stderr : (text) => process.stderr.write(text)

  let args
  try {
    args = parseArgs(argv)
  } catch (error) {
    stderr(`outcomes: ${error.message}\n`)
    stderr('Run `node eval/outcomes.mjs --help` for usage.\n')
    return 1
  }
  if (args.help) {
    stdout(`${USAGE}\n`)
    return 0
  }
  if (!args.report) {
    stderr('outcomes: --report <report.json> is required\n')
    stderr('Run `node eval/outcomes.mjs --help` for usage.\n')
    return 1
  }

  let result
  try {
    result = runJoin({
      reportPath: args.report,
      tracesPath: args.traces,
      journalPath: args.journal,
      limit: args.limit === undefined ? DEFAULT_TRACE_LIMIT : args.limit,
      io: { warn: (message) => stderr(`outcomes: warning: ${message}\n`) },
    })
  } catch (error) {
    stderr(`outcomes: ${error && error.message ? error.message : String(error)}\n`)
    return 1
  }

  if (args.out) {
    try {
      writeOutFile(resolve(args.out), result)
    } catch (error) {
      stderr(`outcomes: ${error.message}\n`)
      return 1
    }
  }
  if (args.json) stdout(`${JSON.stringify(result, null, 2)}\n`)
  else stdout(`${formatOutcomesText(result)}\n`)
  return 0
}

function canonicalPath(value) {
  try {
    return resolve(realpathSync.native(value))
  } catch {
    return resolve(value)
  }
}

function invokedDirectly() {
  if (!process.argv[1]) return false
  const self = canonicalPath(fileURLToPath(import.meta.url))
  const script = canonicalPath(process.argv[1])
  return process.platform === 'win32' ? self.toLowerCase() === script.toLowerCase() : self === script
}

// Importing the module (tests, another script) must have no side effects; only a
// direct `node eval/outcomes.mjs` invocation runs the CLI.
if (invokedDirectly()) {
  try {
    process.exitCode = main()
  } catch (error) {
    process.stderr.write(`outcomes: ${error && error.message ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}

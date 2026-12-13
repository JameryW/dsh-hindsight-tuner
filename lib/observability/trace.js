/**
 * Memory decision trace: one content-free record per governed turn.
 *
 * The journal answers "what did the governor do"; a decision trace answers "why
 * did it do it, with what inputs, and for how many tokens" in a schema an
 * offline evaluator can join. This module is the foundation for attribution: the
 * plugin records the deterministic decision it took, and a later evaluation step
 * can attach an outcome by `traceId`/`sessionId`.
 *
 * ── What is deliberately NOT stored ─────────────────────────────────────────
 * A trace must never contain conversation text, prompt bodies, recalled page
 * content, or credentials. Validation is strict and allowlist-based: unknown
 * keys are rejected, `contextFeatures` values must be finite numbers, and
 * text-bearing key names (`renderedText`, `prompt`, `content`, `apiToken`, ...)
 * are rejected wherever they appear. The delivered text lives only in the
 * in-memory view registry (`lib/governor/view-registry.js`).
 *
 * ── Outcome correlation ─────────────────────────────────────────────────────
 * `outcome` is always null here: the plugin observes the *pre-step* of a turn,
 * never whether the agent's task succeeded. `joinOutcome(trace, outcome)` is a
 * pure helper for an offline evaluator that has a task result and wants to
 * attach it; a joined object is intentionally NOT writable to this file (the
 * persisted schema keeps `outcome` null so a trace can never grow post-hoc
 * evidence inside the plugin's own store).
 *
 * ── Write path and retention ────────────────────────────────────────────────
 * Buffered append to `<dir>/decisions.jsonl` with a 250 ms unref'd timer and a
 * hard flush when the buffer fills. At ~1 MB (`maxBytes`) the active file is
 * rotated into a numbered segment (`.1`, `.2`, …, `.maxSegments`) so a long
 * experiment keeps its decision evidence instead of discarding it on the first
 * rotation. `maxSegments` defaults to 5 (`DEFAULT_TRACE_MAX_SEGMENTS`) and is
 * clamped to 1..10 (`MAX_TRACE_SEGMENTS`), so retention is bounded at roughly
 * `maxSegments × maxBytes` (about 5 MB by default) — a disk cap, not an
 * archive. `read({limit})` reads the segments oldest-first and returns the
 * newest `limit` rows under a bounded byte budget.
 *
 * Rotation is best-effort per step: a failed rename is skipped, the active file
 * keeps growing, and the next flush retries. A crash between the unlink and the
 * rename of a segment can lose that one older segment (never the rows already
 * acknowledged in the active file); a torn line at a segment tail is ignored by
 * readers. Every rotation/flush failure is swallowed and reported through the
 * optional `onError` hook: recording a trace must never throw on the pre-step
 * path, and a full disk must not break an agent turn.
 * `settings.decisionTrace === false` or `HINDSIGHT_TUNER_DECISION_TRACE=0`
 * disables recording entirely. Tests can point the writer at a scratch directory
 * with `HINDSIGHT_TUNER_TRACE_DIR` (the directory that contains
 * `decisions.jsonl`).
 */

import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
} from 'node:fs'
import { join } from 'node:path'
import { tunerDir } from '../config-file.js'

/** Schema tag written with every trace; bump on breaking field changes. */
export const DECISION_TRACE_SCHEMA = 'dsh-hindsight-tuner/memory-decision-trace@1'

/**
 * The governor policy this trace was produced by. The policy is deterministic
 * (rule/tier based), so a trace alone cannot explain counterfactual arms.
 */
export const POLICY_VERSION = 'dsh-hindsight-tuner/policy@1'

/**
 * The fixed action vocabulary, in canonical order.
 *
 * `availableActions` always carries this whole list: the governor's policy is
 * deterministic today, so every action is *available* in the schema's sense even
 * though only one is selected. Keeping the list stable lets an offline learner
 * read the action space from old traces instead of a changelog.
 */
export const DECISION_ACTIONS = Object.freeze([
  'reentry',
  'inject-view',
  'inject-delta',
  'skip-repeat',
  'inject-full',
  'none',
])

/** File name inside the trace directory. */
export const DECISIONS_FILE = 'decisions.jsonl'
/** Rotation threshold (~1 MB), matching the tuner journal's order of magnitude. */
export const DEFAULT_TRACE_MAX_BYTES = 1_000_000
/** Rotated segments kept by default; total retention is ~maxSegments × maxBytes. */
export const DEFAULT_TRACE_MAX_SEGMENTS = 5
/** Hard cap on rotated segments so retention and reader cost stay bounded. */
export const MAX_TRACE_SEGMENTS = 10
/** Delay before a buffered trace reaches disk. */
export const DEFAULT_TRACE_FLUSH_MS = 250
/** Hard cap on buffered traces; bounded memory on a path that must not block. */
export const DEFAULT_TRACE_MAX_PENDING = 100

const MAX_CONTEXT_FEATURES = 32
const MAX_AVAILABLE_ACTIONS = 16
const MAX_CONTEXT_KEY_CHARS = 64
const MAX_PROJECT_ID_CHARS = 200
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const ACTION_RE = /^[a-z][a-z0-9-]{0,63}$/
const FEATURE_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/
const BASE_SHA_RE = /^[0-9a-f]{7,64}$/i
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/
const SNAPSHOT_ID_RE = /^[^\s]{1,200}:snapshot:\d{1,12}$/

/** Top-level keys a persisted trace may carry. Anything else is rejected. */
const TRACE_KEYS = new Set([
  'traceId',
  'sessionId',
  'projectId',
  'baseSha',
  'contextFeatures',
  'availableActions',
  'selectedAction',
  'propensity',
  'policyVersion',
  'snapshotId',
  'deliveredViewId',
  'retrievalLatencyMs',
  'injectedTokens',
  'totalInputTokens',
  'totalOutputTokens',
  'cachedTokens',
  'outcome',
  'createdAt',
])

const REQUIRED_TRACE_KEYS = Object.freeze([
  'traceId',
  'sessionId',
  'contextFeatures',
  'availableActions',
  'selectedAction',
  'propensity',
  'policyVersion',
  'retrievalLatencyMs',
  'injectedTokens',
  'createdAt',
])

/**
 * Key names that mean "conversation text / credential". Rejected in
 * `contextFeatures` (and as top-level unknown keys, which the allowlist already
 * rejects) so a well-meaning caller cannot smuggle a prompt into a numeric
 * feature slot.
 */
const FORBIDDEN_KEY_RE = /^(?:rendered|render|prompt|content|contents|text|body|message|messages|conversation|conversations|transcript|transcripts|response|completion|code|source|sources|api[_-]?token|api[_-]?key|secret|secrets|password|passwd|token|tokens|cookie|cookies|authorization|credential|credentials)s?$/i

const SECRET_KEY_VALUE_RE = /\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/
const BEARER_SECRET_RE = /\bBearer\s+[A-Za-z0-9._~+/-]{16,}/i

const OUTCOME_KEYS = new Set(['success', 'attempts', 'totalCost', 'wallTimeMs', 'validatorResultId'])

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isFiniteNonNegative(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function isSafeString(value, max) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= max
    && !CONTROL_CHARS_RE.test(value)
}

function isForbiddenKey(key) {
  return FORBIDDEN_KEY_RE.test(key)
}

function looksLikeSecret(value) {
  if (value.length < 15) return false
  return SECRET_KEY_VALUE_RE.test(value) || BEARER_SECRET_RE.test(value)
}

function checkSafeString(errors, label, value, max, { required = false } = {}) {
  if (value === undefined) {
    if (required) errors.push(`${label} is required`)
    return
  }
  if (!isSafeString(value, max)) {
    errors.push(`${label} must be a non-empty string up to ${max} characters without control characters`)
    return
  }
  if (looksLikeSecret(value)) errors.push(`${label} must not contain a credential`)
}

function checkFiniteNumber(errors, label, value, { required = false, max = Infinity } = {}) {
  if (value === undefined) {
    if (required) errors.push(`${label} is required`)
    return
  }
  if (!isFiniteNonNegative(value)) {
    errors.push(`${label} must be a finite number >= 0`)
    return
  }
  if (value > max) errors.push(`${label} must be <= ${max}`)
}

/**
 * Validate one MemoryDecisionTrace without mutating it.
 *
 * Returns `{ ok: true, trace }` or `{ ok: false, errors }`. Strict on purpose:
 * this object is read by future learners, so a typo'd feature key or an
 * accidental prompt field must fail loudly at the boundary rather than become
 * silently useless training data.
 */
export function validateDecisionTrace(value) {
  const errors = []
  if (!isPlainObject(value)) {
    return { ok: false, errors: ['trace must be a plain object'] }
  }
  for (const key of Object.keys(value)) {
    if (!TRACE_KEYS.has(key)) {
      errors.push(isForbiddenKey(key)
        ? `unknown key "${key}" (a trace must never store conversation text or credentials)`
        : `unknown key "${key}"`)
    }
  }
  for (const key of REQUIRED_TRACE_KEYS) {
    if (!(key in value) || value[key] === undefined) errors.push(`${key} is required`)
  }

  if (value.traceId !== undefined && !UUID_RE.test(String(value.traceId))) {
    errors.push('traceId must be a uuid')
  }
  checkSafeString(errors, 'sessionId', value.sessionId, 200)
  checkSafeString(errors, 'projectId', value.projectId, MAX_PROJECT_ID_CHARS)
  if (value.baseSha !== undefined) {
    if (typeof value.baseSha !== 'string' || !BASE_SHA_RE.test(value.baseSha)) {
      errors.push('baseSha must be a 7..64 character hex commit sha')
    }
  }

  if (value.contextFeatures !== undefined) {
    if (!isPlainObject(value.contextFeatures)) {
      errors.push('contextFeatures must be a plain object of numbers')
    } else {
      const keys = Object.keys(value.contextFeatures)
      if (keys.length > MAX_CONTEXT_FEATURES) {
        errors.push(`contextFeatures must have at most ${MAX_CONTEXT_FEATURES} entries`)
      }
      for (const key of keys) {
        if (isForbiddenKey(key)) {
          errors.push(`contextFeatures.${key} is not allowed (a trace must never store conversation text or credentials)`)
          continue
        }
        if (!FEATURE_KEY_RE.test(key) || key.length > MAX_CONTEXT_KEY_CHARS) {
          errors.push(`contextFeatures key "${key}" must match ${FEATURE_KEY_RE}`)
          continue
        }
        const feature = value.contextFeatures[key]
        if (typeof feature !== 'number' || !Number.isFinite(feature)) {
          errors.push(`contextFeatures.${key} must be a finite number`)
        }
      }
    }
  }

  const actions = value.availableActions
  if (actions !== undefined) {
    if (!Array.isArray(actions) || actions.length === 0) {
      errors.push('availableActions must be a non-empty array of action strings')
    } else if (actions.length > MAX_AVAILABLE_ACTIONS) {
      errors.push(`availableActions must have at most ${MAX_AVAILABLE_ACTIONS} entries`)
    } else {
      for (let index = 0; index < actions.length; index += 1) {
        const action = actions[index]
        if (typeof action !== 'string' || !ACTION_RE.test(action)) {
          errors.push(`availableActions[${index}] must match ${ACTION_RE}`)
          continue
        }
        if (actions.indexOf(action) !== index) errors.push(`availableActions[${index}] repeats "${action}"`)
      }
    }
  }
  if (value.selectedAction !== undefined) {
    if (typeof value.selectedAction !== 'string' || !ACTION_RE.test(value.selectedAction)) {
      errors.push('selectedAction must be an action string')
    } else if (Array.isArray(actions) && !actions.includes(value.selectedAction)) {
      errors.push('selectedAction must be one of availableActions')
    }
  }

  if (value.propensity !== undefined) {
    if (typeof value.propensity !== 'number' || !Number.isFinite(value.propensity) || value.propensity < 0 || value.propensity > 1) {
      errors.push('propensity must be a finite number in [0, 1]')
    }
  }
  checkSafeString(errors, 'policyVersion', value.policyVersion, 100)
  if (value.snapshotId !== undefined) {
    if (typeof value.snapshotId !== 'string' || !SNAPSHOT_ID_RE.test(value.snapshotId)) {
      errors.push('snapshotId must look like "<sessionId>:snapshot:<n>"')
    } else if (looksLikeSecret(value.snapshotId)) {
      errors.push('snapshotId must not contain a credential')
    }
  }
  if (value.deliveredViewId !== undefined && (typeof value.deliveredViewId !== 'string' || !UUID_RE.test(value.deliveredViewId))) {
    errors.push('deliveredViewId must be a uuid')
  }
  checkFiniteNumber(errors, 'retrievalLatencyMs', value.retrievalLatencyMs, { max: 3_600_000 })
  checkFiniteNumber(errors, 'injectedTokens', value.injectedTokens, { max: 2_000_000 })
  checkFiniteNumber(errors, 'totalInputTokens', value.totalInputTokens, { max: 100_000_000 })
  checkFiniteNumber(errors, 'totalOutputTokens', value.totalOutputTokens, { max: 100_000_000 })
  checkFiniteNumber(errors, 'cachedTokens', value.cachedTokens, { max: 100_000_000 })

  if (value.outcome !== undefined && value.outcome !== null) {
    errors.push('outcome must be null (the plugin never observes task success; use joinOutcome() offline)')
  }
  if (value.createdAt !== undefined) {
    if (typeof value.createdAt !== 'string' || !ISO_DATE_RE.test(value.createdAt) || !Number.isFinite(Date.parse(value.createdAt))) {
      errors.push('createdAt must be an ISO-8601 UTC timestamp')
    }
  }

  return errors.length === 0 ? { ok: true, trace: value } : { ok: false, errors }
}

/**
 * Validate a task outcome for `joinOutcome`.
 *
 * Shape: `{ success, attempts, totalCost, wallTimeMs, validatorResultId? }`.
 * Strict keys, no free-form text — the same "no conversation in telemetry" rule
 * applies to the offline join.
 */
export function validateTraceOutcome(value) {
  const errors = []
  if (!isPlainObject(value)) return { ok: false, errors: ['outcome must be a plain object'] }
  for (const key of Object.keys(value)) {
    if (!OUTCOME_KEYS.has(key)) errors.push(`unknown outcome key "${key}"`)
  }
  if (typeof value.success !== 'boolean') errors.push('outcome.success must be a boolean')
  if (!Number.isInteger(value.attempts) || value.attempts < 0) errors.push('outcome.attempts must be a non-negative integer')
  checkFiniteNumber(errors, 'outcome.totalCost', value.totalCost, { required: true })
  checkFiniteNumber(errors, 'outcome.wallTimeMs', value.wallTimeMs, { required: true })
  checkSafeString(errors, 'outcome.validatorResultId', value.validatorResultId, 200)
  return errors.length === 0 ? { ok: true, outcome: value } : { ok: false, errors }
}

/**
 * Attach an offline-evaluated outcome to a trace, returning a copy.
 *
 * Pure: the input trace is untouched, and the returned object must not be fed
 * back to `validateDecisionTrace`/`record` — the persisted schema keeps
 * `outcome` null by design so the plugin's own store never contains post-hoc
 * evidence it did not observe. Use the returned object in eval reports.
 */
export function joinOutcome(trace, outcome) {
  const traceResult = validateDecisionTrace(trace)
  if (!traceResult.ok) throw new TypeError(`invalid decision trace: ${traceResult.errors.join('; ')}`)
  const outcomeResult = validateTraceOutcome(outcome)
  if (!outcomeResult.ok) throw new TypeError(`invalid trace outcome: ${outcomeResult.errors.join('; ')}`)
  return {
    ...trace,
    contextFeatures: { ...trace.contextFeatures },
    availableActions: [...trace.availableActions],
    outcome: { ...outcome },
  }
}

/** True when the env override for this feature asks for "off". */
function envDisables(raw) {
  return typeof raw === 'string' && /^(?:0|false|off|no)$/i.test(raw.trim())
}

/**
 * Whether decision tracing (views + traces) should run for these settings.
 *
 * Env `HINDSIGHT_TUNER_DECISION_TRACE=0` (also false/off/no) wins as an explicit
 * kill switch; otherwise the config key decides and defaults to ON when absent
 * (an older settings object predating the key must not silently lose traces).
 */
export function decisionTraceEnabled(settings = {}) {
  if (envDisables(process.env.HINDSIGHT_TUNER_DECISION_TRACE)) return false
  if (settings?.decisionTrace === false) return false
  return true
}

function positiveInt(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback
}

/**
 * Directory that holds `decisions.jsonl`.
 *
 * Precedence: an explicit `options.dir`, then the
 * `HINDSIGHT_TUNER_TRACE_DIR` override (used by eval runs and tests), then the
 * plugin's own tuner directory under DSH_HOME. Exported read-only so status can
 * report the same location the writer is actually using instead of guessing.
 *
 * @param {{dir?: string}} [options]
 * @returns {string}
 */
export function traceDirectory(options = {}) {
  if (typeof options.dir === 'string' && options.dir.length > 0) return options.dir
  const override = process.env.HINDSIGHT_TUNER_TRACE_DIR
  if (typeof override === 'string' && override.length > 0) return override
  return tunerDir()
}

// One extra rotation-sized buffer for the active file/batch and for reader
// safety when a crash left an oversized segment behind.
const READ_SAFETY_BYTES = 1_000_000

/**
 * Normalize a segment bound: `fallback` for absent/invalid values, then clamp
 * integers to 1..MAX_TRACE_SEGMENTS. The writer's retention default is 5; the
 * read-only storage summary inspects up to the hard cap (10) instead.
 */
function normalizeMaxSegments(value, fallback = DEFAULT_TRACE_MAX_SEGMENTS) {
  if (value === undefined || value === null || !Number.isInteger(value)) return fallback
  if (value < 1) return 1
  if (value > MAX_TRACE_SEGMENTS) return MAX_TRACE_SEGMENTS
  return value
}

/** `stat` one trace file, treating anything that is not a readable regular file as absent. */
function statTraceFile(path) {
  try {
    const stat = statSync(path)
    if (!stat.isFile()) return null
    const bytes = Number.isSafeInteger(stat.size) && stat.size > 0 ? stat.size : 0
    const mtimeMs = Number.isFinite(stat.mtimeMs) ? stat.mtimeMs : stat.mtime?.getTime?.()
    return { bytes, mtimeMs: Number.isFinite(mtimeMs) ? mtimeMs : null }
  } catch {
    return null
  }
}

/**
 * Read-only storage summary for the decision-trace files.
 *
 * Status needs to answer "is trace capture working and how much is retained"
 * without parsing (or leaking) trace content: this only `stat`s the active
 * `decisions.jsonl` and up to `maxSegments` rotated segments. The result shape
 * is stable and bounded — byte counts are safe integers, `newestMtime` is an ISO
 * string or null, `segments` counts rotated files actually present. Missing
 * directories, missing segments, and unreadable/non-regular files are simply
 * absent; the helper never throws and never writes. `error` is reserved for an
 * unexpected failure and is a bounded message.
 *
 * @param {{dir?: string, maxSegments?: number}} [options]
 * @returns {{dir: string, file: string, exists: boolean, segments: number, activeBytes: number,
 *   rotatedBytes: number, totalBytes: number, newestMtime: string|null, maxSegments: number,
 *   error: string|null}}
 */
export function summarizeTraceStorage({ dir = traceDirectory(), maxSegments = MAX_TRACE_SEGMENTS } = {}) {
  const cap = normalizeMaxSegments(maxSegments, MAX_TRACE_SEGMENTS)
  let resolvedDir
  try {
    resolvedDir = typeof dir === 'string' && dir.length > 0 ? dir : traceDirectory()
  } catch {
    resolvedDir = ''
  }
  const result = {
    dir: resolvedDir,
    file: resolvedDir ? join(resolvedDir, DECISIONS_FILE) : DECISIONS_FILE,
    exists: false,
    segments: 0,
    activeBytes: 0,
    rotatedBytes: 0,
    totalBytes: 0,
    newestMtime: null,
    maxSegments: cap,
    error: null,
  }
  try {
    let newestMs = Number.NEGATIVE_INFINITY
    const active = statTraceFile(result.file)
    if (active) {
      result.exists = true
      result.activeBytes = active.bytes
      if (active.mtimeMs !== null) newestMs = Math.max(newestMs, active.mtimeMs)
    }
    for (let segment = 1; segment <= cap; segment += 1) {
      const stat = statTraceFile(`${result.file}.${segment}`)
      if (!stat) continue
      result.exists = true
      result.segments += 1
      result.rotatedBytes += stat.bytes
      if (stat.mtimeMs !== null) newestMs = Math.max(newestMs, stat.mtimeMs)
    }
    result.totalBytes = result.activeBytes + result.rotatedBytes
    if (Number.isFinite(newestMs)) result.newestMtime = new Date(newestMs).toISOString()
  } catch (error) {
    result.error = `${error?.name ?? 'Error'}: ${error?.message ?? error}`.slice(0, 200)
  }
  return result
}

/**
 * Parse one JSONL segment, ignoring a missing file or a torn last line.
 *
 * Reads at most the newest `byteLimit` bytes (the tail), which keeps `read()`
 * bounded even if a crash left a segment far larger than `maxBytes`. Returns the
 * rows in file order plus the number of bytes actually read, so the caller can
 * enforce an overall budget across segments. Never throws.
 */
function readSegment(file, byteLimit = Infinity) {
  if (!existsSync(file)) return { rows: [], bytes: 0 }
  let size
  try {
    size = statSync(file).size
  } catch {
    return { rows: [], bytes: 0 }
  }
  if (size === 0) return { rows: [], bytes: 0 }
  const limit = Number.isFinite(byteLimit) ? Math.max(0, Math.floor(byteLimit)) : size
  if (limit === 0) return { rows: [], bytes: 0 }
  const start = Math.max(0, size - limit)
  const length = size - start
  let text
  try {
    const handle = openSync(file, 'r')
    try {
      const buffer = Buffer.allocUnsafe(length)
      let total = 0
      while (total < length) {
        const bytesRead = readSync(handle, buffer, total, length - total, start + total)
        if (bytesRead === 0) break
        total += bytesRead
      }
      text = buffer.toString('utf8', 0, total)
    } finally {
      closeSync(handle)
    }
  } catch {
    return { rows: [], bytes: 0 }
  }
  if (start > 0) {
    // Drop the partial first line / split UTF-8 character at the tail boundary.
    const firstNewline = text.indexOf('\n')
    text = firstNewline >= 0 ? text.slice(firstNewline + 1) : ''
  }
  const rows = []
  let pos = 0
  while (pos < text.length) {
    const nl = text.indexOf('\n', pos)
    const end = nl === -1 ? text.length : nl
    const line = text.slice(pos, end).trim()
    if (line) {
      try {
        const parsed = JSON.parse(line)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) rows.push(parsed)
      } catch {
        // A torn line (crash mid-append) is diagnostics, not an error.
      }
    }
    if (nl === -1) break
    pos = nl + 1
  }
  return { rows, bytes: length }
}

/**
 * Create a buffered decision-trace writer.
 *
 * Options: `dir` (override directory), `settings` (checked with
 * `decisionTraceEnabled`), `enabled` (false disables), `maxBytes` (rotation
 * threshold), `maxSegments` (rotated segments to keep, clamped 1..10, default
 * 5), `flushMs`, `maxPending`, `onError(error)` (called once per failed flush;
 * the governor journals `trace_failed` through it).
 *
 * `record(entry)` validates first and returns a boolean — it never throws and
 * never blocks on the filesystem beyond a full-buffer flush. `flush()` and
 * `close()` write synchronously.
 *
 * `read({ limit })` contract: returns the newest `limit` persisted rows in
 * oldest-first order. Segments are read `.maxSegments`, `.maxSegments-1`, …,
 * `.1`, then the active file, each in file order, then the concatenation is
 * sliced from the tail. Each file is read from its tail under a per-file cap of
 * `maxBytes + 1 MB`, and the whole read is bounded to
 * `maxSegments × maxBytes + 1 MB`; in normal operation segments are at most
 * `maxBytes` plus one flush batch, so the budget is never the limiter. A
 * missing segment, a torn line, or an unreadable file is ignored, never
 * thrown.
 */
export function createDecisionTraceWriter(options = {}) {
  const enabled = decisionTraceEnabled(options.settings ?? options) && options.enabled !== false
  const dir = traceDirectory(options)
  const file = join(dir, DECISIONS_FILE)
  const maxBytes = positiveInt(options.maxBytes, DEFAULT_TRACE_MAX_BYTES)
  const maxSegments = normalizeMaxSegments(options.maxSegments)
  const flushMs = positiveInt(options.flushMs, DEFAULT_TRACE_FLUSH_MS)
  const maxPending = positiveInt(options.maxPending, DEFAULT_TRACE_MAX_PENDING)
  const onError = typeof options.onError === 'function' ? options.onError : null

  let pending = []
  let timer = null
  let closed = false
  let lastErrors = []
  let lastError = null

  function reportError(error) {
    lastError = error
    if (onError === null) return
    try {
      onError(error)
    } catch {
      // An error hook must never break the writer.
    }
  }

  /**
   * Move `source` onto `target`, best effort.
   *
   * POSIX rename replaces an existing target atomically; Windows rename refuses
   * to, so the target is unlinked and the rename retried only after the first
   * attempt fails. A missing source is normal (segments appear over time) and a
   * failed retry leaves both files in place — rotate() never throws, and the
   * active file keeps its rows either way.
   */
  function moveSegment(source, target) {
    // A missing source is normal (segments appear over time); never remove a
    // valid target just because the source of this shift does not exist.
    if (!existsSync(source)) return
    try {
      renameSync(source, target)
      return
    } catch {
      // Windows: the target exists. Try again after removing it.
    }
    try {
      unlinkSync(target)
    } catch { /* no existing target */ }
    try {
      renameSync(source, target)
    } catch {
      // Missing source or a transient filesystem error: leave the rest of the
      // rotation alone; the active file is still appended to by the caller.
    }
  }

  function rotate() {
    // Shift numbered segments one slot older, then move the active file to
    // `.1`. The oldest segment (`.maxSegments`) is deleted first so retention
    // never exceeds maxSegments; every remaining step is best-effort so one
    // failure cannot abort the whole rotation or drop in-memory rows.
    try {
      unlinkSync(`${file}.${maxSegments}`)
    } catch { /* oldest segment may not exist yet */ }
    for (let segment = maxSegments - 1; segment >= 1; segment -= 1) {
      moveSegment(`${file}.${segment}`, `${file}.${segment + 1}`)
    }
    moveSegment(file, `${file}.1`)
  }

  function flush() {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    if (!enabled || pending.length === 0) return
    const batch = pending
    pending = []
    try {
      mkdirSync(dir, { recursive: true })
      if (existsSync(file) && statSync(file).size > maxBytes) rotate()
      appendFileSync(file, batch.map((entry) => `${JSON.stringify(entry)}\n`).join(''))
    } catch (error) {
      reportError(error)
    }
  }

  function schedule() {
    if (timer !== null) return
    timer = setTimeout(() => {
      timer = null
      flush()
    }, flushMs)
    timer.unref?.()
  }

  function record(entry) {
    if (!enabled || closed) {
      lastErrors = [enabled ? 'trace writer is closed' : 'decision tracing is disabled']
      return false
    }
    let result
    try {
      result = validateDecisionTrace(entry)
    } catch (error) {
      lastErrors = [`trace validation failed: ${error?.message ?? error}`]
      return false
    }
    if (!result.ok) {
      lastErrors = result.errors
      return false
    }
    pending.push(result.trace)
    if (pending.length >= maxPending) flush()
    else schedule()
    return true
  }

  function close() {
    if (closed) return
    flush()
    closed = true
  }

  function read({ limit = 200 } = {}) {
    const max = Number.isInteger(limit) && limit > 0 ? limit : 200
    // Total reader budget: every retained segment plus one safety rotation.
    // The per-file cap stops one oversized crash-left file from consuming the
    // full budget and keeps peak memory bounded.
    let remaining = maxSegments * maxBytes + READ_SAFETY_BYTES
    const perFileLimit = maxBytes + READ_SAFETY_BYTES
    const rows = []
    const readInto = (file) => {
      if (remaining <= 0) return
      const segment = readSegment(file, Math.min(remaining, perFileLimit))
      rows.push(...segment.rows)
      remaining -= segment.bytes
    }
    // Oldest first so the final slice(-limit) keeps the newest rows in order.
    for (let segment = maxSegments; segment >= 1; segment -= 1) {
      readInto(`${file}.${segment}`)
    }
    readInto(file)
    return rows.slice(-max)
  }

  return Object.freeze({
    schema: DECISION_TRACE_SCHEMA,
    enabled,
    dir,
    file,
    maxSegments,
    get pending() { return pending.length },
    get closed() { return closed },
    get lastErrors() { return lastErrors },
    get lastError() { return lastError },
    record,
    flush,
    close,
    read,
  })
}

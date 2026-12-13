/**
 * Bounded in-memory registry of the memory views the governor delivers.
 *
 * The governor already journals *that* it injected memory (`inject_capped`,
 * `inject_view`, `inject_delta`, ...), but the journal is a diagnostic stream:
 * it cannot reconstruct which blocks were selected, which were omitted, or how
 * consecutive views relate to each other. This registry is the canonical,
 * bounded record of each delivered view — the input a later Fact Registry /
 * utility compiler needs to attribute an outcome to the memory that was
 * actually shown.
 *
 * Deliberately in memory only. `renderedText` is the delivered recall body; it
 * must never be written to the decision-trace file (that file is intentionally
 * content-free). Keeping the registry in memory means a process restart loses
 * the view history, which is honest for a record-only foundation: it is used to
 * link views within one process lifetime, not as durable evidence.
 *
 * ── Fact ids and provisional ids ────────────────────────────────────────────
 * A record's id arrays carry two id shapes, mixed deliberately:
 *
 * - real Fact Registry ids (`fact-<16 hex>[-<n>]`), contributed by v0.27
 *   `[[fact:...]]` anchors in seeded verified-fact documents. These are the
 *   strong identity: a later evaluator can look the fact up in the registry.
 * - provisional content ids (16 lowercase hex), the fallback for ordinary
 *   recall lines with no anchor: the first `FACT_ID_SOURCE_CHARS` characters of
 *   a *substantive* line hashed with sha256 and sliced to 16 hex characters.
 *   They are stable for the same line within a release and never contain the
 *   line itself, so a view record cannot leak prompt/code text through its id
 *   arrays. They are NOT global identity: prefix collisions are possible and a
 *   reworded fact gets a new id.
 *
 * Anchors are an identity *hint*, not proof: ordinary recall text can contain a
 * forged anchor and the registry accepts the format without checking existence.
 * A consumer that needs evidence must resolve the id in the Fact Registry first.
 *
 * ── Bounded FIFO ────────────────────────────────────────────────────────────
 * `limit` bounds the whole registry across sessions (oldest view evicted
 * first). `get()` returns null for an evicted view; `baseViewId` may therefore
 * point at a view the registry no longer holds after heavy cross-session
 * traffic. That is acceptable — the link is advisory provenance, not a foreign
 * key — and it is why `next()` only validates the *format* of `baseViewId`.
 */

import { createHash, randomUUID } from 'node:crypto'
import { isFactId } from '../facts/anchor.js'

/** Schema tag written with every record; bump on breaking field changes. */
export const MEMORY_VIEW_SCHEMA = 'dsh-hindsight-tuner/memory-view@1'

/** How the delivered view relates to the memory already in the conversation. */
export const DELIVERY_MODES = Object.freeze(['full', 'delta', 'reentry'])

/** At most this many selected block ids per view (bound the record). */
export const MAX_SELECTED_FACT_IDS = 128
/** At most this many omitted block ids per view. */
export const MAX_OMITTED_FACT_IDS = 64
/** At most this many invalidated block ids per view (always empty for now). */
export const MAX_INVALIDATED_FACT_IDS = 64
/** Default cross-session bound on the registry. */
export const DEFAULT_VIEW_LIMIT = 200
/** Characters of a line that seed the provisional fact id. */
export const FACT_ID_SOURCE_CHARS = 160

// A delivered view is bounded by maxInjectTokens (<=64000 tokens, roughly
// 230k ASCII characters), so this only guards against a caller passing an
// arbitrarily large string into the in-memory registry.
const MAX_RENDERED_CHARS = 500_000
const MAX_ID_CHARS = 200
const MAX_SNAPSHOT_ID_CHARS = 260
const MAX_POLICY_VERSION_CHARS = 100
const FACT_ID_RE = /^[0-9a-f]{16}$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/

const VIEW_INPUT_KEYS = new Set([
  'snapshotId',
  'sessionId',
  'taskId',
  'policyVersion',
  'sequence',
  'baseViewId',
  'selectedFactIds',
  'omittedFactIds',
  'invalidatedFactIds',
  'renderedText',
  'estimatedTokens',
  'actualTokens',
  'deliveryMode',
])

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptySafeString(value, max) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= max
    && !CONTROL_CHARS_RE.test(value)
}

function isFiniteNonNegative(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function normalizeLimit(limit) {
  if (limit === undefined) return DEFAULT_VIEW_LIMIT
  if (!Number.isInteger(limit) || limit < 1) {
    throw new TypeError('memory-view: limit must be a positive integer')
  }
  return limit
}

/**
 * Content-addressed provisional id for one substantive line.
 *
 * Returns null for an empty line instead of hashing it: a blank line carries no
 * fact and every blank line would otherwise collapse to the same id. The line is
 * trimmed by the caller (see `substantiveLines`); only its first
 * `FACT_ID_SOURCE_CHARS` characters are hashed so ids stay cheap and a giant
 * code line cannot dominate hashing cost.
 */
export function provisionalFactId(line) {
  if (typeof line !== 'string' || line.length === 0) return null
  return createHash('sha256')
    .update(line.slice(0, FACT_ID_SOURCE_CHARS), 'utf8')
    .digest('hex')
    .slice(0, 16)
}

/**
 * Map an iterable of substantive lines to unique, bounded provisional ids.
 *
 * Order follows first appearance so ids are deterministic for a given text.
 * Duplicate lines collapse to one id (a repeated sentence is one fact); ids that
 * collide on their 160-character prefix also collapse. `limit` bounds the
 * record, not the input — callers can hand it every line of a large recall.
 */
export function factIdsForLines(lines, limit = MAX_SELECTED_FACT_IDS) {
  const max = Number.isInteger(limit) && limit >= 0 ? limit : MAX_SELECTED_FACT_IDS
  const ids = []
  const seen = new Set()
  for (const line of lines) {
    if (ids.length >= max) break
    const id = provisionalFactId(line)
    if (!id || seen.has(id)) continue
    seen.add(id)
    ids.push(id)
  }
  return ids
}

/** sha256 of the delivered text; the view's content address. */
export function viewContentHash(renderedText) {
  return createHash('sha256').update(String(renderedText ?? ''), 'utf8').digest('hex')
}

function normalizeIdList(input, key, max) {
  if (input === undefined) return []
  if (!Array.isArray(input)) throw new TypeError(`memory-view: ${key} must be an array of fact ids`)
  const ids = []
  const seen = new Set()
  input.forEach((id, index) => {
    if (typeof id !== 'string') {
      throw new TypeError(`memory-view: ${key}[${index}] must be a 16-character lowercase hex provisional fact id or a registry fact id (fact-<16 hex>[-<n>])`)
    }
    let normalized
    if (FACT_ID_RE.test(id)) {
      // Provisional ids are content addresses: their exact lowercase spelling is
      // the contract, so they are never trimmed or case-folded here.
      normalized = id
    } else if (isFactId(id)) {
      // Fact ids are case-insensitive at the anchor boundary (see anchor.js);
      // normalize them to one spelling so a view cannot record the same fact
      // twice under two spellings.
      normalized = id.trim().toLowerCase()
    } else {
      throw new TypeError(`memory-view: ${key}[${index}] must be a 16-character lowercase hex provisional fact id or a registry fact id (fact-<16 hex>[-<n>])`)
    }
    if (seen.has(normalized)) return
    seen.add(normalized)
    if (ids.length < max) ids.push(normalized)
  })
  return ids
}

/**
 * Validate and normalize one view input, returning the frozen record the
 * registry stores. Throws TypeError on anything a caller should not be able to
 * store: identity (`viewId`, `contentHash`, `createdAt`) is assigned here so
 * callers cannot spoof a duplicate or a mismatched hash.
 */
function normalizeView(input) {
  if (!isPlainObject(input)) throw new TypeError('memory-view: input must be a plain object')
  for (const key of Object.keys(input)) {
    if (!VIEW_INPUT_KEYS.has(key)) {
      throw new TypeError(`memory-view: unknown key "${key}"`)
    }
  }
  const {
    sessionId,
    snapshotId,
    taskId = sessionId,
    policyVersion,
    sequence,
    baseViewId,
    deliveryMode,
  } = input
  if (!isNonEmptySafeString(sessionId, MAX_ID_CHARS)) {
    throw new TypeError(`memory-view: sessionId must be a non-empty string up to ${MAX_ID_CHARS} characters without control characters`)
  }
  if (!isNonEmptySafeString(snapshotId, MAX_SNAPSHOT_ID_CHARS)) {
    throw new TypeError(`memory-view: snapshotId must be a non-empty string up to ${MAX_SNAPSHOT_ID_CHARS} characters without control characters`)
  }
  if (!isNonEmptySafeString(taskId, MAX_ID_CHARS)) {
    throw new TypeError(`memory-view: taskId must be a non-empty string up to ${MAX_ID_CHARS} characters without control characters`)
  }
  if (!isNonEmptySafeString(policyVersion, MAX_POLICY_VERSION_CHARS)) {
    throw new TypeError(`memory-view: policyVersion must be a non-empty string up to ${MAX_POLICY_VERSION_CHARS} characters without control characters`)
  }
  if (!Number.isInteger(sequence) || sequence < 1) {
    throw new TypeError('memory-view: sequence must be a positive integer')
  }
  if (baseViewId !== undefined && (typeof baseViewId !== 'string' || !UUID_RE.test(baseViewId))) {
    throw new TypeError('memory-view: baseViewId must be a uuid')
  }
  if (!DELIVERY_MODES.includes(deliveryMode)) {
    throw new TypeError(`memory-view: deliveryMode must be one of ${DELIVERY_MODES.join('|')}`)
  }
  const renderedText = input.renderedText
  if (typeof renderedText !== 'string' || renderedText.length === 0) {
    throw new TypeError('memory-view: renderedText must be a non-empty string')
  }
  if (renderedText.length > MAX_RENDERED_CHARS) {
    throw new TypeError(`memory-view: renderedText must be at most ${MAX_RENDERED_CHARS} characters`)
  }
  const estimatedTokens = input.estimatedTokens
  if (!isFiniteNonNegative(estimatedTokens)) {
    throw new TypeError('memory-view: estimatedTokens must be a finite number >= 0')
  }
  const actualTokens = input.actualTokens
  if (actualTokens !== undefined && !isFiniteNonNegative(actualTokens)) {
    throw new TypeError('memory-view: actualTokens must be a finite number >= 0 when present')
  }
  const selectedFactIds = normalizeIdList(input.selectedFactIds, 'selectedFactIds', MAX_SELECTED_FACT_IDS)
  const omittedFactIds = normalizeIdList(input.omittedFactIds, 'omittedFactIds', MAX_OMITTED_FACT_IDS)
  const invalidatedFactIds = normalizeIdList(input.invalidatedFactIds, 'invalidatedFactIds', MAX_INVALIDATED_FACT_IDS)

  /** @type {Record<string, unknown>} */
  const record = {
    viewId: randomUUID(),
    snapshotId,
    sessionId,
    taskId,
    policyVersion,
    sequence,
    ...(baseViewId === undefined ? {} : { baseViewId }),
    selectedFactIds: Object.freeze(selectedFactIds),
    omittedFactIds: Object.freeze(omittedFactIds),
    invalidatedFactIds: Object.freeze(invalidatedFactIds),
    renderedText,
    contentHash: viewContentHash(renderedText),
    estimatedTokens,
    ...(actualTokens === undefined ? {} : { actualTokens }),
    deliveryMode,
    createdAt: new Date().toISOString(),
  }
  return Object.freeze(record)
}

/**
 * Create a bounded, in-memory MemoryView registry.
 *
 * One registry belongs to one governor: views are only meaningful relative to the
 * turns that produced them. `next()` validates/normalizes and assigns identity;
 * `get`/`list`/`latest` are read paths; `size`/`clear`/`summary` are for
 * diagnostics and tests. The registry is deliberately synchronous and never
 * touches the filesystem — the governor's pre-step path must not gain an await
 * or an IO call for record-only observability.
 */
export function createViewRegistry({ limit } = {}) {
  const bound = normalizeLimit(limit)
  /** @type {Map<string, ReturnType<typeof normalizeView>>} */
  const views = new Map()
  const latestBySession = new Map()
  let latestRecord = null

  function next(input) {
    const record = normalizeView(input)
    views.set(record.viewId, record)
    latestBySession.set(record.sessionId, record)
    latestRecord = record
    while (views.size > bound) {
      const oldestKey = views.keys().next().value
      const evicted = views.get(oldestKey)
      views.delete(oldestKey)
      if (evicted && latestBySession.get(evicted.sessionId) === evicted) {
        latestBySession.delete(evicted.sessionId)
      }
      if (latestRecord === evicted) latestRecord = null
    }
    return record
  }

  function list(sessionId) {
    const filter = typeof sessionId === 'string' && sessionId !== '' ? sessionId : null
    const records = []
    for (const record of views.values()) {
      if (filter === null || record.sessionId === filter) records.push(record)
    }
    return records
  }

  function latest(sessionId) {
    const filter = typeof sessionId === 'string' && sessionId !== '' ? sessionId : null
    if (filter !== null) return latestBySession.get(filter) ?? null
    return latestRecord
  }

  function summary() {
    const byMode = { full: 0, delta: 0, reentry: 0 }
    const sessions = new Map()
    for (const record of views.values()) {
      byMode[record.deliveryMode] += 1
      let entry = sessions.get(record.sessionId)
      if (!entry) {
        entry = { sessionId: record.sessionId, views: 0, latestViewId: null, firstSequence: record.sequence, lastSequence: record.sequence }
        sessions.set(record.sessionId, entry)
      }
      entry.views += 1
      entry.latestViewId = record.viewId
      entry.lastSequence = record.sequence
    }
    return Object.freeze({
      schema: MEMORY_VIEW_SCHEMA,
      limit: bound,
      size: views.size,
      byMode: Object.freeze(byMode),
      sessions: Object.freeze([...sessions.values()].map((entry) => Object.freeze({ ...entry }))),
    })
  }

  return Object.freeze({
    schema: MEMORY_VIEW_SCHEMA,
    limit: bound,
    next,
    get: (viewId) => views.get(viewId) ?? null,
    list,
    latest,
    get size() { return views.size },
    clear: () => {
      views.clear()
      latestBySession.clear()
      latestRecord = null
    },
    summary,
  })
}

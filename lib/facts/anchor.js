/**
 * Fact provenance anchors (v0.27).
 *
 * Why this exists: the Fact Registry proves a claim, but a fact becomes useful
 * only after it is seeded into the Hindsight bank and recalled into a turn. By
 * then the governor sees plain text, not a fact id. The one stable,
 * content-free token that survives that trip is an anchor:
 *
 *     [[fact:fact-0123456789abcdef]]
 *
 * The seed path writes one anchor into each fact document, and the governor's
 * MemoryView extraction reads it back, so a delivered view can name the real
 * verified facts it carried instead of only provisional line hashes. Anchors
 * are deliberately machine-readable, short, lowercase and bounded: they never
 * embed a claim, path, or credential, so keeping them in model-visible memory
 * text is safe.
 *
 * `factIdFor()` in `model.js` produces `fact-<16 hex>` with an optional
 * `-<2..999>` suffix for hash collisions; collision suffixes are accepted here
 * so a seeded fact keeps its identity even then.
 *
 * Extraction is bounded on both axes: at most `MAX_ANCHOR_SCAN_CHARS` of input
 * is scanned and at most `MAX_ANCHOR_IDS` unique ids are returned, in document
 * order, so a hostile recall body cannot turn view registration into
 * unbounded work or an oversized record.
 */

/** Opening delimiter of a fact anchor. */
export const FACT_ANCHOR_PREFIX = '[[fact:'
/** Closing delimiter of a fact anchor. */
export const FACT_ANCHOR_SUFFIX = ']]'
/** Upper bound on ids returned from one text. */
export const MAX_ANCHOR_IDS = 64
/** Upper bound on input scanned for anchors (characters). */
export const MAX_ANCHOR_SCAN_CHARS = 200_000

const FACT_ID_RE = /^fact-[0-9a-f]{16}(?:-\d{1,3})?$/i
const ANCHOR_RE = /\[\[fact:(fact-[0-9a-f]{16}(?:-\d{1,3})?)\]\]/gi

/**
 * Whether `value` is a registry-shaped fact id.
 *
 * This is an identity-format check only; it does not prove the fact exists or
 * that it is verified. Callers that need existence read the Fact Registry.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isFactId(value) {
  return typeof value === 'string' && FACT_ID_RE.test(value.trim())
}

/**
 * Build the exact anchor token for a fact id.
 *
 * @param {string} factId
 * @returns {string}
 * @throws {TypeError} when the id is not registry-shaped (a typo here would be
 *   silently recalled forever, so the seed path must fail loudly)
 */
export function factAnchor(factId) {
  if (!isFactId(factId)) {
    throw new TypeError(`factAnchor requires a registry-shaped fact id (got ${JSON.stringify(factId)})`)
  }
  return `${FACT_ANCHOR_PREFIX}${String(factId).trim().toLowerCase()}${FACT_ANCHOR_SUFFIX}`
}

/**
 * Extract unique fact ids from anchors in `text`, in document order.
 *
 * Never throws: a non-string input yields `[]`. Duplicate anchors are collapsed
 * (a page may repeat its source fact), and the two bounds above apply before
 * the ids are returned.
 *
 * @param {unknown} text
 * @returns {string[]}
 */
export function extractFactIds(text) {
  if (typeof text !== 'string' || text.length === 0 || !text.includes('[[')) return []
  const body = text.length > MAX_ANCHOR_SCAN_CHARS ? text.slice(0, MAX_ANCHOR_SCAN_CHARS) : text
  const ids = []
  const seen = new Set()
  for (const match of body.matchAll(ANCHOR_RE)) {
    const id = match[1].toLowerCase()
    if (seen.has(id)) continue
    seen.add(id)
    ids.push(id)
    if (ids.length >= MAX_ANCHOR_IDS) break
  }
  return ids
}

/**
 * Remove anchor tokens from text (e.g. before a human display or a hash).
 *
 * Only anchor tokens are rewritten; surrounding whitespace is left alone so a
 * hash of the result stays stable for the same input. Useful for diagnostics
 * that print a recall title without the machine marker.
 *
 * @param {unknown} text
 * @returns {string}
 */
export function stripFactAnchors(text) {
  if (typeof text !== 'string' || text.length === 0) return ''
  if (!text.includes('[[')) return text
  return text.replace(ANCHOR_RE, '')
}

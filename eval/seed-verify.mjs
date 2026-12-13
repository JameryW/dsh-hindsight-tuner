#!/usr/bin/env node
/**
 * P3 post-seed read-back verification (v0.40).
 *
 * ── Why this exists ─────────────────────────────────────────────────────────
 * A retain call returning HTTP success means the bank *accepted* the request; it
 * does not mean the documents are listable yet. Hindsight ingests asynchronously,
 * the write may land in a different bank, or a backend may drop a batch. If the
 * P3 harness reported "published N documents" from the retain response alone, an
 * A4/A5 experiment could run against a half-seeded bank and quietly measure the
 * wrong thing.
 *
 * This module closes that gap with a bounded read-back: list the bank's
 * documents, collect ids across a few pages, and retry a few times with a short
 * backoff so normal eventual consistency does not look like a failure. Success
 * requires EVERY expected document id to be listed.
 *
 * ── What a pass does and does not prove ─────────────────────────────────────
 *   - It proves the bank's document listing returns every document id the seed
 *     reported. That is metadata existence, not content proof: the listing does
 *     not expose document bodies here, so a document could exist with the wrong
 *     content, stale content, or no useful embedding/chunks.
 *   - It does not prove retrieval quality, model behavior, or P3 benefit. A
 *     verified seed is the *precondition* for a clean A4/A5 run, not evidence
 *     that memory helps.
 *   - It is read-only and bounded: at most `attempts × maxPages × pageLimit`
 *     listing entries are inspected, errors are clipped, and at most
 *     MAX_MISSING_IDS ids are returned. It reads document ids only — never
 *     content/claim text — and never writes or executes anything.
 *
 * The caller owns the transport (an injected `listDocuments({limit, offset})`)
 * so this module stays testable offline and has no HTTP dependency of its own.
 * The P3 CLI wires the real Hindsight client.
 *
 * Zero-dependency ESM; never throws for invalid input or a failing listing — a
 * verification that cannot run returns `ok:false` with bounded errors.
 */

/** Schema tag of the verification result. */
export const SEED_VERIFY_SCHEMA = 'dsh-hindsight-tuner/p3-seed-verify@1'

/** Default listing attempts (first try + two retries for eventual consistency). */
export const DEFAULT_VERIFY_ATTEMPTS = 3

/** Default backoff between attempts (ms). */
export const DEFAULT_VERIFY_RETRY_DELAY_MS = 300

/** Default page size for one `/documents` listing call. */
export const DEFAULT_VERIFY_PAGE_LIMIT = 200

/** Default page cap per attempt (200 × 5 = up to 1000 listed entries). */
export const DEFAULT_VERIFY_MAX_PAGES = 5

/** Hard bounds applied to caller-supplied options. */
export const MAX_VERIFY_ATTEMPTS = 10
export const MAX_VERIFY_RETRY_DELAY_MS = 10_000
export const MAX_VERIFY_PAGE_LIMIT = 500
export const MAX_VERIFY_PAGES = 50

/** Missing ids are bounded so a wrong-bank/empty-bank result stays small. */
export const MAX_MISSING_IDS = 20

/** Error messages are bounded and never carry document content. */
export const MAX_VERIFY_ERRORS = 10

const MAX_DOCUMENT_ID_CHARS = 200
const MAX_ERROR_CHARS = 200
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/

function clipError(message) {
  const text = String(message ?? 'unknown error').replace(/\s+/g, ' ').trim()
  return text.length > MAX_ERROR_CHARS ? `${text.slice(0, MAX_ERROR_CHARS - 1)}…` : text
}

function clampInt(value, fallback, min, max) {
  if (!Number.isSafeInteger(value) || value < min) return fallback
  return Math.min(value, max)
}

function emptyResult() {
  return {
    schema: SEED_VERIFY_SCHEMA,
    ok: false,
    checked: 0,
    found: 0,
    missing: [],
    attempts: 0,
    totalListed: 0,
    pages: 0,
    errors: [],
  }
}

/** Read a document id without touching content/preview/tags fields. */
function documentIdOf(document) {
  const raw = typeof document === 'string'
    ? document
    : (document && typeof document === 'object' && !Array.isArray(document)
        ? (document.id ?? document.document_id)
        : null)
  if (typeof raw !== 'string') return null
  const id = raw.trim()
  return id && id.length <= MAX_DOCUMENT_ID_CHARS && !CONTROL_CHARS_RE.test(id) ? id : null
}

/** Bound the error sink so a hostile/looping lister cannot grow the result. */
function makeErrorSink(errors) {
  return (message) => {
    if (errors.length >= MAX_VERIFY_ERRORS) return
    errors.push(clipError(message))
  }
}

function defaultSleep(ms) {
  return new Promise((resolveSleep) => {
    setTimeout(resolveSleep, ms)
  })
}

/**
 * Verify that every document a seed reported is listable in the target bank.
 *
 * The algorithm is a bounded listing loop with retries:
 *
 *   for attempt 1..attempts:
 *     for page 0..maxPages-1:
 *       listDocuments({limit: pageLimit, offset: page * pageLimit})
 *       collect ids; stop early when every expected id is found, when a page is
 *       short/empty, or when the reported total is exhausted
 *     success -> return ok:true with the attempt/page counts that proved it
 *     anything missing / listing failed -> sleep(retryDelayMs) and retry
 *
 * `bankId` is only used in error strings. `listDocuments` results are treated as
 * `{ok, documents, total, error}`; malformed results are a listing failure, not
 * a pass. `sleep` is injectable so tests need no real timers. Expected ids are
 * deduped and validated (non-empty, ≤200 chars, no control characters); a
 * duplicate id is simply checked once, and an empty expected list is a valid
 * no-op (ok:true, checked 0).
 *
 * Never throws: invalid options and listing failures become `ok:false` with
 * bounded `errors`. The function reads ids only, never document content, and
 * never writes.
 *
 * @param {{documentIds: string[], listDocuments: Function, bankId?: string,
 *   attempts?: number, retryDelayMs?: number, pageLimit?: number,
 *   maxPages?: number, sleep?: Function}} options
 * @returns {{schema: string, ok: boolean, checked: number, found: number,
 *   missing: string[], attempts: number, totalListed: number, pages: number,
 *   errors: string[]}}
 */
export async function verifySeededDocuments({
  documentIds,
  listDocuments,
  bankId = null,
  attempts = DEFAULT_VERIFY_ATTEMPTS,
  retryDelayMs = DEFAULT_VERIFY_RETRY_DELAY_MS,
  pageLimit = DEFAULT_VERIFY_PAGE_LIMIT,
  maxPages = DEFAULT_VERIFY_MAX_PAGES,
  sleep,
} = {}) {
  const result = emptyResult()
  const addError = makeErrorSink(result.errors)

  if (!Array.isArray(documentIds)) {
    addError('documentIds must be an array of document id strings')
    return result
  }
  if (typeof listDocuments !== 'function') {
    addError('listDocuments must be a function ({limit, offset}) => {ok, documents, total, error}')
    return result
  }
  const bankLabel = typeof bankId === 'string' && bankId.trim() !== '' ? bankId.trim() : null

  // Validate + dedupe expected ids. Order is preserved so errors/missing lists
  // are deterministic; a duplicate id is checked once.
  const expected = []
  const seen = new Set()
  let invalidIds = 0
  for (const raw of documentIds) {
    if (typeof raw !== 'string') {
      invalidIds += 1
      continue
    }
    const id = raw.trim()
    if (!id || id.length > MAX_DOCUMENT_ID_CHARS || CONTROL_CHARS_RE.test(id)) {
      invalidIds += 1
      continue
    }
    if (seen.has(id)) continue
    seen.add(id)
    expected.push(id)
  }
  result.checked = expected.length
  if (invalidIds > 0) {
    addError(`${invalidIds} document id(s) are not valid bounded id strings; verification cannot be trusted`)
    return result
  }
  if (expected.length === 0) {
    // Nothing was expected, so nothing can be missing. The caller decides
    // whether an empty publish should count as a seed.
    result.ok = true
    return result
  }

  const attemptCap = clampInt(attempts, DEFAULT_VERIFY_ATTEMPTS, 1, MAX_VERIFY_ATTEMPTS)
  const delayMs = clampInt(retryDelayMs, DEFAULT_VERIFY_RETRY_DELAY_MS, 0, MAX_VERIFY_RETRY_DELAY_MS)
  const pageSize = clampInt(pageLimit, DEFAULT_VERIFY_PAGE_LIMIT, 1, MAX_VERIFY_PAGE_LIMIT)
  const pageCap = clampInt(maxPages, DEFAULT_VERIFY_MAX_PAGES, 1, MAX_VERIFY_PAGES)
  const sleepImpl = typeof sleep === 'function' ? sleep : defaultSleep
  const expectedSet = new Set(expected)

  let lastFound = 0
  let lastMissing = [...expected]
  for (let attempt = 1; attempt <= attemptCap; attempt += 1) {
    result.attempts = attempt
    const found = new Set()
    let totalListed = 0
    let pages = 0
    let listingFailed = false
    let total = null

    for (let page = 0; page < pageCap; page += 1) {
      let listed
      try {
        listed = await listDocuments({ limit: pageSize, offset: page * pageSize })
      } catch (error) {
        listingFailed = true
        addError(`attempt ${attempt}: document listing threw: ${error && error.message ? error.message : error}`)
        break
      }
      if (!listed || typeof listed !== 'object' || Array.isArray(listed) || listed.ok !== true) {
        listingFailed = true
        addError(
          `attempt ${attempt}: document listing failed` +
            (listed && typeof listed.error === 'string' && listed.error.trim()
              ? `: ${listed.error.trim()}`
              : '') +
            (bankLabel ? ` (bank ${bankLabel})` : ''),
        )
        break
      }
      const documents = Array.isArray(listed.documents) ? listed.documents : []
      if (Number.isSafeInteger(listed.total) && listed.total >= 0) total = listed.total
      totalListed = total !== null ? total : totalListed + documents.length
      pages += 1
      for (const document of documents) {
        const id = documentIdOf(document)
        if (id !== null && expectedSet.has(id)) found.add(id)
      }
      if (found.size === expected.length) break
      if (documents.length === 0) break
      if (documents.length < pageSize) break
      if (total !== null && page * pageSize + documents.length >= total) break
    }

    result.pages = pages
    result.totalListed = totalListed
    lastFound = found.size
    lastMissing = expected.filter((id) => !found.has(id))

    if (!listingFailed && lastMissing.length === 0) {
      return {
        ...result,
        ok: true,
        found: expected.length,
        missing: [],
      }
    }
    if (attempt < attemptCap) {
      if (!listingFailed && lastMissing.length > 0) {
        addError(`attempt ${attempt}: ${lastMissing.length} of ${expected.length} expected document(s) missing`)
      }
      await sleepImpl(delayMs)
    }
  }

  const missing = lastMissing.slice(0, MAX_MISSING_IDS)
  addError(
    `verification failed after ${result.attempts} attempt(s): ${lastFound}/${expected.length} expected document(s) found` +
      (missing.length < lastMissing.length ? ` (showing first ${missing.length} missing ids)` : '') +
      (bankLabel ? ` in bank ${bankLabel}` : ''),
  )
  return {
    ...result,
    ok: false,
    found: lastFound,
    missing: missing.sort(),
  }
}

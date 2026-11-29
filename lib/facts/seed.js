/**
 * Fact seed bridge: verified registry facts -> Hindsight documents (v0.27).
 *
 * Why this exists: the Fact Registry (v0.25) proves a claim, and the validator
 * registry checks its evidence, but until a fact is *in the memory bank* the
 * governor can never recall it. This module is the explicit bridge: it renders
 * verified facts as small, self-describing Markdown documents and hands them to
 * `retainMemories()` (or an injected `retain` in tests). It is protocol
 * plumbing for the P3 experiment, not a new memory channel:
 *
 * - Nothing is seeded automatically. A caller (the `hindsight_fact action="seed"`
 *   tool or `/hindsight facts seed`) chooses to publish the current registry
 *   snapshot; there is no pre-step path in this module.
 * - A seed is not evidence of benefit. Seeded facts still have to be recalled
 *   and still have to pass the P3 gate; the registry only says the claim was
 *   verified *as a fact*, not that injecting it helps.
 * - The document is *evidence-shaped, never a data dump*: claim text (already
 *   normalised and bounded by the model), type/status/scope, commit/hash
 *   pointers and a short evidence list. File bodies, prompts, tokens and
 *   arbitrary evidence payloads are never included.
 *
 * Idempotency: `document_id` is derived from the fact id (`factdoc-fact-…`), so
 * re-seeding the same registry snapshot targets the same backend documents.
 * Hindsight's Retain API treats `document_id` as an upsert key — re-sending a
 * document id replaces that document instead of adding a second copy (this is
 * the same mechanism `hindsight_retain` uses for user-pinned `documentId`s; the
 * exact backend behaviour is Hindsight's contract, not ours to assume for other
 * endpoints). Content is byte-stable for an unchanged fact: the "now" clock is
 * only used to annotate an expired `expiresAt`, never written as a timestamp,
 * so two consecutive seeds send identical bodies.
 *
 * Anchor safety: the one machine-readable token in the document is
 * `[[fact:<factId>]]` (see `anchor.js`). Claim/URI text is defanged so a claim
 * cannot smuggle a *second* fact's anchor into the document and mis-attribute
 * itself during MemoryView linking. Anchors are identity hints, and a seeded
 * document should only ever hint at the fact it was rendered from.
 *
 * Everything is bounded: at most `MAX_SEED_FACTS` documents, each at most
 * `MAX_SEED_DOC_BYTES` UTF-8 bytes, and the batch at most
 * `MAX_SEED_TOTAL_BYTES`. A bank is model-visible memory; an unbounded seed
 * would be an injection surface and a cost surprise.
 */

import { retainMemories } from '../http-client.js'
import { factAnchor, isFactId } from './anchor.js'
import {
  EVIDENCE_TYPES,
  FACT_STATUSES,
  FactValidationError,
  MAX_CLAIM_CHARS,
  MAX_EVIDENCE_REFS,
} from './model.js'

/** Document envelope written into every seeded fact document. */
export const FACT_SEED_SCHEMA = 'dsh-hindsight-tuner/fact-seed@1'

/** At most this many facts per explicit seed call. */
export const MAX_SEED_FACTS = 100
/** At most this many UTF-8 bytes in one rendered fact document. */
export const MAX_SEED_DOC_BYTES = 8000
/** At most this many UTF-8 bytes in one seed batch. */
export const MAX_SEED_TOTAL_BYTES = 200_000

/**
 * Default tags for seeded documents.
 *
 * `source:fact` is the coarse family tag (what the bank is looking at),
 * `source:fact-registry` distinguishes the registry bridge from ordinary
 * retained session facts (the A4 vs A5 experiment arms in the P3 protocol), and
 * `harness:dsh` matches every other plugin-owned document so existing tag-based
 * tooling keeps working. The list is frozen because an experiment arm depends on
 * these exact strings; changing one changes what a bank can be filtered by.
 */
export const FACT_SEED_TAGS = Object.freeze(['source:fact', 'source:fact-registry', 'harness:dsh'])

const MAX_RENDERED_CLAIM_CHARS = MAX_CLAIM_CHARS
const MAX_RENDERED_TITLE_CHARS = 160
const MAX_RENDERED_URI_CHARS = 200
const MAX_RENDERED_SCOPE_CHARS = 120
const MAX_RENDERED_ID_CHARS = 120
const MAX_RENDERED_METHOD_CHARS = 160
const MAX_RENDERED_EVIDENCE_REFS = MAX_EVIDENCE_REFS
const MAX_SKIPPED_ROWS = 200
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu
const COMMIT_RE = /^[0-9a-f]{7,64}$/i
const SHA256_RE = /^[0-9a-f]{64}$/i
const ANCHOR_OPEN_RE = /\[\[fact:/gi

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function byteLength(text) {
  return Buffer.byteLength(String(text ?? ''), 'utf8')
}

/** Character-safe clip that never leaves a lone surrogate behind. */
function clipCodePoints(text, max) {
  const chars = [...String(text ?? '')]
  if (chars.length <= max) return chars.join('')
  return `${chars.slice(0, Math.max(0, max - 1)).join('')}…`
}

/**
 * One-line, bounded, anchor-defanged text for a rendered field.
 *
 * Defanging matters because claim/URI text is user-controlled: `[[fact:` is
 * rewritten as `[ [fact:` so `extractFactIds()` cannot pick up a forged
 * identity from a seeded document. Whitespace is collapsed because the
 * document is line-oriented and an embedded newline could fake a Markdown
 * heading or a second anchor line.
 */
function safeInline(value, max = MAX_RENDERED_SCOPE_CHARS) {
  if (typeof value !== 'string') return ''
  let text = value.replace(CONTROL_RE, ' ').replace(/\s+/gu, ' ').trim()
  text = text.replace(ANCHOR_OPEN_RE, '[ [fact:')
  return clipCodePoints(text, max)
}

/** Format `scope` as a single line, omitting absent optional fields. */
function formatScope(scope) {
  const source = isPlainObject(scope) ? scope : {}
  const parts = []
  if (typeof source.tenantId === 'string' && source.tenantId.trim()) {
    parts.push(`tenant=${safeInline(source.tenantId, 80)}`)
  }
  if (typeof source.projectId === 'string' && source.projectId.trim()) {
    parts.push(`project=${safeInline(source.projectId, MAX_RENDERED_SCOPE_CHARS)}`)
  } else {
    parts.push('project=(none)')
  }
  if (typeof source.branch === 'string' && source.branch.trim()) {
    parts.push(`branch=${safeInline(source.branch, MAX_RENDERED_SCOPE_CHARS)}`)
  }
  if (typeof source.taskId === 'string' && source.taskId.trim()) {
    parts.push(`task=${safeInline(source.taskId, MAX_RENDERED_SCOPE_CHARS)}`)
  }
  return parts.join(' · ')
}

/** Short human timestamp (the ISO value is stored as-is; this only validates). */
function isoOrEmpty(value) {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) return ''
  return new Date(value).toISOString()
}

/**
 * Stable backend document id for a fact.
 *
 * `factdoc-fact-<hash>` keeps the registry identity visible in the bank and is
 * lowercase/hyphen-only, which every HTTP path and JSON document id tolerates.
 * The collision suffix of a fact id is part of the input, so two same-claim
 * facts on different branches keep distinct document ids.
 *
 * @param {string} factId
 * @returns {string}
 * @throws {TypeError} when the id is not registry-shaped (a typo would seed a
 *   document nothing can ever attribute, so the caller must fail loudly)
 */
export function factDocumentId(factId) {
  if (!isFactId(factId)) {
    throw new TypeError(`factDocumentId requires a registry-shaped fact id (got ${JSON.stringify(factId)})`)
  }
  return `factdoc-${String(factId).trim().toLowerCase()}`
}

function formatCommit(value) {
  const text = safeInline(value, 64)
  return COMMIT_RE.test(text) ? text.toLowerCase() : ''
}

function formatHashPrefix(value) {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  if (SHA256_RE.test(text)) return `${text.slice(0, 16).toLowerCase()}…`
  return safeInline(text, 16)
}

function formatValidity(validity, now) {
  const source = isPlainObject(validity) ? validity : {}
  const lines = []
  const introduced = formatCommit(source.introducedAtCommit)
  if (introduced) lines.push(`- introduced at: ${introduced}`)
  const invalidated = formatCommit(source.invalidatedAtCommit)
  if (invalidated) lines.push(`- invalidated at: ${invalidated}`)
  if (Number.isSafeInteger(source.expiresAt) && source.expiresAt > 0) {
    const stamp = new Date(source.expiresAt)
    // Model validation bounds expiresAt to a safe integer, not to the Date
    // range; an out-of-range value must not make rendering throw.
    if (Number.isFinite(stamp.getTime())) {
      const expired = source.expiresAt <= now ? ' (expired)' : ''
      lines.push(`- expires: ${stamp.toISOString()}${expired}`)
    } else {
      lines.push(`- expires: ${source.expiresAt} (invalid timestamp)`)
    }
  }
  if (lines.length === 0) lines.push('- no commit or time bounds')
  return lines
}

/**
 * Redact credential-shaped fragments from an evidence URI.
 *
 * Evidence URIs are normally repo-relative paths, but a fact can be added with
 * any string. A seeded document is model-visible memory, so a `?token=...`
 * query or `//user:pass@` authority must never be copied into the bank. The
 * claim itself is rendered verbatim (that is the fact's content and the user's
 * deliberate assertion), but a URI is a pointer and has no reason to carry a
 * secret.
 */
function redactUriSecrets(uri) {
  if (typeof uri !== 'string') return uri
  return uri
    .replace(/((?:token|secret|password|passwd|api[_-]?key|access[_-]?token)=)[^&\s]+/gi, '$1[redacted]')
    .replace(/\/\/[^/@\s]+@/g, '//[redacted]@')
}

function formatEvidenceLine(ref, index) {
  const source = isPlainObject(ref) ? ref : {}
  const type = EVIDENCE_TYPES.includes(source.type) ? source.type : safeInline(source.type, 40) || 'unknown'
  const bits = [`- [${type}]`]
  const uri = safeInline(redactUriSecrets(source.uri), MAX_RENDERED_URI_CHARS)
  if (uri) bits.push(uri)
  const commit = formatCommit(source.commitSha)
  if (commit) bits.push(`commit ${commit}`)
  const hash = formatHashPrefix(source.contentHash)
  if (hash) bits.push(`sha256 ${hash}`)
  if (source.result === 'pass' || source.result === 'fail' || source.result === 'unknown') {
    bits.push(`result=${source.result}`)
  }
  const validator = safeInline(source.validatorId, 60)
  if (validator) bits.push(`validator=${validator}`)
  return `${bits.join(' · ')} (ref ${index + 1})`
}

/**
 * One rendered document, before byte-bound clipping.
 *
 * Kept as a pure function of `(fact, claimText, evidenceRefs, now)` so the
 * shrink loop in `renderFactDocument()` only changes the bounded inputs, never
 * the structure (title / anchor / marker stay in the same place).
 */
function buildDocument(fact, { claimText, evidenceRefs, now }) {
  const factId = String(fact.factId).trim().toLowerCase()
  const type = safeInline(fact.type, 64) || 'unknown'
  const status = safeInline(fact.status, 40) || 'candidate'
  const scope = formatScope(fact.scope)
  const verificationMethod = safeInline(fact.verificationMethod, MAX_RENDERED_METHOD_CHARS)
  const verifiedAt = isoOrEmpty(fact.verifiedAt)

  const lines = [
    `# Fact: ${safeInline(claimText, MAX_RENDERED_TITLE_CHARS) || factId}`,
    '',
    // The exact machine-readable anchor. The governor's MemoryView extraction
    // searches for this line; keep it alone on its own line.
    factAnchor(factId),
    '',
    `<!-- ${FACT_SEED_SCHEMA} -->`,
    '',
    '## Identity',
    `- id: ${safeInline(factId, MAX_RENDERED_ID_CHARS)}`,
    `- type: ${type}`,
    `- status: ${status}`,
    `- scope: ${scope}`,
    '',
    '## Claim',
    claimText || '(empty claim)',
    '',
    '## Validity',
    ...formatValidity(fact.validity, now),
    '',
    '## Evidence',
  ]
  if (evidenceRefs.length === 0) {
    lines.push('- no evidence refs')
  } else {
    for (let index = 0; index < evidenceRefs.length; index += 1) {
      lines.push(formatEvidenceLine(evidenceRefs[index], index))
    }
  }
  lines.push('', '## Verification')
  if (verificationMethod) lines.push(`- method: ${verificationMethod}`)
  if (verifiedAt) lines.push(`- verified at: ${verifiedAt}`)
  if (!verificationMethod && !verifiedAt) lines.push('- not verified by a validator registry')
  lines.push('', `<!-- ${FACT_SEED_SCHEMA} seed marker · fact ${factId} -->`, '')
  return lines.join('\n')
}

/** Character-safe truncation to a UTF-8 byte ceiling, with an explicit marker. */
function clipTextToBytes(text, maxBytes, suffix) {
  if (byteLength(text) <= maxBytes) return text
  const chars = [...String(text)]
  let low = 0
  let high = chars.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    const candidate = `${chars.slice(0, mid).join('')}${suffix}`
    if (byteLength(candidate) <= maxBytes) low = mid
    else high = mid - 1
  }
  return `${chars.slice(0, low).join('')}${suffix}`
}

/**
 * Render one fact as a bounded Markdown document.
 *
 * The anchor line, identity block and seed markers are never dropped; if the
 * document is too large the claim is shortened first, then evidence refs are
 * removed from the end, and only as a last resort is the tail truncated. This
 * keeps the document attributable even at the byte ceiling.
 *
 * @param {object} fact validated-ish fact record (only `factId` is required)
 * @param {{now?: number|Date, maxBytes?: number}} [options] `now` only controls
 *   the `(expired)` annotation; it is not embedded in the document.
 * @returns {string} markdown ending with a newline
 * @throws {TypeError} for a malformed fact/id
 */
export function renderFactDocument(fact, options = {}) {
  if (!isPlainObject(fact)) throw new TypeError('renderFactDocument requires a fact record')
  if (!isFactId(fact.factId)) {
    throw new TypeError(`renderFactDocument requires a registry-shaped fact id (got ${JSON.stringify(fact.factId)})`)
  }
  const nowValue = options.now instanceof Date
    ? options.now.getTime()
    : Number.isFinite(options.now) ? options.now : Date.now()
  const maxBytes = Number.isSafeInteger(options.maxBytes) && options.maxBytes > 256
    ? options.maxBytes
    : MAX_SEED_DOC_BYTES
  let claimText = safeInline(typeof fact.claim === 'string' ? fact.claim : '', MAX_RENDERED_CLAIM_CHARS)
  let evidenceRefs = Array.isArray(fact.evidenceRefs)
    ? fact.evidenceRefs.slice(0, MAX_RENDERED_EVIDENCE_REFS)
    : []
  let document = `${buildDocument(fact, { claimText, evidenceRefs, now: nowValue })}\n`

  while (byteLength(document) > maxBytes) {
    // Preserve the claim (the actual memory) before provenance pointers: drop
    // the trailing evidence bullets first, and only then shorten the claim.
    if (evidenceRefs.length > 0) {
      evidenceRefs = evidenceRefs.slice(0, -1)
      document = `${buildDocument(fact, { claimText, evidenceRefs, now: nowValue })}\n`
      continue
    }
    const claimChars = [...claimText].length
    if (claimChars > 160) {
      claimText = clipCodePoints(claimText, Math.max(120, Math.floor(claimChars * 0.6)))
      document = `${buildDocument(fact, { claimText, evidenceRefs, now: nowValue })}\n`
      continue
    }
    document = clipTextToBytes(
      document,
      maxBytes,
      '\n[… truncated to fit the fact-seed@1 document bound]\n',
    )
    break
  }
  return document
}

/**
 * Normalize the status filter for a seed selection.
 *
 * Explicit statuses are validated rather than silently intersected: a typo in a
 * tool argument must not quietly seed nothing (or seed a status the caller did
 * not intend). The default is the only automatic status, `verified`.
 */
function normalizeSeedStatuses(input) {
  if (input === undefined || input === null) return ['verified']
  if (!Array.isArray(input) || input.length === 0) {
    throw new FactValidationError('seed statuses must be a non-empty array of fact statuses')
  }
  const statuses = []
  for (const raw of input) {
    const value = String(raw ?? '').trim().toLowerCase()
    if (!FACT_STATUSES.includes(value)) {
      throw new FactValidationError(`unknown fact status ${JSON.stringify(raw)}; use one of: ${FACT_STATUSES.join(', ')}`)
    }
    if (!statuses.includes(value)) statuses.push(value)
  }
  return statuses
}

function normalizeSeedLimit(input) {
  if (input === undefined || input === null) return MAX_SEED_FACTS
  const value = Number(input)
  if (!Number.isFinite(value) || value < 1) return MAX_SEED_FACTS
  return Math.max(1, Math.min(MAX_SEED_FACTS, Math.trunc(value)))
}

function normalizeSeedMaxBytes(input) {
  if (input === undefined || input === null) return MAX_SEED_TOTAL_BYTES
  const value = Number(input)
  if (!Number.isFinite(value) || value < 1) return MAX_SEED_TOTAL_BYTES
  return Math.max(1, Math.min(MAX_SEED_TOTAL_BYTES, Math.trunc(value)))
}

/** Accept a registry snapshot, a facts map, a record array, or one record. */
function collectFacts(source) {
  if (Array.isArray(source)) return source.filter(isPlainObject)
  if (!isPlainObject(source)) return []
  if (typeof source.factId === 'string' && 'claim' in source) return [source]
  if (isPlainObject(source.facts)) return Object.values(source.facts).filter(isPlainObject)
  return Object.values(source).filter((value) => isPlainObject(value) && typeof value.factId === 'string')
}

/**
 * Select the facts that may be seeded into the bank.
 *
 * Deterministic: candidates are sorted by `factId` (a plain code-unit
 * comparison, not locale-dependent), then filtered by status, capped by
 * `limit`, and finally capped by the total rendered-byte budget. Skipped counts
 * are reported per status so the tool can say "3 candidate facts are not
 * verified" instead of silently seeding nothing.
 *
 * @param {object|object[]} factsSource registry snapshot, facts map, array, or one record
 * @param {{statuses?: string[], limit?: number, maxBytes?: number, maxDocBytes?: number, now?: number|Date}} [options]
 * @returns {{
 *   schema: string,
 *   statuses: string[],
 *   limit: number,
 *   maxBytes: number,
 *   facts: object[],
 *   items: Array<{factId: string, document_id: string, content: string, bytes: number}>,
 *   skipped: Array<{factId: string|null, status: string|null, reason: string}>,
 *   skippedByStatus: Record<string, number>,
 *   droppedByLimit: number,
 *   droppedByBytes: number,
 *   invalidRecords: number,
 *   bytes: number,
 * }}
 */
export function selectSeedableFacts(factsSource, options = {}) {
  const statuses = normalizeSeedStatuses(options.statuses)
  const limit = normalizeSeedLimit(options.limit)
  const maxBytes = normalizeSeedMaxBytes(options.maxBytes)
  const maxDocBytes = Number.isSafeInteger(options.maxDocBytes) && options.maxDocBytes > 256
    ? options.maxDocBytes
    : MAX_SEED_DOC_BYTES
  const now = options.now instanceof Date
    ? options.now.getTime()
    : Number.isFinite(options.now) ? options.now : Date.now()

  const records = collectFacts(factsSource)
    .slice()
    .sort((left, right) => {
      const a = typeof left?.factId === 'string' ? left.factId : ''
      const b = typeof right?.factId === 'string' ? right.factId : ''
      return a < b ? -1 : a > b ? 1 : 0
    })

  const facts = []
  const items = []
  const skipped = []
  const skippedByStatus = {}
  let droppedByLimit = 0
  let droppedByBytes = 0
  let invalidRecords = 0
  let bytes = 0

  for (const record of records) {
    const factId = typeof record.factId === 'string' ? record.factId.trim().toLowerCase() : ''
    if (!isFactId(factId)) {
      invalidRecords += 1
      if (skipped.length < MAX_SKIPPED_ROWS) skipped.push({ factId: factId || null, status: null, reason: 'not a registry fact record' })
      continue
    }
    const status = typeof record.status === 'string' ? record.status : 'unknown'
    if (!statuses.includes(status)) {
      skippedByStatus[status] = (skippedByStatus[status] ?? 0) + 1
      if (skipped.length < MAX_SKIPPED_ROWS) {
        skipped.push({ factId, status, reason: `status ${status} is not in [${statuses.join(', ')}]` })
      }
      continue
    }
    if (facts.length >= limit) {
      droppedByLimit += 1
      continue
    }
    let content
    try {
      content = renderFactDocument({ ...record, factId }, { now, maxBytes: maxDocBytes })
    } catch (error) {
      invalidRecords += 1
      if (skipped.length < MAX_SKIPPED_ROWS) {
        skipped.push({ factId, status, reason: `render failed: ${String(error?.message ?? error)}` })
      }
      continue
    }
    const documentBytes = byteLength(content)
    if (bytes + documentBytes > maxBytes) {
      droppedByBytes += 1
      continue
    }
    bytes += documentBytes
    facts.push(record)
    items.push({ factId, document_id: factDocumentId(factId), content, bytes: documentBytes })
  }

  return {
    schema: FACT_SEED_SCHEMA,
    statuses,
    limit,
    maxBytes,
    facts,
    items,
    skipped,
    skippedByStatus,
    droppedByLimit,
    droppedByBytes,
    invalidRecords,
    bytes,
  }
}

/** Merge default seed tags with caller tags, trimming/deduping deterministically. */
function mergeSeedTags(tags) {
  const merged = []
  for (const tag of [...FACT_SEED_TAGS, ...(Array.isArray(tags) ? tags : [])]) {
    if (typeof tag !== 'string') continue
    const value = tag.trim().slice(0, 64)
    if (value && !merged.includes(value)) merged.push(value)
  }
  return merged
}

function clipError(error, limit = 240) {
  const text = String(error?.message ?? error ?? 'unknown error').replace(/\s+/g, ' ').trim()
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

/**
 * Seed verified facts into a Hindsight bank.
 *
 * Pipeline: select (status + deterministic order + bounds) -> render -> one
 * `retainMemories({items, async: true})` call. The retain call is injected
 * (`options.retain`) so tests can capture exactly what would be sent without
 * HTTP; the default is the real `retainMemories` from `lib/http-client.js`.
 *
 * `dryRun` performs zero HTTP (and does not even look at `apiUrl`/`apiToken`):
 * it returns the planned document ids and byte count, which is what the tool
 * shows before a user decides to publish. A failure is returned as
 * `{ok:false, status, error}` rather than thrown — the tool layer turns it into
 * text and never breaks a turn.
 *
 * An empty selection is a successful no-op (`ok:true, count:0`) because "there
 * are no verified facts yet" is a normal state, not an error.
 *
 * @param {object} options
 * @param {string} [options.apiUrl]
 * @param {string} [options.apiToken]
 * @param {(() => string|null)} [options.tokenProvider] live token refresh for HTTP
 * @param {string} [options.bankId]
 * @param {object|object[]} [options.facts] registry snapshot/map/array
 * @param {string[]} [options.tags] extra tags merged with `FACT_SEED_TAGS`
 * @param {unknown} [options.observationScopes] forwarded to `retainMemories`
 * @param {number} [options.timeoutMs]
 * @param {boolean} [options.dryRun]
 * @param {Function} [options.retain] injectable retain implementation
 * @param {string[]} [options.statuses]
 * @param {number} [options.limit]
 * @param {number} [options.maxBytes]
 * @param {number} [options.maxDocBytes]
 * @param {number|Date} [options.now]
 * @returns {Promise<object>} seed result; never throws for HTTP/retain failures
 */
export async function seedVerifiedFacts({
  apiUrl,
  apiToken,
  tokenProvider,
  bankId,
  facts: factsSource,
  tags,
  observationScopes,
  timeoutMs = 10_000,
  dryRun = false,
  retain = retainMemories,
  statuses,
  limit,
  maxBytes,
  maxDocBytes,
  now,
} = {}) {
  const seedTags = mergeSeedTags(tags)
  let selection
  try {
    selection = selectSeedableFacts(factsSource, { statuses, limit, maxBytes, maxDocBytes, now })
  } catch (error) {
    return {
      schema: FACT_SEED_SCHEMA,
      ok: false,
      status: 0,
      dryRun: dryRun === true,
      bankId: typeof bankId === 'string' ? bankId : null,
      count: 0,
      documentIds: [],
      skipped: { byStatus: {}, droppedByLimit: 0, droppedByBytes: 0 },
      bytes: 0,
      tags: seedTags,
      error: clipError(error),
    }
  }

  const cleanBank = typeof bankId === 'string' ? bankId.trim() : ''
  const base = {
    schema: FACT_SEED_SCHEMA,
    ok: true,
    status: 0,
    dryRun: dryRun === true,
    bankId: cleanBank || null,
    count: selection.items.length,
    documentIds: selection.items.map((item) => item.document_id),
    skipped: {
      byStatus: selection.skippedByStatus,
      droppedByLimit: selection.droppedByLimit,
      droppedByBytes: selection.droppedByBytes,
      invalidRecords: selection.invalidRecords,
    },
    bytes: selection.bytes,
    tags: seedTags,
    error: null,
  }

  if (base.dryRun) return base
  if (base.count === 0) {
    // Nothing to publish: a normal no-op, not an error, and no request is made.
    return { ...base, reason: 'no-seedable-facts' }
  }
  if (!cleanBank) {
    return { ...base, ok: false, status: 400, error: 'seedVerifiedFacts requires bankId for a real seed' }
  }
  if (typeof apiUrl !== 'string' || !apiUrl.trim()) {
    return { ...base, ok: false, status: 400, error: 'seedVerifiedFacts requires apiUrl for a real seed' }
  }
  if (typeof retain !== 'function') {
    return { ...base, ok: false, status: 400, error: 'seedVerifiedFacts requires a retain function' }
  }

  const requestTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.trunc(timeoutMs) : 10_000
  const items = selection.items.map((item) => ({ content: item.content, document_id: item.document_id }))
  try {
    const res = await retain({
      apiUrl,
      apiToken,
      tokenProvider,
      bankId: cleanBank,
      items,
      async: true,
      tags: seedTags,
      ...(observationScopes !== undefined ? { observationScopes } : {}),
      timeoutMs: requestTimeoutMs,
    })
    if (!res || res.ok !== true) {
      return {
        ...base,
        ok: false,
        status: Number.isFinite(res?.status) ? res.status : 0,
        error: clipError(res?.error ?? 'retainMemories failed'),
        operationId: res?.operationId ?? null,
      }
    }
    return {
      ...base,
      status: Number.isFinite(res.status) ? res.status : 200,
      operationId: res.operationId ?? null,
    }
  } catch (error) {
    // retainMemories normally resolves an error result; a throwing transport
    // (or an injected test double) must still become a value, never a turn error.
    return { ...base, ok: false, status: 0, error: clipError(error) }
  }
}

function summarizeSkipped(skipped) {
  if (!isPlainObject(skipped)) return ''
  const parts = []
  for (const [status, count] of Object.entries(skipped.byStatus ?? {})) {
    if (Number.isFinite(count) && count > 0) parts.push(`${count} ${status}`)
  }
  if (Number.isFinite(skipped.droppedByLimit) && skipped.droppedByLimit > 0) {
    parts.push(`${skipped.droppedByLimit} over limit`)
  }
  if (Number.isFinite(skipped.droppedByBytes) && skipped.droppedByBytes > 0) {
    parts.push(`${skipped.droppedByBytes} over byte cap`)
  }
  return parts.length > 0 ? `skipped ${parts.join(', ')}` : ''
}

/**
 * One-line human summary of a seed result for the native tool.
 *
 * Deliberately claim-free: it names counts, bytes, document ids (only for a dry
 * run, where the ids *are* the preview) and the bank/operation. A tool response
 * ends up in a transcript, so it must not paste fact text.
 *
 * @param {object} result value returned by `seedVerifiedFacts`
 * @returns {string}
 */
export function seedSummary(result) {
  if (!isPlainObject(result)) return 'fact seed: no result'
  const count = Number.isSafeInteger(result.count) ? result.count : 0
  const bytes = Number.isSafeInteger(result.bytes) ? result.bytes : 0
  const skipped = summarizeSkipped(result.skipped)
  if (result.ok !== true) {
    const status = Number.isFinite(result.status) && result.status > 0 ? ` (${result.status})` : ''
    return `fact seed failed${status}: ${result.error ?? 'unknown error'}`
  }
  if (result.dryRun === true) {
    const ids = Array.isArray(result.documentIds) ? result.documentIds : []
    const shown = ids.slice(0, 8)
    const more = ids.length - shown.length
    const idText = shown.length > 0 ? `: ${shown.join(', ')}${more > 0 ? `, …+${more}` : ''}` : ''
    return `fact seed dry run: would upsert ${count} document(s), ${bytes} bytes${idText}` +
      (skipped ? ` · ${skipped}` : '')
  }
  if (count === 0) {
    return `fact seed: no seedable facts${skipped ? ` (${skipped})` : ''}`
  }
  const operation = result.operationId ? `, operation ${result.operationId}` : ''
  return `fact seed: upserted ${count} fact document(s), ${bytes} bytes into bank ${result.bankId ?? '?'}${operation}` +
    (skipped ? ` · ${skipped}` : '')
}

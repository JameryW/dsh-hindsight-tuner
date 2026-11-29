/**
 * Strict content-level MemorySnapshot (`dsh-hindsight-tuner/memory-snapshot@1`).
 *
 * WHY this exists
 * ---------------
 * The frozen-bank A/B protocol proves an experiment ran against the same memory
 * bank. The format@2 fingerprint in `eval/bank.mjs` hashes the Pages *tree* and
 * the bank stats only. Page bodies never appear in the tree, so rewriting a
 * body — or replacing the whole bank with identically shaped pages — was
 * invisible. This module defines a manifest that records a sha256 of every page
 * body, hashes the tree and stats with the same filtering rules, and binds them
 * into one root digest.
 *
 * HONEST COVERAGE
 * ---------------
 * The Hindsight HTTP API exposes pages, tree and stats. It does not expose an
 * atomic-fact listing, and nothing in the API can prove that embeddings or the
 * vector index are unchanged. A snapshot therefore declares that limitation
 * instead of implying it:
 *
 *   coverage.pageBodies      'complete' | 'partial'   (all bodies read or not)
 *   coverage.sourceDocuments 'hashed'  | 'unavailable'
 *   coverage.atomicFacts     'unavailable'            (never anything else)
 *
 * `partial` is derived from `coverage.pageBodies` only. A capture whose every
 * page body was read is content-complete for its declared scope; the metadata
 * that can never be verified is reported by `inspectSnapshot()` and by
 * verification results so nobody can read a content snapshot as a full backend
 * proof.
 *
 * WHAT THE ROOT HASH COMMITS TO
 * -----------------------------
 * `rootHash = sha256(canonicalJson(fields))` over the snapshot's *identity*
 * fields: schema, bank, repository, historyCutoff, backend, pageTreeHash,
 * statsHash, pageHashes, optional sourceDocumentHashes, and coverage. It
 * deliberately excludes `capturedAt` (a timestamp is not content) and `partial`
 * (derived from coverage). Any hand edit to identity or content is therefore
 * detected on read, while re-capturing an unchanged bank stays byte-stable.
 *
 * The module is pure: no HTTP, no file I/O. `snapshot-store.js` owns the disk
 * format and `eval/bank.mjs` owns capturing from a live bank.
 */

import { canonicalJson, hashPageBodies, sha256Hex } from './content-hash.js'

/** Schema id written into every strict snapshot. Bump only with a migration. */
export const SNAPSHOT_SCHEMA = 'dsh-hindsight-tuner/memory-snapshot@1'

/** Human-readable description of the root digest input (recorded nowhere yet). */
export const SNAPSHOT_ALGORITHM =
  'sha256(canonical-json({schema,bank,bankConfigHash?,repository?,historyCutoff?,backend?,pageTreeHash,statsHash,pageHashes,sourceDocumentHashes?,coverage}))'

const HASH_PATTERN = /^[0-9a-f]{64}$/
const HEAD_SHA_PATTERN = /^[0-9a-f]{7,64}$/i
const PAGE_BODY_COVERAGE = new Set(['complete', 'partial'])
const SOURCE_DOC_COVERAGE = new Set(['hashed', 'unavailable'])
const COVERAGE_KEYS = new Set(['pageBodies', 'sourceDocuments', 'atomicFacts', 'unreadablePages'])
const PAGE_HASH_KEYS = new Set(['id', 'path', 'name', 'bodyHash'])
const UNREADABLE_KEYS = new Set(['id', 'path', 'name', 'error'])
const REPOSITORY_KEYS = new Set(['repo', 'headSha'])
const HISTORY_CUTOFF_KEYS = new Set(['asOf', 'commit'])
const BACKEND_KEYS = new Set(['name', 'version', 'models'])
const MAX_ERROR_LENGTH = 240

/** A strict snapshot is malformed, unsupported, or was edited after capture. */
export class SnapshotError extends Error {
  constructor(message, details = {}) {
    super(message)
    this.name = 'SnapshotError'
    Object.assign(this, details)
  }
}

function fail(context, message) {
  throw new SnapshotError(`${context}: ${message}`)
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function assertKnownKeys(object, allowed, context) {
  const unknown = Object.keys(object).filter((key) => !allowed.has(key))
  if (unknown.length > 0) {
    fail(
      context,
      `unexpected key(s) ${unknown.map((key) => JSON.stringify(key)).join(', ')}; ` +
        `allowed keys are ${[...allowed].join(', ')}. Page bodies are never stored in a manifest.`,
    )
  }
}

function requireString(value, field, context) {
  if (typeof value !== 'string' || !value.trim()) {
    fail(context, `${field} must be a non-empty string (got ${JSON.stringify(value === undefined ? null : value)})`)
  }
  return value.trim()
}

function requireHash(value, field, context) {
  if (typeof value !== 'string' || !HASH_PATTERN.test(value)) {
    fail(context, `${field} must be a 64-character lowercase sha256 hex digest (got ${JSON.stringify(value === undefined ? null : value)})`)
  }
  return value
}

function comparePageId(a, b) {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

function clipError(error) {
  const text = String(error ?? '').replace(/\s+/g, ' ').trim()
  return text.length > MAX_ERROR_LENGTH ? `${text.slice(0, MAX_ERROR_LENGTH - 3)}...` : text
}

function normalizeCapturedAt(capturedAt, context) {
  if (capturedAt instanceof Date) {
    if (Number.isNaN(capturedAt.getTime())) fail(context, 'capturedAt Date is invalid')
    return capturedAt.toISOString()
  }
  if (capturedAt === undefined) return new Date().toISOString()
  const text = requireString(capturedAt, 'capturedAt', context)
  if (Number.isNaN(Date.parse(text))) {
    fail(context, `capturedAt must be an ISO timestamp (got ${JSON.stringify(text)})`)
  }
  return text
}

function normalizeBank(bank, context) {
  if (!isPlainObject(bank)) fail(context, 'bank must be an object {apiUrl, bankId}')
  const apiUrl = requireString(bank.apiUrl, 'bank.apiUrl', `${context} bank`)
  if (!/^https?:\/\//i.test(apiUrl)) {
    fail(`${context} bank`, `apiUrl must be an http(s) URL such as http://127.0.0.1:9077 (got ${JSON.stringify(apiUrl)})`)
  }
  const bankId = requireString(bank.bankId, 'bank.bankId', `${context} bank`)
  return { apiUrl: apiUrl.replace(/\/+$/, ''), bankId }
}

function normalizeRepository(repository, context) {
  if (!isPlainObject(repository)) fail(context, 'repository must be an object {repo?, headSha?}')
  assertKnownKeys(repository, REPOSITORY_KEYS, `${context} repository`)
  const repo = repository.repo === undefined ? undefined : requireString(repository.repo, 'repo', `${context} repository`)
  const headSha =
    repository.headSha === undefined ? undefined : requireString(repository.headSha, 'headSha', `${context} repository`)
  if (!repo && !headSha) fail(`${context} repository`, 'needs repo and/or headSha')
  if (headSha !== undefined && !HEAD_SHA_PATTERN.test(headSha)) {
    fail(`${context} repository`, `headSha must be a 7-64 character hex git object id (got ${JSON.stringify(headSha)})`)
  }
  return { ...(repo ? { repo } : {}), ...(headSha ? { headSha } : {}) }
}

function normalizeHistoryCutoff(historyCutoff, context) {
  if (historyCutoff instanceof Date) {
    if (Number.isNaN(historyCutoff.getTime())) fail(context, 'historyCutoff Date is invalid')
    return { asOf: historyCutoff.toISOString() }
  }
  if (typeof historyCutoff === 'string') {
    const asOf = historyCutoff.trim()
    if (!asOf) fail(context, 'historyCutoff must not be empty')
    return { asOf }
  }
  if (!isPlainObject(historyCutoff)) {
    fail(context, 'historyCutoff must be an ISO timestamp string, a Date, or an object {asOf?, commit?}')
  }
  assertKnownKeys(historyCutoff, HISTORY_CUTOFF_KEYS, `${context} historyCutoff`)
  const asOf =
    historyCutoff.asOf === undefined ? undefined : requireString(historyCutoff.asOf, 'asOf', `${context} historyCutoff`)
  const commit =
    historyCutoff.commit === undefined
      ? undefined
      : requireString(historyCutoff.commit, 'commit', `${context} historyCutoff`)
  if (!asOf && !commit) fail(`${context} historyCutoff`, 'needs asOf and/or commit')
  return { ...(asOf ? { asOf } : {}), ...(commit ? { commit } : {}) }
}

function versionString(value, field, context) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return requireString(value, field, context)
}

function normalizeBackend(backend, context) {
  if (!isPlainObject(backend)) fail(context, 'backend must be an object {name?, version?, models?}')
  assertKnownKeys(backend, BACKEND_KEYS, `${context} backend`)
  const out = {}
  if (backend.name !== undefined) out.name = requireString(backend.name, 'name', `${context} backend`)
  if (backend.version !== undefined) out.version = versionString(backend.version, 'version', `${context} backend`)
  if (backend.models !== undefined) {
    if (!isPlainObject(backend.models)) fail(`${context} backend`, 'models must be an object of string version values')
    const models = {}
    for (const [key, value] of Object.entries(backend.models).sort(([a], [b]) => comparePageId(a, b))) {
      models[key] = versionString(value, `models.${key}`, `${context} backend`)
    }
    if (Object.keys(models).length === 0) fail(`${context} backend`, 'models must not be empty when present')
    out.models = models
  }
  if (Object.keys(out).length === 0) fail(`${context} backend`, 'needs at least one of name, version, models')
  return out
}

function collectHashEntries(value, field, context, { allowEmpty }) {
  if (!Array.isArray(value)) fail(context, `${field} must be an array of {id, path, name, bodyHash} entries`)
  if (!allowEmpty && value.length === 0) fail(context, `${field} must not be empty when present`)
  const seen = new Set()
  return value.map((entry, index) => {
    const entryContext = `${context} ${field}[${index}]`
    if (!isPlainObject(entry)) fail(entryContext, 'must be an object {id, path, name, bodyHash}')
    assertKnownKeys(entry, PAGE_HASH_KEYS, entryContext)
    const id = requireString(entry.id, 'id', entryContext)
    if (seen.has(id)) fail(entryContext, `duplicate id ${JSON.stringify(id)}; entries must be unique`)
    seen.add(id)
    const path = typeof entry.path === 'string' && entry.path.trim() ? entry.path.trim() : id
    const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : id
    return { id, path, name, bodyHash: requireHash(entry.bodyHash, 'bodyHash', entryContext) }
  })
}

function assertSortedHashEntries(entries, field, context) {
  for (let index = 1; index < entries.length; index += 1) {
    if (!(entries[index - 1].id < entries[index].id)) {
      fail(
        context,
        `${field} must be sorted by ascending id with unique ids ` +
          `(found ${JSON.stringify(entries[index - 1].id)} then ${JSON.stringify(entries[index].id)}); ` +
          'the file was reordered after capture',
      )
    }
  }
}

function normalizeUnreadablePages(value, context) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) fail(context, 'unreadablePages must be an array of {id, path, error} entries')
  const seen = new Set()
  const pages = value.map((page, index) => {
    const entryContext = `${context} unreadablePages[${index}]`
    if (!isPlainObject(page)) fail(entryContext, 'must be an object {id, path, error}')
    assertKnownKeys(page, UNREADABLE_KEYS, entryContext)
    const id = requireString(page.id, 'id', entryContext)
    if (seen.has(id)) fail(entryContext, `duplicate page id ${JSON.stringify(id)}`)
    seen.add(id)
    const name = typeof page.name === 'string' && page.name.trim() ? page.name.trim() : undefined
    const path = typeof page.path === 'string' && page.path.trim() ? page.path.trim() : id
    const error = page.error === undefined ? undefined : clipError(page.error)
    return { id, path, ...(name ? { name } : {}), ...(error ? { error } : {}) }
  })
  pages.sort((a, b) => comparePageId(a.id, b.id))
  return pages
}

function hashSourceDocuments(documents) {
  if (!Array.isArray(documents)) {
    throw new SnapshotError('buildManifest: sourceDocuments must be an array of {id|path, body|content}')
  }
  const entries = documents.map((document, index) => {
    const entryContext = `buildManifest: sourceDocuments[${index}]`
    if (!isPlainObject(document)) fail(entryContext, 'must be an object with a stable id or path and a string body/content')
    const id =
      typeof document.id === 'string' && document.id.trim()
        ? document.id.trim()
        : typeof document.path === 'string' && document.path.trim()
          ? document.path.trim()
          : ''
    if (!id) {
      fail(entryContext, 'needs a stable id or path (index-based ids would make the hash depend on array order)')
    }
    const body = document.body ?? document.content ?? document.text
    if (typeof body !== 'string') fail(entryContext, 'needs a string body/content to hash')
    const name = typeof document.name === 'string' && document.name.trim() ? document.name.trim() : id
    const path = typeof document.path === 'string' && document.path.trim() ? document.path.trim() : id
    return { id, path, name, body }
  })
  try {
    return hashPageBodies(entries)
  } catch (error) {
    throw new SnapshotError(`buildManifest: sourceDocuments are invalid: ${error.message}`)
  }
}

/**
 * Compute the snapshot root hash over the identity fields.
 *
 * Exported so `snapshot-store.js` (tamper check), `diffSnapshots()` and tests
 * all recompute the digest the same way instead of re-implementing it. Callers
 * must pass a shape-validated manifest; a malformed one yields a digest but not
 * a meaningful one.
 *
 * @param {object} manifest
 * @returns {string} 64 lowercase hex characters
 */
export function computeRootHash(manifest) {
  const fields = {
    schema: manifest.schema,
    bank: isPlainObject(manifest.bank) ? { apiUrl: manifest.bank.apiUrl, bankId: manifest.bank.bankId } : manifest.bank,
    ...(manifest.bankConfigHash !== undefined ? { bankConfigHash: manifest.bankConfigHash } : {}),
    ...(manifest.repository !== undefined ? { repository: manifest.repository } : {}),
    ...(manifest.historyCutoff !== undefined ? { historyCutoff: manifest.historyCutoff } : {}),
    ...(manifest.backend !== undefined ? { backend: manifest.backend } : {}),
    pageTreeHash: manifest.pageTreeHash,
    statsHash: manifest.statsHash,
    pageHashes: manifest.pageHashes,
    ...(manifest.sourceDocumentHashes !== undefined
      ? { sourceDocumentHashes: manifest.sourceDocumentHashes }
      : {}),
    coverage: manifest.coverage,
  }
  return sha256Hex(canonicalJson(fields))
}

/**
 * Build a strict snapshot manifest from already-fetched, already-hashed data.
 *
 * The caller (eval/bank.mjs) owns HTTP and never hands page bodies here: only
 * `hashPageBodies()` output is accepted, so a manifest cannot accidentally
 * grow a body field. `unreadablePages` is how a capture admits a gap; it flips
 * `coverage.pageBodies` to 'partial' and therefore `partial` to true.
 *
 * @param {object} input
 * @param {{apiUrl: string, bankId: string}} input.bank
 * @param {string} [input.bankConfigHash] sha256 of the bank's service config, when the caller captured it
 * @param {string} input.pageTreeHash sha256 of the content-relevant Pages tree
 * @param {string} input.statsHash sha256 of the content-relevant bank stats
 * @param {Array<{id: string, path?: string, name?: string, bodyHash: string}>} input.pageHashes
 * @param {object|string} [input.repository] {repo?, headSha?} (or a repo path string)
 * @param {string|Date|{asOf?: string, commit?: string}} [input.historyCutoff]
 * @param {{name?: string, version?: string, models?: Record<string, string|number>}} [input.backend]
 * @param {Array<{id?: string, path?: string, name?: string, body: string}>} [input.sourceDocuments]
 * @param {Array<{id: string, path?: string, name?: string, bodyHash: string}>} [input.sourceDocumentHashes]
 * @param {Array<{id: string, path?: string, name?: string, error?: string}>} [input.unreadablePages]
 * @param {string|Date} [input.capturedAt]
 * @returns {object} the manifest, including its `rootHash`
 */
export function buildManifest({
  bank,
  bankConfigHash,
  repository,
  historyCutoff,
  backend,
  pageTreeHash,
  statsHash,
  pageHashes,
  sourceDocuments,
  sourceDocumentHashes,
  unreadablePages,
  capturedAt,
} = {}) {
  const context = 'buildManifest'
  const bankInfo = normalizeBank(bank, context)
  const bankConfig =
    bankConfigHash == null ? undefined : requireHash(bankConfigHash, 'bankConfigHash', context)
  const repositoryInput =
    typeof repository === 'string' ? { repo: repository } : repository === null ? undefined : repository
  const repositoryInfo = repositoryInput === undefined ? undefined : normalizeRepository(repositoryInput, context)
  const historyInfo = historyCutoff == null ? undefined : normalizeHistoryCutoff(historyCutoff, context)
  const backendInfo = backend == null ? undefined : normalizeBackend(backend, context)
  if (sourceDocuments != null && sourceDocumentHashes != null) {
    fail(context, 'pass either sourceDocuments (raw bodies) or sourceDocumentHashes (pre-hashed), not both')
  }

  const pageEntries = collectHashEntries(pageHashes, 'pageHashes', context, { allowEmpty: true })
  pageEntries.sort((a, b) => comparePageId(a.id, b.id))
  const pageIds = new Set(pageEntries.map((entry) => entry.id))

  let sourceEntries
  if (sourceDocuments != null) {
    sourceEntries = hashSourceDocuments(sourceDocuments)
  } else if (sourceDocumentHashes != null) {
    sourceEntries = collectHashEntries(sourceDocumentHashes, 'sourceDocumentHashes', context, { allowEmpty: true })
    sourceEntries.sort((a, b) => comparePageId(a.id, b.id))
  }
  // An empty document list is "no documents supplied", not a hashed-empty
  // coverage claim: omit the field so the manifest says "unavailable" instead of
  // implying that zero documents prove something.
  if (sourceEntries !== undefined && sourceEntries.length === 0) sourceEntries = undefined

  const unreadable = normalizeUnreadablePages(unreadablePages, context)
  const overlap = unreadable.filter((page) => pageIds.has(page.id))
  if (overlap.length > 0) {
    fail(
      context,
      `pageHashes and unreadablePages overlap (${overlap.map((page) => JSON.stringify(page.id)).join(', ')}); ` +
        'a page cannot be both hashed and unreadable',
    )
  }

  const coverage = {
    pageBodies: unreadable.length > 0 ? 'partial' : 'complete',
    sourceDocuments: sourceEntries && sourceEntries.length > 0 ? 'hashed' : 'unavailable',
    atomicFacts: 'unavailable',
  }
  if (unreadable.length > 0) coverage.unreadablePages = unreadable

  const manifest = {
    schema: SNAPSHOT_SCHEMA,
    capturedAt: normalizeCapturedAt(capturedAt, context),
    bank: bankInfo,
    ...(bankConfig ? { bankConfigHash: bankConfig } : {}),
    ...(repositoryInfo ? { repository: repositoryInfo } : {}),
    ...(historyInfo ? { historyCutoff: historyInfo } : {}),
    ...(backendInfo ? { backend: backendInfo } : {}),
    pageTreeHash: requireHash(pageTreeHash, 'pageTreeHash', context),
    statsHash: requireHash(statsHash, 'statsHash', context),
    pageHashes: pageEntries,
    ...(sourceEntries !== undefined ? { sourceDocumentHashes: sourceEntries } : {}),
    coverage,
    partial: coverage.pageBodies === 'partial',
  }
  manifest.rootHash = computeRootHash(manifest)
  return validateManifest(manifest, { context: 'buildManifest result' })
}

/**
 * Validate a strict snapshot manifest, including its root digest.
 *
 * Strict shape validation is the file-integrity story: unknown schema,
 * mis-shaped hashes, page bodies smuggled into `pageHashes`, reordered page
 * lists, and a hand-edited `rootHash` are all rejected with an actionable
 * message instead of being compared as if they were evidence. Unknown extra
 * *top-level* keys are tolerated on purpose so a strict bank-fingerprint file
 * (which carries a format@2 envelope around the same fields) also validates.
 *
 * @param {object} manifest
 * @param {{context?: string}} [options]
 * @returns {object} the same manifest (for chaining)
 */
export function validateManifest(manifest, { context = 'memory snapshot' } = {}) {
  if (!isPlainObject(manifest)) fail(context, 'must be a JSON object')
  if (manifest.schema !== SNAPSHOT_SCHEMA) {
    fail(
      context,
      `unknown schema ${JSON.stringify(manifest.schema === undefined ? null : manifest.schema)}; ` +
        `this build reads ${SNAPSHOT_SCHEMA}. Re-capture the snapshot with a matching plugin version.`,
    )
  }
  normalizeBank(manifest.bank, context)
  if (manifest.bankConfigHash !== undefined) requireHash(manifest.bankConfigHash, 'bankConfigHash', context)
  if (manifest.capturedAt === undefined) fail(context, 'capturedAt must be an ISO timestamp string')
  normalizeCapturedAt(manifest.capturedAt, context)
  if (manifest.repository !== undefined) normalizeRepository(manifest.repository, context)
  if (manifest.historyCutoff !== undefined) normalizeHistoryCutoff(manifest.historyCutoff, context)
  if (manifest.backend !== undefined) normalizeBackend(manifest.backend, context)
  requireHash(manifest.pageTreeHash, 'pageTreeHash', context)
  requireHash(manifest.statsHash, 'statsHash', context)

  const pageEntries = collectHashEntries(manifest.pageHashes, 'pageHashes', context, { allowEmpty: true })
  assertSortedHashEntries(pageEntries, 'pageHashes', context)

  let sourceEntries
  if (manifest.sourceDocumentHashes !== undefined) {
    sourceEntries = collectHashEntries(manifest.sourceDocumentHashes, 'sourceDocumentHashes', context, {
      allowEmpty: false,
    })
    assertSortedHashEntries(sourceEntries, 'sourceDocumentHashes', context)
  }

  const coverage = manifest.coverage
  const coverageContext = `${context} coverage`
  if (!isPlainObject(coverage)) {
    fail(context, 'coverage must be an object {pageBodies, sourceDocuments, atomicFacts}')
  }
  assertKnownKeys(coverage, COVERAGE_KEYS, coverageContext)
  if (!PAGE_BODY_COVERAGE.has(coverage.pageBodies)) {
    fail(coverageContext, `pageBodies must be "complete" or "partial" (got ${JSON.stringify(coverage.pageBodies ?? null)})`)
  }
  if (!SOURCE_DOC_COVERAGE.has(coverage.sourceDocuments)) {
    fail(
      coverageContext,
      `sourceDocuments must be "hashed" or "unavailable" (got ${JSON.stringify(coverage.sourceDocuments ?? null)})`,
    )
  }
  if (coverage.atomicFacts !== 'unavailable') {
    fail(
      coverageContext,
      'atomicFacts must be "unavailable": the Hindsight HTTP API exposes no atomic-fact listing, so a ' +
        `snapshot must not claim to cover it (got ${JSON.stringify(coverage.atomicFacts ?? null)})`,
    )
  }
  const unreadable = normalizeUnreadablePages(coverage.unreadablePages, coverageContext)
  if (coverage.pageBodies === 'partial' && unreadable.length === 0) {
    fail(coverageContext, 'pageBodies is "partial" but no unreadable pages are recorded')
  }
  if (coverage.pageBodies === 'complete' && unreadable.length > 0) {
    fail(coverageContext, 'pageBodies is "complete" but unreadable pages are recorded')
  }
  const sourceHashed = sourceEntries !== undefined && sourceEntries.length > 0
  if (coverage.sourceDocuments === 'hashed' && !sourceHashed) {
    fail(coverageContext, 'sourceDocuments is "hashed" but sourceDocumentHashes is missing')
  }
  if (coverage.sourceDocuments === 'unavailable' && sourceHashed) {
    fail(coverageContext, 'sourceDocuments is "unavailable" but sourceDocumentHashes are present')
  }
  const pageIds = new Set(pageEntries.map((entry) => entry.id))
  const overlap = unreadable.filter((page) => pageIds.has(page.id))
  if (overlap.length > 0) {
    fail(
      coverageContext,
      `unreadablePages overlap hashed page ids (${overlap.map((page) => JSON.stringify(page.id)).join(', ')}); ` +
        'a page cannot be both hashed and unreadable',
    )
  }

  if (typeof manifest.partial !== 'boolean') {
    fail(context, 'partial must be a boolean derived from coverage.pageBodies')
  }
  const expectedPartial = coverage.pageBodies === 'partial'
  if (manifest.partial !== expectedPartial) {
    fail(context, `partial is ${manifest.partial} but coverage.pageBodies implies ${expectedPartial}`)
  }

  requireHash(manifest.rootHash, 'rootHash', context)
  const recomputed = computeRootHash(manifest)
  if (recomputed !== manifest.rootHash) {
    fail(
      context,
      `rootHash ${manifest.rootHash} does not match the snapshot contents (expected ${recomputed}); ` +
        'the file was edited after capture. Re-capture the snapshot instead of hand-editing it.',
    )
  }
  return manifest
}

/** True when `value` looks like a strict memory snapshot (schema match only). */
export function isMemorySnapshot(value) {
  return isPlainObject(value) && value.schema === SNAPSHOT_SCHEMA
}

function describeMetadata(value) {
  if (value === undefined || value === null) return '(none)'
  return canonicalJson(value)
}

/**
 * Human-readable summary of a snapshot, including every coverage gap.
 *
 * The gap list is the point of this function: a reader must be able to tell
 * "content complete, atomic facts unavailable" from "two page bodies could not
 * be read". Tests and the CLI both consume the same lines so the wording cannot
 * drift between them.
 *
 * @param {object} snapshot
 * @param {{context?: string}} [options]
 * @returns {string[]} lines (no trailing newline)
 */
export function inspectSnapshot(snapshot, { context = 'memory snapshot' } = {}) {
  const manifest = validateManifest(snapshot, { context })
  const hashedPages = manifest.pageHashes.length
  const unreadable = manifest.coverage.unreadablePages ?? []
  const totalPages = hashedPages + unreadable.length
  const lines = [
    `${SNAPSHOT_SCHEMA}`,
    `bank: ${manifest.bank.bankId}`,
    `api: ${manifest.bank.apiUrl}`,
    `captured: ${manifest.capturedAt}`,
  ]
  if (manifest.bankConfigHash) lines.push(`bank config: sha256 ${manifest.bankConfigHash}`)
  if (manifest.repository) {
    lines.push(
      `repository: ${manifest.repository.repo ?? '(path not recorded)'}` +
        (manifest.repository.headSha ? ` @ ${manifest.repository.headSha}` : ''),
    )
  }
  if (manifest.historyCutoff) lines.push(`history cutoff: ${describeMetadata(manifest.historyCutoff)}`)
  if (manifest.backend) lines.push(`backend: ${describeMetadata(manifest.backend)}`)
  lines.push(`page tree: ${totalPages} page(s) in scope, tree sha256 ${manifest.pageTreeHash}`)
  lines.push(`stats: sha256 ${manifest.statsHash}`)
  lines.push(`content root: sha256 ${manifest.rootHash}`)
  lines.push(
    `coverage: page bodies ${manifest.coverage.pageBodies}; ` +
      `source documents ${manifest.coverage.sourceDocuments}; atomic facts ${manifest.coverage.atomicFacts}`,
  )
  lines.push('coverage gaps:')
  if (unreadable.length === 0) {
    lines.push(`  - page bodies: all ${hashedPages} page(s) hashed; page-body equality is provable`)
  } else {
    lines.push(
      `  - page bodies: ${unreadable.length} of ${totalPages} page(s) unreadable; ` +
        'page-body equality is NOT provable for them',
    )
    for (const page of unreadable) {
      const error = page.error ? ` (${page.error})` : ''
      lines.push(`      * ${JSON.stringify(page.id)} at ${JSON.stringify(page.path)}${error}`)
    }
  }
  if (manifest.coverage.sourceDocuments === 'unavailable') {
    lines.push('  - source documents: unavailable; no document hashes were supplied at capture time')
  } else {
    lines.push(`  - source documents: ${manifest.sourceDocumentHashes.length} document hash(es) recorded`)
  }
  lines.push(
    '  - atomic facts: unavailable; the Hindsight HTTP API exposes no atomic-fact listing, ' +
      'so atomic-fact equality is not claimed',
  )
  lines.push('  - index/embedding state: not covered by memory-snapshot@1')
  lines.push(
    manifest.partial
      ? 'partial: yes; the snapshot does not cover every page body, so verification must be reported as partial, not verified'
      : 'partial: no; every page body was hashed (content-level guarantee only)',
  )
  lines.push(
    'guarantee: page-content identity for this bank; it does not prove embeddings, ' +
      'index state, or atomic-fact equality',
  )
  return lines
}

function compareMetadataField(out, field, before, after) {
  if (canonicalJson(before === undefined ? null : before) === canonicalJson(after === undefined ? null : after)) return
  out.push({ field, before: before ?? null, after: after ?? null })
}

/**
 * Content diff between two snapshots, using hashes only (never page bodies).
 *
 * `changes` uses a small closed set of types so a CLI can group them:
 * `page-added`, `page-removed`, `page-body`, `page-tree`, `stats`. Identity
 * metadata differences (bank, bank config hash, repository, history cutoff,
 * backend) are kept in `metadata` because they explain a root-hash difference
 * without being a page change. `ok` is true only when the root digests are equal.
 *
 * @param {object} before
 * @param {object} after
 * @returns {{ok: boolean, rootHash: {before: string, after: string, equal: boolean},
 *   changes: Array<object>, metadata: Array<object>,
 *   coverage: {before: object, after: object, differences: string[]}}}
 */
export function diffSnapshots(before, after) {
  const a = validateManifest(before, { context: 'diffSnapshots(before)' })
  const b = validateManifest(after, { context: 'diffSnapshots(after)' })
  const changes = []
  const beforePages = new Map(a.pageHashes.map((entry) => [entry.id, entry]))
  const afterPages = new Map(b.pageHashes.map((entry) => [entry.id, entry]))
  const ids = [...new Set([...beforePages.keys(), ...afterPages.keys()])].sort(comparePageId)
  for (const id of ids) {
    const beforeEntry = beforePages.get(id)
    const afterEntry = afterPages.get(id)
    if (!beforeEntry) {
      changes.push({ type: 'page-added', id, path: afterEntry.path, after: afterEntry.bodyHash })
      continue
    }
    if (!afterEntry) {
      changes.push({ type: 'page-removed', id, path: beforeEntry.path, before: beforeEntry.bodyHash })
      continue
    }
    if (beforeEntry.bodyHash !== afterEntry.bodyHash) {
      changes.push({
        type: 'page-body',
        id,
        path: afterEntry.path,
        before: beforeEntry.bodyHash,
        after: afterEntry.bodyHash,
      })
    }
  }
  if (a.pageTreeHash !== b.pageTreeHash) {
    changes.push({ type: 'page-tree', before: a.pageTreeHash, after: b.pageTreeHash })
  }
  if (a.statsHash !== b.statsHash) {
    changes.push({ type: 'stats', before: a.statsHash, after: b.statsHash })
  }

  const metadata = []
  compareMetadataField(metadata, 'bank', { apiUrl: a.bank.apiUrl, bankId: a.bank.bankId }, {
    apiUrl: b.bank.apiUrl,
    bankId: b.bank.bankId,
  })
  compareMetadataField(metadata, 'bankConfigHash', a.bankConfigHash, b.bankConfigHash)
  compareMetadataField(metadata, 'repository', a.repository, b.repository)
  compareMetadataField(metadata, 'historyCutoff', a.historyCutoff, b.historyCutoff)
  compareMetadataField(metadata, 'backend', a.backend, b.backend)

  const differences = []
  if (a.coverage.pageBodies !== b.coverage.pageBodies) {
    differences.push(`page bodies: ${a.coverage.pageBodies} -> ${b.coverage.pageBodies}`)
  }
  if (a.coverage.sourceDocuments !== b.coverage.sourceDocuments) {
    differences.push(`source documents: ${a.coverage.sourceDocuments} -> ${b.coverage.sourceDocuments}`)
  }
  const beforeGaps = (a.coverage.unreadablePages ?? []).map((page) => page.id)
  const afterGaps = (b.coverage.unreadablePages ?? []).map((page) => page.id)
  if (canonicalJson(beforeGaps) !== canonicalJson(afterGaps)) {
    differences.push(
      `unreadable pages: ${beforeGaps.length > 0 ? beforeGaps.join(', ') : '(none)'} -> ` +
        `${afterGaps.length > 0 ? afterGaps.join(', ') : '(none)'}`,
    )
  }

  const rootHashEqual = a.rootHash === b.rootHash
  return {
    ok: rootHashEqual,
    rootHash: { before: a.rootHash, after: b.rootHash, equal: rootHashEqual },
    changes,
    metadata,
    coverage: { before: a.coverage, after: b.coverage, differences },
  }
}

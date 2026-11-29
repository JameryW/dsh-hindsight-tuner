/**
 * Hindsight bank / pages fingerprinting for A/B evaluation.
 *
 * An experiment result is only meaningful when every arm saw the same memory
 * bank. This module resolves the bank id and API URL the same way the plugin
 * does, captures a stable fingerprint of the bank's Pages tree plus its stats,
 * and verifies that fingerprint before (and after) a run.
 *
 * Fingerprint = sha256 of canonical (recursively key-sorted) JSON of
 * `{tree, stats}` with the server's bookkeeping filtered out (see
 * `VOLATILE_STATS` and `VOLATILE_TREE`). It proves the Pages tree's structure and
 * the memory-bearing stats are byte-for-byte identical (after canonicalisation);
 * it says nothing about page bodies, embeddings, or server internals.
 *
 * A strict snapshot (`format: dsh-hindsight-tuner/bank-fingerprint-strict@1`)
 * goes one level deeper: it reads every page body, hashes it with CRLF-only
 * normalisation, and records the result in a `lib/snapshot` MemorySnapshot
 * manifest bound by a single `rootHash`. That closes the hole where rewriting a
 * page body while keeping the node count was invisible to the tree+stats
 * fingerprint. It still does not prove embeddings or index state, and the
 * manifest says so explicitly through its `coverage` block instead of leaving
 * readers to assume it.
 *
 * Endpoints (verified against Hindsight 0.8.x):
 *   GET {apiUrl}/v1/default/banks/{encodeURIComponent(bank)}/pages/tree
 *   GET {apiUrl}/v1/default/banks/{encodeURIComponent(bank)}/knowledge-base/tree
 *       (legacy alias, used only when pages/tree returns 404)
 *   GET {apiUrl}/v1/default/banks/{encodeURIComponent(bank)}/stats
 *   GET {apiUrl}/v1/default/banks/{encodeURIComponent(bank)}/pages/{pageId}
 *   GET {apiUrl}/v1/default/banks/{encodeURIComponent(bank)}/knowledge-base/pages/{pageId}
 *       (legacy alias, strict snapshots only, used only for an unrouted 404)
 */

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'

import { hashPageBodies, hashTree, sha256Hex } from '../lib/snapshot/content-hash.js'
import {
  SnapshotError,
  buildManifest,
  diffSnapshots,
  validateManifest,
} from '../lib/snapshot/manifest.js'

export const DEFAULT_API_URL = 'http://127.0.0.1:9077'
export const DEFAULT_BANK_TEMPLATE = 'coding-agent::{gitProject}'
export const DEFAULT_TIMEOUT_MS = 15_000
export const FINGERPRINT_FORMAT = 'dsh-hindsight-tuner/bank-fingerprint@2'
export const FINGERPRINT_ALGORITHM = 'sha256(canonical-json({tree,stats-without-operation-counters}))'
/**
 * Strict, content-level fingerprint format. Carries the format@2 fields (so a
 * reader can still diff `tree`/`stats`) plus every field of a
 * `lib/snapshot` MemorySnapshot manifest (`schema`, `pageHashes`, `rootHash`,
 * `coverage`, `partial`, …).
 */
export const STRICT_FINGERPRINT_FORMAT = 'dsh-hindsight-tuner/bank-fingerprint-strict@1'
export const STRICT_FINGERPRINT_ALGORITHM =
  'sha256(canonical-json({schema,bank,bankConfigHash?,repository?,historyCutoff?,backend?,pageTreeHash,statsHash,pageHashes,sourceDocumentHashes?,coverage}))'

/**
 * Bank stats keys that record server bookkeeping, not memory content.
 *
 * They move on their own while a bank is healthy: the page-refresh cron queues
 * operations, maintenance sweeps the ledger, and consolidation records when it
 * last ran. Hashing them made the frozen-bank guard trip on a live bank whose
 * memories and Pages had not changed at all, so they are filtered out of both
 * the digest and the structural diff. Memory-bearing stats (node/link counts,
 * `nodes_by_fact_type`, `total_observations`, …) stay in, and the Pages tree is
 * hashed after dropping only its per-page refresh metadata (see
 * `VOLATILE_TREE`).
 */
const VOLATILE_STATS = new Set([
  'operations_by_status',
  'pending_operations',
  'failed_operations',
  'pending_consolidation',
  'failed_consolidation',
  'last_consolidated_at',
  'last_memory_write_at',
])

/** Stats with the operation bookkeeping removed (shallow copy). */
export function fingerprintStats(stats) {
  if (stats === null || typeof stats !== 'object' || Array.isArray(stats)) return {}
  const copy = {}
  for (const [key, value] of Object.entries(stats)) {
    if (VOLATILE_STATS.has(key)) continue
    copy[key] = value
  }
  return copy
}

/**
 * Page-tree keys that only record when a page last refreshed.
 *
 * The content of a page is not in the tree at all; these fields move whenever
 * the refresh cron rewrites the page, even when the generated body is
 * unchanged. They are excluded so a page refresh is not mistaken for memory
 * drift. A description/tag/structure change still alters the digest.
 */
const VOLATILE_TREE = new Set(['timestamp', 'is_stale', 'last_refresh_failed_at'])

/** Page tree with per-page refresh metadata removed (deep copy). */
export function fingerprintTree(tree) {
  if (Array.isArray(tree)) return tree.map((entry) => fingerprintTree(entry))
  if (tree === null || typeof tree !== 'object') return tree
  const copy = {}
  for (const [key, value] of Object.entries(tree)) {
    if (VOLATILE_TREE.has(key)) continue
    copy[key] = fingerprintTree(value)
  }
  return copy
}

/** A bank/API problem was detected. */
export class BankError extends Error {
  constructor(message, details = {}) {
    super(message)
    this.name = 'BankError'
    Object.assign(this, details)
  }
}

/** An HTTP response was received but was not a success. */
export class BankHttpError extends BankError {
  constructor(status, message, details = {}) {
    super(message, { status, ...details })
    this.name = 'BankHttpError'
    this.status = status
  }
}

function envValue(name) {
  const value = process.env[name]
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function quote(value) {
  return JSON.stringify(String(value))
}

function clip(text, limit = 240) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  return value.length > limit ? `${value.slice(0, limit)}...` : value
}

function normalizeApiUrl(value) {
  const url = String(value).trim().replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(url)) {
    throw new BankError(
      `invalid apiUrl ${quote(url)}: expected an http(s) URL such as ${DEFAULT_API_URL}`,
    )
  }
  if (/\/v1$/i.test(url)) {
    throw new BankError(`invalid apiUrl ${quote(url)}: pass the server root, without the trailing /v1`)
  }
  return url
}

function normalizeTimeout(timeoutMs) {
  const value = timeoutMs == null ? DEFAULT_TIMEOUT_MS : timeoutMs
  if (!Number.isFinite(value) || value <= 0) {
    throw new BankError(`timeoutMs must be a positive number of milliseconds (got ${JSON.stringify(timeoutMs)})`)
  }
  return Math.trunc(value)
}

/**
 * Resolve API URL, bank id, and token using the same precedence as the plugin:
 * explicit argument > environment > default.
 *
 * Defaults: apiUrl = http://127.0.0.1:9077,
 *           bank   = coding-agent::<basename(repo || cwd || process.cwd())>,
 *           token  = only when provided (argument or HINDSIGHT_API_TOKEN).
 */
export function resolveBank({ apiUrl, bank, token, repo, cwd } = {}) {
  const apiArg = typeof apiUrl === 'string' && apiUrl.trim() ? apiUrl.trim() : null
  const apiEnv = envValue('HINDSIGHT_API_URL')
  const resolvedApiUrl = normalizeApiUrl(apiArg || apiEnv || DEFAULT_API_URL)

  const bankArg = typeof bank === 'string' && bank.trim() ? bank.trim() : null
  const bankEnv = envValue('HINDSIGHT_BANK_ID')
  const projectDir = resolve(repo || cwd || process.cwd())
  const resolvedBank = bankArg || bankEnv || DEFAULT_BANK_TEMPLATE.replace('{gitProject}', basename(projectDir))
  if (!resolvedBank.trim()) {
    throw new BankError('bank id resolved to an empty string; set --bank or HINDSIGHT_BANK_ID')
  }

  const tokenArg = typeof token === 'string' && token.trim() ? token.trim() : null
  const tokenEnv = envValue('HINDSIGHT_API_TOKEN')
  const resolvedToken = tokenArg || tokenEnv || null

  return {
    apiUrl: resolvedApiUrl,
    bank: resolvedBank,
    token: resolvedToken,
    tokenSet: Boolean(resolvedToken),
    source: {
      apiUrl: apiArg ? 'argument' : apiEnv ? 'env' : 'default',
      bank: bankArg ? 'argument' : bankEnv ? 'env' : 'default',
      token: tokenArg ? 'argument' : tokenEnv ? 'env' : 'none',
    },
  }
}

let evalBankCounter = 0

/**
 * Hindsight #6444: a crash-retried setup may delete a newly created bank that
 * reused the old name. Evaluation banks therefore carry a timestamp and a
 * random suffix, making each run's bank unmistakably new. The suffix is
 * deliberately readable (not a UUID) so a cleanup can find all eval banks.
 */
export function uniqueBankId(base, { now = new Date(), random = Math.random } = {}) {
  const name = String(base ?? '').trim()
  if (!name) throw new BankError('uniqueBankId requires a non-empty base bank id')
  const date = now instanceof Date ? now : new Date(now)
  if (Number.isNaN(date.getTime())) throw new BankError('uniqueBankId received an invalid date')
  const stamp = date.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')
  const draw = Number(random())
  const fraction = Number.isFinite(draw) ? Math.min(Math.max(draw, 0), 0.999999999999) : 0
  evalBankCounter += 1
  const suffix = Math.floor(fraction * 36 ** 6).toString(36).padStart(6, '0').slice(-6)
  return `${name}--eval-${stamp}-${suffix}${evalBankCounter > 1 ? `-${evalBankCounter}` : ''}`
}

function findCapabilityBoolean(payload, patterns, path = '') {
  if (payload === null || typeof payload !== 'object') {
    if (typeof payload === 'boolean' && patterns.some((pattern) => pattern.test(path))) return payload
    return null
  }
  for (const [key, value] of Object.entries(payload)) {
    const next = path ? `${path}.${key}` : key
    const found = findCapabilityBoolean(value, patterns, next)
    if (found !== null) return found
  }
  return null
}

/**
 * Probe Hindsight v1.2.0's separated query/document embedding path and its
 * Operation Validator. The server has no single stable capability endpoint
 * across versions, so `/health` and `/v1/default/capabilities` are tried in
 * order; an absent field stays `null` (unknown) rather than being reported as
 * unsupported.
 */
export async function probeCapabilities({ apiUrl, token, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const resolved = resolveBank({ apiUrl, token })
  const timeout = normalizeTimeout(timeoutMs)
  const attempts = []
  let payload = null
  let usedUrl = null
  for (const path of ['/health', '/v1/default/capabilities']) {
    const url = `${resolved.apiUrl}${path}`
    try {
      const body = await fetchJson(url, { token: resolved.token, timeoutMs: timeout, what: 'capabilities' })
      attempts.push({ url, status: 200, ok: true })
      payload = payload && typeof payload === 'object' && body && typeof body === 'object'
        ? { ...payload, ...body }
        : (payload ?? body)
      usedUrl = usedUrl ?? url
    } catch (error) {
      if (error instanceof BankHttpError && error.status === 404) {
        attempts.push({ url, status: 404, ok: false })
        continue
      }
      return {
        apiUrl: resolved.apiUrl,
        ok: false,
        url: attempts.length > 0 ? attempts[attempts.length - 1].url : url,
        status: error instanceof BankHttpError ? error.status : 0,
        error: clip(error?.message ?? error),
        embedding: { separated: null },
        operationValidator: { available: null },
        attempts,
      }
    }
  }
  if (payload === null) {
    return {
      apiUrl: resolved.apiUrl,
      ok: false,
      url: attempts.length > 0 ? attempts[attempts.length - 1].url : null,
      status: 404,
      error: 'no capability endpoint returned a supported payload',
      embedding: { separated: null },
      operationValidator: { available: null },
      attempts,
    }
  }
  const separateEmbedding = findCapabilityBoolean(payload, [
    /(?:separate[d]?|split|query[._-]?document|query[._-]?and[._-]?document).*embedding/i,
    /embedding.*(?:separate[d]?|split|query[._-]?document|query[._-]?and[._-]?document)/i,
  ])
  const operationValidator = findCapabilityBoolean(payload, [
    /operation[._-]?validator/i,
    /validator.*operation/i,
  ])
  return {
    apiUrl: resolved.apiUrl,
    ok: true,
    url: usedUrl,
    status: 200,
    version: typeof payload?.version === 'string' ? payload.version : null,
    embedding: { separated: separateEmbedding },
    operationValidator: { available: operationValidator },
    attempts,
  }
}

async function fetchJson(url, { token, timeoutMs, what } = {}) {
  const headers = { accept: 'application/json' }
  if (token) headers.authorization = `Bearer ${token}`
  let response
  try {
    response = await fetch(url, { method: 'GET', headers, signal: AbortSignal.timeout(timeoutMs) })
  } catch (error) {
    const name = error && error.name
    if (name === 'TimeoutError' || name === 'AbortError') {
      throw new BankError(
        `timed out after ${timeoutMs}ms fetching ${what} from ${url}: is the Hindsight API reachable?`,
        { cause: error },
      )
    }
    const code =
      (error && error.cause && (error.cause.code || error.cause.message)) ||
      (error && error.code) ||
      (error && error.message) ||
      'unknown error'
    throw new BankError(
      `cannot fetch ${what} from ${url}: ${clip(code)}` +
        '; is the Hindsight daemon running? Set --api-url or HINDSIGHT_API_URL.',
      { cause: error },
    )
  }

  let text
  try {
    text = await response.text()
  } catch (error) {
    throw new BankError(`could not read the ${what} response from ${url}: ${clip(error && error.message)}`, {
      cause: error,
    })
  }

  if (!response.ok) {
    const hint =
      response.status === 401 || response.status === 403
        ? '; check --api-token / HINDSIGHT_API_TOKEN'
        : ''
    throw new BankHttpError(
      response.status,
      `${what} returned HTTP ${response.status} ${response.statusText}${hint} from ${url}` +
        (text ? `: ${clip(text)}` : ''),
      { url, body: text },
    )
  }

  try {
    return JSON.parse(text)
  } catch {
    throw new BankError(`${what} from ${url} is not valid JSON: ${clip(text)}`, { url, body: text })
  }
}

function assertTreeShape(payload, url) {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload) || !Array.isArray(payload.roots)) {
    throw new BankError(
      `pages tree from ${url} has an unexpected shape: expected a JSON object with a "roots" array`,
      { url },
    )
  }
  return payload
}

function assertStatsShape(payload, url) {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new BankError(`bank stats from ${url} has an unexpected shape: expected a JSON object`, { url })
  }
  return payload
}

/** Recursively key-sorted JSON string. Arrays keep their order. */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    const encoded = JSON.stringify(value)
    return encoded === undefined ? 'null' : encoded
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`
  }
  const keys = Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
}

/** sha256 over canonical JSON of the filtered tree and stats. */
export function fingerprintOf({ tree, stats } = {}) {
  const digest = createHash('sha256')
  digest.update(canonicalJson({ tree: fingerprintTree(tree), stats: fingerprintStats(stats) }), 'utf8')
  return digest.digest('hex')
}

/**
 * Flatten the Pages tree into the page nodes that can have a readable body.
 *
 * The rules intentionally mirror `flattenTreeNodes()` in lib/http-client.js: an
 * id from `id`/`page_id`/`pageId`/`slug`, a name from
 * `name`/`title`/`label`, a slash-joined tree path, children under
 * `children`/`nodes`/`pages`, and a folder counts as a page only when the server
 * marks it with a mental model or inline content. If this diverges, a strict
 * snapshot would hash a different page set than the runtime injects, so
 * `test/snapshot.mjs` pins the mirror against hand-built tree fixtures.
 */
function flattenPageNodes(nodes, prefix = '', out = []) {
  if (!Array.isArray(nodes)) return out
  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue
    const id = node.id ?? node.page_id ?? node.pageId ?? node.slug ?? null
    const name = String(node.name ?? node.title ?? node.label ?? id ?? '').trim()
    const path = prefix && name ? `${prefix}/${name}` : name || prefix
    const children = Array.isArray(node.children)
      ? node.children
      : Array.isArray(node.nodes)
        ? node.nodes
        : Array.isArray(node.pages)
          ? node.pages
          : null
    const isFolder = node.kind === 'folder' || node.type === 'folder'
    if (id != null && (!isFolder || Boolean(node.mental_model_id || node.content || node.body))) {
      out.push({ id: String(id), name: name || String(id), path: path || String(id) })
    }
    if (children) flattenPageNodes(children, path, out)
  }
  return out
}

/** De-duplicated, id-sorted page list (stable regardless of tree traversal order). */
function pageNodesForSnapshot(tree) {
  const seen = new Set()
  const unique = []
  for (const node of flattenPageNodes(tree && tree.roots)) {
    if (seen.has(node.id)) continue
    seen.add(node.id)
    unique.push(node)
  }
  unique.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return unique
}

/** Extract the Markdown body from a page endpoint payload. */
function pageBodyOf(payload) {
  if (typeof payload === 'string') return payload
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return null
  for (const key of ['content', 'markdown', 'body', 'text']) {
    if (typeof payload[key] === 'string') return payload[key]
  }
  return null
}

/**
 * Hindsight returns 404 both for an unknown route and for a genuinely missing
 * page. Only an *unrouted* 404 (FastAPI's `{"detail":"Not Found"}` or an empty
 * body) suggests the modern page route is absent and the legacy alias might
 * work; a routed 404 is a real gap and must not be retried on a different path.
 */
function isUnroutedPage404(error) {
  if (!(error instanceof BankHttpError) || error.status !== 404) return false
  const raw = typeof error.body === 'string' ? error.body.trim() : ''
  let detail = raw
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw)
      detail = String(parsed?.detail ?? parsed?.error ?? '')
    } catch {
      detail = raw
    }
  }
  const normalized = detail.trim().toLowerCase()
  return (
    normalized === '' ||
    normalized === 'not found' ||
    normalized === '404 not found' ||
    normalized === 'not_found'
  )
}

/** Short, body-free description of why a page body could not be read. */
function describeBodyError(error) {
  if (error instanceof BankHttpError) return `HTTP ${error.status}`
  return clip(error?.message ?? error, 200)
}

/**
 * Fetch one page body, falling back to the legacy alias only for an unrouted
 * 404. Any failure is returned, never thrown: a strict capture reports the gap
 * (coverage 'partial') instead of aborting before the other pages were checked,
 * so one broken page cannot stop the evidence run from being diagnostic.
 */
async function readPageBodyForSnapshot({ apiUrl, bankSegment, pageId, token, timeoutMs }) {
  const encodedId = encodeURIComponent(pageId)
  const modernUrl = `${apiUrl}/v1/default/banks/${bankSegment}/pages/${encodedId}`
  const legacyUrl = `${apiUrl}/v1/default/banks/${bankSegment}/knowledge-base/pages/${encodedId}`
  const attempt = async (url) => {
    const payload = await fetchJson(url, { token, timeoutMs, what: 'page body' })
    const body = pageBodyOf(payload)
    if (body === null) {
      throw new BankError(
        `page body response for ${quote(pageId)} has no content/markdown/body/text string`,
        { url, pageId },
      )
    }
    return body
  }
  try {
    return { ok: true, body: await attempt(modernUrl), url: modernUrl, legacy: false }
  } catch (error) {
    if (!isUnroutedPage404(error)) return { ok: false, error }
    try {
      return { ok: true, body: await attempt(legacyUrl), url: legacyUrl, legacy: true }
    } catch (legacyError) {
      return { ok: false, error: legacyError, legacyAttempted: true }
    }
  }
}

/**
 * Capture the Pages tree and stats of a bank and fingerprint them.
 *
 * Without `strict` this is the historical format@2 capture and its result is
 * byte-for-byte what earlier builds produced: existing frozen files and
 * `eval/selftest.mjs` assertions must keep working.
 *
 * With `strict: true` the captured page bodies are added: every page node in
 * the tree is fetched, its body hashed (CRLF -> LF only), and a
 * `lib/snapshot` MemorySnapshot manifest is built and spread into the result.
 * The top-level `format` becomes `bank-fingerprint-strict@1`; the format@2
 * `fingerprint` is still computed and kept so callers can compare the coarse
 * and the strict digest of the same capture.
 *
 * `requireComplete` (strict only) decides what an unreadable page means: by
 * default the capture throws a `BankError` listing every unreadable page, so a
 * partial capture cannot be mistaken for complete evidence. Pass
 * `requireComplete: false` to record the gap explicitly (coverage 'partial',
 * `partial: true`) and continue.
 *
 * Optional identity metadata (`repository`, `historyCutoff`, `backend`,
 * `bankConfigHash`) and `sourceDocuments` are recorded in the manifest when
 * supplied; they are never guessed, and verification never invents them (see
 * `verifyFingerprint`).
 *
 * @returns {Promise<object>} format@2 capture, or the strict capture including
 *   `schema`, `pageHashes`, `pageTreeHash`, `statsHash`, `rootHash`, `coverage`,
 *   `partial`.
 */
export async function captureFingerprint({
  apiUrl,
  bank,
  token,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  repo,
  cwd,
  strict = false,
  requireComplete = true,
  repository = null,
  historyCutoff = null,
  backend = null,
  bankConfigHash = null,
  sourceDocuments = null,
  sourceDocumentHashes = null,
} = {}) {
  const resolved = resolveBank({ apiUrl, bank, token, repo, cwd })
  const timeout = normalizeTimeout(timeoutMs)
  const bankSegment = encodeURIComponent(resolved.bank)

  const treeUrl = `${resolved.apiUrl}/v1/default/banks/${bankSegment}/pages/tree`
  let tree
  let treeUrlUsed = treeUrl
  try {
    tree = await fetchJson(treeUrl, { token: resolved.token, timeoutMs: timeout, what: 'pages tree' })
  } catch (error) {
    if (!(error instanceof BankHttpError) || error.status !== 404) throw error
    const legacyUrl = `${resolved.apiUrl}/v1/default/banks/${bankSegment}/knowledge-base/tree`
    treeUrlUsed = legacyUrl
    try {
      tree = await fetchJson(legacyUrl, {
        token: resolved.token,
        timeoutMs: timeout,
        what: 'pages tree (legacy alias)',
      })
    } catch (legacyError) {
      if (legacyError instanceof BankHttpError && legacyError.status === 404) {
        throw new BankError(
          `bank ${quote(resolved.bank)} has no Pages tree: both ${treeUrl} and ${legacyUrl} returned HTTP 404.` +
            ' Check --bank / HINDSIGHT_BANK_ID.',
          { cause: legacyError },
        )
      }
      throw legacyError
    }
  }
  assertTreeShape(tree, treeUrlUsed)

  const statsUrl = `${resolved.apiUrl}/v1/default/banks/${bankSegment}/stats`
  const stats = assertStatsShape(
    await fetchJson(statsUrl, { token: resolved.token, timeoutMs: timeout, what: 'bank stats' }),
    statsUrl,
  )

  const fingerprint = fingerprintOf({ tree, stats })
  const capturedAt = new Date().toISOString()
  const base = {
    format: FINGERPRINT_FORMAT,
    algorithm: FINGERPRINT_ALGORITHM,
    apiUrl: resolved.apiUrl,
    bankId: resolved.bank,
    capturedAt,
    timeoutMs: timeout,
    tree,
    stats,
    fingerprint,
    source: resolved.source,
  }
  if (!strict) return base

  const pageNodes = pageNodesForSnapshot(tree)
  const pageEntries = []
  const unreadable = []
  for (const page of pageNodes) {
    const result = await readPageBodyForSnapshot({
      apiUrl: resolved.apiUrl,
      bankSegment,
      pageId: page.id,
      token: resolved.token,
      timeoutMs: timeout,
    })
    if (result.ok) {
      pageEntries.push({ id: page.id, path: page.path, name: page.name, body: result.body })
    } else {
      unreadable.push({
        id: page.id,
        path: page.path,
        name: page.name,
        error: describeBodyError(result.error),
      })
    }
  }

  let manifest
  try {
    manifest = buildManifest({
      bank: { apiUrl: resolved.apiUrl, bankId: resolved.bank },
      repository,
      historyCutoff,
      backend,
      bankConfigHash,
      pageTreeHash: hashTree(fingerprintTree(tree)),
      statsHash: sha256Hex(canonicalJson(fingerprintStats(stats))),
      pageHashes: hashPageBodies(pageEntries),
      ...(sourceDocuments != null ? { sourceDocuments } : {}),
      ...(sourceDocumentHashes != null ? { sourceDocumentHashes } : {}),
      unreadablePages: unreadable,
      capturedAt,
    })
  } catch (error) {
    if (error instanceof SnapshotError) {
      throw new BankError(
        `cannot build a strict memory snapshot for bank ${quote(resolved.bank)}: ${error.message}`,
        { cause: error },
      )
    }
    throw error
  }

  if (requireComplete && manifest.partial) {
    const lines = [
      `strict memory snapshot is partial for bank ${quote(resolved.bank)}: ` +
        `${unreadable.length} of ${pageNodes.length} page bodies could not be read`,
      ...unreadable.slice(0, 20).map((page) => `  - ${quote(page.id)} at ${quote(page.path)}: ${page.error ?? 'unreadable'}`),
      unreadable.length > 20 ? `  ... and ${unreadable.length - 20} more` : null,
      'Fix the page-body endpoint (GET .../pages/{id}) and re-run, or capture a partial snapshot',
      'with requireComplete: false (eval/ab.mjs: --fingerprint-allow-partial) and treat the',
      'result as partial, never as complete frozen-bank evidence.',
    ].filter(Boolean)
    throw new BankError(lines.join('\n'), {
      unreadablePages: unreadable,
      coverage: manifest.coverage,
      partial: true,
    })
  }

  return {
    ...base,
    format: STRICT_FINGERPRINT_FORMAT,
    algorithm: STRICT_FINGERPRINT_ALGORITHM,
    baseFormat: FINGERPRINT_FORMAT,
    ...manifest,
  }
}

let tempCounter = 0

/**
 * Atomically write a fingerprint file (pretty JSON, trailing newline).
 * Creates the parent directory when needed.
 */
export function writeFingerprint(file, fingerprint) {
  if (typeof file !== 'string' || !file.trim()) {
    throw new TypeError('writeFingerprint requires a file path')
  }
  validateFingerprintObject(fingerprint, 'writeFingerprint')
  const target = resolve(file)
  mkdirSync(dirname(target), { recursive: true })
  tempCounter += 1
  const temp = `${target}.tmp-${process.pid}-${Date.now().toString(36)}-${tempCounter}`
  try {
    writeFileSync(temp, `${JSON.stringify(fingerprint, null, 2)}\n`, 'utf8')
    renameSync(temp, target)
  } catch (error) {
    try {
      rmSync(temp, { force: true })
    } catch {
      // The original write error is the meaningful one.
    }
    throw new BankError(`cannot write bank fingerprint ${target}: ${clip(error && error.message)}`, {
      cause: error,
    })
  }
  return target
}

/** True when a fingerprint object is the strict, content-level format. */
export function isStrictFingerprint(value) {
  return isPlainObject(value) && value.format === STRICT_FINGERPRINT_FORMAT
}

/**
 * Validate the strict manifest fields nested in a fingerprint object.
 *
 * The strict file is a flat object: a format@2 envelope (`format`, `tree`,
 * `stats`, `fingerprint`, …) plus every MemorySnapshot field (`schema`,
 * `pageHashes`, `rootHash`, `coverage`, …). `lib/snapshot`'s validator is the
 * single source of truth for the manifest half, including recomputing
 * `rootHash`; translating `SnapshotError` here keeps every public eval API
 * throwing `BankError` with actionable CLI wording.
 */
function strictManifestOf(fingerprint, context) {
  try {
    return validateManifest(fingerprint, { context: `${context} strict snapshot` })
  } catch (error) {
    if (error instanceof SnapshotError) {
      throw new BankError(`${context}: strict snapshot is invalid: ${error.message}`, { cause: error })
    }
    throw error
  }
}

function validateFingerprintObject(fingerprint, context) {
  if (fingerprint === null || typeof fingerprint !== 'object' || Array.isArray(fingerprint)) {
    throw new BankError(`${context}: fingerprint must be an object`)
  }
  if (typeof fingerprint.fingerprint !== 'string' || !/^[0-9a-f]{64}$/i.test(fingerprint.fingerprint)) {
    throw new BankError(`${context}: fingerprint.fingerprint must be a sha256 hex digest`)
  }
  if (
    fingerprint.format != null &&
    fingerprint.format !== FINGERPRINT_FORMAT &&
    fingerprint.format !== STRICT_FINGERPRINT_FORMAT
  ) {
    throw new BankError(
      `${context}: fingerprint.format ${JSON.stringify(fingerprint.format)} predates ${FINGERPRINT_FORMAT} ` +
        '(operation counters used to be part of the digest); capture a new baseline with --fingerprint-out',
    )
  }
  if (fingerprint.tree === null || typeof fingerprint.tree !== 'object' || Array.isArray(fingerprint.tree)) {
    throw new BankError(`${context}: fingerprint.tree must be an object`)
  }
  if (fingerprint.stats === null || typeof fingerprint.stats !== 'object' || Array.isArray(fingerprint.stats)) {
    throw new BankError(`${context}: fingerprint.stats must be an object`)
  }
  if (isStrictFingerprint(fingerprint)) strictManifestOf(fingerprint, context)
  return fingerprint
}

/** Read and validate a fingerprint file. */
export function readFingerprint(file) {
  if (typeof file !== 'string' || !file.trim()) {
    throw new TypeError('readFingerprint requires a file path')
  }
  const target = resolve(file)
  let text
  try {
    text = readFileSync(target, 'utf8')
  } catch (error) {
    throw new BankError(`cannot read bank fingerprint ${target}: ${clip(error && error.message)}`, {
      cause: error,
    })
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new BankError(`bank fingerprint ${target} is not valid JSON: ${clip(error && error.message)}`, {
      cause: error,
    })
  }
  validateFingerprintObject(parsed, `bank fingerprint ${target}`)
  if (parsed.bankId != null && typeof parsed.bankId !== 'string') {
    throw new BankError(`bank fingerprint ${target} has a non-string bankId`)
  }
  if (parsed.apiUrl != null) parsed.apiUrl = normalizeApiUrl(parsed.apiUrl)
  return parsed
}

function shortValue(value, limit = 120) {
  let text
  try {
    text = JSON.stringify(value)
  } catch {
    text = String(value)
  }
  if (text === undefined) text = 'undefined'
  return text.length > limit ? `${text.slice(0, limit)}...` : text
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function diffValues(path, expected, actual, out, limit) {
  if (out.length >= limit) return
  if (expected === actual) return
  if (isPlainObject(expected) && isPlainObject(actual)) {
    const keys = [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort()
    for (const key of keys) {
      diffValues(`${path}.${key}`, expected[key], actual[key], out, limit)
      if (out.length >= limit) return
    }
    return
  }
  if (Array.isArray(expected) && Array.isArray(actual)) {
    if (expected.length !== actual.length) {
      out.push(`${path}.length: expected ${expected.length}, actual ${actual.length}`)
    }
    const shared = Math.min(expected.length, actual.length)
    for (let index = 0; index < shared; index += 1) {
      diffValues(`${path}[${index}]`, expected[index], actual[index], out, limit)
      if (out.length >= limit) return
    }
    return
  }
  out.push(`${path}: expected ${shortValue(expected)}, actual ${shortValue(actual)}`)
}

function strictChangeDescription(change) {
  const where = change.path ? ` at ${quote(change.path)}` : ''
  switch (change.type) {
    case 'page-added':
      return `page added: id ${quote(change.id)}${where} (sha256 ${change.after})`
    case 'page-removed':
      return `page removed: id ${quote(change.id)}${where} (sha256 ${change.before})`
    case 'page-body':
      return `page body changed: id ${quote(change.id)}${where} (before ${change.before}, after ${change.after})`
    case 'page-tree':
      return `page tree hash: expected ${change.before}, actual ${change.after}`
    case 'stats':
      return `stats hash: expected ${change.before}, actual ${change.after}`
    default:
      return `${change.type}: ${shortValue(change, 200)}`
  }
}

function strictMetadataView(fingerprint) {
  return {
    bankConfigHash: fingerprint.bankConfigHash ?? null,
    repository: fingerprint.repository ?? null,
    historyCutoff: fingerprint.historyCutoff ?? null,
    backend: fingerprint.backend ?? null,
  }
}

/**
 * Compare one identity metadata field and decide whether it is a failure.
 *
 * Metadata is only verified when the caller re-supplies it: `captureFingerprint`
 * never guesses a repository path or backend version, so an omitted value is a
 * coverage note ("not re-verified"), not a silent pass and not a false failure.
 * A supplied value that contradicts the frozen snapshot is a real failure — that
 * is the case where evidence from two different repositories must not be mixed.
 */
function compareStrictMetadataField({ field, expected, actual, supplied, diffs, notes }) {
  if (canonicalJson(expected ?? null) === canonicalJson(actual ?? null)) return
  const before = shortValue(expected ?? null, 180)
  const after = shortValue(actual ?? null, 180)
  if (supplied) {
    if (expected == null) {
      notes.push(`${field}: verification supplied ${after} but the frozen snapshot records none; recorded only`)
      return
    }
    diffs.push(`${field}: expected ${before}, actual ${after}`)
    return
  }
  notes.push(
    expected != null
      ? `${field}: frozen snapshot records ${before} but verification did not supply ${field} metadata; not re-verified`
      : `${field}: ${before} -> ${after} (metadata only)`,
  )
}

/** Body-free diff lines for optional source-document hashes. */
function strictSourceDocumentDiffs(expectedDocs, actualDocs) {
  const before = new Map(expectedDocs.map((entry) => [entry.id, entry]))
  const after = new Map(actualDocs.map((entry) => [entry.id, entry]))
  const ids = [...new Set([...before.keys(), ...after.keys()])].sort()
  const out = []
  for (const id of ids) {
    const beforeEntry = before.get(id)
    const afterEntry = after.get(id)
    if (!beforeEntry) {
      out.push(`source document added: id ${quote(id)} (sha256 ${afterEntry.bodyHash})`)
      continue
    }
    if (!afterEntry) {
      out.push(`source document removed: id ${quote(id)} (sha256 ${beforeEntry.bodyHash})`)
      continue
    }
    if (beforeEntry.bodyHash !== afterEntry.bodyHash) {
      out.push(
        `source document content changed: id ${quote(id)} ` +
          `(before ${beforeEntry.bodyHash}, after ${afterEntry.bodyHash})`,
      )
    }
  }
  return out
}

/**
 * Strict verification: re-capture every page body and compare manifests.
 *
 * Rules that matter for evidence:
 * - a snapshot captured with `partial: true` is never reported as "verified":
 *   `label` is 'partial' and only page bodies present in both captures are
 *   compared; coverage differences are reported rather than turned into drift.
 * - a complete frozen snapshot that re-captures partially is a failure: the
 *   missing bodies are exactly what the snapshot promised to prove.
 * - the root hash is only compared when both captures have the same page-body
 *   coverage, the same source-document coverage, and identical identity
 *   metadata; comparisons over different coverage would compare different sets
 *   and are reported as not comparable instead of as a false pass.
 * - diffs are hashes, ids and paths only; page bodies never reach a report.
 */
async function verifyStrictFingerprint(frozen, opts = {}) {
  const expected = strictManifestOf(frozen, 'verifyFingerprint')
  const maxDiffs = Number.isFinite(opts.maxDiffs) && opts.maxDiffs > 0 ? Math.trunc(opts.maxDiffs) : 20
  const actual = await captureFingerprint({
    strict: true,
    requireComplete: false,
    apiUrl: opts.apiUrl ?? frozen.apiUrl,
    bank: opts.bank ?? frozen.bankId,
    token: opts.token,
    timeoutMs: opts.timeoutMs ?? frozen.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    repo: opts.repo,
    cwd: opts.cwd,
    repository: opts.repository !== undefined ? opts.repository : null,
    historyCutoff: opts.historyCutoff !== undefined ? opts.historyCutoff : null,
    backend: opts.backend !== undefined ? opts.backend : null,
    bankConfigHash: opts.bankConfigHash !== undefined ? opts.bankConfigHash : null,
    sourceDocuments: opts.sourceDocuments !== undefined ? opts.sourceDocuments : null,
    sourceDocumentHashes: opts.sourceDocumentHashes !== undefined ? opts.sourceDocumentHashes : null,
  })

  const diffs = []
  const notes = []
  const changes = []
  const metadataFailures = []
  const expectedPartial = expected.coverage.pageBodies === 'partial'
  const actualPartial = actual.coverage.pageBodies === 'partial'
  const expectedGaps = new Set((expected.coverage.unreadablePages ?? []).map((page) => page.id))
  const actualGaps = new Set((actual.coverage.unreadablePages ?? []).map((page) => page.id))

  if (frozen.apiUrl && normalizeApiUrl(frozen.apiUrl) !== actual.apiUrl) {
    diffs.push(`apiUrl: expected ${frozen.apiUrl}, actual ${actual.apiUrl}`)
  }
  if (frozen.bankId && frozen.bankId !== actual.bankId) {
    diffs.push(`bankId: expected ${frozen.bankId}, actual ${actual.bankId}`)
  }

  const contentDiff = diffSnapshots(expected, actual)
  for (const change of contentDiff.changes) {
    // A page that was unreadable in a partial capture is not "added" when it
    // becomes readable now; the same holds for a page readable before. Reclassify
    // those as coverage notes so partial evidence is not reported as drift.
    if (expectedPartial && change.type === 'page-added' && expectedGaps.has(change.id)) {
      notes.push(
        `coverage: page ${quote(change.id)} was unreadable in the frozen snapshot and is readable now; ` +
          'not treated as drift',
      )
      continue
    }
    if (actualPartial && change.type === 'page-removed' && actualGaps.has(change.id)) {
      notes.push(
        `coverage: page ${quote(change.id)} is unreadable now but was hashed in the frozen snapshot; ` +
          'not treated as drift',
      )
      continue
    }
    changes.push(change)
    diffs.push(strictChangeDescription(change))
  }
  if (expected.pageTreeHash !== actual.pageTreeHash && isPlainObject(frozen.tree) && isPlainObject(actual.tree)) {
    diffValues('tree', fingerprintTree(frozen.tree), fingerprintTree(actual.tree), diffs, maxDiffs)
  }
  if (expected.statsHash !== actual.statsHash && isPlainObject(frozen.stats) && isPlainObject(actual.stats)) {
    diffValues('stats', fingerprintStats(frozen.stats), fingerprintStats(actual.stats), diffs, maxDiffs)
  }

  compareStrictMetadataField({
    field: 'bankConfigHash',
    expected: frozen.bankConfigHash,
    actual: actual.bankConfigHash,
    supplied: opts.bankConfigHash != null,
    diffs: metadataFailures,
    notes,
  })
  compareStrictMetadataField({
    field: 'repository',
    expected: frozen.repository,
    actual: actual.repository,
    supplied: opts.repository != null,
    diffs: metadataFailures,
    notes,
  })
  compareStrictMetadataField({
    field: 'historyCutoff',
    expected: frozen.historyCutoff,
    actual: actual.historyCutoff,
    supplied: opts.historyCutoff != null,
    diffs: metadataFailures,
    notes,
  })
  compareStrictMetadataField({
    field: 'backend',
    expected: frozen.backend,
    actual: actual.backend,
    supplied: opts.backend != null,
    diffs: metadataFailures,
    notes,
  })

  let documentFailures = []
  if (expected.sourceDocumentHashes && actual.sourceDocumentHashes) {
    documentFailures = strictSourceDocumentDiffs(expected.sourceDocumentHashes, actual.sourceDocumentHashes)
  } else if (expected.sourceDocumentHashes) {
    notes.push(
      'coverage: source document hashes exist in the frozen snapshot but were not supplied for ' +
        'verification (pass sourceDocuments/sourceDocumentHashes); not re-verified',
    )
  } else if (actual.sourceDocumentHashes) {
    notes.push(
      'coverage: source document hashes were supplied for verification but are absent from the frozen ' +
        'snapshot; recorded only',
    )
  }
  diffs.push(...metadataFailures, ...documentFailures)

  for (const difference of contentDiff.coverage.differences) notes.push(`coverage: ${difference}`)
  const coverageFailed = !expectedPartial && actualPartial
  if (coverageFailed) {
    const ids = [...actualGaps]
    diffs.push(
      `page body coverage: expected complete, actual partial (` +
        `${ids.length} page(s) unreadable: ${ids.slice(0, 10).map((id) => quote(id)).join(', ')}` +
        `${ids.length > 10 ? ', ...' : ''}); cannot prove the frozen page content is intact`,
    )
  } else if (expectedPartial && !actualPartial) {
    notes.push(
      'coverage: page bodies were partial in the frozen snapshot and are complete now; the root hash ' +
        'is not comparable, content was compared over the frozen page set',
    )
  } else if (expectedPartial && actualPartial) {
    notes.push(
      'coverage: both captures are partial; only page bodies that were readable in both were compared',
    )
  }

  const metadataEqual =
    canonicalJson(strictMetadataView(frozen)) === canonicalJson(strictMetadataView(actual))
  const sourceCoverageEqual = expected.coverage.sourceDocuments === actual.coverage.sourceDocuments
  const rootComparable = !expectedPartial && !actualPartial && metadataEqual && sourceCoverageEqual
  let rootMismatch = false
  if (rootComparable) {
    if (expected.rootHash !== actual.rootHash) {
      rootMismatch = true
      const explained = changes.length > 0 || metadataFailures.length > 0 || documentFailures.length > 0
      diffs.push(
        `rootHash: expected ${expected.rootHash}, actual ${actual.rootHash}` +
          (explained ? '' : ' (no page/tree/stats change explains it; the snapshot identity differs)'),
      )
    }
  } else {
    notes.push(
      'rootHash: not compared because page-body coverage or snapshot metadata differs between the captures',
    )
  }

  const ok =
    changes.length === 0 &&
    metadataFailures.length === 0 &&
    documentFailures.length === 0 &&
    !coverageFailed &&
    !rootMismatch
  const partial = expectedPartial || actualPartial || !rootComparable
  const label = ok ? (partial ? 'partial' : 'verified') : 'changed'
  return {
    ok,
    strict: true,
    label,
    partial,
    actual,
    expectedFingerprint: expected.rootHash,
    expectedRootHash: expected.rootHash,
    actualRootHash: actual.rootHash,
    expectedBaseFingerprint: frozen.fingerprint,
    actualBaseFingerprint: actual.fingerprint,
    diffs,
    changes,
    metadataFailures,
    coverage: {
      expected: expected.coverage,
      actual: actual.coverage,
      differences: contentDiff.coverage.differences,
      notes,
    },
    coverageNotes: notes,
  }
}

/**
 * Re-capture the bank and compare it to a frozen fingerprint.
 *
 * A format@2 baseline uses the historical tree+stats comparison. A strict
 * baseline re-captures strictly and compares per-page body hashes, page
 * add/remove, tree/stats hashes, root hash, and identity metadata; its result
 * carries `strict: true`, `label` ('verified' | 'partial' | 'changed'),
 * `partial`, structured `changes`, and `coverage` notes. A partial snapshot is
 * never reported as 'verified'.
 *
 * @param {object|string} expected captured fingerprint object or fingerprint file path
 * @param {{apiUrl?: string, bank?: string, token?: string, timeoutMs?: number,
 *          maxDiffs?: number, repo?: string, cwd?: string,
 *          repository?: object|string|null, historyCutoff?: string|object|null,
 *          backend?: object|null, bankConfigHash?: string|null,
 *          sourceDocuments?: object[]|null}} [opts]
 * @returns {Promise<{ok: boolean, actual: object, expectedFingerprint: string, diffs: string[]}>}
 */
export async function verifyFingerprint(expected, opts = {}) {
  const frozen =
    typeof expected === 'string' ? readFingerprint(expected) : validateFingerprintObject(expected, 'verifyFingerprint')
  if (isStrictFingerprint(frozen)) return verifyStrictFingerprint(frozen, opts)
  const maxDiffs =
    Number.isFinite(opts.maxDiffs) && opts.maxDiffs > 0 ? Math.trunc(opts.maxDiffs) : 20
  const actual = await captureFingerprint({
    apiUrl: opts.apiUrl ?? frozen.apiUrl,
    bank: opts.bank ?? frozen.bankId,
    token: opts.token,
    timeoutMs: opts.timeoutMs ?? frozen.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    repo: opts.repo,
    cwd: opts.cwd,
  })

  const diffs = []
  if (frozen.apiUrl && normalizeApiUrl(frozen.apiUrl) !== actual.apiUrl) {
    diffs.push(`apiUrl: expected ${frozen.apiUrl}, actual ${actual.apiUrl}`)
  }
  if (frozen.bankId && frozen.bankId !== actual.bankId) {
    diffs.push(`bankId: expected ${frozen.bankId}, actual ${actual.bankId}`)
  }
  if (frozen.fingerprint === actual.fingerprint) {
    return { ok: diffs.length === 0, actual, expectedFingerprint: frozen.fingerprint, diffs }
  }

  const structural = []
  diffValues('tree', fingerprintTree(frozen.tree), fingerprintTree(actual.tree), structural, maxDiffs)
  diffValues('stats', fingerprintStats(frozen.stats), fingerprintStats(actual.stats), structural, maxDiffs)
  if (structural.length > 0) {
    diffs.push(...structural)
  } else {
    diffs.push(
      'fingerprint: expected ' +
        `${frozen.fingerprint}, actual ${actual.fingerprint} (no structural difference found; ` +
        'the fingerprint file may predate the canonicalisation algorithm)',
    )
  }
  return { ok: diffs.length === 0, actual, expectedFingerprint: frozen.fingerprint, diffs }
}

/**
 * Verify a frozen fingerprint and throw a precise, actionable error on drift.
 * Returns the fresh capture on success (so callers can persist it).
 *
 * For a strict snapshot the returned capture keeps `partial`/`coverage`, so a
 * partial verification stays visible to the caller instead of being reported as
 * a complete frozen-bank check.
 */
export async function assertFrozen(expected, opts = {}) {
  const result = await verifyFingerprint(expected, opts)
  if (!result.ok) {
    if (result.strict) {
      const lines = [
        `Hindsight memory snapshot failed verification for bank ${quote(result.actual.bankId)} at ${result.actual.apiUrl}:`,
        `  frozen root: ${result.expectedRootHash}`,
        `  actual root: ${result.actualRootHash}`,
        `  frozen base fingerprint: ${result.expectedBaseFingerprint}`,
        `  actual base fingerprint: ${result.actualBaseFingerprint}`,
        `  differences (${result.diffs.length} shown):`,
        ...result.diffs.map((diff) => `    - ${diff}`),
      ]
      if (result.coverageNotes.length > 0) {
        lines.push('  coverage notes:', ...result.coverageNotes.map((note) => `    - ${note}`))
      }
      lines.push(
        'The bank content or snapshot identity changed between captures; reset it to the frozen',
        'snapshot (or capture a new baseline with --fingerprint-out) and re-run. Never compare',
        'arms measured on different banks. Page bodies are never included in this error.',
      )
      throw new BankError(lines.join('\n'), {
        diffs: result.diffs,
        actual: result.actual,
        strict: true,
        partial: result.partial,
        changes: result.changes,
      })
    }
    const frozen = typeof expected === 'string' ? expected : expected && expected.fingerprint
    const lines = [
      `Hindsight bank fingerprint changed for bank ${quote(result.actual.bankId)} at ${result.actual.apiUrl}:`,
      `  frozen: ${frozen}`,
      `  actual: ${result.actual.fingerprint}`,
      `  differences (${result.diffs.length} shown):`,
      ...result.diffs.map((diff) => `    - ${diff}`),
      'The bank changed between captures; reset it to the frozen snapshot (or capture a new',
      'baseline with --fingerprint-out) and re-run. Never compare arms measured on different banks.',
    ]
    throw new BankError(lines.join('\n'), { diffs: result.diffs, actual: result.actual })
  }
  return result.actual
}

/**
 * Zero-dependency Hindsight v1 HTTP client.
 *
 * Lets `@jameryw/dsh-hindsight-tuner` operate standalone without requiring
 * `@vectorize-io/hindsight-coding-agents`: pages tree/search/read, TEMPR recall,
 * reflect synthesis, async retain, and Git commit cold-start seeding.
 */

import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { readGitIndexFilesFs, resolveGitDirs, resolveGitHeadFs, walkGitLogFs } from './git-fs.js'
import { isLoopbackUrl, LOCAL_ONLY_ERROR } from './local-api.js'
import { extractQueryTerms, sectionScore } from './tokens.js'

const PAGES_CACHE_TTL_MS = 15_000
const PAGES_CACHE_MAX = 24
const PAGE_CONTENT_CACHE_TTL_MS = 20_000
const PAGE_CONTENT_CACHE_MAX = 64
const DAEMON_WAKE_COOLDOWN_MS = 30_000
// A cold `hindsight-api` spends 35-60 s loading its embedding and reranker
// models before it binds the port, and refuses connections for that whole
// window. Treating that as "dead" made the wake path issue a second
// `daemon start`, which hard-kills the instance the first call just brought up.
// The window below covers a worst-case cold boot; callers that arrive inside it
// wait for health instead of spawning again.
const DAEMON_STARTING_WINDOW_MS = 120_000
// A `/health` timeout is not proof of death: a busy daemon can miss a 400 ms
// budget while it embeds or consolidates. Probe decisions get a real budget.
const DAEMON_PRECHECK_TIMEOUT_MS = 2_000
const DAEMON_PROBE_TIMEOUT_MS = 1_000
// Upstream `hindsight-embed` names its default local profile `coding-agent`
// (singular); `coding-agents` is the npm *package* name. Waking the wrong profile
// silently creates a second, empty database and makes a healthy bank look gone.
export const DEFAULT_DAEMON_PROFILE = 'coding-agent'
const RETRY_STATUS_CODES = new Set([502, 503, 504])
const RETRY_ERROR_CODES = new Set(['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET'])
const pagesCache = new Map()
const pageContentCache = new Map()
const inflightGets = new Map()
const daemonWakeCooldowns = new Map()
const daemonStartingAt = new Map()
const daemonWakeInflight = new Map()

function cleanBaseUrl(apiUrl) {
  return String(apiUrl || 'http://127.0.0.1:9077').trim().replace(/\/+$/, '')
}

function cacheKey(apiUrl, bankId) {
  return `${cleanBaseUrl(apiUrl)}|${String(bankId ?? '')}`
}

function rememberLru(map, key, value, maxEntries) {
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  while (map.size > maxEntries) map.delete(map.keys().next().value)
}

export function invalidatePagesCache(apiUrl, bankId) {
  if (!apiUrl || !bankId) {
    pagesCache.clear()
    pageContentCache.clear()
    return
  }
  const prefix = cacheKey(apiUrl, bankId)
  pagesCache.delete(prefix)
  const contentPrefix = `${prefix}|`
  for (const key of pageContentCache.keys()) {
    if (key.startsWith(contentPrefix)) pageContentCache.delete(key)
  }
}

function extractDetail(data, raw) {
  if (data && typeof data === 'object') {
    const candidate = data.detail ?? data.message ?? data.error
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim().slice(0, 240)
  }
  return typeof raw === 'string' ? raw.trim().slice(0, 240) : ''
}

/**
 * Distinguish an unrouted endpoint 404 (`{"detail":"Not Found"}` on pre-rename
 * `/knowledge-base` servers) from a cold-bank 404 (`{"detail":"Bank ... not found"}`),
 * avoiding redundant fallback requests on cold banks.
 */
function isUnrouted404(res) {
  if (!res || res.status !== 404) return false
  const detail = String(res.data?.detail ?? res.detail ?? '').trim().toLowerCase()
  return detail === 'not found' || detail === ''
}

/**
 * Compute Hindsight's per-item `observation_scopes` payload (`[[], ['source:x'], ...]`)
 * so `per_source` isolation is recorded directly on every retained item.
 */
export function resolveRetainScopes(tags, configured) {
  if (configured === undefined || configured === null) return undefined
  if (configured !== 'per_source') return configured
  const sources = [...new Set((Array.isArray(tags) ? tags : []).filter((t) => typeof t === 'string' && t.startsWith('source:')))].sort()
  return [[], ...sources.map((source) => [source])]
}

function delayMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * One transport attempt.
 *
 * `timeout` is the per-attempt window (the caller has already clipped it against
 * any absolute deadline). `signals` are external AbortSignals — the turn
 * deadline and/or the host's step signal — whose abort must cancel the request.
 * An abort caused by one of those signals is reported with the caller's
 * `parentError`/`parentErrorCode` (so a deadline reads "deadline exceeded" and a
 * cancelled step reads "request aborted"), while a per-attempt timer keeps the
 * historical "timed out after Nms" wording.
 *
 * @param {string} url
 * @param {string} method
 * @param {object} headers
 * @param {unknown} body
 * @param {number} timeout per-attempt milliseconds
 * @param {object} [options]
 * @param {AbortSignal[]} [options.signals]
 * @param {string|null} [options.parentError]
 * @param {string|null} [options.parentErrorCode]
 * @param {boolean} [options.timeoutIsBudget] the attempt window was clipped by an
 *   absolute deadline, so hitting it means the retrieval budget ran out (not a
 *   per-request timeout)
 */
async function executeOnce(url, method, headers, body, timeout, {
  signals = [],
  parentError = null,
  parentErrorCode = null,
  timeoutIsBudget = false,
} = {}) {
  const init = { method, headers: { ...headers } }
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json'
    init.body = JSON.stringify(body)
  }
  const startedAt = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeout)
  const tracked = []
  const onParentAbort = () => controller.abort()
  for (const signal of signals) {
    if (!signal || typeof signal.addEventListener !== 'function') continue
    if (signal.aborted) {
      controller.abort()
      break
    }
    tracked.push(signal)
    signal.addEventListener('abort', onParentAbort, { once: true })
  }
  init.signal = controller.signal

  try {
    const response = await fetch(url, init)
    const raw = await response.text().catch(() => '')
    let data = null
    if (raw) {
      try {
        data = JSON.parse(raw)
      } catch {
        data = null
      }
    }
    const detail = response.ok ? '' : extractDetail(data, raw)
    return {
      ok: response.ok,
      status: response.status,
      data,
      detail,
      raw,
      error: response.ok ? null : (detail || `HTTP ${response.status}`),
      errorCode: null,
      url,
      durationMs: Date.now() - startedAt,
    }
  } catch (error) {
    const aborted = error?.name === 'AbortError' || error?.name === 'TimeoutError'
    const rawCode = error?.cause?.code || error?.code || null
    const code = rawCode || error?.message || String(error)
    // A timer and a parent abort can land in the same tick. If any external
    // signal is aborted the caller cancelled this read (or its absolute budget
    // ran out), so report that instead of the less specific timeout wording.
    // The same applies when this attempt's window was clipped by the absolute
    // deadline: reaching that clipped window *is* the retrieval budget expiring,
    // even if the deadline timer has not run its callback yet.
    const parentCancelled = aborted && signals.some((signal) => signal?.aborted)
    const budgetExpired = aborted && !parentCancelled && timeoutIsBudget
    const externallyBounded = parentCancelled || budgetExpired
    const resolvedErrorCode = aborted ? (externallyBounded ? (parentErrorCode ?? 'ABORT_ERR') : 'ABORT_ERR') : rawCode
    return {
      ok: false,
      status: 0,
      data: null,
      detail: '',
      raw: '',
      error: aborted
        ? (externallyBounded ? (parentError ?? 'request aborted') : `timed out after ${timeout}ms`)
        : String(code),
      errorCode: resolvedErrorCode,
      url,
      durationMs: Date.now() - startedAt,
    }
  } finally {
    clearTimeout(timer)
    for (const signal of tracked) {
      try {
        signal.removeEventListener('abort', onParentAbort)
      } catch {
        // Best-effort listener cleanup; a foreign signal must not break the read.
      }
    }
  }
}

/**
 * Structural contract for the absolute-deadline object from
 * `lib/runtime/deadline.js`. Duck-typed so this module stays dependency-free and
 * a test can stub it, while `createDeadline` remains the only real producer.
 */
function asDeadline(value) {
  if (!value || typeof value !== 'object') return null
  if (typeof value.remaining !== 'function' || typeof value.expired !== 'function') return null
  return value
}

function deadlineBudgetMs(deadline, fallback = 0) {
  const budget = Number(deadline?.budgetMs)
  if (Number.isFinite(budget) && budget >= 0) return Math.trunc(budget)
  return fallback
}

/** The one normalized shape a fired absolute deadline returns. */
function deadlineFailure({ url, deadline, durationMs = 0 }) {
  const budget = deadlineBudgetMs(deadline, 0)
  return {
    ok: false,
    status: 0,
    data: null,
    detail: '',
    raw: '',
    error: `retrieval deadline exceeded after ${budget}ms`,
    errorCode: 'DEADLINE',
    url,
    durationMs: Math.max(0, Math.trunc(Number(durationMs)) || 0),
  }
}

/**
 * Await a shared promise but give up as soon as an absolute deadline or a parent
 * signal fires.
 *
 * The daemon-wake path shares one in-flight attempt between callers. A caller
 * that joined with a short retrieval budget must not inherit the other caller's
 * longer wait: that would make a turn overrun its absolute deadline while it is
 * merely waiting. Returns `{ settled: true, value }` when the promise finished;
 * `{ settled: false, timedOut }` / `{ settled: false, cancelled }` otherwise.
 */
function awaitWithin(promise, { deadline = null, signal = null } = {}) {
  const activeDeadline = asDeadline(deadline)
  const parentSignal = signal && typeof signal.addEventListener === 'function' ? signal : null
  const settleValue = (value) => ({ settled: true, value })
  const settleError = (error) => ({ settled: true, value: { ok: false, error: String(error?.message ?? error) } })
  if (!activeDeadline && !parentSignal) {
    return Promise.resolve(promise).then(settleValue, settleError)
  }
  return new Promise((resolve) => {
    let done = false
    let timer = null
    const finish = (result) => {
      if (done) return
      done = true
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      try {
        parentSignal?.removeEventListener?.('abort', onAbort)
      } catch {
        // Best-effort listener cleanup.
      }
      resolve(result)
    }
    const onAbort = () => finish({ settled: false, cancelled: true })
    Promise.resolve(promise).then(settleValue, settleError).then(finish)
    if (parentSignal) {
      if (parentSignal.aborted) {
        finish({ settled: false, cancelled: true })
        return
      }
      parentSignal.addEventListener('abort', onAbort, { once: true })
    }
    if (activeDeadline) {
      const left = activeDeadline.remaining()
      if (left <= 0) {
        finish({ settled: false, timedOut: true })
        return
      }
      timer = setTimeout(() => finish({ settled: false, timedOut: true }), left)
      timer.unref?.()
    }
  })
}

function abortFailure({ url, durationMs = 0 }) {
  return {
    ok: false,
    status: 0,
    data: null,
    detail: '',
    raw: '',
    error: 'request aborted',
    errorCode: 'ABORT_ERR',
    url,
    durationMs: Math.max(0, Math.trunc(Number(durationMs)) || 0),
  }
}

/**
 * Classify an abort: a fired absolute deadline outranks a generic cancellation,
 * because the caller's next action differs (stop the whole retrieval phase vs.
 * stop this one read).
 */
function parentAbortFailure({ url, deadline, durationMs = 0 }) {
  const deadlineSignal = deadline?.signal
  const byDeadline = Boolean(deadline) && (
    deadline.expired()
    || deadline.abortCause === 'deadline'
    || (Boolean(deadlineSignal?.aborted) && deadline.abortCause !== 'parent')
  )
  return byDeadline
    ? deadlineFailure({ url, deadline, durationMs })
    : abortFailure({ url, durationMs })
}

/**
 * Execute one HTTP request against a Hindsight server. Never throws; transport,
 * timeout, and HTTP errors are normalized into `{ ok, status, error, ... }`.
 * Idempotent GET requests share in-flight promises and retry once on transient
 * gateway/socket blips (never on ECONNREFUSED or timeouts).
 *
 * Absolute deadline (v0.24, optional): pass `deadline` (from
 * `lib/runtime/deadline.js`) and/or a host `signal`. Each attempt's window then
 * becomes `min(timeoutMs, deadline.remaining())`, the abort is forwarded to
 * `fetch`, retries/401-replays are clipped to the remaining budget, and a fired
 * deadline returns `{ status: 0, error: 'retrieval deadline exceeded after Nms',
 * errorCode: 'DEADLINE' }` without retrying. Callers that pass neither keep the
 * byte-identical pre-0.24 behaviour (a fired per-request timeout still reads
 * "timed out after Nms").
 *
 * Cancellable reads also opt out of the GET singleflight: sharing one in-flight
 * promise between callers would let the first caller's abort reject a read that
 * another turn still needs, and would hand the second caller a result computed
 * against a different budget.
 */
export async function requestHindsight({
  apiUrl,
  apiToken,
  tokenProvider,
  bankId = null,
  path = '/health',
  method = 'GET',
  body,
  timeoutMs = 7000,
  retry = true,
  deadline: deadlineInput = null,
  signal: signalInput = null,
} = {}) {
  if (typeof fetch !== 'function') {
    return { ok: false, status: 0, data: null, detail: '', raw: '', error: 'fetch is unavailable in this host', url: '', durationMs: 0 }
  }
  const base = cleanBaseUrl(apiUrl)
  // Hard local-only boundary: never construct or fetch a remote URL, even if a
  // stale config or environment override still names the cloud endpoint.
  if (!isLoopbackUrl(base)) {
    return {
      ok: false,
      status: 0,
      data: null,
      detail: '',
      raw: '',
      error: LOCAL_ONLY_ERROR,
      errorCode: 'LOCAL_ONLY',
      url: base,
      durationMs: 0,
    }
  }
  const suffix = path.startsWith('/') ? path : `/${path}`
  const url = bankId == null
    ? `${base}${suffix}`
    : `${base}/v1/default/banks/${encodeURIComponent(String(bankId))}${suffix}`

  const headers = { accept: 'application/json' }
  if (apiToken) headers.authorization = `Bearer ${apiToken}`
  const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.trunc(timeoutMs) : 7000
  const deadline = asDeadline(deadlineInput)
  const parentSignal = signalInput && typeof signalInput.addEventListener === 'function' ? signalInput : null
  const parentSignals = []
  if (deadline?.signal && typeof deadline.signal.addEventListener === 'function') parentSignals.push(deadline.signal)
  if (parentSignal) parentSignals.push(parentSignal)
  const parentAbortOptions = {
    signals: parentSignals,
    parentError: deadline ? `retrieval deadline exceeded after ${deadlineBudgetMs(deadline, timeout)}ms` : 'request aborted',
    parentErrorCode: deadline ? 'DEADLINE' : 'ABORT_ERR',
  }
  const classifyParent = (res, startedAt) => {
    if (res?.status !== 0 || res?.errorCode !== 'ABORT_ERR') return res
    if (!parentSignals.some((signal) => signal.aborted)) return res
    return parentAbortFailure({ url, deadline, durationMs: Date.now() - startedAt })
  }
  // A deadline that is already over must not open a socket (and must not wait
  // for the abort timer to fire): return the normalized failure immediately.
  if (deadline && deadline.expired()) return deadlineFailure({ url, deadline })
  if (parentSignals.some((signal) => signal.aborted)) {
    return parentAbortFailure({ url, deadline })
  }
  const attemptWindow = (requestedMs) => {
    if (!deadline) return { timeout: requestedMs, clipped: false }
    const budgetLeft = Math.max(0, deadline.remaining())
    const timeout = Math.max(1, Math.min(requestedMs, budgetLeft))
    // "clipped" must mean "the absolute deadline is the binding constraint for
    // this attempt", not "the clipped number is numerically smaller". The two
    // differ when a retry budget is derived from `remaining()`: the comparison
    // could land on the same millisecond and the attempt was then reported as a
    // per-request timeout, so a spent retrieval budget could leak out as an
    // ordinary `timed out after Nms`. Compare against the request's own window
    // instead; when the deadline is the limit, aborting it is budget exhaustion.
    return { timeout, clipped: budgetLeft <= Math.max(1, requestedMs) }
  }
  const upperMethod = String(method || 'GET').toUpperCase()
  const isGet = upperMethod === 'GET' && body === undefined

  const run = async () => {
    const startedAt = Date.now()
    const activeHeaders = { ...headers }
    const firstWindow = attemptWindow(timeout)
    let res = classifyParent(
      await executeOnce(url, upperMethod, activeHeaders, body, firstWindow.timeout, {
        ...parentAbortOptions,
        timeoutIsBudget: firstWindow.clipped,
      }),
      startedAt,
    )
    // A fired absolute deadline is final: a retry cannot fit inside the budget,
    // and issuing one would keep the user's turn blocked for a read that will be
    // discarded anyway.
    if (res.errorCode === 'DEADLINE') return deadlineFailure({ url, deadline, durationMs: Date.now() - startedAt })
    // Live 401 credential refresh (#3600): if the user updated apiToken on disk or
    // env since the request started, replay once with the refreshed token.
    if (res.status === 401 && typeof tokenProvider === 'function') {
      let refreshed = null
      try { refreshed = tokenProvider() } catch { refreshed = null }
      if (typeof refreshed === 'string' && refreshed && refreshed !== apiToken) {
        let retryBudget = Math.max(200, timeout - (Date.now() - startedAt))
        if (deadline) {
          const left = deadline.remaining()
          if (left <= 0) return deadlineFailure({ url, deadline, durationMs: Date.now() - startedAt })
          retryBudget = Math.max(1, Math.min(retryBudget, left))
        }
        activeHeaders.authorization = `Bearer ${refreshed}`
        const replayWindow = attemptWindow(retryBudget)
        const replayed = await executeOnce(url, upperMethod, activeHeaders, body, replayWindow.timeout, {
          ...parentAbortOptions,
          timeoutIsBudget: replayWindow.clipped,
        })
        res = classifyParent({ ...replayed, durationMs: Date.now() - startedAt }, startedAt)
        if (res.errorCode === 'DEADLINE') return deadlineFailure({ url, deadline, durationMs: Date.now() - startedAt })
      }
    }
    const transient = RETRY_STATUS_CODES.has(res.status) || (res.errorCode && RETRY_ERROR_CODES.has(res.errorCode))
    const elapsed = Date.now() - startedAt
    const remainingForRetry = deadline ? deadline.remaining() : timeout - elapsed
    if (!res.ok && isGet && retry !== false && transient && remainingForRetry >= (deadline ? 1 : 200)) {
      await delayMs(50)
      if (deadline && deadline.expired()) return deadlineFailure({ url, deadline, durationMs: Date.now() - startedAt })
      const retryBudget = deadline
        ? Math.max(1, Math.min(Math.max(150, timeout - (Date.now() - startedAt)), deadline.remaining()))
        : Math.max(150, timeout - (Date.now() - startedAt))
      const secondWindow = attemptWindow(retryBudget)
      const second = await executeOnce(url, upperMethod, activeHeaders, body, secondWindow.timeout, {
        ...parentAbortOptions,
        timeoutIsBudget: secondWindow.clipped,
      })
      res = classifyParent({ ...second, durationMs: Date.now() - startedAt }, startedAt)
      if (res.errorCode === 'DEADLINE') return deadlineFailure({ url, deadline, durationMs: Date.now() - startedAt })
    }
    const { errorCode, ...publicRes } = res
    // `errorCode` stays internal for every existing result; only the new
    // DEADLINE outcome is part of the public contract, so callers can tell a
    // budget failure from a per-request timeout without parsing the wording.
    if (errorCode === 'DEADLINE') return { ...publicRes, errorCode: 'DEADLINE' }
    return publicRes
  }

  if (!isGet) return run()
  // Cancellable reads never join the shared promise; see this function's doc.
  if (parentSignals.length > 0) return run()

  const inflightKey = `${url}\0${apiToken || ''}\0${timeout}`
  const existing = inflightGets.get(inflightKey)
  if (existing) return existing
  const pending = run().finally(() => {
    if (inflightGets.get(inflightKey) === pending) inflightGets.delete(inflightKey)
  })
  inflightGets.set(inflightKey, pending)
  return pending
}

/**
 * Read a stale flag from an API payload.
 *
 * A boolean is taken as it is; a string is accepted only when it says yes, so a
 * server that sends `"false"` is not read as stale the way `Boolean("false")`
 * would read it.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function staleFlag(value) {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value === 1
  if (typeof value !== 'string') return false
  const text = value.trim().toLowerCase()
  return text === 'true' || text === '1' || text === 'yes' || text === '是'
}

function flattenTreeNodes(nodes, prefix = '', out = []) {
  if (!Array.isArray(nodes)) return out
  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue
    const id = node.id ?? node.page_id ?? node.pageId ?? node.slug ?? null
    const name = String(node.name ?? node.title ?? node.label ?? id ?? '').trim()
    const path = prefix && name ? `${prefix}/${name}` : (name || prefix)
    const children = Array.isArray(node.children)
      ? node.children
      : Array.isArray(node.nodes)
        ? node.nodes
        : Array.isArray(node.pages)
          ? node.pages
          : null
    const isFolder = node.kind === 'folder' || node.type === 'folder'
    if (id != null && (!isFolder || Boolean(node.mental_model_id || node.content || node.body))) {
      out.push({
        id: String(id),
        name: name || String(id),
        path: path || String(id),
        kind: String(node.kind ?? node.type ?? 'page'),
        description: typeof node.description === 'string' ? node.description : '',
        isStale: staleFlag(node.is_stale),
      })
    }
    if (children) flattenTreeNodes(children, path, out)
  }
  return out
}

/** List the bank's hierarchical page tree (with legacy knowledge-base fallback). */
export async function listPages({ apiUrl, apiToken, tokenProvider, bankId, timeoutMs = 7000, useCache = true, deadline = null, signal = null } = {}) {
  const key = cacheKey(apiUrl, bankId)
  if (useCache) {
    const hit = pagesCache.get(key)
    if (hit && Date.now() - hit.at < PAGES_CACHE_TTL_MS) return hit.value
  }

  let res = await requestHindsight({ apiUrl, apiToken, tokenProvider, bankId, path: '/pages/tree', timeoutMs, deadline, signal })
  if (isUnrouted404(res)) {
    const legacy = await requestHindsight({ apiUrl, apiToken, tokenProvider, bankId, path: '/knowledge-base/tree', timeoutMs, deadline, signal })
    if (legacy.ok || legacy.status !== 404) res = legacy
  }

  if (!res.ok) {
    return { ok: false, status: res.status, error: res.error, url: res.url, roots: [], pages: [], tree: null }
  }

  const data = res.data && typeof res.data === 'object' ? res.data : {}
  const roots = Array.isArray(data.roots)
    ? data.roots
    : Array.isArray(data.pages)
      ? data.pages
      : Array.isArray(res.data)
        ? res.data
        : []
  const pages = flattenTreeNodes(roots)
  const value = { ok: true, status: res.status, error: null, url: res.url, roots, pages, tree: data }
  rememberLru(pagesCache, key, { at: Date.now(), value }, PAGES_CACHE_MAX)
  return value
}

/** Read the full Markdown body of a page by id, name, or tree path. */
export async function readPage({ apiUrl, apiToken, tokenProvider, bankId, pageId, timeoutMs = 7000, useCache = true, deadline = null, signal = null } = {}) {
  const target = String(pageId ?? '').trim()
  if (!target) {
    return { ok: false, status: 400, id: '', name: '', content: '', description: '', isStale: false, error: 'pageId is required', url: '' }
  }

  const bankPrefix = cacheKey(apiUrl, bankId)
  const targetKey = `${bankPrefix}|${target}`
  if (useCache) {
    const cached = pageContentCache.get(targetKey)
    if (cached && Date.now() - cached.at < PAGE_CONTENT_CACHE_TTL_MS) return cached.value
  }

  let res = await requestHindsight({
    apiUrl,
    apiToken,
    tokenProvider,
    bankId,
    path: `/pages/${encodeURIComponent(target)}`,
    timeoutMs,
    deadline,
    signal,
  })
  if (isUnrouted404(res)) {
    const legacy = await requestHindsight({
      apiUrl,
      apiToken,
      tokenProvider,
      bankId,
      path: `/knowledge-base/pages/${encodeURIComponent(target)}`,
      timeoutMs,
      deadline,
      signal,
    })
    if (legacy.ok || legacy.status !== 404) res = legacy
  }

  if (!res.ok && res.status === 404) {
    const tree = await listPages({ apiUrl, apiToken, tokenProvider, bankId, timeoutMs, deadline, signal })
    if (tree.ok) {
      const lowered = target.toLowerCase()
      const match = tree.pages.find((p) => p.id === target || p.name === target || p.path === target)
        ?? tree.pages.find((p) => p.name.toLowerCase() === lowered || p.path.toLowerCase() === lowered)
      if (match && match.id !== target) {
        if (useCache) {
          const byId = pageContentCache.get(`${bankPrefix}|${match.id}`)
          if (byId && Date.now() - byId.at < PAGE_CONTENT_CACHE_TTL_MS) return byId.value
        }
        res = await requestHindsight({
          apiUrl,
          apiToken,
          tokenProvider,
          bankId,
          path: `/pages/${encodeURIComponent(match.id)}`,
          timeoutMs,
          deadline,
          signal,
        })
        if (isUnrouted404(res)) {
          const legacyById = await requestHindsight({
            apiUrl,
            apiToken,
            tokenProvider,
            bankId,
            path: `/knowledge-base/pages/${encodeURIComponent(match.id)}`,
            timeoutMs,
            deadline,
            signal,
          })
          if (legacyById.ok || legacyById.status !== 404) res = legacyById
        }
      }
    }
  }

  if (!res.ok) {
    return { ok: false, status: res.status, id: target, name: target, content: '', description: '', isStale: false, error: res.error, url: res.url }
  }

  const data = res.data && typeof res.data === 'object' ? res.data : {}
  const content = data.content ?? data.markdown ?? data.body ?? data.text ?? ''
  const value = {
    ok: true,
    status: res.status,
    id: String(data.id ?? data.page_id ?? target),
    name: String(data.name ?? data.title ?? target),
    content: typeof content === 'string' ? content : String(content ?? ''),
    description: typeof data.description === 'string' ? data.description : '',
    isStale: staleFlag(data.is_stale),
    error: null,
    url: res.url,
  }
  const now = Date.now()
  rememberLru(pageContentCache, targetKey, { at: now, value }, PAGE_CONTENT_CACHE_MAX)
  if (value.id !== target) {
    rememberLru(pageContentCache, `${bankPrefix}|${value.id}`, { at: now, value }, PAGE_CONTENT_CACHE_MAX)
  }
  return value
}

/** Hybrid search across a bank's pages, with lexical tree fallback on older servers. */
export async function searchPages({ apiUrl, apiToken, tokenProvider, bankId, query, limit = 5, timeoutMs = 7000, deadline = null, signal = null } = {}) {
  const q = String(query ?? '').trim()
  const clampedLimit = Math.max(1, Math.min(50, Number.isFinite(Number(limit)) ? Math.trunc(Number(limit)) : 5))
  if (!q) return { ok: true, status: 200, results: [], error: null, url: '', fallback: false }

  let res = await requestHindsight({
    apiUrl,
    apiToken,
    tokenProvider,
    bankId,
    path: `/pages/search?q=${encodeURIComponent(q)}&limit=${clampedLimit}`,
    timeoutMs,
    deadline,
    signal,
  })
  if (isUnrouted404(res)) {
    const legacySearch = await requestHindsight({
      apiUrl,
      apiToken,
      tokenProvider,
      bankId,
      path: `/knowledge-base/search?q=${encodeURIComponent(q)}&limit=${clampedLimit}`,
      timeoutMs,
      deadline,
      signal,
    })
    if (legacySearch.ok || (legacySearch.status !== 404 && legacySearch.status !== 405 && legacySearch.status !== 501)) {
      res = legacySearch
    }
  }

  if (res.ok) {
    const rawList = Array.isArray(res.data?.results)
      ? res.data.results
      : Array.isArray(res.data?.items)
        ? res.data.items
        : Array.isArray(res.data?.pages)
          ? res.data.pages
          : Array.isArray(res.data)
            ? res.data
            : []
    const results = rawList
      .filter((item) => item && typeof item === 'object')
      .map((item) => ({
        id: String(item.id ?? item.page_id ?? item.pageId ?? item.slug ?? item.name ?? ''),
        name: String(item.name ?? item.title ?? item.id ?? ''),
        path: String(item.path ?? item.name ?? item.title ?? item.id ?? ''),
        snippet: typeof item.snippet === 'string' ? item.snippet : (typeof item.description === 'string' ? item.description : ''),
        content: typeof item.content === 'string'
          ? item.content
          : (typeof item.markdown === 'string' ? item.markdown : (typeof item.body === 'string' ? item.body : '')),
        score: typeof item.score === 'number' && Number.isFinite(item.score) ? item.score : null,
        isStale: staleFlag(item.is_stale ?? item.isStale),
      }))
      .slice(0, clampedLimit)
    return { ok: true, status: res.status, results, error: null, url: res.url, fallback: false }
  }

  if (res.status === 404 || res.status === 405 || res.status === 501) {
    const tree = await listPages({ apiUrl, apiToken, tokenProvider, bankId, timeoutMs, deadline, signal })
    if (tree.ok) {
      const terms = extractQueryTerms(q)
      const ranked = tree.pages
        .map((page) => ({
          page,
          score: sectionScore(`${page.name} ${page.path} ${page.description}`, terms),
        }))
        .filter((entry) => entry.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, clampedLimit)
        .map(({ page, score }) => ({
          id: page.id,
          name: page.name,
          path: page.path,
          snippet: page.description,
          content: '',
          score,
          isStale: page.isStale === true,
        }))
      return { ok: true, status: 200, results: ranked, error: null, url: tree.url, fallback: true }
    }
    return { ok: false, status: tree.status, results: [], error: tree.error, url: tree.url, fallback: true }
  }

  return { ok: false, status: res.status, results: [], error: res.error, url: res.url, fallback: false }
}

/** Multi-strategy TEMPR memory recall. */
export async function recallMemories({
  apiUrl,
  apiToken,
  tokenProvider,
  bankId,
  query,
  maxTokens = 2000,
  budget = 'mid',
  types,
  timeoutMs = 7000,
  deadline = null,
  signal = null,
} = {}) {
  const q = String(query ?? '').trim()
  if (!q) return { ok: true, status: 200, results: [], error: null, url: '' }
  const body = {
    query: q,
    max_tokens: Math.max(100, Math.trunc(Number(maxTokens) || 2000)),
    budget: ['low', 'mid', 'high'].includes(budget) ? budget : 'mid',
  }
  if (Array.isArray(types) && types.length > 0) body.types = types

  const res = await requestHindsight({
    apiUrl,
    apiToken,
    tokenProvider,
    bankId,
    path: '/memories/recall',
    method: 'POST',
    body,
    timeoutMs,
    deadline,
    signal,
  })
  if (!res.ok) return { ok: false, status: res.status, results: [], error: res.error, url: res.url }

  const rawList = Array.isArray(res.data?.results)
    ? res.data.results
    : Array.isArray(res.data?.items)
      ? res.data.items
      : Array.isArray(res.data?.memories)
        ? res.data.memories
        : []
  const results = rawList
    .filter((item) => item && typeof item === 'object' && typeof item.text === 'string' && item.text.trim())
    .map((item) => ({
      id: item.id != null ? String(item.id) : null,
      text: item.text.trim(),
      type: typeof item.type === 'string' ? item.type : 'fact',
      context: typeof item.context === 'string' ? item.context : null,
      entities: Array.isArray(item.entities) ? item.entities : [],
      // The bank's retrieval scores: `semantic` is its embedding similarity for
      // this query. Kept so a later ranking step can use the semantic signal.
      scores: item.scores && typeof item.scores === 'object'
        ? {
            final: Number.isFinite(Number(item.scores.final)) ? Number(item.scores.final) : null,
            semantic: Number.isFinite(Number(item.scores.semantic)) ? Number(item.scores.semantic) : null,
            keyword: Number.isFinite(Number(item.scores.keyword)) ? Number(item.scores.keyword) : null,
          }
        : null,
    }))
  return { ok: true, status: res.status, results, error: null, url: res.url }
}

/** Agentic reflection over accumulated bank memories. */
export async function reflectMemories({
  apiUrl,
  apiToken,
  tokenProvider,
  bankId,
  query,
  budget = 'low',
  timeoutMs = 15_000,
  deadline = null,
  signal = null,
} = {}) {
  const q = String(query ?? '').trim()
  if (!q) return { ok: true, status: 200, text: '', error: null, url: '' }
  const res = await requestHindsight({
    apiUrl,
    apiToken,
    tokenProvider,
    bankId,
    path: '/reflect',
    method: 'POST',
    body: {
      query: q,
      budget: ['low', 'mid', 'high'].includes(budget) ? budget : 'low',
    },
    timeoutMs,
    deadline,
    signal,
  })
  if (!res.ok) return { ok: false, status: res.status, text: '', error: res.error, url: res.url }
  const text = res.data?.text ?? res.data?.answer ?? res.data?.content ?? ''
  return {
    ok: true,
    status: res.status,
    text: typeof text === 'string' ? text.trim() : String(text ?? '').trim(),
    error: null,
    url: res.url,
  }
}

/** Queue one or more structured memory items into a bank. */
export async function retainMemories({
  apiUrl,
  apiToken,
  tokenProvider,
  bankId,
  items,
  async = true,
  tags,
  strategy,
  observationScopes,
  operationId,
  timeoutMs = 10_000,
} = {}) {
  const callTags = Array.isArray(tags) ? tags.filter((t) => typeof t === 'string' && t.trim()).map((t) => t.trim()) : []
  const rawList = Array.isArray(items) ? items.filter((item) => item && typeof item.content === 'string' && item.content.trim()) : []
  if (rawList.length === 0) {
    return { ok: false, status: 400, operationId: null, count: 0, error: 'items must contain non-empty content', url: '' }
  }
  const list = rawList.map((item) => {
    const itemTags = [...new Set([
      ...(Array.isArray(item.tags) ? item.tags.filter((t) => typeof t === 'string' && t.trim()) : []),
      ...callTags,
    ])]
    const resolvedStrategy = item.strategy ?? strategy
    const scopes = item.observation_scopes ?? resolveRetainScopes(itemTags, observationScopes)
    return {
      ...item,
      ...(itemTags.length > 0 ? { tags: itemTags } : {}),
      ...(resolvedStrategy ? { strategy: resolvedStrategy } : {}),
      ...(scopes !== undefined ? { observation_scopes: scopes } : {}),
    }
  })
  const body = { items: list, async: async !== false }
  // The server's RetainRequest has no top-level `tags`: they belong on each item
  // (where the call tags are already merged), and sending them here only logs
  // "Unknown parameters ignored: [tags]".
  if (typeof operationId === 'string' && operationId.trim()) body.operation_id = operationId.trim()

  const res = await requestHindsight({
    apiUrl,
    apiToken,
    tokenProvider,
    bankId,
    path: '/memories',
    method: 'POST',
    body,
    timeoutMs,
  })
  if (res.ok) invalidatePagesCache(apiUrl, bankId)
  return {
    ok: res.ok,
    status: res.status,
    operationId: res.data?.operation_id ?? null,
    count: list.length,
    error: res.error,
    url: res.url,
  }
}

/** Resolve the current repository HEAD SHA cleanly (pure-FS fast path, CLI fallback). */
export function resolveGitHead(cwd = process.cwd()) {
  const fastSha = resolveGitHeadFs(cwd)
  if (fastSha) return fastSha
  try {
    const sha = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {
      cwd,
      encoding: 'utf8',
      timeout: 2000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    return /^[0-9a-f]{7,40}$/i.test(sha) ? sha : null
  } catch {
    return null
  }
}

/** Cold-start or incremental (`sinceSha`) seed of git commit history from `cwd`. */
export async function seedBankFromGit({
  apiUrl,
  apiToken,
  tokenProvider,
  bankId,
  cwd = process.cwd(),
  limit = 30,
  sinceSha = null,
  tags = ['source:git', 'harness:dsh'],
  observationScopes,
  timeoutMs = 15_000,
} = {}) {
  const clampedLimit = Math.max(1, Math.min(500, Number.isFinite(Number(limit)) ? Math.trunc(Number(limit)) : 30))
  const cleanSince = typeof sinceSha === 'string' && /^[0-9a-f]{7,40}$/i.test(sinceSha.trim())
    ? sinceSha.trim()
    : null

  const formatCommitsToItems = (commits) => {
    const out = []
    for (const commit of commits) {
      const sha = String(commit.sha ?? '').trim()
      const iso = String(commit.iso ?? '').trim()
      const subject = String(commit.subject ?? '').trim()
      const detail = String(commit.body ?? '').trim().slice(0, 1200)
      if (!sha || !subject) continue
      const content = `Commit ${sha.slice(0, 7)} (${iso}): ${subject}${detail ? `\n${detail}` : ''}`
      out.push({
        content,
        context: 'git-commit',
        document_id: `git:${sha}`,
        ...(iso ? { timestamp: iso } : {}),
      })
    }
    return out
  }

  const fsLog = walkGitLogFs(cwd, { sinceSha: cleanSince, limit: clampedLimit, noMerges: true })
  if (fsLog && !fsLog.notGit) {
    if (fsLog.upToDate || (fsLog.rangeValid && fsLog.items.length === 0)) {
      return {
        ok: true,
        status: 200,
        operationId: null,
        count: 0,
        headSha: fsLog.headSha,
        upToDate: true,
        error: null,
        url: '',
      }
    }
    const items = formatCommitsToItems(fsLog.items)
    if (items.length === 0) {
      return {
        ok: false,
        status: 0,
        reason: 'empty',
        error: 'no non-merge commits found to seed',
        count: 0,
        headSha: fsLog.headSha,
        upToDate: false,
      }
    }
    const retained = await retainMemories({
      apiUrl,
      apiToken,
      tokenProvider,
      bankId,
      items,
      async: true,
      tags,
      strategy: 'git',
      observationScopes,
      timeoutMs,
    })
    return { ...retained, headSha: fsLog.headSha, upToDate: false }
  }

  const headSha = resolveGitHead(cwd)
  if (!headSha) {
    return {
      ok: false,
      status: 0,
      reason: 'not-git',
      error: 'working directory is not a git repository or has no commits',
      count: 0,
      headSha: null,
      upToDate: false,
    }
  }

  if (cleanSince && (headSha === cleanSince || headSha.startsWith(cleanSince))) {
    return {
      ok: true,
      status: 200,
      operationId: null,
      count: 0,
      headSha,
      upToDate: true,
      error: null,
      url: '',
    }
  }

  let rangeArg = null
  if (cleanSince) {
    try {
      execFileSync('git', ['merge-base', '--is-ancestor', cleanSince, headSha], {
        cwd,
        timeout: 2000,
        windowsHide: true,
        stdio: 'ignore',
      })
      rangeArg = `${cleanSince}..HEAD`
    } catch {
      rangeArg = null
    }
  }

  let raw = ''
  try {
    const logArgs = ['log', ...(rangeArg ? [rangeArg] : []), `-n${clampedLimit}`, '--no-merges', '--format=%H%x1f%cI%x1f%s%x1f%b%x1e']
    raw = execFileSync('git', logArgs, {
      cwd,
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    return {
      ok: false,
      status: 0,
      reason: 'not-git',
      error: 'working directory is not a git repository or has no commits',
      count: 0,
      headSha,
      upToDate: false,
    }
  }

  const parsedCommits = []
  for (const record of raw.split('\x1e')) {
    const trimmed = record.trim()
    if (!trimmed) continue
    const [sha = '', iso = '', subject = '', body = ''] = trimmed.split('\x1f')
    parsedCommits.push({ sha, iso, subject, body })
  }
  const items = formatCommitsToItems(parsedCommits)

  if (items.length === 0) {
    if (rangeArg) {
      return {
        ok: true,
        status: 200,
        operationId: null,
        count: 0,
        headSha,
        upToDate: true,
        error: null,
        url: '',
      }
    }
    return {
      ok: false,
      status: 0,
      reason: 'empty',
      error: 'no non-merge commits found to seed',
      count: 0,
      headSha,
      upToDate: false,
    }
  }

  const retained = await retainMemories({
    apiUrl,
    apiToken,
    tokenProvider,
    bankId,
    items,
    async: true,
    tags,
    strategy: 'git',
    observationScopes,
    timeoutMs,
  })
  return { ...retained, headSha, upToDate: false }
}

const SURVEY_SKIP_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', 'out', '.next', 'coverage',
  'vendor', 'target', '.venv', 'venv', '__pycache__', '.turbo', '.cache',
])
const SURVEY_SOURCE_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.py', '.go', '.rs'])
const SURVEY_ENTRYPOINTS = new Set([
  'index.js', 'index.mjs', 'index.ts', 'main.js', 'main.mjs', 'main.ts',
  'main.py', 'main.go', 'src/main.rs', 'src/lib.rs', 'package.json',
  'pyproject.toml', 'Cargo.toml', 'go.mod', 'cordis.patch.yml',
])

function readHeadBytes(filePath, maxBytes = 16384, sharedBuf = null) {
  let fd = null
  try {
    fd = openSync(filePath, 'r')
    const buf = sharedBuf && sharedBuf.length >= maxBytes ? sharedBuf : Buffer.allocUnsafe(maxBytes)
    const bytes = readSync(fd, buf, 0, maxBytes, 0)
    return buf.subarray(0, bytes).toString('utf8')
  } catch {
    return ''
  } finally {
    if (fd !== null) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
  }
}

function collectSurveyFiles(cwd, maxFiles) {
  const dirs = resolveGitDirs(cwd)
  if (dirs) {
    const indexFiles = readGitIndexFilesFs(cwd, maxFiles, process.env, sourcePriority)
    if (indexFiles && indexFiles.length > 0) return indexFiles
    try {
      const raw = execFileSync('git', ['ls-files'], {
        cwd,
        encoding: 'utf8',
        timeout: 3000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      const listed = raw.split(/\r?\n/).map((p) => p.trim().replace(/\\/g, '/')).filter(Boolean)
      if (listed.length > 0) return listed.sort((a, b) => sourcePriority(a) - sourcePriority(b)).slice(0, maxFiles)
    } catch {
      // Fall back to bounded filesystem walk if git ls-files fails.
    }
  }

  const out = []
  const queue = [cwd]
  let head = 0
  while (head < queue.length && out.length < maxFiles) {
    const dir = queue[head++]
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (out.length >= maxFiles) break
      if (entry.name.startsWith('.') && entry.name !== '.github') continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!SURVEY_SKIP_DIRS.has(entry.name)) queue.push(full)
      } else if (entry.isFile()) {
        out.push(relative(cwd, full).replace(/\\/g, '/'))
      }
    }
  }
  return out
}

function extractLeadingSummary(text) {
  const head = text.length > 8192 ? text.slice(0, 8192) : text
  const src = head.replace(/^\ufeff/, '').replace(/^#![^\n]*\n/, '')
  const extractJsdocLine = (body) => {
    const lines = body
      .split(/\r?\n/)
      .map((l) => l.replace(/^\s*\*\s?/, '').trim())
      .filter((l) => l && !l.startsWith('@'))
    return lines[0] ? lines[0].slice(0, 140) : ''
  }
  const jsdoc = /^\s*\/\*\*([\s\S]{1,4096}?)\*\//.exec(src)
  if (jsdoc) {
    const line = extractJsdocLine(jsdoc[1])
    if (line) return line
  }
  const lineComments = src.match(/^(?:[ \t]*(?:\/\/|#)[ \t]?.+\r?\n?){1,4}/)
  if (lineComments) {
    const line = lineComments[0]
      .split(/\r?\n/)
      .map((l) => l.replace(/^\s*(?:\/\/|#)\s?/, '').trim())
      .find(Boolean)
    if (line) return line.slice(0, 140)
  }
  const pyDoc = /^\s*(?:"""|''')([\s\S]{1,600}?)(?:"""|''')/.exec(src)
  if (pyDoc) {
    const first = pyDoc[1].split(/\r?\n/).map((l) => l.trim()).find(Boolean)
    if (first) return first.slice(0, 140)
  }
  // If imports precede the module's first docblock, inspect the top 4 KB before any symbol decl.
  const top = src.slice(0, 4096)
  const declIdx = top.search(/^(?:export\s+|function\s+|class\s+|const\s+|let\s+)/m)
  const searchSlice = declIdx > 0 ? top.slice(0, declIdx) : top
  const lateJsdoc = /\/\*\*([\s\S]{1,4096}?)\*\//.exec(searchSlice)
  if (lateJsdoc) return extractJsdocLine(lateJsdoc[1])
  return ''
}

const MAX_SURVEY_SYMBOLS = 18
const EXPORT_DECL_RE = /^export\s+(?:async\s+)?(?:function\*?|class|const|let)\s+([A-Za-z_$][\w$]*)/gm
const EXPORT_DEFAULT_RE = /^export\s+default\s+(?:async\s+)?(?:function|class)\s+([A-Za-z_$][\w$]*)/gm
const EXPORT_BRACES_RE = /^export\s*\{([^}]+)\}/gm
const PY_DEF_RE = /^(?:async\s+)?def\s+([A-Za-z][A-Za-z0-9_]*)\s*\(/gm
const CLASS_DECL_RE = /^class\s+([A-Za-z][A-Za-z0-9_]*)/gm
const GO_FUNC_RE = /^func\s+([A-Z][A-Za-z0-9_]*)\s*[([[]/gm
const RUST_PUB_RE = /^pub\s+(?:async\s+)?(?:fn|struct|enum|trait|type)\s+([A-Za-z_][A-Za-z0-9_]*)/gm
const TYPE_PREFIX_RE = /\btype\s+/g
const AS_IDENT_RE = /\bas\s+([A-Za-z_$][\w$]*)$/
const LEADING_IDENT_RE = /^([A-Za-z_$][\w$]*)/

function scanRegexSymbols(re, text, push, filter = null) {
  re.lastIndex = 0
  try {
    let m
    while ((m = re.exec(text)) !== null) {
      if (filter && !filter(m[1])) continue
      if (push(m[1])) return true
    }
    return false
  } finally {
    re.lastIndex = 0
  }
}

function extractExportedSymbols(text) {
  const symbols = []
  const seen = new Set()
  const push = (name) => {
    if (!name || seen.has(name)) return false
    seen.add(name)
    symbols.push(name)
    return symbols.length >= MAX_SURVEY_SYMBOLS
  }
  if (text.includes('export')) {
    if (scanRegexSymbols(EXPORT_DECL_RE, text, push)) return symbols
    if (scanRegexSymbols(EXPORT_DEFAULT_RE, text, push)) return symbols
    if (text.includes('{')) {
      EXPORT_BRACES_RE.lastIndex = 0
      try {
        let m
        while ((m = EXPORT_BRACES_RE.exec(text)) !== null) {
          for (const part of m[1].split(',')) {
            const cleaned = part.replace(TYPE_PREFIX_RE, '').trim()
            if (!cleaned) continue
            const asMatch = AS_IDENT_RE.exec(cleaned)
            const ident = asMatch ? asMatch[1] : (LEADING_IDENT_RE.exec(cleaned)?.[1] ?? '')
            if (ident && ident !== 'default' && push(ident)) return symbols
          }
        }
      } finally {
        EXPORT_BRACES_RE.lastIndex = 0
      }
    }
  }
  if (text.includes('def') && scanRegexSymbols(PY_DEF_RE, text, push, (name) => !name.startsWith('_'))) return symbols
  if (text.includes('class') && scanRegexSymbols(CLASS_DECL_RE, text, push)) return symbols
  if (text.includes('func') && scanRegexSymbols(GO_FUNC_RE, text, push)) return symbols
  if (text.includes('pub') && scanRegexSymbols(RUST_PUB_RE, text, push)) return symbols
  return symbols
}

function joinLinesWithinLimit(lines, maxChars = 10_000) {
  let out = ''
  for (const line of lines) {
    const candidate = out ? `${out}\n${line}` : line
    if (candidate.length > maxChars) break
    out = candidate
  }
  return out
}

function sourcePriority(relPath) {
  if (/^(?:index|main|cli)\.[cm]?[jt]sx?$/.test(relPath)) return 0
  if (relPath.startsWith('lib/') || relPath.startsWith('src/')) return 1
  if (!relPath.includes('/')) return 2
  if (relPath.startsWith('scripts/') || relPath.startsWith('eval/')) return 3
  if (relPath.startsWith('test/') || relPath.startsWith('tests/')) return 5
  return 4
}

/**
 * Build a deterministic, zero-LLM static architecture map of `cwd` suitable
 * for seeding Hindsight cold banks without an external SDK/CLI subagent.
 *
 * Tracked files are prioritized before the file cap, so growth in eval/test
 * fixtures cannot crowd out core files just because their paths sort earlier.
 * `maxSymbolFiles` is deliberately above the number of shipped `lib/` modules:
 * a cap that fits before new modules are tracked can silently drop core files
 * once they are committed (v0.25 shipped enough modules that `lib/view.js`
 * fell out of a 32-file survey; v0.37's 48 committed `lib/` modules plus the root entry point
 * overflowed the old 48-file cap and dropped `lib/view.js` again). 64 keeps
 * every current `lib/` module with growth headroom while the eval/test tail
 * stays bounded; the markdown cap rises with it so the module section is not
 * truncated.
 */
export function buildCodebaseSurvey({ cwd = process.cwd(), maxFiles = 200, maxSymbolFiles = 64 } = {}) {
  const files = collectSurveyFiles(cwd, Math.max(1, maxFiles))
  if (files.length === 0) {
    return { ok: false, fileCount: 0, symbolFiles: 0, project: null, markdown: '' }
  }

  let projectTitle = basename(cwd) || 'repository'
  const lines = []
  let pkgSummary = null
  if (files.includes('package.json')) {
    try {
      const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'))
      if (typeof pkg?.name === 'string' && pkg.name.trim()) projectTitle = pkg.name.trim()
      const parts = []
      if (pkg?.version) parts.push(`v${pkg.version}`)
      if (pkg?.type) parts.push(`type=${pkg.type}`)
      if (pkg?.engines?.node) parts.push(`node ${pkg.engines.node}`)
      const deps = Object.keys(pkg?.dependencies ?? {}).length
      const devDeps = Object.keys(pkg?.devDependencies ?? {}).length
      parts.push(`deps=${deps}, devDeps=${devDeps}`)
      const scripts = Object.keys(pkg?.scripts ?? {})
      if (scripts.length > 0) parts.push(`scripts: ${scripts.slice(0, 8).join(', ')}`)
      const exportsList = typeof pkg?.exports === 'object' && pkg.exports ? Object.keys(pkg.exports) : []
      if (exportsList.length > 0) parts.push(`exports: ${exportsList.slice(0, 6).join(', ')}`)
      pkgSummary = `- \`package.json\`: ${parts.join(' · ')}`
    } catch {
      pkgSummary = null
    }
  } else {
    for (const manifest of ['pyproject.toml', 'Cargo.toml', 'go.mod']) {
      if (!files.includes(manifest)) continue
      const head = readHeadBytes(join(cwd, manifest), 1024)
        .split(/\r?\n/)
        .filter((l) => l.trim() && !l.trim().startsWith('#'))
        .slice(0, 8)
        .join(' · ')
        .slice(0, 320)
      if (head) {
        pkgSummary = `- \`${manifest}\`: ${head}`
        break
      }
    }
  }

  const dirs = new Map()
  const exts = new Map()
  const entrypoints = []
  for (const rel of files) {
    const slash = rel.indexOf('/')
    const topDir = slash === -1 ? '(root)' : `${rel.slice(0, slash)}/`
    dirs.set(topDir, (dirs.get(topDir) ?? 0) + 1)
    const ext = extname(rel).toLowerCase() || '(none)'
    exts.set(ext, (exts.get(ext) ?? 0) + 1)
    if (SURVEY_ENTRYPOINTS.has(rel) || rel.startsWith('.github/workflows/')) entrypoints.push(rel)
  }

  lines.push(`# Codebase Architecture Survey: ${projectTitle}`)
  lines.push('')
  lines.push(`Static index of ${files.length} tracked project file(s).`)
  if (pkgSummary) {
    lines.push('')
    lines.push('## Manifest')
    lines.push(pkgSummary)
  }

  lines.push('')
  lines.push('## Directory Layout')
  const topDirs = [...dirs.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 14)
  for (const [dir, count] of topDirs) lines.push(`- \`${dir}\`: ${count} file(s)`)
  const topExts = [...exts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 8)
  if (topExts.length > 0) lines.push(`- Extensions: ${topExts.map(([e, c]) => `${e} (${c})`).join(', ')}`)
  if (entrypoints.length > 0) {
    lines.push(`- Key entrypoints: ${entrypoints.slice(0, 10).map((p) => `\`${p}\``).join(', ')}`)
  }

  const symbolCandidates = files
    .filter((rel) => SURVEY_SOURCE_EXTS.has(extname(rel).toLowerCase()))
    .sort((a, b) => sourcePriority(a) - sourcePriority(b) || a.localeCompare(b))
    .slice(0, Math.max(1, maxSymbolFiles))

  const surveyBuf = Buffer.allocUnsafe(131072)
  const moduleLines = []
  let symbolFiles = 0
  for (const rel of symbolCandidates) {
    const head = readHeadBytes(join(cwd, rel), 131072, surveyBuf)
    if (!head) continue
    const doc = extractLeadingSummary(head)
    const symbols = extractExportedSymbols(head)
    if (!doc && symbols.length === 0) continue
    symbolFiles += 1
    const parts = []
    if (doc) parts.push(doc)
    if (symbols.length > 0) parts.push(`exports: ${symbols.map((s) => `\`${s}\``).join(', ')}`)
    moduleLines.push(`- \`${rel}\` — ${parts.join(' · ')}`)
  }
  if (moduleLines.length > 0) {
    lines.push('')
    lines.push('## Modules & Exported Symbols')
    lines.push(...moduleLines)
  }

  for (const docFile of ['README.md', 'AGENTS.md', 'CLAUDE.md']) {
    if (!files.includes(docFile)) continue
    const headings = readHeadBytes(join(cwd, docFile), 16384, surveyBuf)
      .split(/\r?\n/)
      .filter((l) => /^#{1,2}\s+\S/.test(l))
      .slice(0, 10)
      .map((l) => l.replace(/^#+\s+/, '').trim())
    if (headings.length > 0) {
      lines.push('')
      lines.push(`## Documentation Map (\`${docFile}\`)`)
      lines.push(`Sections: ${headings.join(' · ')}`)
    }
    break
  }

  // The module section is now larger by design (48 symbol files); the cap only
  // stops a pathological monorepo, not the shipped architecture map.
  const markdown = joinLinesWithinLimit(lines, 20_000)
  return { ok: true, fileCount: files.length, symbolFiles, project: projectTitle, markdown }
}

/**
 * Generate and upload a static codebase architecture survey (`survey:codebase-map`)
 * into the Hindsight bank without requiring any paid external subagent.
 */
export async function surveyCodebase({
  apiUrl,
  apiToken,
  tokenProvider,
  bankId,
  cwd = process.cwd(),
  tags = ['source:survey', 'source:upload', 'harness:dsh'],
  observationScopes,
  redactFn = null,
  timeoutMs = 15_000,
} = {}) {
  const survey = buildCodebaseSurvey({ cwd })
  if (!survey.ok) {
    return {
      ok: false,
      status: 0,
      reason: 'empty',
      error: 'no project files found to survey',
      documentId: 'survey:codebase-map',
      fileCount: 0,
      symbolFiles: 0,
      markdown: '',
    }
  }
  const content = typeof redactFn === 'function' ? redactFn(survey.markdown) : survey.markdown
  const retained = await retainMemories({
    apiUrl,
    apiToken,
    tokenProvider,
    bankId,
    items: [{
      content,
      context: 'codebase-survey',
      document_id: 'survey:codebase-map',
      metadata: { source: 'survey', fileCount: survey.fileCount, harness: 'dsh' },
    }],
    async: true,
    tags,
    strategy: 'document',
    observationScopes,
    timeoutMs,
  })
  return {
    ...retained,
    documentId: 'survey:codebase-map',
    fileCount: survey.fileCount,
    symbolFiles: survey.symbolFiles,
    markdown: content,
  }
}

function slugifyTitle(value, fallback = 'doc') {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || fallback
}

/** Deterministic document_id for `hindsight_ingest_document` matching upstream slug/hash rules. */
export function documentIdForTitle(title) {
  const raw = String(title ?? '').trim()
  const slug = slugifyTitle(raw, '')
  if (/[^\x00-\x7f]/.test(raw) || !slug) {
    const hash = createHash('sha256').update(raw).digest('hex')
    return `${slug || 'doc'}--${hash}`
  }
  return slug
}

/**
 * Create or update a tracked feature/initiative page (`hindsight_capture_initiative`)
 * and retain its `[[page:<id>]]` marker memory.
 */
export async function captureInitiative({
  apiUrl,
  apiToken,
  tokenProvider,
  bankId,
  project = 'repository',
  title,
  summary,
  relatesToPageId,
  tags = [],
  observationScopes,
  timeoutMs = 10_000,
} = {}) {
  const cleanTitle = String(title ?? '').trim()
  const cleanSummary = String(summary ?? '').trim()
  if (!cleanTitle || !cleanSummary) {
    return { ok: false, status: 400, pageId: null, error: 'title and summary are required' }
  }

  let pageId = typeof relatesToPageId === 'string' && relatesToPageId.trim() ? relatesToPageId.trim() : ''
  if (!pageId) {
    let folderId
    const tree = await listPages({ apiUrl, apiToken, tokenProvider, bankId, timeoutMs, useCache: false })
    if (tree.ok && Array.isArray(tree.roots)) {
      const hit = tree.roots.find((n) => n?.kind === 'folder' && String(n?.name ?? '').toLowerCase() === 'initiatives')
      if (hit?.id) folderId = String(hit.id)
    }
    if (!folderId) {
      const folderRes = await requestHindsight({
        apiUrl,
        apiToken,
        tokenProvider,
        bankId,
        path: '/pages/folders',
        method: 'POST',
        body: { name: 'Initiatives' },
        timeoutMs,
      })
      if (folderRes.ok && folderRes.data?.id) folderId = String(folderRes.data.id)
    }
    const createRes = await requestHindsight({
      apiUrl,
      apiToken,
      tokenProvider,
      bankId,
      path: '/pages',
      method: 'POST',
      body: {
        name: cleanTitle,
        source_query: `Summarize the "${cleanTitle}" initiative in ${project}: what is being built or changed and why, and its current state.`,
        ...(folderId ? { parent_id: folderId } : {}),
        tags: ['knowledge:feature-work'],
        max_tokens: 4000,
      },
      timeoutMs,
    })
    if (createRes.ok) {
      pageId = String(createRes.data?.page_id ?? createRes.data?.id ?? '')
    }
    if (!pageId) pageId = `initiative-${slugifyTitle(cleanTitle, 'initiative')}`
  }

  const isUpdate = Boolean(typeof relatesToPageId === 'string' && relatesToPageId.trim())
  const verb = isUpdate ? 'Update to an existing initiative' : 'New initiative'
  const markerId = `initiative-marker-${slugifyTitle(pageId, 'initiative')}${isUpdate ? '-update' : ''}`
  const mergedTags = [...new Set([...(Array.isArray(tags) ? tags : []), 'knowledge:feature-work', 'source:upload', 'harness:dsh'])]
  const retainRes = await retainMemories({
    apiUrl,
    apiToken,
    tokenProvider,
    bankId,
    items: [{
      content: `${verb}: ${cleanTitle}. ${cleanSummary}`,
      context: `initiative marker for [[page:${pageId}]]`,
      document_id: markerId,
      metadata: { relatedPageId: pageId, harness: 'dsh' },
    }],
    async: true,
    tags: mergedTags,
    strategy: 'document',
    observationScopes,
    timeoutMs,
  })
  return {
    ok: retainRes.ok,
    status: retainRes.status,
    pageId,
    operationId: retainRes.operationId,
    error: retainRes.error,
  }
}

/** Fetch memory-bearing and operational statistics for a bank (`/stats`). */
export async function fetchBankStats({ apiUrl, apiToken, tokenProvider, bankId, timeoutMs = 7000 } = {}) {
  const res = await requestHindsight({ apiUrl, apiToken, tokenProvider, bankId, path: '/stats', timeoutMs })
  if (!res.ok) return { ok: false, status: res.status, stats: null, error: res.error, url: res.url }
  const stats = res.data && typeof res.data === 'object' && !Array.isArray(res.data) ? res.data : {}
  return { ok: true, status: res.status, stats, error: null, url: res.url }
}

/** List ingested documents in a bank (`GET /documents`). */
export async function listDocuments({
  apiUrl,
  apiToken,
  tokenProvider,
  bankId,
  query = '',
  limit = 25,
  offset = 0,
  timeoutMs = 7000,
} = {}) {
  const safeLimit = Math.min(200, Math.max(1, Math.trunc(Number(limit) || 25)))
  const safeOffset = Math.max(0, Math.trunc(Number(offset) || 0))
  const cleanQuery = String(query ?? '').trim()
  const fetchLimit = cleanQuery ? Math.max(safeLimit, 100) : safeLimit
  const path = `/documents?limit=${fetchLimit}&offset=${safeOffset}${cleanQuery ? `&q=${encodeURIComponent(cleanQuery)}` : ''}`
  const res = await requestHindsight({ apiUrl, apiToken, tokenProvider, bankId, path, timeoutMs })
  if (!res.ok) return { ok: false, status: res.status, documents: [], total: 0, error: res.error }

  const rawItems = Array.isArray(res.data?.items)
    ? res.data.items
    : Array.isArray(res.data?.documents)
      ? res.data.documents
      : Array.isArray(res.data)
        ? res.data
        : []

  const normalized = rawItems
    .filter((doc) => doc && typeof doc === 'object')
    .map((doc) => ({
      id: String(doc.id ?? doc.document_id ?? '').trim(),
      context: typeof doc.context === 'string' ? doc.context : '',
      createdAt: doc.created_at ?? doc.createdAt ?? null,
      updatedAt: doc.updated_at ?? doc.updatedAt ?? null,
      chunkCount: Number(doc.chunk_count ?? doc.chunks_count ?? doc.memory_unit_count ?? 0) || 0,
      tags: Array.isArray(doc.tags) ? doc.tags.map(String) : [],
      preview: String(doc.original_text ?? doc.content ?? doc.summary ?? '').replace(/\s+/g, ' ').trim().slice(0, 160),
    }))
    .filter((doc) => Boolean(doc.id))

  const needle = cleanQuery.toLowerCase()
  const filtered = needle
    ? normalized.filter((doc) =>
        doc.id.toLowerCase().includes(needle)
        || doc.context.toLowerCase().includes(needle)
        || doc.preview.toLowerCase().includes(needle)
        || doc.tags.some((t) => t.toLowerCase().includes(needle)))
    : normalized
  const documents = filtered.slice(0, safeLimit)
  const rawTotal = Number(res.data?.total ?? documents.length)
  return {
    ok: true,
    status: res.status,
    documents,
    total: needle ? filtered.length : (Number.isFinite(rawTotal) ? rawTotal : documents.length),
    error: null,
  }
}

/** Delete an ingested document from the bank (`DELETE /documents/:id`). */
export async function deleteDocument({ apiUrl, apiToken, tokenProvider, bankId, documentId, timeoutMs = 7000 } = {}) {
  const id = String(documentId ?? '').trim()
  if (!id) return { ok: false, status: 400, deleted: false, documentId: '', error: 'documentId is required' }
  const res = await requestHindsight({
    apiUrl,
    apiToken,
    tokenProvider,
    bankId,
    path: `/documents/${encodeURIComponent(id)}`,
    method: 'DELETE',
    timeoutMs,
    retry: false,
  })
  if (res.ok) invalidatePagesCache(apiUrl, bankId)
  return { ok: res.ok, status: res.status, deleted: Boolean(res.ok), documentId: id, error: res.error }
}

/** Delete a synthesized page from the bank (`DELETE /pages/:id`, with legacy fallback). */
export async function deletePage({ apiUrl, apiToken, tokenProvider, bankId, pageId, timeoutMs = 7000 } = {}) {
  const id = String(pageId ?? '').trim()
  if (!id) return { ok: false, status: 400, deleted: false, pageId: '', error: 'pageId is required' }
  let res = await requestHindsight({
    apiUrl,
    apiToken,
    tokenProvider,
    bankId,
    path: `/pages/${encodeURIComponent(id)}`,
    method: 'DELETE',
    timeoutMs,
    retry: false,
  })
  if (isUnrouted404(res)) {
    const legacy = await requestHindsight({
      apiUrl,
      apiToken,
      tokenProvider,
      bankId,
      path: `/knowledge-base/pages/${encodeURIComponent(id)}`,
      method: 'DELETE',
      timeoutMs,
      retry: false,
    })
    if (legacy.ok || legacy.status !== 404) res = legacy
  }
  if (res.ok) invalidatePagesCache(apiUrl, bankId)
  return { ok: res.ok, status: res.status, deleted: Boolean(res.ok), pageId: id, error: res.error }
}

/** List background bank operations (`GET /operations`). */
export async function listOperations({
  apiUrl,
  apiToken,
  tokenProvider,
  bankId,
  status = '',
  limit = 20,
  timeoutMs = 7000,
} = {}) {
  const safeLimit = Math.min(100, Math.max(1, Math.trunc(Number(limit) || 20)))
  const res = await requestHindsight({ apiUrl, apiToken, tokenProvider, bankId, path: '/operations', timeoutMs, retry: false })
  if (!res.ok) {
    return { ok: false, status: res.status, operations: [], activeCount: 0, total: 0, error: res.error }
  }
  const rawOps = Array.isArray(res.data?.operations)
    ? res.data.operations
    : Array.isArray(res.data?.items)
      ? res.data.items
      : Array.isArray(res.data)
        ? res.data
        : []

  const normalized = rawOps
    .filter((op) => op && typeof op === 'object')
    .map((op, index) => ({
      id: String(op.id ?? op.operation_id ?? op.operationId ?? '').trim() || `op-${index + 1}`,
      type: String(op.type ?? op.operation_type ?? op.task_type ?? 'operation'),
      status: String(op.status ?? 'unknown').toLowerCase(),
      createdAt: op.created_at ?? op.createdAt ?? null,
      updatedAt: op.updated_at ?? op.updatedAt ?? null,
      error: typeof op.error === 'string' && op.error
        ? op.error
        : (typeof op.error_message === 'string' && op.error_message ? op.error_message : null),
    }))

  const activeCount = normalized.filter((op) => !TERMINAL_OP_STATUSES.has(op.status)).length
  const cleanStatus = String(status ?? '').trim().toLowerCase()
  const filtered = cleanStatus === 'active'
    ? normalized.filter((op) => !TERMINAL_OP_STATUSES.has(op.status))
    : cleanStatus
      ? normalized.filter((op) => op.status === cleanStatus)
      : normalized

  return {
    ok: true,
    status: res.status,
    operations: filtered.slice(0, safeLimit),
    activeCount,
    total: normalized.length,
    error: null,
  }
}

/** Queue a bank consolidation pass (`POST /consolidate`) and invalidate cached pages. */
export async function triggerConsolidation({ apiUrl, apiToken, tokenProvider, bankId, timeoutMs = 15_000 } = {}) {
  const res = await requestHindsight({
    apiUrl,
    apiToken,
    tokenProvider,
    bankId,
    path: '/consolidate',
    method: 'POST',
    body: {},
    timeoutMs,
    retry: false,
  })
  if (res.ok) invalidatePagesCache(apiUrl, bankId)
  const rawId = res.data?.operation_id ?? res.data?.operationId ?? res.data?.id ?? null
  return {
    ok: res.ok,
    status: res.status,
    operationId: rawId != null ? String(rawId) : null,
    error: res.error,
  }
}

/**
 * Map the shared config's page-trigger knobs onto Hindsight's MentalModelTrigger
 * shape (`page_default_trigger` / a page's `trigger`). Hindsight 1.x does not
 * understand the flat `page_trigger_type` / `page_trigger_cron` keys at all: it
 * validates the bank's `page_default_trigger` dict and a page's own `trigger`,
 * so sending the flat keys left every seeded page with no refresh schedule.
 */
export function pageTriggerFromConfig(config = {}) {
  const type = typeof config.pageTriggerType === 'string' ? config.pageTriggerType.trim().toLowerCase() : ''
  const cron = typeof config.pageTriggerCron === 'string' ? config.pageTriggerCron.trim() : ''
  if (type === 'manual' || type === 'none') return null
  if (cron) return { refresh_cron: cron }
  if (type === 'cron') return { refresh_cron: '0 3 * * *' }
  if (type === 'threshold') return { refresh_after_consolidation: true }
  return null
}

/** Whether an existing page trigger already carries every field we would set. */
function triggerDiffers(current, desired) {
  if (!desired || typeof desired !== 'object') return false
  const have = current && typeof current === 'object' ? current : {}
  return Object.entries(desired).some(([key, value]) => JSON.stringify(have[key] ?? null) !== JSON.stringify(value))
}

/** The four managed pages whose own trigger does not yet carry `desired`. */
function collectManagedPageTriggers(roots, desired) {
  const managed = new Set(DEFAULT_CODING_PAGES.map((page) => page.name.toLowerCase()))
  const pending = []
  const walk = (nodes) => {
    for (const node of Array.isArray(nodes) ? nodes : []) {
      if (!node || typeof node !== 'object') continue
      const name = String(node.name ?? '').trim().toLowerCase()
      if (name && managed.has(name) && node.mental_model_id && triggerDiffers(node.trigger, desired)) {
        pending.push({ id: String(node.mental_model_id), name })
      }
      walk(node.children)
    }
  }
  walk(roots)
  return pending
}

/** PATCH each page's own trigger; returns how many landed. */
async function applyManagedPageTriggers({ apiUrl, apiToken, tokenProvider, bankId, timeoutMs }, pending, trigger) {
  let patched = 0
  let status = 0
  for (const page of pending) {
    const res = await requestHindsight({
      apiUrl,
      apiToken,
      tokenProvider,
      bankId,
      path: `/mental-models/${encodeURIComponent(page.id)}`,
      method: 'PATCH',
      body: { trigger },
      timeoutMs,
    })
    if (res.ok) {
      patched += 1
      status = res.status
    }
  }
  return { patched, status }
}

/**
 * Sync shared consolidation settings to the bank when `manageBankConfig` is enabled.
 * Supports Hindsight v1 `POST /import` (`{ version: "1", bank: ... }`) with
 * fallback to `PATCH /config` / `PUT /config`.
 */
export async function syncBankConfig({ apiUrl, apiToken, tokenProvider, bankId, config = {}, timeoutMs = 5000 } = {}) {
  if (!config || typeof config !== 'object') return { ok: true, skipped: true, status: 200, error: null }
  const payload = {}
  if (config.observationScopes !== undefined) payload.observation_scopes = config.observationScopes
  const pageTrigger = pageTriggerFromConfig(config)
  if (pageTrigger) payload.page_default_trigger = pageTrigger
  if (typeof config.retainExtractionMode === 'string' && config.retainExtractionMode.trim()) {
    payload.retain_extraction_mode = config.retainExtractionMode.trim()
  }
  if (Object.keys(payload).length === 0) return { ok: true, skipped: true, status: 200, error: null }

  let res = await requestHindsight({
    apiUrl,
    apiToken,
    tokenProvider,
    bankId,
    path: '/import',
    method: 'POST',
    body: { version: '1', bank: payload },
    timeoutMs,
  })
  if (!res.ok && (res.status === 404 || res.status === 405)) {
    res = await requestHindsight({
      apiUrl,
      apiToken,
      tokenProvider,
      bankId,
      path: '/config',
      method: 'PATCH',
      body: payload,
      timeoutMs,
    })
  }
  if (!res.ok && res.status === 405) {
    res = await requestHindsight({
      apiUrl,
      apiToken,
      tokenProvider,
      bankId,
      path: '/config',
      method: 'PUT',
      body: payload,
      timeoutMs,
    })
  }
  return { ok: res.ok, skipped: false, status: res.status, error: res.error }
}

export const DEFAULT_CODING_PAGES = Object.freeze([
  Object.freeze({
    name: 'Architecture',
    sourceQuery: (project) => `High-level architecture, module boundaries, data flow, and runtime lifecycle of ${project}.`,
  }),
  Object.freeze({
    name: 'Conventions',
    sourceQuery: (project) => `Coding conventions, invariants, testing practices, and recurring pitfalls in ${project}.`,
  }),
  Object.freeze({
    name: 'Component Map',
    sourceQuery: (project) => `Directory layout, key entrypoints, and file responsibilities across ${project}.`,
  }),
  Object.freeze({
    name: 'Key Decisions',
    sourceQuery: (project) => `Key design trade-offs, architectural decisions, and rationale recorded for ${project}.`,
  }),
])

/** Build the default coding-agent bank manifest for standalone initialization. */
export function codingBankManifest(project = 'repository', config = {}) {
  const name = String(project || 'repository').trim() || 'repository'
  const manifest = {
    mission: `Persistent engineering memory for ${name}: architecture, module contracts, conventions, decisions, and verified debugging lessons.`,
    observations_mission: `Extract durable facts, file paths, invariants, conventions, and design decisions for ${name}; ignore transient chatter and ephemeral secrets.`,
    // Hindsight validates strategies as a name → config-overrides map and ignores
    // unknown manifest keys; the old flat `strategies: {name: "instruction"}`
    // shape meant every retain naming git/conversation/document logged
    // "Unknown retain strategy" and fell back to the bank's generic extraction.
    retain_strategies: {
      git: {
        retain_mission: `Extract modules changed, architectural impact, bug fixes, and commit-level context from git history in ${name}.`,
      },
      conversation: {
        retain_mission: `Extract verified technical findings, file paths, command results, bug causes, and user preferences from coding sessions in ${name}.`,
      },
      document: {
        retain_mission: `Extract structured specifications, corrections, decisions, and initiative context for ${name}.`,
      },
    },
  }
  if (config.observationScopes !== undefined) manifest.observation_scopes = config.observationScopes
  const pageTrigger = pageTriggerFromConfig(config)
  if (pageTrigger) manifest.page_default_trigger = pageTrigger
  if (typeof config.retainExtractionMode === 'string' && config.retainExtractionMode.trim()) {
    manifest.retain_extraction_mode = config.retainExtractionMode.trim()
  }
  return manifest
}

const TERMINAL_OP_STATUSES = new Set(['completed', 'succeeded', 'done', 'failed', 'cancelled', 'canceled', 'error'])

/**
 * Inspect bank synchronization status (`hindsight_sync_status`): active background
 * operations, pending consolidation, document/node presence, and page counts.
 */
export async function fetchSyncStatus({ apiUrl, apiToken, tokenProvider, bankId, timeoutMs = 7000 } = {}) {
  const [opsRes, docsRes, statsRes, pagesRes] = await Promise.all([
    requestHindsight({ apiUrl, apiToken, tokenProvider, bankId, path: '/operations', timeoutMs, retry: false }),
    requestHindsight({ apiUrl, apiToken, tokenProvider, bankId, path: '/documents?limit=1', timeoutMs, retry: false }),
    fetchBankStats({ apiUrl, apiToken, tokenProvider, bankId, timeoutMs }),
    listPages({ apiUrl, apiToken, tokenProvider, bankId, timeoutMs, useCache: false }),
  ])

  const rawOps = Array.isArray(opsRes.data?.operations)
    ? opsRes.data.operations
    : Array.isArray(opsRes.data?.items)
      ? opsRes.data.items
      : Array.isArray(opsRes.data)
        ? opsRes.data
        : []
  const activeOperations = rawOps.filter((op) => !TERMINAL_OP_STATUSES.has(String(op?.status ?? '').toLowerCase())).length

  const rawDocs = Array.isArray(docsRes.data?.items)
    ? docsRes.data.items
    : Array.isArray(docsRes.data?.documents)
      ? docsRes.data.documents
      : Array.isArray(docsRes.data)
        ? docsRes.data
        : []

  const totalNodes = Number(statsRes.stats?.total_nodes ?? statsRes.stats?.nodes ?? statsRes.stats?.memory_count ?? 0) || 0
  const totalObservations = Number(statsRes.stats?.total_observations ?? statsRes.stats?.observations ?? 0) || 0
  const pendingConsolidation = Number(statsRes.stats?.pending_consolidation ?? statsRes.stats?.pending_operations ?? 0) || 0

  const pagesCount = pagesRes.ok ? pagesRes.pages.length : 0
  const stalePages = pagesRes.ok ? pagesRes.pages.filter((page) => page.isStale).length : 0
  const bankExists = pagesRes.ok || statsRes.ok || docsRes.ok || opsRes.ok
  const hasDocuments = (docsRes.ok && (rawDocs.length > 0 || (Number(docsRes.data?.total) || 0) > 0)) || totalNodes > 0
  const ok = bankExists || pagesRes.status === 404
  const synced = Boolean(ok && bankExists && activeOperations === 0 && pendingConsolidation === 0 && (hasDocuments || pagesCount > 0))

  return {
    ok,
    status: pagesRes.status || statsRes.status || opsRes.status || 0,
    synced,
    bankExists,
    hasDocuments,
    activeOperations,
    pendingConsolidation,
    pagesCount,
    stalePages,
    totalNodes,
    totalObservations,
    error: ok ? null : (pagesRes.error || statsRes.error || opsRes.error || 'bank unreachable'),
  }
}

/** Create the bank profile if it does not exist (idempotent PUT). */
export async function ensureBank({
  apiUrl,
  apiToken,
  tokenProvider,
  bankId,
  timeoutMs = 7000,
} = {}) {
  if (!bankId || typeof bankId !== 'string') {
    return { ok: false, status: 400, error: 'bankId is required' }
  }
  const res = await requestHindsight({
    apiUrl,
    apiToken,
    tokenProvider,
    bankId,
    path: '/',
    method: 'PUT',
    body: {},
    timeoutMs,
  })
  return { ok: res.ok, status: res.status, error: res.ok ? null : (res.error ?? 'bank creation failed') }
}

/**
 * Idempotently initialize a standalone Hindsight coding bank: sync coding
 * strategies/mission (preserving any existing server overrides) and seed
 * missing core pages (`Architecture`, `Conventions`, `Component Map`, `Key Decisions`).
 */
export async function bootstrapCodingBank({
  apiUrl,
  apiToken,
  tokenProvider,
  bankId,
  project = 'repository',
  config = {},
  seedPages = true,
  timeoutMs = 10_000,
} = {}) {
  let configSynced = false
  let lastStatus = 200

  if (config?.manageBankConfig !== false) {
    const existingCfg = await requestHindsight({
      apiUrl,
      apiToken,
      tokenProvider,
      bankId,
      path: '/config',
      timeoutMs,
      retry: false,
    })
    const overrides = existingCfg.ok && existingCfg.data?.overrides && typeof existingCfg.data.overrides === 'object'
      ? existingCfg.data.overrides
      : {}
    const manifest = codingBankManifest(project, config)
    const toApply = {}
    for (const [key, value] of Object.entries(manifest)) {
      if (!Object.prototype.hasOwnProperty.call(overrides, key)) {
        toApply[key] = value
      }
    }
    if (Object.keys(toApply).length > 0) {
      let applyRes = await requestHindsight({
        apiUrl,
        apiToken,
        tokenProvider,
        bankId,
        path: '/import',
        method: 'POST',
        body: { version: '1', bank: toApply },
        timeoutMs,
      })
      if (!applyRes.ok && (applyRes.status === 404 || applyRes.status === 405)) {
        applyRes = await requestHindsight({
          apiUrl,
          apiToken,
          tokenProvider,
          bankId,
          path: '/config',
          method: 'PATCH',
          body: toApply,
          timeoutMs,
        })
      }
      if (!applyRes.ok && applyRes.status !== 404 && applyRes.status !== 405) {
        return {
          ok: false,
          status: applyRes.status,
          configSynced: false,
          createdPages: [],
          existingPages: 0,
          error: applyRes.error,
        }
      }
      if (applyRes.ok) {
        configSynced = true
        lastStatus = applyRes.status
      }
    }
  }

  const createdPages = []
  let existingPages = 0
  let triggersSynced = 0
  const pageTrigger = pageTriggerFromConfig(config)
  if (seedPages !== false) {
    const tree = await listPages({ apiUrl, apiToken, tokenProvider, bankId, timeoutMs, useCache: false })
    if (!tree.ok && tree.status !== 404) {
      return {
        ok: false,
        status: tree.status,
        configSynced,
        createdPages,
        existingPages: 0,
        triggersSynced,
        error: tree.error,
      }
    }
    const current = tree.ok ? tree.pages : []
    existingPages = current.length
    const existingNames = new Set(current.map((page) => String(page.name ?? '').trim().toLowerCase()).filter(Boolean))

    // `page_default_trigger` only applies to pages created from now on, so a bank
    // seeded before the trigger existed keeps its pages stale forever. Reconcile
    // the four managed pages' own triggers when the config names one.
    if (pageTrigger) {
      const pending = collectManagedPageTriggers(tree.roots ?? tree.tree?.roots, pageTrigger)
      const applied = await applyManagedPageTriggers({ apiUrl, apiToken, tokenProvider, bankId, timeoutMs }, pending, pageTrigger)
      triggersSynced = applied.patched
      if (applied.status) lastStatus = applied.status
      if (triggersSynced > 0) invalidatePagesCache(apiUrl, bankId)
    }

    for (const def of DEFAULT_CODING_PAGES) {
      if (existingNames.has(def.name.toLowerCase())) continue
      const pageRes = await requestHindsight({
        apiUrl,
        apiToken,
        tokenProvider,
        bankId,
        path: '/pages',
        method: 'POST',
        body: {
          name: def.name,
          source_query: def.sourceQuery(project),
          max_tokens: 4000,
          ...(pageTrigger ? { trigger: pageTrigger } : {}),
        },
        timeoutMs,
      })
      if (pageRes.ok) {
        createdPages.push({
          id: String(pageRes.data?.page_id ?? pageRes.data?.id ?? def.name.toLowerCase().replace(/\s+/g, '-')),
          name: def.name,
        })
        lastStatus = pageRes.status
      } else if (![404, 405, 409].includes(pageRes.status)) {
        return {
          ok: false,
          status: pageRes.status,
          configSynced,
          createdPages,
          existingPages,
          triggersSynced,
          error: pageRes.error,
        }
      }
    }
    if (createdPages.length > 0) invalidatePagesCache(apiUrl, bankId)
  }

  return {
    ok: true,
    status: lastStatus,
    configSynced,
    createdPages,
    existingPages,
    triggersSynced,
    error: null,
  }
}

/**
 * Reconcile the four managed pages' refresh triggers without running a full bank
 * bootstrap. Called from the session lane when a page trigger is configured, so
 * an existing bank picks it up on the next session instead of only on `init`.
 */
export async function syncPageTriggers({ apiUrl, apiToken, tokenProvider, bankId, config = {}, timeoutMs = 5000 } = {}) {
  const trigger = pageTriggerFromConfig(config)
  if (!trigger) return { ok: true, skipped: true, status: 0, patched: 0, error: null }
  const tree = await listPages({ apiUrl, apiToken, tokenProvider, bankId, timeoutMs, useCache: false })
  if (!tree.ok && tree.status !== 404) {
    return { ok: false, skipped: false, status: tree.status, patched: 0, error: tree.error }
  }
  if (!tree.ok) return { ok: true, skipped: true, status: 404, patched: 0, error: null }
  const pending = collectManagedPageTriggers(tree.roots ?? tree.tree?.roots, trigger)
  const applied = await applyManagedPageTriggers({ apiUrl, apiToken, tokenProvider, bankId, timeoutMs }, pending, trigger)
  if (applied.patched > 0) invalidatePagesCache(apiUrl, bankId)
  return { ok: true, skipped: false, status: applied.status || 200, patched: applied.patched, error: null }
}

function isDirectoryPath(target) {
  try {
    return statSync(target).isDirectory()
  } catch {
    return false
  }
}

function hasExecutableOnPath(bin) {
  const probe = process.platform === 'win32' ? 'where.exe' : 'which'
  try {
    execFileSync(probe, [bin], { stdio: 'ignore', timeout: 2000, windowsHide: true })
    return true
  } catch {
    return false
  }
}

function resolveEmbedCommand({ embedPackagePath, embedVersion } = {}) {
  const customPath = typeof embedPackagePath === 'string' ? embedPackagePath.trim() : ''
  if (customPath) {
    if (/\.(?:m|c)?js$/i.test(customPath)) return { kind: 'js', command: process.execPath, baseArgs: [customPath] }
    if (isDirectoryPath(customPath)) {
      return hasExecutableOnPath('uv')
        ? { kind: 'embed', command: 'uv', baseArgs: ['run', '--directory', customPath, 'hindsight-embed'] }
        : null
    }
    return { kind: 'embed', command: customPath, baseArgs: [] }
  }
  if (hasExecutableOnPath('hindsight-embed')) {
    return { kind: 'embed', command: 'hindsight-embed', baseArgs: [] }
  }
  if (hasExecutableOnPath('uvx')) {
    const ver = typeof embedVersion === 'string' && embedVersion.trim() ? embedVersion.trim() : 'latest'
    return { kind: 'embed', command: 'uvx', baseArgs: [`hindsight-embed@${ver}`] }
  }
  return null
}

/**
 * Best-effort auto-wake for `serverMode: 'daemon'` in standalone mode.
 *
 * Mirrors Hindsight's `HindsightServer` lifecycle (`profile create <profile>
 * --merge --port <port>` followed by `daemon --profile <profile> start` via
 * `hindsight-embed` or `uvx hindsight-embed@latest`, with Darwin CPU env flags),
 * while also supporting custom `.js`/`.mjs` daemon scripts.
 *
 * Three rules keep the wake path from killing the daemon it is trying to wake:
 * - a `/health` timeout is not proof of death, so the probe gets a real budget;
 * - only one wake attempt per endpoint runs at a time (session opens used to
 *   race each other into `daemon start`, and each start hard-kills the last);
 * - after a start the endpoint counts as "starting" for a cold-boot window, and
 *   callers inside that window wait for health instead of spawning again.
 */
export async function ensureDaemonAwake({
  apiUrl,
  apiToken,
  apiPort = 9077,
  daemonIdleTimeout,
  daemonProfile,
  embedPackagePath,
  embedVersion,
  waitMs = 3000,
  precheckMs = DAEMON_PRECHECK_TIMEOUT_MS,
  deadline = null,
  signal = null,
} = {}) {
  const activeDeadline = asDeadline(deadline)
  const parentSignal = signal && typeof signal.addEventListener === 'function' ? signal : null
  if (process.env.HINDSIGHT_NO_DAEMON_SPAWN === '1') {
    return { ok: false, spawned: false, error: 'daemon auto-spawn disabled by HINDSIGHT_NO_DAEMON_SPAWN=1' }
  }
  const base = cleanBaseUrl(apiUrl || `http://127.0.0.1:${apiPort || 9077}`)
  const wakeKey = `${base}|${embedPackagePath || ''}`
  let spawnError = null

  // A deadline-bound caller clips every probe and every wait: waking a daemon is
  // best-effort, and no wake may push the turn past its absolute retrieval budget.
  const probe = (timeoutMs) => requestHindsight({
    apiUrl: base,
    apiToken,
    path: '/health',
    timeoutMs,
    retry: false,
    deadline: activeDeadline,
    signal: parentSignal,
  })

  const boundedWait = (durationMs) => {
    const requested = Math.max(0, Math.trunc(durationMs || 0))
    if (!activeDeadline) return requested
    return Math.max(0, Math.min(requested, activeDeadline.remaining()))
  }

  const waitForHealth = async (durationMs) => {
    const endsAt = Date.now() + boundedWait(durationMs)
    while (Date.now() < endsAt) {
      if (parentSignal?.aborted) return { ok: false, error: 'request aborted' }
      if (activeDeadline?.expired()) return { ok: false, error: 'retrieval deadline exceeded' }
      const sleepMs = activeDeadline || parentSignal
        ? Math.max(10, Math.min(60, endsAt - Date.now()))
        : 60
      await delayMs(sleepMs)
      if (spawnError) return { ok: false, error: spawnError?.code || spawnError?.message || String(spawnError) }
      const check = await probe(DAEMON_PROBE_TIMEOUT_MS)
      if (check.ok) return check
    }
    return { ok: false, error: null }
  }

  if (activeDeadline?.expired()) {
    return { ok: false, spawned: false, error: 'retrieval deadline exceeded' }
  }

  // Concurrent callers (two sessions opening at once, prewarm plus a tool call)
  // share a single attempt: a second attempt would race the first into
  // `daemon start`, which replaces the instance that is still initializing.
  const inflight = daemonWakeInflight.get(wakeKey)
  if (inflight) {
    if (activeDeadline || parentSignal) {
      const raced = await awaitWithin(inflight, { deadline: activeDeadline, signal: parentSignal })
      if (!raced.settled) {
        return {
          ok: false,
          spawned: false,
          joined: true,
          timedOut: Boolean(raced.timedOut),
          error: raced.timedOut ? 'daemon wake exceeded the retrieval deadline' : 'request aborted',
        }
      }
      return { ...raced.value, joined: true }
    }
    const shared = await inflight
    return { ...shared, joined: true }
  }

  const attempt = (async () => {
    const precheck = await probe(precheckMs)
    if (precheck.ok) {
      daemonStartingAt.delete(wakeKey)
      return { ok: true, spawned: false, error: null }
    }

    const startingAt = daemonStartingAt.get(wakeKey) ?? 0
    if (startingAt > 0 && Date.now() - startingAt < DAEMON_STARTING_WINDOW_MS) {
      const remaining = Math.min(
        Math.max(250, Math.trunc(waitMs || 0)),
        Math.max(250, DAEMON_STARTING_WINDOW_MS - (Date.now() - startingAt)),
      )
      const ready = await waitForHealth(boundedWait(remaining))
      if (ready.ok) {
        daemonStartingAt.delete(wakeKey)
        return { ok: true, spawned: false, error: null }
      }
      return { ok: false, spawned: false, starting: true, error: ready.error ?? 'daemon is still starting' }
    }

    const lastAttempt = daemonWakeCooldowns.get(wakeKey) ?? 0
    if (Date.now() - lastAttempt < DAEMON_WAKE_COOLDOWN_MS) {
      return { ok: false, spawned: false, error: 'daemon wake cooldown active' }
    }

    const resolved = resolveEmbedCommand({ embedPackagePath, embedVersion })
    if (!resolved) {
      return { ok: false, spawned: false, error: 'neither hindsight-embed nor uvx was found on PATH' }
    }
    daemonWakeCooldowns.set(wakeKey, Date.now())

    const port = Number.isInteger(Number(apiPort)) && Number(apiPort) > 0 ? Number(apiPort) : 9077
    const profile = typeof daemonProfile === 'string' && daemonProfile.trim() ? daemonProfile.trim() : DEFAULT_DAEMON_PROFILE
    const childEnv = { ...process.env }
    if (process.platform === 'darwin') {
      childEnv.HINDSIGHT_API_EMBEDDINGS_LOCAL_FORCE_CPU ??= '1'
      childEnv.HINDSIGHT_API_RERANKER_LOCAL_FORCE_CPU ??= '1'
    }

    try {
      let command = resolved.command
      let args
      if (resolved.kind === 'js') {
        args = [
          ...resolved.baseArgs,
          'daemon',
          'start',
          '--port',
          String(port),
          ...(Number.isFinite(daemonIdleTimeout) && daemonIdleTimeout >= 0 ? ['--idle-timeout', String(Math.trunc(daemonIdleTimeout))] : []),
          '--profile',
          profile,
        ]
      } else {
        const createArgs = [
          ...resolved.baseArgs,
          'profile',
          'create',
          profile,
          '--merge',
          '--port',
          String(port),
        ]
        if (process.platform === 'darwin') {
          createArgs.push('--env', `HINDSIGHT_API_EMBEDDINGS_LOCAL_FORCE_CPU=${childEnv.HINDSIGHT_API_EMBEDDINGS_LOCAL_FORCE_CPU}`)
          createArgs.push('--env', `HINDSIGHT_API_RERANKER_LOCAL_FORCE_CPU=${childEnv.HINDSIGHT_API_RERANKER_LOCAL_FORCE_CPU}`)
        }
        const startArgs = [
          ...resolved.baseArgs,
          'daemon',
          '--profile',
          profile,
          'start',
          ...(Number.isFinite(daemonIdleTimeout) && daemonIdleTimeout >= 0 ? ['--idle-timeout', String(Math.trunc(daemonIdleTimeout))] : []),
        ]
        const bootstrap = [
          "const { spawnSync } = require('node:child_process');",
          'const spec = JSON.parse(process.argv[1]);',
          "spawnSync(spec.cmd, spec.create, { stdio: 'ignore', windowsHide: true });",
          "spawnSync(spec.cmd, spec.start, { stdio: 'ignore', windowsHide: true });",
        ].join(' ')
        command = process.execPath
        args = ['-e', bootstrap, JSON.stringify({ cmd: resolved.command, create: createArgs, start: startArgs })]
      }

      const child = spawn(command, args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: childEnv,
      })
      child.once('error', (err) => { spawnError = err })
      child.unref?.()
    } catch (error) {
      daemonWakeCooldowns.delete(wakeKey)
      return { ok: false, spawned: false, error: error?.code || error?.message || String(error) }
    }

    daemonStartingAt.set(wakeKey, Date.now())
    const ready = await waitForHealth(Math.max(200, Math.min(8000, Math.trunc(waitMs || 3000))))
    if (ready.ok) {
      daemonStartingAt.delete(wakeKey)
      daemonWakeCooldowns.delete(wakeKey)
      return { ok: true, spawned: true, error: null }
    }
    if (spawnError) {
      // The launcher itself never ran: nothing is booting, so allow a retry.
      daemonStartingAt.delete(wakeKey)
      daemonWakeCooldowns.delete(wakeKey)
      return { ok: false, spawned: false, error: spawnError?.code || spawnError?.message || String(spawnError) }
    }
    return { ok: false, spawned: true, starting: true, error: ready.error ?? 'daemon did not become healthy before deadline' }
  })()

  daemonWakeInflight.set(wakeKey, attempt)
  try {
    return await attempt
  } finally {
    if (daemonWakeInflight.get(wakeKey) === attempt) daemonWakeInflight.delete(wakeKey)
  }
}

export const BANK_SNAPSHOT_FORMAT = 'dsh-hindsight-tuner/bank-snapshot@1'

/**
 * Export a portable JSON snapshot of the bank's config overrides, stats, and
 * full Markdown pages (with secret redaction when `redactFn` is supplied).
 */
export async function exportBankSnapshot({
  apiUrl,
  apiToken,
  tokenProvider,
  bankId,
  redactFn = null,
  timeoutMs = 15_000,
} = {}) {
  const scrub = typeof redactFn === 'function' ? redactFn : (s) => s
  const [cfgRes, statsRes, pagesRes] = await Promise.all([
    requestHindsight({ apiUrl, apiToken, tokenProvider, bankId, path: '/config', timeoutMs, retry: false }),
    fetchBankStats({ apiUrl, apiToken, tokenProvider, bankId, timeoutMs }),
    listPages({ apiUrl, apiToken, tokenProvider, bankId, timeoutMs, useCache: false }),
  ])

  if (!pagesRes.ok && pagesRes.status !== 404 && !statsRes.ok) {
    return {
      ok: false,
      status: pagesRes.status || statsRes.status || 0,
      snapshot: null,
      error: pagesRes.error || statsRes.error || 'failed to export bank',
    }
  }

  const pageSummaries = pagesRes.ok ? pagesRes.pages : []
  const hydrated = await Promise.all(
    pageSummaries.map(async (page) => {
      const body = await readPage({ apiUrl, apiToken, tokenProvider, bankId, pageId: page.id, timeoutMs, useCache: false })
      return {
        id: page.id,
        name: scrub(page.name),
        path: scrub(page.path || page.name),
        description: scrub(page.description || (body.ok ? body.description : '')),
        content: body.ok ? scrub(body.content) : '',
      }
    }),
  )

  const overrides = cfgRes.ok && cfgRes.data?.overrides && typeof cfgRes.data.overrides === 'object'
    ? cfgRes.data.overrides
    : {}

  return {
    ok: true,
    status: 200,
    error: null,
    snapshot: {
      format: BANK_SNAPSHOT_FORMAT,
      exportedAt: new Date().toISOString(),
      bankId,
      config: overrides,
      stats: statsRes.ok ? statsRes.stats : null,
      pages: hydrated,
    },
  }
}

/**
 * Import a portable `dsh-hindsight-tuner/bank-snapshot@1` JSON snapshot into
 * the resolved bank: syncs config overrides, creates missing folders/pages, and
 * retains scrubbed page contents idempotently.
 */
export async function importBankSnapshot({
  apiUrl,
  apiToken,
  tokenProvider,
  bankId,
  snapshot,
  observationScopes,
  redactFn = null,
  timeoutMs = 15_000,
} = {}) {
  if (!snapshot || snapshot.format !== BANK_SNAPSHOT_FORMAT || !Array.isArray(snapshot.pages)) {
    return {
      ok: false,
      status: 400,
      createdPages: 0,
      retainedPages: 0,
      error: `invalid snapshot format (expected ${BANK_SNAPSHOT_FORMAT})`,
    }
  }

  const scrub = typeof redactFn === 'function' ? redactFn : (s) => s
  let configSynced = false
  if (snapshot.config && typeof snapshot.config === 'object' && !Array.isArray(snapshot.config) && Object.keys(snapshot.config).length > 0) {
    let cfgRes = await requestHindsight({
      apiUrl,
      apiToken,
      tokenProvider,
      bankId,
      path: '/import',
      method: 'POST',
      body: { version: '1', bank: snapshot.config },
      timeoutMs,
    })
    if (!cfgRes.ok && (cfgRes.status === 404 || cfgRes.status === 405)) {
      cfgRes = await requestHindsight({
        apiUrl,
        apiToken,
        tokenProvider,
        bankId,
        path: '/config',
        method: 'PATCH',
        body: snapshot.config,
        timeoutMs,
      })
    }
    if (!cfgRes.ok && cfgRes.status !== 404 && cfgRes.status !== 405) {
      return { ok: false, status: cfgRes.status, createdPages: 0, retainedPages: 0, error: cfgRes.error }
    }
    if (cfgRes.ok) configSynced = true
  }

  const tree = await listPages({ apiUrl, apiToken, tokenProvider, bankId, timeoutMs, useCache: false })
  if (!tree.ok && tree.status !== 404) {
    return { ok: false, status: tree.status, createdPages: 0, retainedPages: 0, error: tree.error }
  }

  const folderIds = new Map()
  for (const node of tree.ok && Array.isArray(tree.roots) ? tree.roots : []) {
    if ((node?.kind === 'folder' || node?.type === 'folder') && node?.name && node?.id) {
      folderIds.set(String(node.name).trim().toLowerCase(), String(node.id))
    }
  }
  const existingNames = new Set(
    (tree.ok ? tree.pages : []).map((page) => String(page.name ?? '').trim().toLowerCase()).filter(Boolean),
  )

  let createdPages = 0
  const items = []
  for (const rawPage of snapshot.pages) {
    if (!rawPage || typeof rawPage !== 'object') continue
    const pageName = String(rawPage.name ?? rawPage.id ?? '').trim()
    if (!pageName) continue
    const pagePath = String(rawPage.path ?? pageName).trim() || pageName
    const slash = pagePath.indexOf('/')
    let folderId = null
    if (slash > 0) {
      const folderName = pagePath.slice(0, slash).trim()
      const key = folderName.toLowerCase()
      if (folderName && !folderIds.has(key)) {
        const folderRes = await requestHindsight({
          apiUrl,
          apiToken,
          tokenProvider,
          bankId,
          path: '/pages/folders',
          method: 'POST',
          body: { name: folderName },
          timeoutMs,
        })
        if (folderRes.ok && folderRes.data?.id) folderIds.set(key, String(folderRes.data.id))
      }
      folderId = folderIds.get(key) ?? null
    }

    if (!existingNames.has(pageName.toLowerCase())) {
      const createRes = await requestHindsight({
        apiUrl,
        apiToken,
        tokenProvider,
        bankId,
        path: '/pages',
        method: 'POST',
        body: {
          name: scrub(pageName),
          ...(folderId ? { parent_id: folderId } : {}),
          source_query: scrub(String(rawPage.description ?? '').trim() || `Summarize ${pageName}.`),
          max_tokens: 4000,
        },
        timeoutMs,
      })
      if (createRes.ok) {
        createdPages += 1
        existingNames.add(pageName.toLowerCase())
      } else if (![404, 405, 409].includes(createRes.status)) {
        return { ok: false, status: createRes.status, createdPages, retainedPages: 0, error: createRes.error }
      }
    }

    const content = scrub(String(rawPage.content ?? '').trim())
    if (content) {
      items.push({
        content: `# ${scrub(pageName)}\n\n${content}`,
        context: 'imported-snapshot-page',
        document_id: `snapshot-page:${documentIdForTitle(pagePath)}`,
        metadata: { title: scrub(pageName), path: scrub(pagePath), source: 'snapshot', harness: 'dsh' },
      })
    }
  }

  let retainedPages = 0
  for (let i = 0; i < items.length; i += 25) {
    const chunk = items.slice(i, i + 25)
    const retRes = await retainMemories({
      apiUrl,
      apiToken,
      tokenProvider,
      bankId,
      items: chunk,
      async: true,
      tags: ['source:snapshot', 'source:upload', 'harness:dsh'],
      strategy: 'document',
      observationScopes,
      timeoutMs,
    })
    if (!retRes.ok) {
      return { ok: false, status: retRes.status, createdPages, retainedPages, error: retRes.error }
    }
    retainedPages += chunk.length
  }

  invalidatePagesCache(apiUrl, bankId)
  return { ok: true, status: 200, configSynced, createdPages, retainedPages, error: null }
}

/** Stop a running local Hindsight daemon managed by `hindsight-embed` or custom JS launcher. */
export async function stopLocalDaemon({
  apiUrl,
  apiToken,
  apiPort = 9077,
  daemonProfile,
  embedPackagePath,
  embedVersion,
  waitMs = 3000,
} = {}) {
  const base = cleanBaseUrl(apiUrl || `http://127.0.0.1:${apiPort || 9077}`)
  const stopKey = `${base}|${embedPackagePath || ''}`
  const forgetWakeState = () => {
    daemonStartingAt.delete(stopKey)
    daemonWakeCooldowns.delete(stopKey)
  }
  const precheck = await requestHindsight({ apiUrl: base, apiToken, path: '/health', timeoutMs: DAEMON_PRECHECK_TIMEOUT_MS, retry: false })
  if (!precheck.ok && precheck.status === 0) {
    forgetWakeState()
    return { ok: true, stopped: false, alreadyStopped: true, error: null }
  }

  const resolved = resolveEmbedCommand({ embedPackagePath, embedVersion })
  if (!resolved) {
    return { ok: false, stopped: false, alreadyStopped: false, error: 'neither hindsight-embed nor uvx was found on PATH' }
  }

  const port = Number.isInteger(Number(apiPort)) && Number(apiPort) > 0 ? Number(apiPort) : 9077
  const profile = typeof daemonProfile === 'string' && daemonProfile.trim() ? daemonProfile.trim() : DEFAULT_DAEMON_PROFILE
  const args = resolved.kind === 'js'
    ? [...resolved.baseArgs, 'daemon', 'stop', '--port', String(port), '--profile', profile]
    : [...resolved.baseArgs, 'daemon', '--profile', profile, 'stop']

  let stopErr = null
  try {
    const child = spawn(resolved.command, args, { stdio: 'ignore', windowsHide: true })
    child.once('error', (err) => { stopErr = err })
  } catch (error) {
    return { ok: false, stopped: false, alreadyStopped: false, error: error?.code || error?.message || String(error) }
  }

  const deadline = Date.now() + Math.max(250, Math.min(8000, Math.trunc(waitMs || 3000)))
  while (Date.now() < deadline) {
    await delayMs(60)
    if (stopErr) {
      return { ok: false, stopped: false, alreadyStopped: false, error: stopErr?.code || stopErr?.message || String(stopErr) }
    }
    const check = await requestHindsight({ apiUrl: base, apiToken, path: '/health', timeoutMs: DAEMON_PROBE_TIMEOUT_MS, retry: false })
    if (!check.ok && check.status === 0) {
      forgetWakeState()
      return { ok: true, stopped: true, alreadyStopped: false, error: null }
    }
  }
  return { ok: false, stopped: false, alreadyStopped: false, error: 'daemon still responding after stop' }
}

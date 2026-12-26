/**
 * Async dispatcher for the durable retain outbox.
 *
 * One pump per bank, concurrency 1 by default: retains belong to the same bank
 * and the backend applies them in order, so serializing a bank's queue is both
 * cheaper and easier to reason about than a global worker pool. Different banks
 * still progress independently.
 *
 * Delivery rules (the "no silent loss" contract):
 *   - network error, timeout, 5xx, 408, 429  -> RETRY_WAIT with exponential
 *     backoff (base ~0.8 s, factor 2, cap 60 s);
 *   - any other 4xx                          -> DEAD_LETTER (permanent: a bad
 *     request will not become good by waiting);
 *   - retryCount above the operation's maxRetries -> DEAD_LETTER;
 *   - 2xx with an operation id               -> ACCEPTED, then poll
 *     `listOperations` until APPLIED;
 *   - 2xx without an operation id            -> APPLIED immediately.
 *
 * A crash can leave an operation in DISPATCHING forever. Recovery treats a
 * DISPATCHING row older than `staleDispatchMs` (60 s default; tests lower it) as
 * interrupted, re-queues it and counts the attempt, so a killed process can
 * never strand a write. Because the operation id and document ids are stable,
 * the backend's `document_id` idempotency collapses a "sent but not recorded"
 * retry into the same documents instead of duplicates.
 *
 * The dispatcher never blocks a turn: `retainSessionTurns` writes the outbox
 * synchronously and returns; all HTTP happens here, off the hook path. Timers are
 * `unref`'d so a pending retry cannot keep the host process alive, and `stop()`
 * only cancels future work — an in-flight send is allowed to finish because the
 * operation file, not the process, owns the state.
 */

import { join } from 'node:path'

import { record } from '../log.js'
import { listOperations as listOperationsHttp, retainMemories } from '../http-client.js'
import {
  listBankDirs,
  listOperations,
  pruneFinishedOperations,
  readBankMetadata,
  sweepStaleTemps,
  transitionOperation,
  withAttempt,
  writeBankMetadata,
  writeOperationFile, wireOperationId } from './outbox.js'
import { advanceAppliedWatermark } from './watermark.js'

/** Default long-run knobs. Tests override them through `createRetentionRuntime`. */
export const DEFAULT_STALE_DISPATCH_MS = 60_000
export const DEFAULT_BACKOFF_BASE_MS = 800
export const DEFAULT_BACKOFF_FACTOR = 2
export const DEFAULT_BACKOFF_CAP_MS = 60_000
export const DEFAULT_POLL_INTERVAL_MS = 5_000
export const DEFAULT_DISPATCH_TIMEOUT_MS = 10_000
export const DEFAULT_POLL_TIMEOUT_MS = 7_000
export const DEFAULT_MAX_RETRIES = 5
export const DEFAULT_MAX_FINISHED_OPS = 200
export const DEFAULT_MAX_FINISHED_AGE_MS = 7 * 24 * 60 * 60 * 1000
// How many successful polls may fail to find the acknowledged backend operation
// before it is treated as completed-and-purged. The operations endpoint is a
// debug window, not a durable ledger; see the class comment in `pollOperation`.
export const DEFAULT_UNKNOWN_POLL_LIMIT = 2

const HTTP_RETRY_STATUSES = new Set([408, 429])
const APPLIED_OPERATION_STATUSES = new Set(['applied', 'completed', 'complete', 'succeeded', 'success', 'done', 'finished'])
const FAILED_OPERATION_STATUSES = new Set(['failed', 'failure', 'error', 'cancelled', 'canceled', 'aborted', 'dead', 'dead_letter'])

const MAX_ERROR_CHARS = 400
const MAX_TIMER_MS = 2_147_000_000

/** Whether an HTTP status is worth retrying (0 = transport/timeout). */
export function isRetryableRetainStatus(status) {
  if (status === 0) return true
  if (HTTP_RETRY_STATUSES.has(status)) return true
  return status >= 500 && status <= 599
}

/** Exponential backoff for the Nth failed attempt (1-based, deterministic). */
export function backoffDelayMs(attempt, { baseMs = DEFAULT_BACKOFF_BASE_MS, factor = DEFAULT_BACKOFF_FACTOR, capMs = DEFAULT_BACKOFF_CAP_MS } = {}) {
  if (!Number.isInteger(attempt) || attempt < 1) return Math.max(1, Math.round(baseMs))
  const raw = baseMs * factor ** (attempt - 1)
  if (!Number.isFinite(raw)) return Math.max(1, Math.round(capMs))
  return Math.max(1, Math.round(Math.min(capMs, raw)))
}

function truncate(value, max = MAX_ERROR_CHARS) {
  const text = String(value ?? '')
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function parseTime(value) {
  const parsed = Date.parse(value ?? '')
  return Number.isFinite(parsed) ? parsed : 0
}

function integerOption(value, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  return Number.isInteger(value) && value >= min && value <= max ? value : fallback
}

function normalizeOptions(options) {
  const root = options.root
  if (typeof root !== 'string' || root === '') throw new TypeError('createRetainDispatcher: root is required')
  return {
    root,
    resolveAuth: typeof options.resolveAuth === 'function'
      ? options.resolveAuth
      : (operation) => ({ apiUrl: operation.apiUrl, apiToken: undefined, tokenProvider: undefined }),
    maxRetries: integerOption(options.maxRetries, DEFAULT_MAX_RETRIES, { min: 1, max: 20 }),
    concurrency: integerOption(options.concurrency, 1, { min: 1, max: 16 }),
    backoffBaseMs: integerOption(options.backoffBaseMs, DEFAULT_BACKOFF_BASE_MS, { min: 1 }),
    backoffFactor: typeof options.backoffFactor === 'number' && options.backoffFactor >= 1
      ? options.backoffFactor
      : DEFAULT_BACKOFF_FACTOR,
    backoffCapMs: integerOption(options.backoffCapMs, DEFAULT_BACKOFF_CAP_MS, { min: 1 }),
    staleDispatchMs: integerOption(options.staleDispatchMs, DEFAULT_STALE_DISPATCH_MS, { min: 1 }),
    pollIntervalMs: integerOption(options.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS, { min: 1 }),
    dispatchTimeoutMs: integerOption(options.dispatchTimeoutMs, DEFAULT_DISPATCH_TIMEOUT_MS, { min: 1 }),
    pollTimeoutMs: integerOption(options.pollTimeoutMs, DEFAULT_POLL_TIMEOUT_MS, { min: 1 }),
    maxFinishedOps: integerOption(options.maxFinishedOps, DEFAULT_MAX_FINISHED_OPS, { min: 0 }),
    maxFinishedAgeMs: integerOption(options.maxFinishedAgeMs, DEFAULT_MAX_FINISHED_AGE_MS, { min: 0 }),
    unknownPollLimit: integerOption(options.unknownPollLimit, DEFAULT_UNKNOWN_POLL_LIMIT, { min: 1 }),
    maxGlobalInflight: integerOption(options.maxGlobalInflight, 16, { min: 1, max: 256 }),
  }
}

/**
 * Create one dispatcher for an outbox root.
 *
 * @param {object} [options]
 * @param {string} options.root outbox root directory
 * @param {(operation: object) => object | Promise<object>} [options.resolveAuth]
 *   returns `{ apiUrl, apiToken, tokenProvider, disabled?, reason? }` for an
 *   operation's `cwd`; the token is resolved here (never persisted).
 * @param {number} [options.maxRetries] default per-operation retry ceiling
 * @param {number} [options.concurrency] per-bank concurrent sends (default 1)
 * @param {number} [options.staleDispatchMs] age after which DISPATCHING is interrupted
 * @param {number} [options.backoffBaseMs] first retry delay
 * @param {number} [options.backoffFactor] exponential factor
 * @param {number} [options.backoffCapMs] retry delay ceiling
 * @param {number} [options.pollIntervalMs] delay between backend operation polls
 * @param {number} [options.dispatchTimeoutMs] per-request send deadline
 * @param {number} [options.pollTimeoutMs] per-request poll deadline
 * @param {number} [options.maxFinishedOps] finished rows kept per bank
 * @param {number} [options.maxFinishedAgeMs] finished rows older than this are pruned
 * @param {number} [options.unknownPollLimit] polls allowed before an absent backend op counts as applied
 */
export function createRetainDispatcher(options = {}) {
  const opts = normalizeOptions(options)

  const timers = new Set()
  const scheduledBanks = new Set()
  const runningBanks = new Set()
  const rerunBanks = new Set()
  const inflight = new Set()
  const inflightIds = new Set()

  let started = false
  let stopped = false
  let recoveryPromise = null

  function maxRetriesFor(operation) {
    return integerOption(operation?.maxRetries, opts.maxRetries, { min: 1, max: 20 })
  }

  function isTerminal(operation) {
    return operation.state === 'APPLIED' || operation.state === 'DEAD_LETTER'
  }

  async function resolveAuthSafe(operation) {
    try {
      const resolved = await opts.resolveAuth(operation)
      if (!resolved || typeof resolved !== 'object') return { disabled: true, reason: 'no runtime target', apiUrl: operation.apiUrl }
      return {
        apiUrl: typeof resolved.apiUrl === 'string' && resolved.apiUrl ? resolved.apiUrl : operation.apiUrl,
        apiToken: resolved.apiToken,
        tokenProvider: resolved.tokenProvider,
        disabled: Boolean(resolved.disabled),
        reason: typeof resolved.reason === 'string' ? resolved.reason : null,
      }
    } catch (error) {
      // A resolver failure (a config file that changed under a queued operation)
      // must not drop the memory: fall back to the persisted URL and let the
      // request itself decide, resolving the token again on the next attempt.
      return {
        apiUrl: operation.apiUrl,
        apiToken: undefined,
        tokenProvider: undefined,
        disabled: false,
        reason: `resolver failed: ${truncate(error?.message ?? error, 120)}`,
      }
    }
  }

  /** Persist one transition; a write failure is journalled so it is visible. */
  function persist(file, nextOperation) {
    try {
      writeOperationFile(file, nextOperation)
      return true
    } catch (error) {
      record({
        event: 'retain_outbox_persist_failed',
        bank: nextOperation?.bankId ?? null,
        operationId: nextOperation?.operationId ?? null,
        state: nextOperation?.state ?? null,
        error: truncate(error?.message ?? error),
      })
      return false
    }
  }

  function prune(bankDir) {
    try {
      pruneFinishedOperations(bankDir, {
        maxFinishedOps: opts.maxFinishedOps,
        maxFinishedAgeMs: opts.maxFinishedAgeMs,
      })
    } catch {
      // Pruning is housekeeping; the operation files that matter are untouched.
    }
  }

  function markApplied(bankDir, file, operation, source) {
    try {
      const applied = transitionOperation(operation, 'APPLIED', {
        nextRetryAt: null,
        nextPollAt: null,
        lastError: null,
        appliedSource: source,
        attempts: withAttempt(operation, { outcome: 'applied', source }),
      })
      if (!persist(file, applied)) return
      // Applied watermark only here: the memory is confirmed, not merely queued.
      if (typeof operation.sessionId === 'string' && Array.isArray(operation.sourceEventRange)) {
        advanceAppliedWatermark(bankDir, operation.sessionId, operation.sourceEventRange[1])
      }
      prune(bankDir)
      record({
        event: 'retain_outbox_apply',
        bank: operation.bankId,
        operationId: operation.operationId,
        source,
        documents: Array.isArray(operation.documentIds) ? operation.documentIds.length : 0,
      })
      // Keep the existing `builtin_retain_ok` activity counter meaningful now that
      // session retains land through the outbox: `status`/journal summaries and
      // the "last successful memory operation" line are built from it, and a
      // confirmed APPLIED is exactly the moment a retain succeeded.
      record({
        event: 'builtin_retain_ok',
        bank: operation.bankId,
        count: Array.isArray(operation.documentIds) ? operation.documentIds.length : 0,
        source: 'session',
        outbox: true,
        ...(typeof operation.apiUrl === 'string' && operation.apiUrl ? { endpoint: operation.apiUrl } : {}),
      })
    } catch (error) {
      record({
        event: 'retain_outbox_transition_failed',
        bank: operation.bankId,
        operationId: operation.operationId,
        target: 'APPLIED',
        error: truncate(error?.message ?? error),
      })
    }
  }

  function markAccepted(bankDir, file, operation, backendOperationId, startedAt) {
    try {
      const accepted = transitionOperation(operation, 'ACCEPTED', {
        backendOperationId,
        nextRetryAt: null,
        nextPollAt: new Date(Date.now() + opts.pollIntervalMs).toISOString(),
        unknownPolls: 0,
        lastError: null,
        attempts: withAttempt(operation, {
          outcome: 'accepted',
          phase: 'dispatch',
          backendOperationId,
          ...(Number.isFinite(startedAt) ? { durationMs: Date.now() - startedAt } : {}),
        }),
      })
      if (!persist(file, accepted)) return
      record({
        event: 'retain_outbox_ack',
        bank: operation.bankId,
        operationId: operation.operationId,
        backendOperationId,
      })
    } catch (error) {
      record({
        event: 'retain_outbox_transition_failed',
        bank: operation.bankId,
        operationId: operation.operationId,
        target: 'ACCEPTED',
        error: truncate(error?.message ?? error),
      })
    }
  }

  /** The retry/dead-letter decision shared by the send and poll paths. */
  function failOperation(bankDir, file, operation, {
    retryable,
    status = null,
    error = null,
    phase = 'dispatch',
    durationMs = null,
  }) {
    // `retryCount` counts retries actually scheduled, not failed attempts: a
    // permanent 4xx stays at its current count (the attempt history still records
    // the failure), while an exhausted retryable operation records the last,
    // over-budget attempt so the row shows why it was abandoned.
    const usedRetries = Number.isInteger(operation.retryCount) ? operation.retryCount : 0
    const nextRetryCount = usedRetries + 1
    const maxRetries = maxRetriesFor(operation)
    const attempt = {
      outcome: retryable ? 'retry' : 'dead-letter',
      phase,
      ...(status !== null ? { status } : {}),
      ...(Number.isFinite(durationMs) ? { durationMs } : {}),
      error: truncate(error),
    }
    try {
      if (retryable && nextRetryCount <= maxRetries) {
        const delayMs = backoffDelayMs(nextRetryCount, opts)
        const waiting = transitionOperation(operation, 'RETRY_WAIT', {
          retryCount: nextRetryCount,
          nextRetryAt: new Date(Date.now() + delayMs).toISOString(),
          nextPollAt: null,
          lastError: truncate(error),
          attempts: withAttempt(operation, attempt),
        })
        if (!persist(file, waiting)) return
        record({
          event: 'retain_outbox_retry',
          bank: operation.bankId,
          operationId: operation.operationId,
          retryCount: nextRetryCount,
          maxRetries,
          delayMs,
          status,
          phase,
          error: truncate(error, 160),
        })
        return
      }
      const dead = transitionOperation(operation, 'DEAD_LETTER', {
        retryCount: retryable ? nextRetryCount : usedRetries,
        nextRetryAt: null,
        nextPollAt: null,
        lastError: truncate(error),
        attempts: withAttempt(operation, attempt),
      })
      if (!persist(file, dead)) return
      prune(bankDir)
      record({
        event: 'retain_outbox_dead_letter',
        bank: operation.bankId,
        operationId: operation.operationId,
        retryCount: retryable ? nextRetryCount : usedRetries,
        retryable,
        status,
        phase,
        error: truncate(error),
      })
    } catch (transitionError) {
      record({
        event: 'retain_outbox_transition_failed',
        bank: operation.bankId,
        operationId: operation.operationId,
        target: retryable && nextRetryCount <= maxRetries ? 'RETRY_WAIT' : 'DEAD_LETTER',
        error: truncate(transitionError?.message ?? transitionError),
      })
    }
  }

  async function dispatchOperation(bankDir, operation, file) {
    const resolved = await resolveAuthSafe(operation)
    if (resolved.disabled) {
      // Keep the memory queued: a disabled lane or a missing workspace is often
      // temporary (the user flips a config or reopens the repo), and discarding
      // it here would be the silent loss this whole module exists to prevent.
      try {
        const deferred = transitionOperation(operation, 'PENDING', {
          nextRetryAt: new Date(Date.now() + opts.backoffCapMs).toISOString(),
          lastError: resolved.reason ?? 'retain lane disabled',
          attempts: withAttempt(operation, { outcome: 'deferred', error: resolved.reason ?? null }),
        })
        if (persist(file, deferred)) {
          record({
            event: 'retain_outbox_deferred',
            bank: operation.bankId,
            operationId: operation.operationId,
            reason: resolved.reason ?? 'retain lane disabled',
          })
        }
      } catch (error) {
        record({
          event: 'retain_outbox_transition_failed',
          bank: operation.bankId,
          operationId: operation.operationId,
          target: 'PENDING',
          error: truncate(error?.message ?? error),
        })
      }
      return
    }

    let attempted
    try {
      attempted = transitionOperation(operation, 'DISPATCHING', { nextRetryAt: null, lastError: null })
    } catch (error) {
      record({
        event: 'retain_outbox_transition_failed',
        bank: operation.bankId,
        operationId: operation.operationId,
        target: 'DISPATCHING',
        error: truncate(error?.message ?? error),
      })
      return
    }
    if (!persist(file, attempted)) return

    const startedAt = Date.now()
    let res
    try {
      res = await retainMemories({
        apiUrl: resolved.apiUrl || operation.apiUrl,
        apiToken: resolved.apiToken,
        tokenProvider: resolved.tokenProvider,
        bankId: operation.bankId,
        items: attempted.payload,
        async: true,
        tags: attempted.tags,
        strategy: typeof attempted.strategy === 'string' && attempted.strategy ? attempted.strategy : undefined,
        observationScopes: attempted.observationScopes ?? undefined,
        operationId: wireOperationId(attempted.operationId),
        timeoutMs: opts.dispatchTimeoutMs,
      })
    } catch (error) {
      res = { ok: false, status: 0, error: String(error?.message ?? error), operationId: null }
    }

    if (res.ok) {
      const backendOperationId = res.operationId != null && String(res.operationId) !== '' ? String(res.operationId) : null
      if (backendOperationId) markAccepted(bankDir, file, attempted, backendOperationId, startedAt)
      else markApplied(bankDir, file, attempted, 'sync-ack')
      return
    }
    const failureText = res.status > 0
      ? `${res.error || 'request failed'} (HTTP ${res.status})`
      : (res.error || 'network error before a response')
    failOperation(bankDir, file, attempted, {
      retryable: isRetryableRetainStatus(res.status),
      status: res.status,
      error: failureText,
      phase: 'dispatch',
      durationMs: Date.now() - startedAt,
    })
  }

  /**
   * Reconcile one ACCEPTED operation against `GET /operations`.
   *
   * The operations endpoint is a debug window with a retention window of its
   * own. An acknowledged operation that later disappears from it is treated as
   * applied after `unknownPollLimit` polls — it was accepted synchronously by a
   * server that keeps its own durable job state, and polling forever would leak
   * one file per turn while the applied watermark never moved. A *failed*
   * operation is retried or dead-lettered like a failed send.
   */
  async function pollOperation(bankDir, operation, file) {
    const resolved = await resolveAuthSafe(operation)
    if (resolved.disabled) {
      reschedulePoll(bankDir, file, operation, { reason: resolved.reason ?? 'retain lane disabled' })
      return
    }
    const pollAttempts = (Number.isInteger(operation.pollAttempts) ? operation.pollAttempts : 0) + 1
    let res
    try {
      res = await listOperationsHttp({
        apiUrl: resolved.apiUrl || operation.apiUrl,
        apiToken: resolved.apiToken,
        tokenProvider: resolved.tokenProvider,
        bankId: operation.bankId,
        limit: 100,
        timeoutMs: opts.pollTimeoutMs,
      })
    } catch (error) {
      res = { ok: false, status: 0, operations: [], error: String(error?.message ?? error) }
    }
    if (!res.ok) {
      reschedulePoll(bankDir, file, operation, {
        pollAttempts,
        error: res.error || `HTTP ${res.status}`,
        status: res.status,
      })
      return
    }
    const match = res.operations.find((entry) => entry.id === operation.backendOperationId)
    if (!match) {
      const unknownPolls = (Number.isInteger(operation.unknownPolls) ? operation.unknownPolls : 0) + 1
      if (unknownPolls >= opts.unknownPollLimit) {
        markApplied(bankDir, file, { ...operation, pollAttempts, unknownPolls }, 'poll-unlisted')
        return
      }
      reschedulePoll(bankDir, file, operation, { pollAttempts, unknownPolls, reason: 'backend operation not listed yet' })
      return
    }
    if (APPLIED_OPERATION_STATUSES.has(match.status)) {
      markApplied(bankDir, file, { ...operation, pollAttempts }, 'poll')
      return
    }
    if (FAILED_OPERATION_STATUSES.has(match.status)) {
      failOperation(bankDir, file, { ...operation, pollAttempts }, {
        retryable: true,
        status: res.status,
        error: match.error || `backend operation ${match.status}`,
        phase: 'poll',
      })
      return
    }
    // Still running: keep ACCEPTED (an idempotent ACCEPTED -> ACCEPTED refresh)
    // and poll again later. Shutdown never waits for this.
    reschedulePoll(bankDir, file, operation, { pollAttempts: 0, unknownPolls: 0, status: res.status })
  }

  function reschedulePoll(bankDir, file, operation, { pollAttempts = null, unknownPolls = null, error = null, reason = null, status = null } = {}) {
    try {
      const attempts = pollAttempts === null
        ? (Number.isInteger(operation.pollAttempts) ? operation.pollAttempts : 0) + 1
        : pollAttempts
      const delayMs = Math.min(
        opts.backoffCapMs,
        opts.pollIntervalMs * 2 ** Math.min(attempts, 4),
      )
      const next = transitionOperation(operation, 'ACCEPTED', {
        pollAttempts: attempts,
        unknownPolls: unknownPolls === null ? (Number.isInteger(operation.unknownPolls) ? operation.unknownPolls : 0) : unknownPolls,
        nextPollAt: new Date(Date.now() + Math.max(1, delayMs)).toISOString(),
        ...(error !== null ? { lastError: truncate(error) } : {}),
      })
      if (!persist(file, next)) return
      if (error !== null) {
        record({
          event: 'retain_outbox_poll_failed',
          bank: operation.bankId,
          operationId: operation.operationId,
          status,
          pollAttempts: attempts,
          error: truncate(error, 160),
        })
      } else if (reason !== null) {
        record({
          event: 'retain_outbox_poll_wait',
          bank: operation.bankId,
          operationId: operation.operationId,
          backendOperationId: operation.backendOperationId,
          reason,
        })
      }
    } catch (transitionError) {
      record({
        event: 'retain_outbox_transition_failed',
        bank: operation.bankId,
        operationId: operation.operationId,
        target: 'ACCEPTED',
        error: truncate(transitionError?.message ?? transitionError),
      })
    }
  }

  /**
   * Recover an operation a dead process left in DISPATCHING.
   *
   * `retryCount` is incremented without sending, because the interrupted attempt
   * may already have reached the server: counting it is what bounds a
   * crash-looping operation, and the stable document ids make the re-send safe.
   */
  function requeueStale(entry) {
    const { operation, file, bankDir } = entry
    const retryCount = (Number.isInteger(operation.retryCount) ? operation.retryCount : 0) + 1
    const maxRetries = maxRetriesFor(operation)
    try {
      if (retryCount > maxRetries) {
        const dead = transitionOperation(operation, 'DEAD_LETTER', {
          retryCount,
          nextRetryAt: null,
          nextPollAt: null,
          lastError: 'a dispatch was interrupted by a process stop and the retry budget is exhausted',
          attempts: withAttempt(operation, { outcome: 'dead-letter', phase: 'stale-recovery' }),
        })
        if (!persist(file, dead)) return null
        prune(bankDir)
        record({
          event: 'retain_outbox_dead_letter',
          bank: operation.bankId,
          operationId: operation.operationId,
          retryCount,
          reason: 'stale-dispatch',
        })
        return null
      }
      const requeued = transitionOperation(operation, 'PENDING', {
        retryCount,
        nextRetryAt: null,
        nextPollAt: null,
        lastError: 're-queued a dispatch interrupted by a process stop',
        attempts: withAttempt(operation, { outcome: 'stale-recovered', phase: 'stale-recovery' }),
      })
      if (!persist(file, requeued)) return null
      record({
        event: 'retain_outbox_recover',
        bank: operation.bankId,
        operationId: operation.operationId,
        action: 'stale-dispatch',
        retryCount,
      })
      return requeued
    } catch (error) {
      record({
        event: 'retain_outbox_recover_failed',
        bank: operation.bankId,
        operationId: operation.operationId,
        error: truncate(error?.message ?? error),
      })
      return null
    }
  }

  /**
   * Scan one bank for work: returns the next operation to run, plus the earliest
   * future deadline so the pump can arm a single timer instead of polling.
   */
  function nextReadyOperation(bankDir) {
    const { operations } = listOperations(bankDir, { journal: true })
    const nowMs = Date.now()
    const candidates = []
    let nextDeadline = null

    for (const entry of operations) {
      const { operation, file } = entry
      if (isTerminal(operation)) continue
      let ready = false
      let deadline = null
      let isPoll = false
      let sortAt = 0

      if (operation.state === 'PENDING') {
        // A deferred operation (lane disabled, workspace unresolved) is PENDING
        // with a future `nextRetryAt`; treating every PENDING row as ready would
        // spin a busy loop on it.
        const at = parseTime(operation.nextRetryAt)
        if (at === 0 || at <= nowMs) {
          ready = true
          sortAt = at || parseTime(operation.createdAt)
        } else {
          deadline = at
        }
      } else if (operation.state === 'DISPATCHING') {
        const updatedAt = parseTime(operation.updatedAt)
        if (nowMs - updatedAt >= opts.staleDispatchMs) {
          const requeued = requeueStale(entry)
          if (requeued) candidates.push({ operation: requeued, file, bankDir, sortAt: parseTime(requeued.createdAt) })
          continue
        }
        deadline = updatedAt + opts.staleDispatchMs
      } else if (operation.state === 'RETRY_WAIT') {
        const at = parseTime(operation.nextRetryAt)
        if (at === 0 || at <= nowMs) {
          ready = true
          sortAt = at || parseTime(operation.createdAt)
        } else {
          deadline = at
        }
      } else if (operation.state === 'ACCEPTED') {
        isPoll = true
        const at = parseTime(operation.nextPollAt)
        if (at === 0 || at <= nowMs) {
          ready = true
          sortAt = at || parseTime(operation.createdAt)
        } else {
          deadline = at
        }
      }

      if (deadline !== null) {
        nextDeadline = nextDeadline === null ? deadline : Math.min(nextDeadline, deadline)
      }
      if (!ready) continue
      if (inflightIds.has(operation.operationId)) {
        // A concurrent pump owns it; re-check soon rather than arming a long timer.
        const due = Math.min(nowMs + 50, deadline ?? nowMs + 50)
        nextDeadline = nextDeadline === null ? due : Math.min(nextDeadline, due)
        continue
      }
      candidates.push({ operation, file, bankDir, isPoll, sortAt })
    }

    if (candidates.length === 0) return { candidate: null, nextDeadline }
    candidates.sort((left, right) => {
      // Sends are cheaper to reason about than polls and unblock new turns; do
      // them first, then reconciles in due order.
      const leftRank = left.isPoll ? 1 : 0
      const rightRank = right.isPoll ? 1 : 0
      if (leftRank !== rightRank) return leftRank - rightRank
      if (left.sortAt !== right.sortAt) return left.sortAt - right.sortAt
      return String(left.operation.operationId).localeCompare(String(right.operation.operationId))
    })
    return { candidate: candidates[0], nextDeadline }
  }

  function armTimer(bankDir, deadline) {
    if (stopped || scheduledBanks.has(bankDir)) return
    const delay = Math.max(1, Math.min(MAX_TIMER_MS, deadline - Date.now()))
    scheduledBanks.add(bankDir)
    const timer = setTimeout(() => {
      timers.delete(timer)
      scheduledBanks.delete(bankDir)
      runPump(bankDir).catch(() => {})
    }, delay)
    timer.unref?.()
    timers.add(timer)
  }

  function requestPump(bankDir) {
    if (stopped || !started) return
    if (runningBanks.has(bankDir)) {
      rerunBanks.add(bankDir)
      return
    }
    if (scheduledBanks.has(bankDir)) return
    scheduledBanks.add(bankDir)
    const timer = setTimeout(() => {
      timers.delete(timer)
      scheduledBanks.delete(bankDir)
      runPump(bankDir).catch(() => {})
    }, 0)
    timer.unref?.()
    timers.add(timer)
  }

  function scheduleNext(bankDir) {
    if (stopped) return
    const { candidate, nextDeadline } = nextReadyOperation(bankDir)
    if (candidate) {
      requestPump(bankDir)
      return
    }
    if (nextDeadline !== null) armTimer(bankDir, nextDeadline)
  }

  async function executeCandidate({ operation, file, bankDir }) {
    if (operation.state === 'ACCEPTED') return pollOperation(bankDir, operation, file)
    return dispatchOperation(bankDir, operation, file)
  }

  async function runPump(bankDir) {
    if (stopped || runningBanks.has(bankDir)) return
    runningBanks.add(bankDir)
    try {
      let more = true
      while (more && !stopped) {
        const launched = []
        while (launched.length < opts.concurrency && inflight.size < opts.maxGlobalInflight) {
          const { candidate } = nextReadyOperation(bankDir)
          if (!candidate) {
            more = false
            break
          }
          if (inflightIds.has(candidate.operation.operationId)) break
          inflightIds.add(candidate.operation.operationId)
          const task = executeCandidate(candidate)
            .catch((error) => {
              record({
                event: 'retain_outbox_dispatch_error',
                bank: candidate.operation.bankId,
                operationId: candidate.operation.operationId,
                error: truncate(error?.message ?? error),
              })
            })
            .finally(() => {
              inflightIds.delete(candidate.operation.operationId)
              inflight.delete(task)
            })
          inflight.add(task)
          launched.push(task)
        }
        if (launched.length === 0) break
        await Promise.allSettled(launched)
        // Yield a macrotask between batches: a candidate that fails to change
        // state (a journaled transition error) must not starve timers and block
        // `flush()`/shutdown in a microtask-only loop.
        await new Promise((resolve) => setImmediate(resolve))
      }
    } finally {
      runningBanks.delete(bankDir)
      scheduleNext(bankDir)
      if (rerunBanks.delete(bankDir)) requestPump(bankDir)
    }
  }

  /** Recovery scan: requeue stale dispatches, repair applied watermarks, prune. */
  function recoverBank(bankDir) {
    sweepStaleTemps(join(bankDir, 'ops'))
    sweepStaleTemps(join(bankDir, 'watermarks'))
    const metadata = readBankMetadata(bankDir)
    const { operations } = listOperations(bankDir, { journal: true })
    const report = {
      bankId: metadata?.bankId ?? operations[0]?.operation.bankId ?? null,
      total: operations.length,
      pending: 0,
      dispatching: 0,
      retryWait: 0,
      accepted: 0,
      applied: 0,
      deadLetter: 0,
      requeued: 0,
      repaired: 0,
    }
    for (const entry of operations) {
      const { operation, file } = entry
      if (report.bankId === null) {
        report.bankId = operation.bankId
        if (!metadata) writeBankMetadata(bankDir, operation.bankId)
      }
      if (operation.state === 'PENDING') report.pending += 1
      else if (operation.state === 'DISPATCHING') report.dispatching += 1
      else if (operation.state === 'RETRY_WAIT') report.retryWait += 1
      else if (operation.state === 'ACCEPTED') report.accepted += 1
      else if (operation.state === 'APPLIED') report.applied += 1
      else if (operation.state === 'DEAD_LETTER') report.deadLetter += 1

      if (operation.state === 'APPLIED' && typeof operation.sessionId === 'string' && Array.isArray(operation.sourceEventRange)) {
        // Repair a crash that happened after the operation file was written but
        // before the applied watermark: the memory is in, the watermark is not.
        advanceAppliedWatermark(bankDir, operation.sessionId, operation.sourceEventRange[1])
        report.repaired += 1
      }
      if (operation.state === 'ACCEPTED') {
        // Poll promptly after a restart instead of waiting out the old cadence.
        try {
          const next = transitionOperation(operation, 'ACCEPTED', {
            nextPollAt: new Date().toISOString(),
            lastError: operation.lastError ?? null,
          })
          persist(file, next)
        } catch {
          // A malformed row is left for the normal scan to reject.
        }
      }
    }
    prune(bankDir)
    if (report.total > 0) record({ event: 'retain_outbox_recover', ...report })
    return report
  }

  /**
   * Start recovery exactly once. Safe to call from a synchronous hook: the flag
   * flips immediately, the scan runs synchronously inside the returned promise.
   */
  function start() {
    if (stopped) return Promise.resolve(null)
    if (started) return recoveryPromise ?? Promise.resolve(null)
    started = true
    recoveryPromise = (async () => {
      const reports = []
      for (const bankDir of listBankDirs(opts.root)) {
        try {
          reports.push(recoverBank(bankDir))
        } catch (error) {
          record({
            event: 'retain_outbox_recover_failed',
            bank: bankDir,
            error: truncate(error?.message ?? error),
          })
        }
        requestPump(bankDir)
      }
      return reports
    })()
    return recoveryPromise
  }

  function notify(bankDir = null) {
    if (stopped) return
    if (!started) {
      start().catch(() => {})
      return
    }
    if (typeof bankDir === 'string' && bankDir !== '') {
      requestPump(bankDir)
      return
    }
    for (const dir of listBankDirs(opts.root)) requestPump(dir)
  }

  /**
   * Dispatch everything that is due, then wait (bounded) for in-flight work.
   *
   * Never rejects: `flushRetains` runs from command handlers and dispose paths
   * where a network failure must report as "not finished yet", not as a crash.
   * Future retries are *not* forced: waiting out a 60 s backoff would hang shutdown.
   */
  async function flush({ timeoutMs = 5_000 } = {}) {
    if (stopped) return inflight.size === 0
    await start()
    const deadline = Date.now() + Math.max(0, timeoutMs)
    while (!stopped) {
      for (const bankDir of listBankDirs(opts.root)) requestPump(bankDir)
      if (inflight.size === 0) {
        const ready = listBankDirs(opts.root).some((bankDir) => nextReadyOperation(bankDir).candidate !== null)
        if (!ready) return true
      }
      if (Date.now() >= deadline) break
      const remaining = Math.max(1, Math.min(20, deadline - Date.now()))
      // Deliberately referenced: a caller awaiting `flush()` wants the process to
      // stay alive for the bounded wait. Retry timers, by contrast, are unref'd.
      await new Promise((resolve) => setTimeout(resolve, remaining))
    }
    return inflight.size === 0
  }

  /** Cancel future work. In-flight sends finish because the operation file owns state. */
  function stop() {
    if (stopped) return
    stopped = true
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
    scheduledBanks.clear()
    rerunBanks.clear()
  }

  return {
    options: opts,
    start,
    notify,
    flush,
    stop,
    // Process-local counters; durable per-bank counters live in `outboxStats`.
    stats: () => ({ started, stopped, inflight: inflight.size, runningBanks: runningBanks.size }),
    isStarted: () => started,
    isStopped: () => stopped,
  }
}

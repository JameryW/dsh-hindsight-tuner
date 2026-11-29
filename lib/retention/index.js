/**
 * Durable retain runtime: the single seam between the turn-ending hook and the
 * outbox/dispatcher/watermark modules.
 *
 * `lib/memory-lane.js` creates one runtime per plugin instance and uses it for
 * four things:
 *   1. `restoreSession()` — seed a session's in-memory watermark from disk, so a
 *      restarted process does not re-read (and re-enqueue) the same turn range;
 *   2. `enqueueSessionRetain()` — sync-FS durable enqueue + capture watermark,
 *      called from the hook path (no HTTP on that path);
 *   3. `start()` — recovery scan for operations left behind by a previous
 *      process, kicked on the first session lifecycle/first retain;
 *   4. `flush()` — bounded wait for in-flight dispatches, used by commands that
 *      want a quiescent bank (`/hindsight seed`, `/hindsight consolidate`).
 *
 * The token is never persisted: `resolveAuth` is supplied by the caller and is
 * invoked by the dispatcher at send time, with the operation's `cwd`.
 *
 * Test/ops knobs (`HINDSIGHT_TUNER_OUTBOX_*`) live here instead of the bundle
 * schema: they tune delivery mechanics, not user-facing memory behaviour, and a
 * scratch process needs them to exercise crash recovery without waiting minutes
 * for a real backoff. They are documented next to the parser so a reader does not
 * have to infer that `HINDSIGHT_TUNER_OUTBOX_BACKOFF_MS: 20` is test-only.
 */

import { record } from '../log.js'
import { createRetainDispatcher } from './dispatcher.js'
import { bankDirFor, enqueueOperation, outboxStats, retentionRoot } from './outbox.js'
import { advanceCaptureWatermark as advanceCapture, readSessionWatermark } from './watermark.js'

export {
  ALLOWED_TRANSITIONS,
  RETAIN_BANK_SCHEMA,
  RETAIN_OPERATION_SCHEMA,
  RETAIN_STATES,
  TERMINAL_STATES,
  bankDirFor,
  bankHash,
  canonicalJson,
  documentIdsOf,
  enqueueOperation,
  hashPayload,
  listBankDirs,
  listOperations,
  operationIdFor,
  operationPath,
  outboxCounters,
  outboxStats,
  pruneFinishedOperations,
  readOperationFile,
  retentionRoot,
  sessionHash,
  transitionOperation,
  writeJsonAtomic,
  writeOperationFile,
} from './outbox.js'
export {
  RETAIN_WATERMARK_SCHEMA,
  advanceAppliedWatermark,
  advanceCaptureWatermark,
  listSessionWatermarks,
  readSessionWatermark,
  watermarkPath,
  writeSessionWatermark,
} from './watermark.js'
export {
  DEFAULT_BACKOFF_BASE_MS,
  DEFAULT_BACKOFF_CAP_MS,
  DEFAULT_BACKOFF_FACTOR,
  DEFAULT_DISPATCH_TIMEOUT_MS,
  DEFAULT_MAX_FINISHED_AGE_MS,
  DEFAULT_MAX_FINISHED_OPS,
  DEFAULT_MAX_RETRIES,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_POLL_TIMEOUT_MS,
  DEFAULT_STALE_DISPATCH_MS,
  DEFAULT_UNKNOWN_POLL_LIMIT,
  backoffDelayMs,
  createRetainDispatcher,
  isRetryableRetainStatus,
} from './dispatcher.js'

const FALLBACK_MAX_RETRIES = 5
const MIN_RETRIES = 1
const MAX_RETRIES = 20

function truncate(value, max = 300) {
  const text = String(value ?? '')
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function readPositiveIntegerEnv(env, name) {
  const raw = env?.[name]
  if (typeof raw !== 'string') return null
  const text = raw.trim()
  if (!/^\d+$/.test(text)) return null
  const value = Number(text)
  return Number.isSafeInteger(value) && value > 0 ? value : null
}

/**
 * Delivery knobs read from the environment.
 *
 * Deliberately *not* part of `cordis.patch.yml`: a user does not configure how
 * often a crashed process's outbox is scanned. Tests and one-off operations set
 * these on a scratch DSH_HOME to run the whole state machine in milliseconds:
 *
 *   HINDSIGHT_TUNER_OUTBOX_DIR           outbox root (tests use a scratch dir)
 *   HINDSIGHT_TUNER_OUTBOX_STALE_MS      DISPATCHING age that counts as interrupted
 *   HINDSIGHT_TUNER_OUTBOX_BACKOFF_MS    first retry delay, factor 2, 60 s cap
 *   HINDSIGHT_TUNER_OUTBOX_POLL_MS       delay between async-operation polls
 *   HINDSIGHT_TUNER_OUTBOX_TIMEOUT_MS    per-request send/poll deadline
 *   HINDSIGHT_TUNER_OUTBOX_UNKNOWN_POLLS absent-operation polls before "applied"
 */
export function dispatcherOptionsFromEnv(env = process.env) {
  const stale = readPositiveIntegerEnv(env, 'HINDSIGHT_TUNER_OUTBOX_STALE_MS')
  const backoff = readPositiveIntegerEnv(env, 'HINDSIGHT_TUNER_OUTBOX_BACKOFF_MS')
  const poll = readPositiveIntegerEnv(env, 'HINDSIGHT_TUNER_OUTBOX_POLL_MS')
  const timeout = readPositiveIntegerEnv(env, 'HINDSIGHT_TUNER_OUTBOX_TIMEOUT_MS')
  const unknownPolls = readPositiveIntegerEnv(env, 'HINDSIGHT_TUNER_OUTBOX_UNKNOWN_POLLS')
  return {
    ...(stale !== null ? { staleDispatchMs: stale } : {}),
    ...(backoff !== null ? { backoffBaseMs: backoff } : {}),
    ...(poll !== null ? { pollIntervalMs: poll } : {}),
    ...(timeout !== null ? { dispatchTimeoutMs: timeout, pollTimeoutMs: timeout } : {}),
    ...(unknownPolls !== null ? { unknownPollLimit: unknownPolls } : {}),
  }
}

function clampedRetries(value) {
  return Number.isInteger(value) && value >= MIN_RETRIES && value <= MAX_RETRIES ? value : null
}

/**
 * Create the per-plugin durable-retain runtime.
 *
 * @param {object} settings normalized bundle settings (`retainOutbox`,
 *   `retainOutboxMaxRetries`)
 * @param {object} hooks
 * @param {(operation: object) => object} hooks.resolveAuth resolve the live API
 *   URL/token for one queued operation's `cwd`; called at send time only
 * @param {object} [hooks.env] environment source (tests)
 */
export function createRetentionRuntime(settings = {}, { resolveAuth = null, env = process.env } = {}) {
  const root = retentionRoot(env)
  const settingsAllow = settings?.retainOutbox !== false
  const settingsRetries = clampedRetries(settings?.retainOutboxMaxRetries) ?? FALLBACK_MAX_RETRIES
  const dispatcherOptions = { root, maxRetries: settingsRetries, ...dispatcherOptionsFromEnv(env) }
  if (typeof resolveAuth === 'function') dispatcherOptions.resolveAuth = resolveAuth

  let dispatcher = null
  let stopped = false

  function ensureDispatcher() {
    if (stopped) return null
    if (dispatcher === null) dispatcher = createRetainDispatcher(dispatcherOptions)
    return dispatcher
  }

  /** Whether the durable path applies for this resolved runtime target. */
  function isEnabled(target) {
    if (stopped || !settingsAllow) return false
    if (target?.effective?.retainOutbox === false) return false
    return true
  }

  /** Per-operation retry ceiling: the shared-config value wins over the bundle row. */
  function maxRetriesFor(target) {
    return clampedRetries(target?.effective?.retainOutboxMaxRetries) ?? settingsRetries
  }

  /** Persisted capture/applied watermarks for one session (null on first run). */
  function restoreSession(target, sessionId) {
    const bankId = target?.resolution?.bank
    if (stopped || typeof bankId !== 'string' || bankId === '') return null
    try {
      return readSessionWatermark(bankDirFor(bankId, { root }), sessionId)
    } catch {
      return null
    }
  }

  /**
   * Durably queue one session retain batch (sync FS, no HTTP).
   *
   * Throws if the operation cannot be written at all, which is the caller's
   * signal to fall back to the legacy in-memory path and journal the fallback.
   */
  function enqueueSessionRetain({
    target,
    sessionId,
    items,
    documentIds = null,
    sourceEventRange = null,
    tags = [],
    strategy = null,
    observationScopes = undefined,
    turns = null,
    captureWatermark = null,
  }) {
    if (stopped) throw new Error('retention runtime is stopped')
    const bankId = target?.resolution?.bank
    if (typeof bankId !== 'string' || bankId === '') throw new Error('session retain has no resolved bank id')
    const result = enqueueOperation({
      bankId,
      cwd: target?.cwd ?? null,
      apiUrl: target?.server?.apiUrl ?? null,
      sessionId,
      sourceEventRange,
      payload: items,
      documentIds,
      tags,
      strategy,
      observationScopes,
      maxRetries: maxRetriesFor(target),
      turns,
      root,
    })
    // The operation file is durable at this point; the capture watermark may now
    // move past the range. `advanceCaptureWatermark` journals its own failure,
    // and a missing watermark only costs one deduped re-enqueue after a crash.
    const captured = Number.isInteger(captureWatermark)
      ? captureWatermark
      : (Array.isArray(sourceEventRange) ? sourceEventRange[1] : null)
    advanceCapture(result.bankDir, sessionId, {
      watermark: captured,
      turns,
      operationId: result.operation.operationId,
    })
    if (!result.deduped) {
      start().catch(() => {})
      notify(result.bankDir)
    }
    return {
      queued: result.deduped ? 0 : result.operation.payload.length,
      deduped: result.deduped,
      operationId: result.operation.operationId,
      bankDir: result.bankDir,
      operation: result.operation,
    }
  }

  /** Recovery scan for operations left by an earlier process (idempotent). */
  function start() {
    if (stopped) return Promise.resolve(null)
    const active = ensureDispatcher()
    if (!active) return Promise.resolve(null)
    return active.start()
  }

  /** Wake the bank pump after a successful enqueue (no-op before start). */
  function notify(bankDir = null) {
    if (stopped) return
    const active = ensureDispatcher()
    if (!active) return
    active.notify(bankDir)
  }

  /** Bounded wait for dispatcher work; never rejects. */
  async function flush({ timeoutMs = 5_000 } = {}) {
    if (stopped) return true
    const active = ensureDispatcher()
    if (!active) return true
    try {
      await active.start()
      return await active.flush({ timeoutMs })
    } catch (error) {
      record({ event: 'retain_outbox_flush_failed', error: truncate(error?.message ?? error) })
      return false
    }
  }

  /** Stop future dispatch work (dispose path); queued files stay for the next run. */
  function stop() {
    if (stopped) return
    stopped = true
    dispatcher?.stop()
  }

  /** Read-only counters over the whole outbox (status/diagnostics helpers). */
  function stats() {
    try {
      return outboxStats(root)
    } catch {
      return { root, banks: [], totals: { banks: 0, total: 0, pending: 0, dispatching: 0, accepted: 0, applied: 0, retryWait: 0, deadLetter: 0 } }
    }
  }

  return {
    root,
    settings: { retainOutbox: settingsAllow, retainOutboxMaxRetries: settingsRetries },
    isEnabled,
    maxRetriesFor,
    restoreSession,
    enqueueSessionRetain,
    start,
    notify,
    flush,
    stop,
    stats,
    dispatcher: () => dispatcher,
  }
}

/**
 * Per-session retain watermarks, persisted beside the durable outbox.
 *
 * Two watermarks per session, because "we composed this range" and "the backend
 * has it" are different facts:
 *
 *   - `captureWatermark` advances as soon as the operation file is durable. It
 *     is what a restarted process uses to avoid re-reading (and re-enqueueing)
 *     the same turn range: the transcript is re-read from the session snapshot on
 *     every hook, so without it a crash would replay the same exchanges forever.
 *   - `appliedWatermark` advances only when the dispatcher observes APPLIED. It
 *     is the "this is really in memory" high-water mark — useful for status and
 *     for deciding whether an interrupted range still needs attention.
 *
 * One small file per session (`watermarks/<sha256(sessionId)>.json`) instead of a
 * shared map file: two sessions can finish a turn at the same time, and a shared
 * file would need a cross-process lock for what is otherwise an independent
 * append. The file is rewritten atomically on every advance, and the watermark
 * files are deliberately *not* pruned with the operations: the capture watermark
 * is the crash-safety contract for the whole session, so it must outlive the
 * applied operation rows.
 */

import { mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import { record } from '../log.js'
import { isoNow, readJsonFile, sessionHash, writeJsonAtomic } from './outbox.js'

/** Format marker for one session watermark file. */
export const RETAIN_WATERMARK_SCHEMA = 'dsh-hindsight-tuner/retain-watermark@1'

/** Keep a handful of recent operation ids per session for audits; not a queue. */
const MAX_TRACKED_OPERATIONS = 16

function clampInteger(value, min = 0) {
  return Number.isInteger(value) && value >= min ? value : null
}

/** `<bankDir>/watermarks/` — created lazily by the atomic writer. */
export function watermarkDir(bankDir) {
  return join(bankDir, 'watermarks')
}

/** Path of one session's watermark file. */
export function watermarkPath(bankDir, sessionId) {
  return join(watermarkDir(bankDir), `${sessionHash(sessionId)}.json`)
}

/**
 * Read one session's watermark.
 *
 * Returns `null` for a missing file (the normal first run) and also for a
 * corrupt one. A corrupt watermark degrades to "re-read from the beginning":
 * duplicate operations collapse back onto the same operation id through
 * `enqueueOperation`, so the cost of the fallback is one redundant enqueue, not
 * a lost or duplicated memory. The incident is journalled so it is visible.
 */
export function readSessionWatermark(bankDir, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return null
  const file = watermarkPath(bankDir, sessionId)
  const result = readJsonFile(file)
  if (!result.ok) {
    if (result.error === 'invalid-json') {
      record({
        event: 'retain_outbox_watermark_corrupt',
        file,
        error: 'invalid-json',
      })
    }
    return null
  }
  const value = result.value
  if (!value || typeof value !== 'object' || value.schema !== RETAIN_WATERMARK_SCHEMA) return null
  // A hash collision or a copied file must not let one session inherit another
  // session's watermark; treat it as absent (re-read, then dedupe on enqueue).
  if (value.sessionId !== sessionId) return null
  const capture = clampInteger(value.captureWatermark)
  const applied = clampInteger(value.appliedWatermark)
  return {
    schema: RETAIN_WATERMARK_SCHEMA,
    sessionId,
    captureWatermark: capture ?? 0,
    appliedWatermark: applied ?? 0,
    turns: clampInteger(value.turns) ?? 0,
    operationIds: Array.isArray(value.operationIds)
      ? value.operationIds.filter((id) => typeof id === 'string').slice(-MAX_TRACKED_OPERATIONS)
      : [],
    updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : null,
  }
}

/**
 * Merge and persist one watermark update.
 *
 * Every field is monotonic: a stale in-flight writer (or a recovery scan racing
 * a live dispatcher) can only push a watermark forward, never roll it back.
 * Without that rule a late `advanceApplied` for an older range could erase the
 * capture watermark that protects the newest turns.
 */
export function writeSessionWatermark(bankDir, sessionId, patch = {}) {
  if (typeof sessionId !== 'string' || sessionId === '') {
    throw new TypeError('writeSessionWatermark: sessionId is required')
  }
  mkdirSync(watermarkDir(bankDir), { recursive: true })
  const file = watermarkPath(bankDir, sessionId)
  const previous = readSessionWatermark(bankDir, sessionId) ?? {
    schema: RETAIN_WATERMARK_SCHEMA,
    sessionId,
    captureWatermark: 0,
    appliedWatermark: 0,
    turns: 0,
    operationIds: [],
    updatedAt: null,
  }
  const capture = Math.max(previous.captureWatermark, clampInteger(patch.captureWatermark) ?? 0)
  const applied = Math.max(previous.appliedWatermark, clampInteger(patch.appliedWatermark) ?? 0)
  const turns = Math.max(previous.turns, clampInteger(patch.turns) ?? 0)
  const operationIds = [...previous.operationIds]
  if (typeof patch.operationId === 'string' && patch.operationId !== '' && !operationIds.includes(patch.operationId)) {
    operationIds.push(patch.operationId)
  }
  const next = {
    schema: RETAIN_WATERMARK_SCHEMA,
    sessionId,
    captureWatermark: capture,
    appliedWatermark: applied,
    turns,
    operationIds: operationIds.slice(-MAX_TRACKED_OPERATIONS),
    updatedAt: isoNow(),
  }
  writeJsonAtomic(file, next)
  return next
}

/**
 * Persist the capture watermark immediately after the durable enqueue.
 *
 * A failure here is journalled, not fatal: the operation file already exists, so
 * the worst case is that the next start re-derives the range and dedupes onto
 * the same operation instead of silently losing it.
 */
export function advanceCaptureWatermark(bankDir, sessionId, { watermark, turns = null, operationId = null } = {}) {
  try {
    return writeSessionWatermark(bankDir, sessionId, {
      captureWatermark: watermark,
      ...(Number.isInteger(turns) ? { turns } : {}),
      ...(typeof operationId === 'string' ? { operationId } : {}),
    })
  } catch (error) {
    record({
      event: 'retain_outbox_watermark_failed',
      session: sessionId,
      watermark: Number.isInteger(watermark) ? watermark : null,
      error: String(error?.message ?? error).slice(0, 300),
    })
    return null
  }
}

/** Persist the applied watermark; only the dispatcher calls this, only on APPLIED. */
export function advanceAppliedWatermark(bankDir, sessionId, watermark) {
  if (typeof sessionId !== 'string' || sessionId === '') return null
  const rangeEnd = clampInteger(watermark)
  if (rangeEnd === null) return null
  try {
    return writeSessionWatermark(bankDir, sessionId, { appliedWatermark: rangeEnd })
  } catch (error) {
    record({
      event: 'retain_outbox_watermark_failed',
      session: sessionId,
      watermark: rangeEnd,
      error: String(error?.message ?? error).slice(0, 300),
    })
    return null
  }
}

/** Every persisted watermark in one bank directory (restore/status helpers). */
export function listSessionWatermarks(bankDir) {
  let names
  try {
    names = readdirSync(watermarkDir(bankDir))
  } catch {
    return []
  }
  const rows = []
  for (const name of names.sort()) {
    if (!name.endsWith('.json')) continue
    const result = readJsonFile(join(watermarkDir(bankDir), name))
    const value = result.ok ? result.value : null
    if (!value || typeof value !== 'object' || value.schema !== RETAIN_WATERMARK_SCHEMA) continue
    if (typeof value.sessionId !== 'string' || value.sessionId === '') continue
    rows.push(readSessionWatermark(bankDir, value.sessionId))
  }
  return rows.filter(Boolean)
}

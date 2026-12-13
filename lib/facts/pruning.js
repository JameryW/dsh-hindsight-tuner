/**
 * Terminal-fact pruning: reclaim capacity without breaking supersede chains.
 *
 * Why this exists: the registry is bounded (500 facts, ~2 MiB) and v0.35 made
 * the remaining headroom observable, but nothing could free slots. Superseded
 * and invalidated facts are *terminal*: they can never become current again, so
 * deleting them cannot lose a verified claim. They are kept deliberately (so a
 * historical reference still resolves and `supersedes` chains stay auditable),
 * which means they accumulate forever in a long-lived project.
 *
 * Safety model:
 *
 * - **Terminal-only.** This module refuses to plan deletion of any non-terminal
 *   status. Pruning is not an editing shortcut; invalidating/superseding remain
 *   the only ways to retire a live fact.
 * - **Chain protection.** If a fact that will be retained names a candidate in
 *   its `supersedes` array, deleting the candidate would leave the retained fact
 *   pointing at nothing. Those candidates are moved to `protected` (never
 *   deleted). The protection is a greatest fixed point: candidates referenced
 *   only by other candidates that are themselves deleted are NOT protected — the
 *   whole dangling chain goes together, exactly like deleting a superseded
 *   lineage in one pass.
 * - **Dry-run by default.** Planning is pure; the registry only mutates when the
 *   caller explicitly asks for a real run, and it re-plans under the store lock
 *   so a concurrent edit between preview and apply cannot delete a fact that
 *   just became referenced.
 * - **Claim-free.** Only `factId`, `status`, `supersedes`, `updatedAt` and
 *   `createdAt` are read. Claim/evidence text is never needed to prune and never
 *   appears in a plan or report: pruning is housekeeping, not memory authorship.
 * - **Bounded and deterministic.** Candidates are sorted by fact id, the plan
 *   carries at most `MAX_PRUNE_LIMIT` deletions, malformed records become bounded
 *   `errors` instead of exceptions, and identical input produces identical JSON.
 */

import { isFactId } from './anchor.js'
import { FACT_STATUSES, FactValidationError, TERMINAL_FACT_STATUSES } from './model.js'

/** Schema id of a prune plan payload. */
export const PLAN_SCHEMA = 'dsh-hindsight-tuner/fact-prune-plan@1'

/** Statuses that may be pruned; every other status is live history. */
export const PRUNE_TERMINAL_STATUSES = Object.freeze([...TERMINAL_FACT_STATUSES])

/** Hard cap on deletions per plan/run (keeps one destructive call reviewable). */
export const MAX_PRUNE_LIMIT = 200

/** Default age gate: keep recent terminal facts for reference/audit. */
export const DEFAULT_OLDER_THAN_DAYS = 30

const DEFAULT_PLAN_LIMIT = 100
const MAX_OLDER_THAN_DAYS = 3650
const MAX_ERRORS = 10
const DAY_MS = 24 * 60 * 60 * 1000
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function normalizeInstant(value, field) {
  if (value === undefined || value === null) return Date.now()
  if (value instanceof Date) {
    const ms = value.getTime()
    if (Number.isFinite(ms)) return ms
  } else if (typeof value === 'number' && Number.isFinite(value)) {
    return value
  } else if (typeof value === 'string' && value.trim() !== '') {
    const ms = Date.parse(value)
    if (Number.isFinite(ms)) return ms
  }
  throw new FactValidationError(`${field} must be a Date, epoch milliseconds, or ISO timestamp`)
}

/**
 * Normalize/validate prune options once so planning, preview and the real
 * registry run all use exactly the same cutoff and selection.
 *
 * Exported for `registry.prune()`: a dry run and a real run must not disagree
 * about the cutoff because each called `Date.now()` separately.
 *
 * @param {{now?: number|Date|string, olderThanDays?: number, statuses?: string[]|string, limit?: number}} [options]
 * @returns {{nowMs: number, olderThanDays: number, statuses: string[], limit: number, cutoff: string, cutoffMs: number}}
 */
export function normalizePruneOptions(options = {}) {
  if (!isPlainObject(options)) throw new FactValidationError('prune options must be an object')
  const nowMs = normalizeInstant(options.now, 'now')
  const olderThanDays = options.olderThanDays === undefined || options.olderThanDays === null
    ? DEFAULT_OLDER_THAN_DAYS
    : options.olderThanDays
  if (!Number.isSafeInteger(olderThanDays) || olderThanDays < 0 || olderThanDays > MAX_OLDER_THAN_DAYS) {
    throw new FactValidationError(`olderThanDays must be an integer between 0 and ${MAX_OLDER_THAN_DAYS}`)
  }
  const limit = options.limit === undefined || options.limit === null ? DEFAULT_PLAN_LIMIT : options.limit
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PRUNE_LIMIT) {
    throw new FactValidationError(`limit must be an integer between 1 and ${MAX_PRUNE_LIMIT}`)
  }
  let requested = options.statuses
  if (requested === undefined || requested === null) {
    requested = PRUNE_TERMINAL_STATUSES
  } else if (typeof requested === 'string') {
    requested = [requested]
  } else if (!Array.isArray(requested)) {
    throw new FactValidationError('statuses must be an array of terminal fact statuses')
  }
  if (requested.length === 0) requested = PRUNE_TERMINAL_STATUSES
  const normalized = []
  for (const raw of requested) {
    if (typeof raw !== 'string') {
      throw new FactValidationError('statuses must contain only terminal fact statuses')
    }
    const status = raw.trim().toLowerCase()
    if (!FACT_STATUSES.includes(status)) {
      throw new FactValidationError(`statuses contains unknown status ${JSON.stringify(raw)}`)
    }
    if (!PRUNE_TERMINAL_STATUSES.includes(status)) {
      throw new FactValidationError(
        `statuses may only contain terminal statuses (${PRUNE_TERMINAL_STATUSES.join(', ')}); got ${JSON.stringify(status)}`,
      )
    }
    normalized.push(status)
  }
  // Canonical terminal order, not caller order: the plan must be deterministic.
  const statuses = PRUNE_TERMINAL_STATUSES.filter((status) => normalized.includes(status))
  const cutoffMs = nowMs - olderThanDays * DAY_MS
  return {
    nowMs,
    olderThanDays,
    statuses,
    limit,
    cutoff: new Date(cutoffMs).toISOString(),
    cutoffMs,
  }
}

/**
 * Collect fact records from the accepted shapes (snapshot/map/array/single).
 * Malformed records are counted rather than thrown: a damaged registry should
 * produce a conservative plan plus an error line, never crash a command.
 *
 * @returns {{records: object[], errors: string[], malformed: number}}
 */
function collectFactRecords(factsSource) {
  const errors = []
  const records = []
  let malformed = 0
  const add = (value) => {
    if (!isPlainObject(value)) {
      malformed += 1
      return
    }
    records.push(value)
  }
  if (Array.isArray(factsSource)) {
    for (const entry of factsSource) add(entry)
  } else if (isPlainObject(factsSource)) {
    if (typeof factsSource.factId === 'string') add(factsSource)
    else if (isPlainObject(factsSource.facts)) for (const entry of Object.values(factsSource.facts)) add(entry)
    else for (const entry of Object.values(factsSource)) add(entry)
  } else if (factsSource !== undefined && factsSource !== null) {
    errors.push('facts source is not a registry snapshot, facts map, array, or fact record')
  }
  return { records, errors, malformed }
}

function timestampOf(record) {
  for (const field of ['updatedAt', 'createdAt']) {
    const raw = record[field]
    if (typeof raw !== 'string' || raw.trim() === '') continue
    const ms = Date.parse(raw)
    if (Number.isFinite(ms)) return { ms, iso: new Date(ms).toISOString() }
  }
  return null
}

function supersedesOf(record) {
  if (!Array.isArray(record.supersedes)) return []
  return record.supersedes
    .filter((entry) => typeof entry === 'string' && isFactId(entry.trim().toLowerCase()))
    .map((entry) => entry.trim().toLowerCase())
}

/**
 * Plan which terminal facts are safe to delete.
 *
 * Rules (all applied in order):
 * 1. only valid records whose status is in the selected terminal statuses;
 * 2. age (from `updatedAt`, falling back to `createdAt`) must be at least
 *    `olderThanDays` days before `now` (`0` means any age is eligible);
 * 3. a candidate named in another **retained** fact's `supersedes` array is
 *    protected, transitively (see module header);
 * 4. sort candidates by fact id and keep at most `limit`, reporting the rest
 *    as `droppedByLimit`.
 *
 * `protected` entries carry a claim-free reason (`referenced-by-retained-fact`).
 * Malformed input never throws; it is summarised in bounded `errors` and
 * excluded from the plan. Invalid *options* do throw `FactValidationError`,
 * because a wrong cutoff or status selection is a programming/tool error.
 *
 * @param {object|object[]} factsSource registry snapshot/map/array/single record
 * @param {{now?: number|Date|string, olderThanDays?: number, statuses?: string[]|string, limit?: number}} [options]
 * @returns {{
 *   schema: string,
 *   total: number,
 *   terminal: number,
 *   statuses: string[],
 *   olderThanDays: number,
 *   cutoff: string,
 *   limit: number,
 *   candidates: Array<{factId: string, status: string, updatedAt: string, ageDays: number}>,
 *   protected: Array<{factId: string, reason: string}>,
 *   skippedByStatus: number,
 *   skippedByAge: number,
 *   droppedByLimit: number,
 *   errors: string[],
 * }}
 */
export function planFactPrune(factsSource, options = {}) {
  const normalized = normalizePruneOptions(options)
  const selected = new Set(normalized.statuses)
  const collected = collectFactRecords(factsSource)
  const records = collected.records
  const errors = collected.errors
  let malformed = collected.malformed

  const valid = new Map()
  for (const record of records) {
    const factId = typeof record.factId === 'string' ? record.factId.trim().toLowerCase() : ''
    const status = typeof record.status === 'string' ? record.status : ''
    if (!isFactId(factId) || !FACT_STATUSES.includes(status)) {
      malformed += 1
      continue
    }
    if (valid.has(factId)) {
      malformed += 1
      continue
    }
    valid.set(factId, {
      factId,
      status,
      supersedes: supersedesOf(record),
      timestamp: timestampOf(record),
    })
  }
  if (malformed > 0) errors.push(`ignored ${malformed} malformed fact record(s)`)

  let terminal = 0
  let skippedByStatus = 0
  let skippedByAge = 0
  const eligible = new Map()
  for (const record of valid.values()) {
    if (PRUNE_TERMINAL_STATUSES.includes(record.status)) terminal += 1
    if (!selected.has(record.status)) {
      skippedByStatus += 1
      continue
    }
    // Eligible means "at least olderThanDays old": the fact's timestamp is at
    // or before the cutoff instant. A future timestamp is too young to prove.
    if (!record.timestamp || record.timestamp.ms > normalized.cutoffMs) {
      skippedByAge += 1
      continue
    }
    eligible.set(record.factId, record)
  }

  // Chain safety as a "kept set" closure: a fact that stays must keep every
  // fact named in its `supersedes` array. Non-eligible facts stay automatically,
  // so their closure is the initial protected set. If the remaining eligible
  // deletions still exceed `limit`, keep the cheapest candidate closures first
  // (cost = this fact plus the targets it forces us to keep), breaking ties by
  // fact id. This both respects the bound and avoids creating dangling edges.
  const kept = new Set()
  const protectedReasons = new Map()
  const dropped = new Set()

  const keepFact = (factId, reason) => {
    if (kept.has(factId)) return
    kept.add(factId)
    if (eligible.has(factId)) {
      if (reason) protectedReasons.set(factId, reason)
      else dropped.add(factId)
    }
    for (const targetId of valid.get(factId).supersedes) {
      if (eligible.has(targetId)) keepFact(targetId, 'referenced-by-retained-fact')
    }
  }
  for (const factId of [...valid.keys()].sort()) {
    if (!eligible.has(factId)) keepFact(factId, null)
  }

  const deletions = () => [...eligible.keys()].filter((factId) => !kept.has(factId)).sort()
  const closureCost = (startId) => {
    const seen = new Set()
    const stack = [startId]
    while (stack.length > 0) {
      const factId = stack.pop()
      if (kept.has(factId) || seen.has(factId) || !eligible.has(factId)) continue
      seen.add(factId)
      for (const targetId of valid.get(factId).supersedes) stack.push(targetId)
    }
    return seen
  }
  while (deletions().length > normalized.limit) {
    const ranked = deletions()
      .map((factId) => ({ factId, cost: closureCost(factId).size }))
      // Cheapest closure first; on ties keep the *higher* fact id so the
      // deterministic candidates are the sorted prefix (a,b,...), matching the
      // intuitive "oldest ids go first" report order.
      .sort((left, right) => left.cost - right.cost
        || (left.factId > right.factId ? -1 : left.factId < right.factId ? 1 : 0))
    const chosen = ranked[0]
    if (!chosen) break
    keepFact(chosen.factId, null)
  }

  const candidates = deletions()
    .map((factId) => {
      const record = eligible.get(factId)
      const ageMs = Math.max(0, normalized.nowMs - record.timestamp.ms)
      return {
        factId,
        status: record.status,
        updatedAt: record.timestamp.iso,
        ageDays: Math.floor(ageMs / DAY_MS),
      }
    })
  const protectedList = [...protectedReasons.keys()]
    .sort()
    .map((factId) => ({ factId, reason: protectedReasons.get(factId) }))

  return {
    schema: PLAN_SCHEMA,
    total: valid.size,
    terminal,
    statuses: normalized.statuses,
    olderThanDays: normalized.olderThanDays,
    cutoff: normalized.cutoff,
    limit: normalized.limit,
    candidates: candidates.slice(0, normalized.limit),
    protected: protectedList,
    skippedByStatus,
    skippedByAge,
    droppedByLimit: dropped.size,
    errors: errors.slice(0, MAX_ERRORS),
  }
}

function clipText(value, limit = 120) {
  const clean = String(value ?? '').replace(CONTROL_RE, '?').replace(/\s+/g, ' ').trim()
  return clean.length > limit ? `${clean.slice(0, limit)}…` : clean
}

/**
 * Render a prune plan or registry prune result as bounded, claim-free text.
 *
 * Handles both shapes: `planFactPrune()` (candidates/statuses/cutoff) and the
 * registry result (`planned`/`removed`/`dryRun`). Shows candidate/removed counts,
 * protection, skip reasons and at most 20 id lines so a terminal/chat transcript
 * stays readable. No claim or evidence text exists in the input to leak.
 *
 * @param {object} result
 * @returns {string}
 */
export function formatFactPruneReport(result) {
  if (!isPlainObject(result)) return 'Fact prune: unavailable.'
  const planned = Array.isArray(result.candidates)
    ? result.candidates
    : Array.isArray(result.planned) ? result.planned : []
  const removed = Array.isArray(result.removed) ? result.removed : null
  const isDryRun = result.dryRun === true || removed === null
  const protectedList = Array.isArray(result.protected) ? result.protected : []
  const statuses = Array.isArray(result.statuses) ? result.statuses.join('/') : PRUNE_TERMINAL_STATUSES.join('/')
  const olderThanDays = Number.isSafeInteger(result.olderThanDays) ? result.olderThanDays : DEFAULT_OLDER_THAN_DAYS
  const limit = Number.isSafeInteger(result.limit) ? result.limit : DEFAULT_PLAN_LIMIT
  const cutoff = typeof result.cutoff === 'string' ? result.cutoff : '(unknown)'

  const lines = []
  if (isDryRun) {
    lines.push(`Fact prune plan: ${planned.length} candidate(s) · protected ${protectedList.length}`
      + ` · skipped status ${result.skippedByStatus ?? 0}, age ${result.skippedByAge ?? 0}`
      + ` · dropped by limit ${result.droppedByLimit ?? 0}`)
  } else {
    lines.push(`Fact prune: removed ${removed.length} fact(s) · planned ${planned.length}`
      + ` · protected ${protectedList.length}`
      + ` · skipped status ${result.skippedByStatus ?? 0}, age ${result.skippedByAge ?? 0}`
      + ` · dropped by limit ${result.droppedByLimit ?? 0}`)
  }
  lines.push(`cutoff: ${cutoff} · olderThanDays: ${olderThanDays} · limit: ${limit} · statuses: ${statuses}`)

  const shown = planned.slice(0, 20)
  for (const entry of shown) {
    if (!isPlainObject(entry)) continue
    const label = entry.factId ?? '(unknown)'
    const status = entry.status ?? 'unknown'
    const ageDays = Number.isSafeInteger(entry.ageDays) ? entry.ageDays : 0
    lines.push(`- ${clipText(label)} [${clipText(status)}] · ${ageDays}d old`)
  }
  if (planned.length > shown.length) lines.push(`… and ${planned.length - shown.length} more`)

  if (protectedList.length > 0) {
    const reasons = [...new Set(protectedList.map((entry) => entry.reason).filter(Boolean))]
    lines.push(`protected: ${protectedList.length} (${reasons.join('; ') || 'referenced-by-retained-fact'})`)
  }
  if (Array.isArray(result.errors) && result.errors.length > 0) {
    lines.push(`errors: ${result.errors.slice(0, MAX_ERRORS).map((error) => clipText(error)).join('; ')}`)
  }
  return lines.join('\n')
}

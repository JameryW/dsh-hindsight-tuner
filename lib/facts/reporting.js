/**
 * Claim-free Fact Registry reporting: occupancy, status/type mix, project spread
 * and seeded-document bookkeeping (v0.35).
 *
 * Why this exists: the registry is deliberately bounded (500 facts, ~2 MiB) and
 * only the fact store knows when a write will be refused. Before v0.35 an
 * operator could only hit the wall: `hindsight_fact list` printed records but
 * not headroom, terminal debt (superseded/invalidated facts still occupying
 * slots) or which projects the registry actually covers. This module turns a
 * registry snapshot into small counters for a status line/tool response.
 *
 * Design rules:
 *
 * - **Claim-free by construction.** Only `factId`, `status`, `type` and
 *   `scope.projectId` are read. Claim text, evidence refs, URIs, commit SHAs,
 *   verification reasons and seed-state content hashes never enter the result.
 *   A stats report is aggregate diagnostics, not another copy of memory.
 * - **Pure and deterministic.** No I/O, no clock stamp in the output, fixed
 *   vocabularies (`FACT_STATUSES`/`FACT_TYPES` always present, zero-filled),
 *   projects sorted by count desc then id, top ten only. Two reports of the same
 *   snapshot are byte-identical — a status command can be diffed in tests.
 * - **Never throws on bad input.** A malformed source or record is counted in
 *   `errors` and ignored (zero counters) instead of breaking status. The caller
 *   is a diagnostics path: showing partial truth is better than a stack trace.
 * - **Bounded.** At most ten project rows + omitted count, at most ten error
 *   strings; a hostile/pathological snapshot cannot bloat a transcript.
 * - `now` is accepted for call-site symmetry with other fact helpers but is
 *   deliberately not embedded: a timestamp would make byte-for-byte
 *   determinism impossible and the registry already stores `updatedAt`.
 */

import { isFactId } from './anchor.js'
import {
  FACT_STATUSES,
  FACT_TYPES,
  MAX_FACTS,
  TERMINAL_FACT_STATUSES,
} from './model.js'
import { getBankState } from './seed-state.js'

/** Persisted reporting payload schema id. */
export const FACT_STATS_SCHEMA = 'dsh-hindsight-tuner/fact-stats@1'

/** At most this many project rows are returned (rest counted in projectsOmitted). */
export const MAX_REPORTED_PROJECTS = 10
/** At most this many error strings are returned. */
export const MAX_REPORT_ERRORS = 10
const DEFAULT_NEAR_LIMIT_RATIO = 0.8
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Bounded, control-character-free project id for display/grouping. */
function projectIdOf(fact) {
  const raw = fact?.scope?.projectId
  if (typeof raw !== 'string') return null
  const value = raw.trim().slice(0, 200)
  if (!value || CONTROL_RE.test(value)) return null
  return value
}

/** Normalize the reported branch: trimmed non-empty string, else null. */
function normalizeBranch(branch) {
  if (typeof branch !== 'string') return null
  const value = branch.trim().slice(0, 256)
  return value && !CONTROL_RE.test(value) ? value : null
}

/**
 * Collect usable fact records from the accepted shapes.
 *
 * Mirrors the seed helpers' acceptance: registry snapshot (`{facts}`), a facts
 * map, an array of records, or one record. Anything else is a source-level
 * error; individual non-object/invalid records are counted and skipped.
 *
 * @returns {{records: object[], errors: string[], malformed: number}}
 */
function collectFactRecords(factsSource) {
  const errors = []
  const records = []
  let malformed = 0

  const addCandidate = (value) => {
    if (!isPlainObject(value)) {
      malformed += 1
      return
    }
    records.push(value)
  }

  if (Array.isArray(factsSource)) {
    for (const entry of factsSource) addCandidate(entry)
  } else if (isPlainObject(factsSource)) {
    if (typeof factsSource.factId === 'string') {
      addCandidate(factsSource)
    } else if (isPlainObject(factsSource.facts)) {
      for (const entry of Object.values(factsSource.facts)) addCandidate(entry)
    } else {
      // A plain map keyed by fact id; string/number values are malformed.
      for (const entry of Object.values(factsSource)) addCandidate(entry)
    }
  } else if (factsSource !== undefined && factsSource !== null) {
    errors.push('facts source is not a registry snapshot, facts map, array, or fact record')
  }

  return { records, errors, malformed }
}

/**
 * Summarise a registry snapshot/collection for a status line or tool response.
 *
 * Counters:
 * - `byStatus` contains every `FACT_STATUSES` entry (zero-filled) so a report
 *   does not vary by which statuses happen to exist;
 * - `terminal` is `superseded + invalidated` (facts that still occupy capacity
 *   but can never be current again);
 * - `headroom = max(0, maxFacts - total)` and `nearLimit` is
 *   `total >= ceil(maxFacts * nearLimitRatio)` (default 80% of the 500 cap);
 * - `projects` is the top ten `{projectId,count,verified}` rows sorted by count
 *   descending then project id, with `projectsOmitted` for the rest;
 * - `multiProject` means more than one distinct non-empty `scope.projectId`.
 *
 * Malformed sources/records do **not** throw: they are reported in bounded
 * `errors` and excluded from all counters.
 *
 * @param {object|object[]} factsSource registry snapshot, facts map, array, or one record
 * @param {{branch?: string|null, maxFacts?: number, nearLimitRatio?: number, now?: number|Date}} [options]
 *   `branch` is echoed (trimmed) for callers that resolve it from git; `now` is
 *   accepted for helper symmetry but intentionally not embedded.
 * @returns {{
 *   schema: string,
 *   total: number,
 *   byStatus: Record<string, number>,
 *   byType: Record<string, number>,
 *   verified: number,
 *   terminal: number,
 *   unverified: number,
 *   candidate: number,
 *   quarantined: number,
 *   multiProject: boolean,
 *   projectCount: number,
 *   projects: Array<{projectId: string, count: number, verified: number}>,
 *   projectsOmitted: number,
 *   branch: string|null,
 *   maxFacts: number,
 *   headroom: number,
 *   nearLimit: boolean,
 *   errors: string[],
 * }}
 */
export function summarizeFactRegistry(factsSource, options = {}) {
  const branch = normalizeBranch(options.branch)
  const maxFacts = Number.isSafeInteger(options.maxFacts) && options.maxFacts > 0
    ? options.maxFacts
    : MAX_FACTS
  const ratio = Number.isFinite(options.nearLimitRatio)
    && options.nearLimitRatio > 0
    && options.nearLimitRatio <= 1
    ? options.nearLimitRatio
    : DEFAULT_NEAR_LIMIT_RATIO

  const byStatus = {}
  for (const status of FACT_STATUSES) byStatus[status] = 0
  const byType = {}
  for (const type of FACT_TYPES) byType[type] = 0

  const projects = new Map()
  let total = 0
  const collected = collectFactRecords(factsSource)
  const records = collected.records
  const errors = collected.errors
  let malformed = collected.malformed

  for (const record of records) {
    const factId = typeof record.factId === 'string' ? record.factId.trim().toLowerCase() : ''
    const status = typeof record.status === 'string' ? record.status : ''
    const type = typeof record.type === 'string' ? record.type : ''
    if (!isFactId(factId) || !FACT_STATUSES.includes(status) || !FACT_TYPES.includes(type)) {
      malformed += 1
      continue
    }
    total += 1
    byStatus[status] += 1
    byType[type] += 1
    const projectId = projectIdOf(record)
    if (projectId) {
      const row = projects.get(projectId) ?? { projectId, count: 0, verified: 0 }
      row.count += 1
      if (status === 'verified') row.verified += 1
      projects.set(projectId, row)
    }
  }

  if (malformed > 0) {
    errors.push(`ignored ${malformed} malformed fact record(s)`)
  }

  const projectRows = [...projects.values()]
    .sort((left, right) => right.count - left.count
      || (left.projectId < right.projectId ? -1 : left.projectId > right.projectId ? 1 : 0))
  const reportedProjects = projectRows.slice(0, MAX_REPORTED_PROJECTS)
  const projectCount = projectRows.length
  const omitted = Math.max(0, projectCount - reportedProjects.length)

  const verified = byStatus.verified
  const terminal = TERMINAL_FACT_STATUSES.reduce((sum, status) => sum + byStatus[status], 0)
  const nearLimit = total >= Math.ceil(maxFacts * ratio)

  return {
    schema: FACT_STATS_SCHEMA,
    total,
    byStatus,
    byType,
    verified,
    terminal,
    unverified: byStatus.unverified,
    candidate: byStatus.candidate,
    quarantined: byStatus.quarantined,
    multiProject: projectCount > 1,
    projectCount,
    projects: reportedProjects,
    projectsOmitted: omitted,
    branch,
    maxFacts,
    headroom: Math.max(0, maxFacts - total),
    nearLimit,
    errors: errors.slice(0, MAX_REPORT_ERRORS),
  }
}

/** Fresh zero shape; callers may mutate the returned statuses object. */
function zeroSeedSummary() {
  return { tracked: 0, updatedAt: null, statuses: {} }
}

/**
 * Summarise the locally tracked seeded documents for one bank.
 *
 * Reads only the seed-state bookkeeping (`tracked`, `updatedAt`,
 * `statusAtSeed` counts); it never reads fact records or claims, and it is not a
 * proof that those documents still exist in Hindsight — only that this plugin
 * last recorded them. Missing/corrupt/unreadable state and an invalid bank id
 * return the same zero shape instead of throwing.
 *
 * @param {object|null|undefined} state full state from `readSeedState` or a bank state `{entries,updatedAt}`
 * @param {string} [bankId]
 * @returns {{tracked: number, updatedAt: string|null, statuses: Record<string, number>}}
 */
export function summarizeSeedStateForBank(state, bankId) {
  try {
    if (!isPlainObject(state)) return zeroSeedSummary()
    let bank = null
    if (isPlainObject(state.entries) || Array.isArray(state.entries)) {
      bank = state
    } else if (typeof bankId === 'string' && bankId.trim() !== '') {
      bank = getBankState(state, bankId)
    } else {
      return zeroSeedSummary()
    }
    const rawEntries = bank?.entries
    const entries = Array.isArray(rawEntries)
      ? rawEntries
      : isPlainObject(rawEntries) ? Object.values(rawEntries) : []
    if (entries.length === 0) return zeroSeedSummary()
    const statuses = {}
    for (const status of FACT_STATUSES) statuses[status] = 0
    let tracked = 0
    for (const entry of entries) {
      if (!isPlainObject(entry)) continue
      tracked += 1
      const status = typeof entry.statusAtSeed === 'string' && FACT_STATUSES.includes(entry.statusAtSeed)
        ? entry.statusAtSeed
        : 'unknown'
      statuses[status] = (statuses[status] ?? 0) + 1
    }
    if (tracked === 0) return zeroSeedSummary()
    const stamp = typeof bank.updatedAt === 'string' && !Number.isNaN(Date.parse(bank.updatedAt))
      ? new Date(Date.parse(bank.updatedAt)).toISOString()
      : null
    return { tracked, updatedAt: stamp, statuses }
  } catch {
    return { ...ZERO_SEED_STATE }
  }
}

function formatProjectRow(row) {
  return `${row.projectId} ${row.count} (${row.verified} verified)`
}

/**
 * Render `summarizeFactRegistry()` output as bounded, claim-free human text.
 *
 * Lines are stable for the same stats object: totals/headroom, the status mix
 * (verified/candidate/unverified/quarantined/terminal), non-zero types, project
 * spread, branch, then an optional near-limit warning and errors. No fact
 * claims, evidence, paths or seeds are included; the caller may append a seed
 * line.
 *
 * @param {object} stats value returned by `summarizeFactRegistry`
 * @returns {string}
 */
export function formatFactRegistryStats(stats) {
  if (!isPlainObject(stats)) return 'Fact registry stats: unavailable.'
  const total = Number.isSafeInteger(stats.total) ? stats.total : 0
  const maxFacts = Number.isSafeInteger(stats.maxFacts) ? stats.maxFacts : MAX_FACTS
  const headroom = Number.isSafeInteger(stats.headroom) ? stats.headroom : Math.max(0, maxFacts - total)
  const usedPercent = maxFacts > 0 ? Math.round((total / maxFacts) * 1000) / 10 : 0
  const byStatus = isPlainObject(stats.byStatus) ? stats.byStatus : {}
  const byType = isPlainObject(stats.byType) ? stats.byType : {}
  const terminal = Number.isSafeInteger(stats.terminal) ? stats.terminal : 0
  const superseded = byStatus.superseded ?? 0
  const invalidated = byStatus.invalidated ?? 0

  const lines = [
    `Fact registry: ${total}/${maxFacts} facts (${usedPercent}% used) · headroom ${headroom}`,
    `statuses: verified ${stats.verified ?? 0} · candidate ${stats.candidate ?? 0}` +
      ` · unverified ${stats.unverified ?? 0} · quarantined ${stats.quarantined ?? 0}` +
      ` · terminal ${terminal} (superseded ${superseded}, invalidated ${invalidated})`,
  ]

  const typeParts = FACT_TYPES
    .filter((type) => (byType[type] ?? 0) > 0)
    .map((type) => `${type} ${byType[type]}`)
  lines.push(`types: ${typeParts.length > 0 ? typeParts.join(' · ') : 'none'}`)

  const projectCount = Number.isSafeInteger(stats.projectCount) ? stats.projectCount : 0
  if (projectCount === 0) {
    lines.push('projects: none')
  } else {
    const rows = Array.isArray(stats.projects) ? stats.projects : []
    const omitted = Number.isSafeInteger(stats.projectsOmitted) ? stats.projectsOmitted : 0
    const omittedText = omitted > 0 ? ` · …+${omitted} omitted` : ''
    lines.push(`projects: ${projectCount} total · ${rows.map(formatProjectRow).join(' · ')}${omittedText}`)
  }

  lines.push(`branch: ${typeof stats.branch === 'string' && stats.branch ? stats.branch : '(unknown)'}`)
  if (stats.nearLimit === true) {
    lines.push(`warning: registry is near its ${maxFacts}-fact limit; prune, supersede or invalidate facts before adds fail.`)
  }
  if (Array.isArray(stats.errors) && stats.errors.length > 0) {
    lines.push(`errors: ${stats.errors.slice(0, MAX_REPORT_ERRORS).join('; ')}`)
  }
  return lines.join('\n')
}

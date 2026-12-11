/**
 * P1/P2 acceptance gates for the Hindsight memory protocol.
 *
 * The A/B harness can measure anything; the protocol is what decides whether
 * memory ships. A completed report is only evidence if it is read against a
 * preregistered table, and every row in `eval/ab.mjs` can look acceptable while
 * a specific failure mode is already present:
 *
 *  - a mean success improvement hides the minority of tasks the memory arm
 *    broke (that is why P1/P2 read MIDR — memory-induced degradation rate — and
 *    not just the paired mean);
 *  - a point estimate of "no worse" is not non-inferiority: P1 needs the 95%
 *    task-cluster bootstrap *lower bound* of the success difference;
 *  - a bigger context can buy success while costing more per solved node, so P2
 *    requires an explicit cost-per-solved reduction (vs unbounded A3) and a
 *    controlled ratio (vs truncation A3-T);
 *  - pooling all tasks can bury a regression on the two categories that hide
 *    it (`stale-trap`, `no-memory`; `eval/categories.mjs`), so P2 checks the
 *    per-category MIDR and fails (never silently passes) when coverage is
 *    missing or tasks are uncategorized;
 *  - a report without `completeness.ok` or without a frozen bank fingerprint may
 *    be comparing arms measured at different times/against different memory,
 *    so integrity is a gate of its own.
 *
 * `decide()` turns both gates into one protocol decision:
 *   rollback — a MIDR check is above its ceiling: memory actively harms tasks;
 *   promote  — P1 passed and P2 passed all checks;
 *   opt-in   — anything else (a missing gate, a failed non-MIDR check, or an
 *              unverifiable MIDR): keep the feature opt-in and name the
 *              failing checks instead of shipping.
 *
 * Everything here is pure and deterministic. The module never writes to the
 * console: `main()` is the CLI entry point (guarded by `import.meta.url`) and
 * it is the only place that owns stdout/stderr and exit codes.
 *
 * Report shape consumed here (see `eval/README.md` → "Report shape"):
 *   report.rows[], report.tasks[], report.metrics[arm], report.completeness,
 *   report.bank / report.fingerprint, report.prices, report.experiment.costUnit.
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { RISK_CATEGORIES, categoryOf, normalizeCategory } from './categories.mjs'
import { memoryValue, pairedComparison } from './stats.mjs'

/**
 * Preregistered thresholds. They are defaults, not truths: change them only by
 * passing `options` to the evaluators (or the matching CLI flag), and record the
 * change with the decision. `seed`/`bootstraps` must stay identical to the ones
 * the report was produced with, otherwise the bootstrap interval is not the one
 * the experiment preregistered.
 */
export const DEFAULT_GATE_OPTIONS = Object.freeze({
  midrThreshold: 0.05,
  nonInferiorityMargin: 0.02,
  attemptsAlpha: 0.05,
  costReduction: 0.15,
  costRatioCeiling: 1.05,
  categoryMidrThreshold: 0.05,
  seed: 20260101,
  bootstraps: 4000,
})

/** Arm names of the P1/P2 matrix (`eval/arms.example.json`). */
export const GATE_ARMS = Object.freeze({
  noMemory: 'A0',
  baseline: 'A1',
  pages: 'A3',
  truncate: 'A3-T',
  view: 'A3-V',
})

export const P1_PRIMARY = `${GATE_ARMS.pages}:${GATE_ARMS.baseline}`
export const P2_PRIMARY = `${GATE_ARMS.view}:${GATE_ARMS.truncate}`
export const P2_SECONDARY = `${GATE_ARMS.view}:${GATE_ARMS.pages}`

/**
 * Arm names in a report that the gate matrix does not judge.
 *
 * `A3-U`, `A3-R` and `A3-H` are exploratory: they run beside the pinned arms and
 * are reported, not gated. Naming them in the output keeps an operator from
 * reading a missing gate as a passing one.
 *
 * @param {object|null} report
 * @returns {string[]}
 */
export function ungatedArms(report) {
  if (!report || typeof report !== 'object') return []
  const gated = new Set(Object.values(GATE_ARMS))
  const names = []
  for (const arm of Array.isArray(report.arms) ? report.arms : []) {
    const name = typeof arm?.arm === 'string' ? arm.arm : null
    if (name && !gated.has(name) && !names.includes(name)) names.push(name)
  }
  return names
}

const CHECK_ALPHA = 0.05
const PRICE_KEYS = Object.freeze(['inputPerMTok', 'outputPerMTok', 'cacheReadPerMTok', 'cacheWritePerMTok'])

// ---------------------------------------------------------------------------
// Small helpers (formatting / validation / row access)
// ---------------------------------------------------------------------------

function errorMessage(error) {
  return error && error.message ? error.message : String(error)
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

function assertGateReport(report, label) {
  if (report === null || typeof report !== 'object' || Array.isArray(report)) {
    throw new TypeError(`${label} must be a report object (got ${report === null ? 'null' : Array.isArray(report) ? 'array' : typeof report})`)
  }
}

function truncateText(value, limit) {
  const text = String(value ?? '')
  return text.length > limit ? `${text.slice(0, limit)}...` : text
}

function formatRate(value) {
  return isFiniteNumber(value) ? `${(value * 100).toFixed(1)}%` : 'n/a'
}

function formatSignedRate(value) {
  if (!isFiniteNumber(value)) return 'n/a'
  const points = value * 100
  return `${points >= 0 ? '+' : ''}${points.toFixed(1)}pp`
}

function formatSignedNumber(value) {
  if (!isFiniteNumber(value)) return 'n/a'
  return `${value >= 0 ? '+' : ''}${value.toFixed(2)}`
}

function formatPValue(value) {
  return isFiniteNumber(value) ? value.toFixed(4) : 'n/a'
}

function formatCost(value) {
  if (!isFiniteNumber(value)) return 'n/a'
  const absolute = Math.abs(value)
  if (absolute >= 1000) return value.toFixed(0)
  if (absolute >= 1) return value.toFixed(2)
  return value.toFixed(4)
}

function shortHash(value) {
  return typeof value === 'string' && value.length > 16 ? `${value.slice(0, 12)}…` : String(value ?? 'n/a')
}

/** One attempt row as `stats.mjs` expects it (everything else is ignored). */
function isUsableRow(row) {
  return (
    row !== null &&
    typeof row === 'object' &&
    !Array.isArray(row) &&
    typeof row.taskId === 'string' &&
    row.taskId !== '' &&
    typeof row.arm === 'string' &&
    row.arm !== '' &&
    Number.isInteger(row.repeat) &&
    row.repeat >= 0 &&
    Number.isInteger(row.attempt) &&
    row.attempt >= 1 &&
    typeof row.passed === 'boolean'
  )
}

function usableRows(rows) {
  return Array.isArray(rows) ? rows.filter(isUsableRow) : []
}

/** Normalized per-million-token prices from a report, or null (token proxy). */
function pricesOf(report) {
  const prices = report && typeof report === 'object' ? report.prices : null
  if (!prices || typeof prices !== 'object' || Array.isArray(prices)) return null
  return PRICE_KEYS.every((key) => isFiniteNumber(prices[key])) ? prices : null
}

/** Cost unit label recorded by the experiment, for human-readable details. */
function costUnitOf(report) {
  const experiment = report && typeof report === 'object' ? report.experiment : null
  const unit = experiment && typeof experiment === 'object' ? experiment.costUnit : null
  if (typeof unit === 'string' && unit.trim()) {
    const lowered = unit.toLowerCase()
    if (lowered.includes('usd')) return 'USD'
    if (lowered.includes('token')) return 'tokens'
    return unit.trim()
  }
  return pricesOf(report) ? 'USD' : 'cost units'
}

/** The frozen bank fingerprint recorded by the run, if any. */
function fingerprintOf(report) {
  if (!report || typeof report !== 'object') return null
  if (typeof report.fingerprint === 'string' && report.fingerprint.trim()) return report.fingerprint
  const bank = report.bank && typeof report.bank === 'object' && !Array.isArray(report.bank) ? report.bank : null
  if (bank && typeof bank.fingerprint === 'string' && bank.fingerprint.trim()) return bank.fingerprint
  return null
}

function completenessOkOf(report) {
  return Boolean(
    report &&
      typeof report === 'object' &&
      report.completeness &&
      typeof report.completeness === 'object' &&
      report.completeness.ok === true,
  )
}

function checkResult(id, label, passed, detail, observed = null, threshold = null) {
  return { id, label, passed: passed === true, detail, observed, threshold }
}

function meanDiffOf(metric) {
  if (!metric || typeof metric !== 'object') return null
  const value = isFiniteNumber(metric.meanDiff) ? metric.meanDiff : metric.mean
  return isFiniteNumber(value) ? value : null
}

function ciLowOf(metric) {
  return metric && typeof metric === 'object' && isFiniteNumber(metric.ciLow) ? metric.ciLow : null
}

function ciHighOf(metric) {
  return metric && typeof metric === 'object' && isFiniteNumber(metric.ciHigh) ? metric.ciHigh : null
}

function pValueOf(metric) {
  return metric && typeof metric === 'object' && isFiniteNumber(metric.pValue) ? metric.pValue : null
}

/**
 * Paired metric object with a `mean` alias. `stats.pairedComparison` names the
 * point estimate `meanDiff`; the gate table (and `formatGates`) also speaks of
 * the paired "mean", so both spellings work on the returned result.
 */
function metricWithMean(metric) {
  if (!metric || typeof metric !== 'object') return null
  return { ...metric, mean: meanDiffOf(metric) }
}

/** A MIDR check id starts with the MIDR concept: used by the rollback rule. */
function isMidrCheck(check) {
  return Boolean(check && typeof check.id === 'string' && check.id.includes('midr'))
}

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

const RATE_OPTIONS = Object.freeze([
  ['midrThreshold', true],
  ['nonInferiorityMargin', true],
  ['attemptsAlpha', false],
  ['costReduction', true],
  ['categoryMidrThreshold', true],
])

function normalizeRateOption(options, label, key, inclusive) {
  if (!Object.prototype.hasOwnProperty.call(options, key)) return null
  const value = options[key]
  if (value === undefined || value === null) return null
  const inRange =
    isFiniteNumber(value) && value >= 0 && value <= 1 && (inclusive ? true : value > 0 && value < 1)
  if (!inRange) {
    throw new TypeError(
      `${label}.${key} must be a ${inclusive ? 'rate in [0, 1]' : 'rate in (0, 1)'} (got ${JSON.stringify(value)})`,
    )
  }
  return value
}

/**
 * Merge caller options over `DEFAULT_GATE_OPTIONS`, validating every value.
 * Unknown keys are ignored (forward compatibility with newer report options).
 */
export function normalizeGateOptions(options = {}, label = 'options') {
  if (options === null || options === undefined) return { ...DEFAULT_GATE_OPTIONS }
  if (typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError(`${label} must be an object (got ${Array.isArray(options) ? 'array' : typeof options})`)
  }
  const normalized = { ...DEFAULT_GATE_OPTIONS }
  for (const [key, inclusive] of RATE_OPTIONS) {
    const value = normalizeRateOption(options, label, key, inclusive)
    if (value !== null) normalized[key] = value
  }
  if (Object.prototype.hasOwnProperty.call(options, 'costRatioCeiling')) {
    const value = options.costRatioCeiling
    if (value !== undefined && value !== null) {
      if (!isFiniteNumber(value) || value < 0) {
        throw new TypeError(`${label}.costRatioCeiling must be a finite number >= 0 (got ${JSON.stringify(value)})`)
      }
      normalized.costRatioCeiling = value
    }
  }
  if (Object.prototype.hasOwnProperty.call(options, 'seed')) {
    const value = options.seed
    if (value !== undefined && value !== null) {
      if (!isFiniteNumber(value)) {
        throw new TypeError(`${label}.seed must be a finite number (got ${JSON.stringify(value)})`)
      }
      normalized.seed = value >>> 0
    }
  }
  if (Object.prototype.hasOwnProperty.call(options, 'bootstraps')) {
    const value = options.bootstraps
    if (value !== undefined && value !== null) {
      if (!Number.isInteger(value) || value < 1) {
        throw new TypeError(`${label}.bootstraps must be an integer >= 1 (got ${JSON.stringify(value)})`)
      }
      normalized.bootstraps = value
    }
  }
  return normalized
}

// ---------------------------------------------------------------------------
// Report access helpers
// ---------------------------------------------------------------------------

/** Attempt rows of one arm; [] when the report has no rows for it. */
export function rowsForArm(report, arm) {
  assertGateReport(report, 'rowsForArm: report')
  if (typeof arm !== 'string' || !Array.isArray(report.rows)) return []
  return report.rows.filter((row) => row && typeof row === 'object' && row.arm === arm)
}

/** A finite numeric metric from `report.metrics[arm][key]`, else null. */
export function metricOf(report, arm, key) {
  assertGateReport(report, 'metricOf: report')
  const metrics = report.metrics
  if (!metrics || typeof metrics !== 'object' || Array.isArray(metrics)) return null
  const armMetrics = metrics[arm]
  if (!armMetrics || typeof armMetrics !== 'object' || Array.isArray(armMetrics)) return null
  const value = armMetrics[key]
  return isFiniteNumber(value) ? value : null
}

/** taskId → task object from `report.tasks` (tolerant of strings/missing). */
export function tasksById(report) {
  assertGateReport(report, 'tasksById: report')
  const map = new Map()
  if (!Array.isArray(report.tasks)) return map
  for (const task of report.tasks) {
    if (typeof task === 'string' && task) {
      map.set(task, { id: task })
    } else if (task && typeof task === 'object' && !Array.isArray(task) && typeof task.id === 'string' && task.id) {
      map.set(task.id, task)
    }
  }
  return map
}

/**
 * Attempt rows whose task declares the given canonical category. Rows for tasks
 * missing from `report.tasks` and tasks with an unknown/missing category are
 * excluded — a caller that needs category coverage must check that separately
 * (`evaluateP2` fails promotion instead of silently reading an empty slice).
 */
export function rowsForCategory(report, category) {
  assertGateReport(report, 'rowsForCategory: report')
  const wanted = normalizeCategory(category)
  if (wanted === null || !Array.isArray(report.rows)) return []
  const tasks = tasksById(report)
  return report.rows.filter((row) => {
    if (!row || typeof row !== 'object' || typeof row.taskId !== 'string') return false
    const task = tasks.get(row.taskId)
    return task !== undefined && categoryOf(task) === wanted
  })
}

// ---------------------------------------------------------------------------
// MIDR
// ---------------------------------------------------------------------------

function unavailableMidr(baseline, treatment, reason) {
  return { baseline, treatment, midr: null, tasks: 0, regressedTaskIds: [], available: false, reason }
}

/**
 * MIDR of `treatment` against `baseline` over the given attempt rows.
 *
 * MIDR is the share of shared tasks where the treatment solved strictly less
 * often than the baseline (`stats.memoryValue(...).arms[].midr`). It is reported
 * with the exact regressed task ids so a reader can inspect the tasks memory
 * broke instead of trusting an aggregate.
 *
 * Never throws for a malformed report slice: missing arms, no shared tasks or
 * rows that fail the row shape return `available: false` with a `reason`, which
 * every caller turns into a *failed* check (an unverifiable MIDR is not zero).
 *
 * @param {object[]} rows attempt rows; may mix arms (the baseline arm must be
 *   present among them)
 * @param {string} baseline baseline arm name (P1/P2 use `A1` or `A3`)
 * @param {string} treatment memory arm name (`A3` or `A3-V`)
 * @param {object} [options] accepted for symmetry with the gate evaluators; the
 *   MIDR computation itself has no tunable threshold
 */
export function midrAgainst(rows, baseline, treatment, options = {}) {
  if (!Array.isArray(rows)) throw new TypeError('midrAgainst requires an array of attempt rows')
  void options
  const usable = usableRows(rows)
  const armNames = new Set(usable.map((row) => row.arm))
  if (!armNames.has(baseline)) return unavailableMidr(baseline, treatment, `${baseline} baseline rows unavailable`)
  if (!armNames.has(treatment)) return unavailableMidr(baseline, treatment, `${treatment} treatment rows unavailable`)
  try {
    const value = memoryValue(usable, { baseline })
    const arm = Array.isArray(value.arms) ? value.arms.find((entry) => entry.arm === treatment) : undefined
    if (!arm) {
      return unavailableMidr(baseline, treatment, `no shared tasks between ${baseline} and ${treatment}`)
    }
    return {
      baseline,
      treatment,
      midr: isFiniteNumber(arm.midr) ? arm.midr : null,
      tasks: Number.isInteger(arm.tasks) ? arm.tasks : 0,
      regressedTaskIds: Array.isArray(arm.regressedTaskIds) ? [...arm.regressedTaskIds] : [],
      available: isFiniteNumber(arm.midr),
      reason: null,
    }
  } catch (error) {
    return unavailableMidr(baseline, treatment, `MIDR computation failed: ${errorMessage(error)}`)
  }
}

function midrCheck({ id, label, result, threshold }) {
  if (!result || result.available !== true) {
    const reason = result && result.reason ? result.reason : 'unknown reason'
    return checkResult(id, label, false, `${label}: unavailable (${reason})`, null, threshold)
  }
  const regressed = Array.isArray(result.regressedTaskIds) ? result.regressedTaskIds : []
  const shown = regressed.slice(0, 8)
  const more = regressed.length > shown.length ? `, +${regressed.length - shown.length} more` : ''
  const detail =
    `${label} = ${formatRate(result.midr)} ` +
    `(${regressed.length}/${result.tasks} shared task(s) regressed${shown.length > 0 ? `: ${shown.join(', ')}${more}` : ''}) ` +
    `· ceiling ${formatRate(threshold)}`
  const passed = isFiniteNumber(result.midr) && result.midr <= threshold
  return checkResult(id, label, passed, detail, result.midr, threshold)
}

// ---------------------------------------------------------------------------
// Paired comparison plumbing
// ---------------------------------------------------------------------------

function pairedOutcome(rowsBaseline, rowsTreatment, options, report, { baseline, treatment }) {
  const missing = []
  if (rowsBaseline.length === 0) missing.push(`${baseline} baseline rows unavailable`)
  if (rowsTreatment.length === 0) missing.push(`${treatment} treatment rows unavailable`)
  if (missing.length > 0) return { comparison: null, reason: missing.join('; ') }
  try {
    const comparison = pairedComparison(rowsBaseline, rowsTreatment, {
      seed: options.seed,
      bootstraps: options.bootstraps,
      alpha: CHECK_ALPHA,
      prices: pricesOf(report),
    })
    return { comparison, reason: null }
  } catch (error) {
    return { comparison: null, reason: `paired comparison failed: ${errorMessage(error)}` }
  }
}

function successCheck({ id, label, paired, options, baseline, treatment, mode }) {
  const metric = paired.comparison && paired.comparison.metrics ? paired.comparison.metrics.success : null
  if (!metric) {
    return checkResult(
      id,
      label,
      false,
      `success difference ${treatment} - ${baseline} unavailable (${paired.reason ?? 'no paired success values'})`,
      null,
      -options.nonInferiorityMargin,
    )
  }
  const mean = meanDiffOf(metric)
  const low = ciLowOf(metric)
  const high = ciHighOf(metric)
  const pValue = pValueOf(metric)
  const observed = mode === 'ci' ? low : mean
  const limit = -options.nonInferiorityMargin
  const passed = isFiniteNumber(observed) && observed >= limit
  const comparator = mode === 'ci' ? '95% CI low' : 'mean'
  const detail =
    `success difference ${treatment} - ${baseline} = ${formatSignedRate(mean)} ` +
    `[${formatSignedRate(low)}, ${formatSignedRate(high)}] 95% CI ` +
    `(n=${metric.n}, p=${formatPValue(pValue)}) · ${comparator} must be >= ${formatSignedRate(limit)}`
  return checkResult(id, label, passed, detail, observed, limit)
}

// ---------------------------------------------------------------------------
// P1
// ---------------------------------------------------------------------------

function attemptsImprovedCheck({ paired, attemptsMetric, options }) {
  if (!attemptsMetric) {
    return checkResult(
      'p1-attempts-improved',
      `attempts to success improved vs ${GATE_ARMS.baseline}`,
      false,
      `attempts difference ${GATE_ARMS.pages} - ${GATE_ARMS.baseline} unavailable (${paired.reason ?? 'no paired attempts values'})`,
      null,
      0,
    )
  }
  const mean = meanDiffOf(attemptsMetric)
  const pValue = pValueOf(attemptsMetric)
  const passed = mean !== null && mean < 0 && pValue !== null && pValue < options.attemptsAlpha
  const detail =
    `attempts difference ${GATE_ARMS.pages} - ${GATE_ARMS.baseline} = ${formatSignedNumber(mean)} ` +
    `(p=${formatPValue(pValue)}, n=${attemptsMetric.n}) · need mean < 0 and p < ${options.attemptsAlpha}`
  return checkResult(
    'p1-attempts-improved',
    `attempts to success improved vs ${GATE_ARMS.baseline}`,
    passed,
    detail,
    mean,
    0,
  )
}

function integrityCheck(id, report, label, { requireVerified = false } = {}) {
  const problems = []
  if (!completenessOkOf(report)) {
    const completeness = report.completeness
    const list =
      completeness && typeof completeness === 'object' && Array.isArray(completeness.problems)
        ? completeness.problems
        : []
    const first = list.length > 0 ? ` (first: ${truncateText(list[0], 120)})` : ''
    problems.push(`completeness.ok is not true${list.length > 0 ? ` — ${list.length} problem(s)${first}` : ''}`)
  }
  const fingerprint = fingerprintOf(report)
  if (fingerprint === null) {
    problems.push('no frozen bank fingerprint recorded (report.fingerprint / report.bank.fingerprint)')
  }
  const bank = report.bank && typeof report.bank === 'object' && !Array.isArray(report.bank) ? report.bank : null
  const notes = []
  if (bank && typeof bank.bankId === 'string' && bank.bankId) notes.push(`bank ${bank.bankId}`)
  if (bank && typeof bank.verified === 'boolean') {
    if (bank.verified) {
      notes.push('verified true')
    } else if (requireVerified) {
      // P1 only needs the frozen bank record; P2 additionally requires the run
      // to have verified it (--verify-fingerprint), so a capture-only
      // fingerprint cannot back the injection-view decision.
      problems.push('bank fingerprint was captured but not verified in-run (P2 requires --verify-fingerprint)')
    } else {
      notes.push('captured (not verified)')
    }
  }
  const passed = problems.length === 0
  const detail = passed
    ? `completeness ok · fingerprint ${shortHash(fingerprint)}${notes.length > 0 ? ` · ${notes.join(' · ')}` : ''}`
    : problems.join('; ')
  return checkResult(id, label, passed, detail, null, null)
}

function costRecordedCheck(report) {
  const unit = costUnitOf(report)
  const pages = metricOf(report, GATE_ARMS.pages, 'costPerSolved')
  const baseline = metricOf(report, GATE_ARMS.baseline, 'costPerSolved')
  const missing = []
  if (pages === null) missing.push(`${GATE_ARMS.pages} cost per solved node is null (no solved run or no cost data)`)
  if (baseline === null) missing.push(`${GATE_ARMS.baseline} cost per solved node is null (no solved run or no cost data)`)
  const passed = missing.length === 0
  const detail = passed
    ? `cost per solved node (${unit}): ${GATE_ARMS.pages} = ${formatCost(pages)} · ${GATE_ARMS.baseline} = ${formatCost(baseline)} · recorded for both arms`
    : `cost per solved node not recorded: ${missing.join('; ')}`
  return checkResult('p1-cost-recorded', 'cost per solved node recorded for both arms', passed, detail)
}

/**
 * Evaluate the P1 gate (memory source: `A3` pages vs `A1` handwritten
 * conventions) over a completed report.
 *
 * Every check is answered from report fields; a missing/malformed field fails
 * the check with a reason, it never throws (only a non-object report does).
 *
 * @param {object} report JSON report from `node eval/ab.mjs --report <file>`
 * @param {object} [options] overrides for `DEFAULT_GATE_OPTIONS`
 * @returns {object} gate result; see `eval/README.md` and the module header
 */
export function evaluateP1(report, options = {}) {
  assertGateReport(report, 'evaluateP1: report')
  const opts = normalizeGateOptions(options, 'evaluateP1: options')

  const allRows = usableRows(Array.isArray(report.rows) ? report.rows : [])
  const baselineRows = usableRows(rowsForArm(report, GATE_ARMS.baseline))
  const treatmentRows = usableRows(rowsForArm(report, GATE_ARMS.pages))

  const midr = midrAgainst(allRows, GATE_ARMS.baseline, GATE_ARMS.pages, opts)
  const paired = pairedOutcome(baselineRows, treatmentRows, opts, report, {
    baseline: GATE_ARMS.baseline,
    treatment: GATE_ARMS.pages,
  })
  const comparison = paired.comparison
  const successMetric = comparison && comparison.metrics ? comparison.metrics.success : null
  const attemptsMetric = comparison && comparison.metrics ? comparison.metrics.attempts : null

  const checks = [
    midrCheck({
      id: 'p1-midr',
      label: `MIDR(${GATE_ARMS.pages} | ${GATE_ARMS.baseline}) at or below the ceiling`,
      result: midr,
      threshold: opts.midrThreshold,
    }),
    successCheck({
      id: 'p1-success-noninferiority',
      label: `success non-inferiority (${GATE_ARMS.pages} - ${GATE_ARMS.baseline})`,
      paired,
      options: opts,
      baseline: GATE_ARMS.baseline,
      treatment: GATE_ARMS.pages,
      mode: 'ci',
    }),
    attemptsImprovedCheck({ paired, attemptsMetric, options: opts }),
    costRecordedCheck(report),
    integrityCheck('p1-integrity', report, 'experiment integrity (completeness + frozen bank)'),
  ]

  const problems = checks.filter((check) => !check.passed).map((check) => `${check.id}: ${check.detail}`)
  const verdict = problems.length === 0 ? 'pass' : 'fail'
  const fingerprint = fingerprintOf(report)
  return {
    gate: 'P1',
    primary: P1_PRIMARY,
    checks,
    metrics: {
      success: metricWithMean(successMetric),
      attempts: metricWithMean(attemptsMetric),
      cost: metricWithMean(comparison && comparison.metrics ? comparison.metrics.costPerSolved : null),
    },
    midr: { vsA1: midr },
    completeness: completenessOkOf(report),
    fingerprint,
    verdict,
    recommendation: verdict === 'pass' ? 'proceed-to-P2' : 'stop',
    problems,
  }
}

// ---------------------------------------------------------------------------
// P2
// ---------------------------------------------------------------------------

function categoryMidrForCategory({ reportTasks, viewRows, baselineRows, category, options }) {
  const taskIds = new Set()
  for (const [id, task] of reportTasks) {
    if (categoryOf(task) === category) taskIds.add(id)
  }
  if (taskIds.size === 0) {
    return {
      category,
      tasks: 0,
      result: unavailableMidr(GATE_ARMS.baseline, GATE_ARMS.view, `no task in category ${category}`),
    }
  }
  const treatment = viewRows.filter((row) => taskIds.has(row.taskId))
  const baseline = baselineRows.filter((row) => taskIds.has(row.taskId))
  const result = midrAgainst([...baseline, ...treatment], GATE_ARMS.baseline, GATE_ARMS.view, options)
  return { category, tasks: taskIds.size, result }
}

function categoryMidrCheck({ report, viewRows, baselineRows, options }) {
  const reportTasks = tasksById(report)
  const failures = []
  const uncategorized = []
  for (const [id, task] of reportTasks) {
    if (categoryOf(task) === null) uncategorized.push(id)
  }
  if (uncategorized.length > 0) {
    const shown = uncategorized.slice(0, 6)
    const more = uncategorized.length > shown.length ? `, +${uncategorized.length - shown.length} more` : ''
    failures.push(`uncategorized task(s): ${shown.join(', ')}${more} (their MIDR cannot be attributed)`)
  }
  const byCategory = {}
  let observed = null
  const parts = []
  for (const category of RISK_CATEGORIES) {
    const entry = categoryMidrForCategory({ reportTasks, viewRows, baselineRows, category, options })
    byCategory[category] = entry.result
    const result = entry.result
    if (result.available === true) {
      const regressed = Array.isArray(result.regressedTaskIds) ? result.regressedTaskIds : []
      parts.push(`${category} ${formatRate(result.midr)} (${regressed.length}/${result.tasks})`)
      observed = observed === null ? result.midr : Math.max(observed, result.midr)
      if (!(isFiniteNumber(result.midr) && result.midr <= options.categoryMidrThreshold)) {
        const shown = regressed.slice(0, 6)
        const more = regressed.length > shown.length ? `, +${regressed.length - shown.length} more` : ''
        failures.push(
          `${category}: MIDR ${formatRate(result.midr)} > ceiling ${formatRate(options.categoryMidrThreshold)}` +
            `${shown.length > 0 ? ` (regressed: ${shown.join(', ')}${more})` : ''}`,
        )
      }
    } else {
      parts.push(`${category} unavailable`)
      failures.push(`${category}: ${result.reason ?? 'MIDR unavailable'}`)
    }
  }
  const passed = failures.length === 0
  const detail = passed
    ? `per-category MIDR vs ${GATE_ARMS.baseline}: ${parts.join(' · ')} · ceiling ${formatRate(options.categoryMidrThreshold)}`
    : `per-category MIDR vs ${GATE_ARMS.baseline} FAILED: ${failures.join('; ')} · ceiling ${formatRate(options.categoryMidrThreshold)}`
  return {
    check: checkResult(
      'p2-midr-risk-categories',
      `per-category MIDR on risk categories (${RISK_CATEGORIES.join(', ')})`,
      passed,
      detail,
      observed,
      options.categoryMidrThreshold,
    ),
    byCategory,
  }
}

function p2AttemptsCheck(report) {
  const view = metricOf(report, GATE_ARMS.view, 'attemptsToSuccessMean')
  const truncate = metricOf(report, GATE_ARMS.truncate, 'attemptsToSuccessMean')
  const pages = metricOf(report, GATE_ARMS.pages, 'attemptsToSuccessMean')
  const missing = []
  for (const [arm, value] of [
    [GATE_ARMS.view, view],
    [GATE_ARMS.truncate, truncate],
    [GATE_ARMS.pages, pages],
  ]) {
    if (value === null) missing.push(`${arm} attempts to success is null (no solved run)`)
  }
  const passed =
    missing.length === 0 && view < truncate && view <= pages
  const detail = passed
    ? `attempts to success: ${GATE_ARMS.view} = ${formatCost(view)} < ${GATE_ARMS.truncate} = ${formatCost(truncate)} and <= ${GATE_ARMS.pages} = ${formatCost(pages)}`
    : missing.length > 0
      ? `attempts to success unavailable: ${missing.join('; ')}`
      : `attempts to success: ${GATE_ARMS.view} = ${formatCost(view)} · ${GATE_ARMS.truncate} = ${formatCost(truncate)} · ${GATE_ARMS.pages} = ${formatCost(pages)} · need ${GATE_ARMS.view} < ${GATE_ARMS.truncate} and <= ${GATE_ARMS.pages}`
  return checkResult('p2-attempts', 'attempts to success below truncation, no worse than A3', passed, detail, view, null)
}

function p2CostCheck(report, options) {
  const unit = costUnitOf(report)
  const view = metricOf(report, GATE_ARMS.view, 'costPerSolved')
  const truncate = metricOf(report, GATE_ARMS.truncate, 'costPerSolved')
  const pages = metricOf(report, GATE_ARMS.pages, 'costPerSolved')
  let reduction = null
  if (pages !== null && pages > 0 && view !== null) reduction = (pages - view) / pages
  let ratio = null
  if (view !== null && truncate !== null) {
    if (truncate > 0) ratio = view / truncate
    else if (view === 0) ratio = 1
  }
  const reductionOk = reduction !== null && reduction >= options.costReduction
  const ratioOk = ratio !== null && ratio <= options.costRatioCeiling
  const passed = reductionOk && ratioOk
  const parts = [
    `cost per solved node (${unit})`,
    `${GATE_ARMS.pages} = ${formatCost(pages)}`,
    `${GATE_ARMS.truncate} = ${formatCost(truncate)}`,
    `${GATE_ARMS.view} = ${formatCost(view)}`,
    `reduction (${GATE_ARMS.pages} - ${GATE_ARMS.view}) / ${GATE_ARMS.pages} = ${formatRate(reduction)} (need >= ${formatRate(options.costReduction)})`,
    `ratio ${GATE_ARMS.view}/${GATE_ARMS.truncate} = ${ratio === null ? 'n/a' : ratio.toFixed(3)} (ceiling ${options.costRatioCeiling})`,
  ]
  return {
    check: checkResult(
      'p2-cost',
      'cost per solved node reduced vs A3 at a controlled ratio vs A3-T',
      passed,
      parts.join(' · '),
      reduction,
      options.costReduction,
    ),
    reduction,
    ratio,
  }
}

/**
 * Evaluate the P2 gate (injection view/budget: `A3-V` Budgeted View vs `A3-T`
 * truncation, with the unbounded `A3` as the secondary bound).
 *
 * The A1 baseline rows for MIDR(A3-V | A1) may live in the P2 report itself
 * (same-run matrix) or in a separate completed P1 report passed as
 * `baselineReport`. The P2 report's own A1 rows win when both are present.
 *
 * @param {object} report JSON report from `node eval/ab.mjs --report <file>`
 * @param {object} [options] overrides for `DEFAULT_GATE_OPTIONS`
 * @param {object} [context]
 * @param {object|null} [context.baselineReport] completed P1 report carrying A1 rows
 * @returns {object} gate result; see `eval/README.md` and the module header
 */
export function evaluateP2(report, options = {}, { baselineReport = null } = {}) {
  assertGateReport(report, 'evaluateP2: report')
  if (baselineReport !== null && baselineReport !== undefined) {
    assertGateReport(baselineReport, 'evaluateP2: baselineReport')
  }
  const opts = normalizeGateOptions(options, 'evaluateP2: options')

  const viewRows = usableRows(rowsForArm(report, GATE_ARMS.view))
  const truncateRows = usableRows(rowsForArm(report, GATE_ARMS.truncate))
  const pagesRows = usableRows(rowsForArm(report, GATE_ARMS.pages))
  const ownBaselineRows = usableRows(rowsForArm(report, GATE_ARMS.baseline))
  const externalBaselineRows =
    baselineReport !== null && baselineReport !== undefined
      ? usableRows(rowsForArm(baselineReport, GATE_ARMS.baseline))
      : []
  const baselineRows = ownBaselineRows.length > 0 ? ownBaselineRows : externalBaselineRows
  const baselineSource =
    ownBaselineRows.length > 0 ? 'report' : externalBaselineRows.length > 0 ? 'baseline-report' : null

  const midrVsA1 = midrAgainst([...baselineRows, ...viewRows], GATE_ARMS.baseline, GATE_ARMS.view, opts)
  const midrVsA3 = midrAgainst([...pagesRows, ...viewRows], GATE_ARMS.pages, GATE_ARMS.view, opts)
  const pairedVsTruncate = pairedOutcome(truncateRows, viewRows, opts, report, {
    baseline: GATE_ARMS.truncate,
    treatment: GATE_ARMS.view,
  })
  const pairedVsPages = pairedOutcome(pagesRows, viewRows, opts, report, {
    baseline: GATE_ARMS.pages,
    treatment: GATE_ARMS.view,
  })
  const category = categoryMidrCheck({ report, viewRows, baselineRows, options: opts })
  const cost = p2CostCheck(report, opts)

  const checks = [
    midrCheck({
      id: 'p2-midr-vs-a1',
      label: `MIDR(${GATE_ARMS.view} | ${GATE_ARMS.baseline}) at or below the ceiling`,
      result: midrVsA1,
      threshold: opts.midrThreshold,
    }),
    midrCheck({
      id: 'p2-midr-vs-a3',
      label: `MIDR(${GATE_ARMS.view} | ${GATE_ARMS.pages}) at or below the ceiling`,
      result: midrVsA3,
      threshold: opts.midrThreshold,
    }),
    successCheck({
      id: 'p2-success-vs-a3t',
      label: `success non-inferiority vs truncation (${GATE_ARMS.view} - ${GATE_ARMS.truncate})`,
      paired: pairedVsTruncate,
      options: opts,
      baseline: GATE_ARMS.truncate,
      treatment: GATE_ARMS.view,
      mode: 'mean',
    }),
    successCheck({
      id: 'p2-success-vs-a3',
      label: `no significant success drop vs ${GATE_ARMS.pages}`,
      paired: pairedVsPages,
      options: opts,
      baseline: GATE_ARMS.pages,
      treatment: GATE_ARMS.view,
      mode: 'ci',
    }),
    p2AttemptsCheck(report),
    cost.check,
    integrityCheck('p2-integrity', report, 'experiment integrity (completeness + frozen bank)', { requireVerified: true }),
    category.check,
  ]

  const problems = checks.filter((check) => !check.passed).map((check) => `${check.id}: ${check.detail}`)
  const verdict = problems.length === 0 ? 'pass' : 'fail'
  const midrHarm = checks.filter(
    (check) =>
      isMidrCheck(check) &&
      check.passed === false &&
      isFiniteNumber(check.observed) &&
      isFiniteNumber(check.threshold) &&
      check.observed > check.threshold,
  )
  const decision = midrHarm.length > 0 ? 'rollback' : verdict === 'pass' ? 'promote' : 'opt-in'

  return {
    gate: 'P2',
    primary: P2_PRIMARY,
    secondary: P2_SECONDARY,
    checks,
    metrics: {
      successVsTruncate: metricWithMean(
        pairedVsTruncate.comparison && pairedVsTruncate.comparison.metrics
          ? pairedVsTruncate.comparison.metrics.success
          : null,
      ),
      successVsPages: metricWithMean(
        pairedVsPages.comparison && pairedVsPages.comparison.metrics
          ? pairedVsPages.comparison.metrics.success
          : null,
      ),
      attempts: {
        view: metricOf(report, GATE_ARMS.view, 'attemptsToSuccessMean'),
        truncate: metricOf(report, GATE_ARMS.truncate, 'attemptsToSuccessMean'),
        pages: metricOf(report, GATE_ARMS.pages, 'attemptsToSuccessMean'),
      },
      costPerSolved: {
        view: metricOf(report, GATE_ARMS.view, 'costPerSolved'),
        truncate: metricOf(report, GATE_ARMS.truncate, 'costPerSolved'),
        pages: metricOf(report, GATE_ARMS.pages, 'costPerSolved'),
      },
      costReduction: cost.reduction,
      costRatio: cost.ratio,
    },
    midr: { vsA1: midrVsA1, vsA3: midrVsA3, byCategory: category.byCategory, baselineSource },
    completeness: completenessOkOf(report),
    fingerprint: fingerprintOf(report),
    verdict,
    decision,
    problems,
  }
}

// ---------------------------------------------------------------------------
// Combined decision
// ---------------------------------------------------------------------------

function failingReasonsOf(result) {
  if (!result || typeof result !== 'object') return []
  if (Array.isArray(result.problems) && result.problems.length > 0) return result.problems
  if (Array.isArray(result.checks)) {
    return result.checks.filter((check) => !check.passed).map((check) => `${check.id}: ${check.detail}`)
  }
  return []
}

function midrHarmReasons(result, fallbackThreshold) {
  if (!result || !Array.isArray(result.checks)) return []
  return result.checks
    .filter((check) => {
      if (!isMidrCheck(check) || check.passed !== false || !isFiniteNumber(check.observed)) return false
      const threshold = isFiniteNumber(check.threshold) ? check.threshold : fallbackThreshold
      return check.observed > threshold
    })
    .map((check) => `${check.id}: ${check.detail}`)
}

/**
 * Combine the two gate results into one protocol decision.
 *
 * Rule ordering (rollback > opt-in > promote):
 *  - any MIDR check above its ceiling (P1's MIDR or any P2 MIDR, including the
 *    per-category one) => `rollback`: memory actively harms tasks;
 *  - every provided gate passing (P1 verdict `pass`, P2 decision `promote`)
 *    => `promote`;
 *  - otherwise `opt-in`, with the missing gate and/or the failing checks named
 *    in `reasons`. A failed P1 can never be promoted by a passing P2, and a P2
 *    alone cannot promote because the memory-source gate is missing.
 *
 * @param {object} [input]
 * @param {object|null} [input.p1] result of `evaluateP1`
 * @param {object|null} [input.p2] result of `evaluateP2`
 * @returns {{decision: 'promote'|'opt-in'|'rollback', p1: object|null,
 *   p2: object|null, reasons: string[]}}
 */
export function decide({ p1 = null, p2 = null } = {}) {
  if (p1 !== null && p1 !== undefined && (typeof p1 !== 'object' || Array.isArray(p1))) {
    throw new TypeError('decide: p1 must be a gate result object')
  }
  if (p2 !== null && p2 !== undefined && (typeof p2 !== 'object' || Array.isArray(p2))) {
    throw new TypeError('decide: p2 must be a gate result object')
  }
  const p1Result = p1 === undefined ? null : p1
  const p2Result = p2 === undefined ? null : p2
  if (!p1Result && !p2Result) {
    return {
      decision: 'opt-in',
      p1: null,
      p2: null,
      reasons: ['no gate result provided: keep the feature opt-in'],
    }
  }

  const harm = [
    ...midrHarmReasons(p1Result, DEFAULT_GATE_OPTIONS.midrThreshold),
    ...midrHarmReasons(p2Result, DEFAULT_GATE_OPTIONS.midrThreshold),
  ]
  const p2Rollback = p2Result !== null && p2Result.decision === 'rollback'
  if (harm.length > 0 || p2Rollback) {
    // A rollback must name the MIDR check(s) that caused it; a hand-made or
    // older result that only carries `decision: 'rollback'` falls back to its
    // failing checks so the reason list is never empty.
    const reasons = harm.length > 0 ? [...harm] : failingReasonsOf(p2Result)
    if (reasons.length === 0) reasons.push('P2 reported rollback: a MIDR check exceeded its ceiling')
    return { decision: 'rollback', p1: p1Result, p2: p2Result, reasons }
  }

  const p1Pass = p1Result !== null && p1Result.verdict === 'pass'
  const p2Pass = p2Result !== null && p2Result.decision === 'promote'

  if (!p1Result) {
    const reasons = ['P1 not provided: P2 cannot promote without the memory-source gate']
    reasons.push(...failingReasonsOf(p2Result))
    return { decision: 'opt-in', p1: null, p2: p2Result, reasons }
  }
  if (!p2Result) {
    const reasons = ['P2 not provided: the injection view/budget gate has not been evaluated']
    if (!p1Pass) reasons.push(...failingReasonsOf(p1Result))
    return { decision: 'opt-in', p1: p1Result, p2: null, reasons }
  }
  if (p1Pass && p2Pass) {
    return { decision: 'promote', p1: p1Result, p2: p2Result, reasons: [] }
  }
  const reasons = []
  if (!p1Pass) {
    reasons.push('P1 failed: the memory-source gate blocks promotion')
    reasons.push(...failingReasonsOf(p1Result))
  }
  if (!p2Pass) {
    reasons.push('P2 is not promotable')
    reasons.push(...failingReasonsOf(p2Result))
  }
  return { decision: 'opt-in', p1: p1Result, p2: p2Result, reasons }
}

// ---------------------------------------------------------------------------
// Human-readable output
// ---------------------------------------------------------------------------

function formatGateBlock(gate) {
  const title = gate.gate === 'P1' ? 'memory source value' : 'injection view / budget'
  const arms = [gate.primary, gate.secondary].filter((value) => typeof value === 'string' && value)
  const lines = [`${gate.gate} ${title}${arms.length > 0 ? ` (arms ${arms.join(' · ')})` : ''}`]
  const checks = Array.isArray(gate.checks) ? gate.checks : []
  const width = Math.max(4, ...checks.map((check) => String(check.id ?? '').length))
  for (const check of checks) {
    lines.push(`  ${check.passed ? 'PASS' : 'FAIL'}  ${String(check.id ?? '').padEnd(width)}  ${check.detail ?? ''}`)
  }
  const summary = [`verdict: ${gate.verdict}`]
  if (gate.recommendation) summary.push(`recommendation: ${gate.recommendation}`)
  if (gate.decision) summary.push(`decision: ${gate.decision}`)
  lines.push(`  ${summary.join(' · ')}`)
  return lines
}

/**
 * Multi-line human summary: one PASS/FAIL line per check (with the measured
 * value and threshold), the gate verdict/decision, and the protocol decision
 * with its reasons. Accepts a `decide()` bundle or a single gate result.
 */
export function formatGates(result) {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    throw new TypeError('formatGates requires a gate result object')
  }
  const isSingle = result.gate === 'P1' || result.gate === 'P2'
  const p1 = isSingle ? (result.gate === 'P1' ? result : null) : result.p1 ?? null
  const p2 = isSingle ? (result.gate === 'P2' ? result : null) : result.p2 ?? null
  const decision = isSingle ? null : typeof result.decision === 'string' ? result.decision : null
  const reasons = Array.isArray(result.reasons)
    ? result.reasons
    : Array.isArray(result.problems)
      ? result.problems
      : []
  const lines = ['P1/P2 acceptance gates']
  if (p1) {
    lines.push('', ...formatGateBlock(p1))
  } else if (!isSingle) {
    lines.push('', 'P1 memory source value: not evaluated')
  }
  if (p2) {
    lines.push('', ...formatGateBlock(p2))
  } else if (!isSingle) {
    lines.push('', 'P2 injection view / budget: not evaluated')
  }
  if (decision) lines.push('', `decision: ${decision}`)
  if (reasons.length > 0) {
    lines.push(decision ? 'reasons:' : 'problems:')
    for (const reason of reasons) lines.push(`  - ${reason}`)
  }
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export const GATES_USAGE = `P1/P2 acceptance gates for the Hindsight memory protocol.

Reads completed A/B reports (eval/ab.mjs --report <file> / --json) and applies
the preregistered P1 (memory source A3:A1) and P2 (injection view A3-V:A3-T,
secondary A3-V:A3) promotion table.

Usage: node eval/gates.mjs [--p1 <file>] [--p2 <file>] [options]

Reports:
  --p1 <file>                 Completed P1 A/B report (JSON)
  --p2 <file>                 Completed P2 A/B report (JSON)
  --baseline-report <file>    P1 report used as the A1 baseline for P2 MIDR;
                              only needed when the P2 report has no A1 rows

Thresholds (rates 0..1 unless noted):
  --midr-threshold <rate>           MIDR ceiling (default 0.05)
  --noninferiority-margin <rate>    accepted success drop (default 0.02)
  --attempts-alpha <rate>           paired attempts p-value ceiling (default 0.05)
  --cost-reduction <rate>           required cost/solved reduction vs A3 (default 0.15)
  --cost-ratio <number>             allowed cost/solved ratio vs A3-T (default 1.05)
  --category-midr-threshold <rate>  risk-category MIDR ceiling (default 0.05)

Output:
  --json                      Print one JSON object { options, p1, p2, decision }
  -h, --help                  Show this help

Exit codes:
  0  every provided gate passed on its own (P1 verdict pass / P2 decision promote)
  1  a provided gate failed (P1 fail, P2 opt-in or rollback)
  2  usage, report read or report parse error

The combined --json decision is "promote" only when both reports are provided
and pass; a single report yields the protocol-level opt-in/rollback because the
other gate is missing.`

const BOOLEAN_FLAGS = new Set(['--json', '--help', '-h'])
const VALUE_FLAGS = new Set([
  '--p1',
  '--p2',
  '--baseline-report',
  '--midr-threshold',
  '--noninferiority-margin',
  '--attempts-alpha',
  '--cost-reduction',
  '--cost-ratio',
  '--category-midr-threshold',
])

function isKnownFlag(value) {
  const text = String(value)
  const equalsIndex = text.indexOf('=')
  const name = equalsIndex > 0 ? text.slice(0, equalsIndex) : text
  return BOOLEAN_FLAGS.has(name) || VALUE_FLAGS.has(name)
}

function parseRate(value, flag, { inclusive = true } = {}) {
  const number = Number(value)
  const ok = Number.isFinite(number) && (inclusive ? number >= 0 && number <= 1 : number > 0 && number < 1)
  if (!ok) {
    throw new Error(`${flag} requires a ${inclusive ? 'rate between 0 and 1' : 'rate strictly between 0 and 1'} (got ${JSON.stringify(value)})`)
  }
  return number
}

function parseCostRatio(value, flag) {
  const number = Number(value)
  if (!Number.isFinite(number) || number < 0) {
    throw new Error(`${flag} requires a finite number >= 0 (got ${JSON.stringify(value)})`)
  }
  return number
}

/** Parse CLI argv (without `node eval/gates.mjs`). Throws on invalid usage. */
export function parseGateArgs(argv = []) {
  if (!Array.isArray(argv)) throw new TypeError('parseGateArgs requires an array of arguments')
  const parsed = {
    help: false,
    json: false,
    p1: null,
    p2: null,
    baselineReport: null,
    options: {},
  }
  let index = 0
  while (index < argv.length) {
    const token = String(argv[index])
    if (BOOLEAN_FLAGS.has(token)) {
      if (token === '--json') parsed.json = true
      else parsed.help = true
      index += 1
      continue
    }
    const equalsIndex = token.startsWith('--') ? token.indexOf('=') : -1
    const flag = equalsIndex > 0 ? token.slice(0, equalsIndex) : token
    if (!VALUE_FLAGS.has(flag)) {
      throw new Error(`unknown argument ${JSON.stringify(token)}`)
    }
    let value
    if (equalsIndex > 0) {
      value = token.slice(equalsIndex + 1)
      if (!value) throw new Error(`${flag} requires a value`)
      index += 1
    } else {
      value = argv[index + 1]
      if (value === undefined || isKnownFlag(value)) throw new Error(`${flag} requires a value`)
      index += 2
    }
    switch (flag) {
      case '--p1':
        parsed.p1 = String(value)
        break
      case '--p2':
        parsed.p2 = String(value)
        break
      case '--baseline-report':
        parsed.baselineReport = String(value)
        break
      case '--midr-threshold':
        parsed.options.midrThreshold = parseRate(value, flag)
        break
      case '--noninferiority-margin':
        parsed.options.nonInferiorityMargin = parseRate(value, flag)
        break
      case '--attempts-alpha':
        parsed.options.attemptsAlpha = parseRate(value, flag, { inclusive: false })
        break
      case '--cost-reduction':
        parsed.options.costReduction = parseRate(value, flag)
        break
      case '--cost-ratio':
        parsed.options.costRatioCeiling = parseCostRatio(value, flag)
        break
      case '--category-midr-threshold':
        parsed.options.categoryMidrThreshold = parseRate(value, flag)
        break
      default:
        throw new Error(`unknown argument ${JSON.stringify(flag)}`)
    }
  }
  return parsed
}

function readReportFile(file, flag) {
  const target = resolve(file)
  let text
  try {
    text = readFileSync(target, 'utf8')
  } catch (error) {
    throw new Error(`cannot read ${flag} report ${target}: ${errorMessage(error)}`)
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(`invalid JSON in ${flag} report ${target}: ${errorMessage(error)}`)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${flag} report ${target} must be a JSON object (got ${parsed === null ? 'null' : Array.isArray(parsed) ? 'array' : typeof parsed})`)
  }
  return parsed
}

/**
 * CLI entry point. Returns the exit code:
 *  0 every provided gate passed, 1 a provided gate failed, 2 usage/read error.
 * All report parsing/validation errors are reported on stderr (never thrown).
 */
export function main(argv = process.argv.slice(2)) {
  let args
  try {
    args = parseGateArgs(argv)
  } catch (error) {
    process.stderr.write(`gates: ${errorMessage(error)}\n`)
    process.stderr.write('gates: run node eval/gates.mjs --help\n')
    return 2
  }
  if (args.help) {
    process.stdout.write(`${GATES_USAGE}\n`)
    return 0
  }
  if (args.baselineReport && !args.p2) {
    process.stderr.write('gates: --baseline-report requires --p2\n')
    return 2
  }
  if (!args.p1 && !args.p2) {
    process.stderr.write('gates: at least one of --p1 or --p2 is required\n')
    process.stderr.write(`${GATES_USAGE}\n`)
    return 2
  }
  let options
  let p1 = null
  let p2 = null
  let exploratory = []
  try {
    options = normalizeGateOptions(args.options, 'gate options')
    if (args.p1) {
      const report = readReportFile(args.p1, '--p1')
      exploratory = [...new Set([...exploratory, ...ungatedArms(report)])]
      p1 = evaluateP1(report, options)
    }
    const baselineReport = args.baselineReport ? readReportFile(args.baselineReport, '--baseline-report') : null
    if (args.p2) {
      const report = readReportFile(args.p2, '--p2')
      exploratory = [...new Set([...exploratory, ...ungatedArms(report)])]
      p2 = evaluateP2(report, options, { baselineReport })
    }
  } catch (error) {
    process.stderr.write(`gates: ${errorMessage(error)}\n`)
    return 2
  }
  const bundle = decide({ p1, p2 })
  if (args.json) {
    process.stdout.write(
      `${JSON.stringify({ options, p1, p2, decision: bundle.decision, reasons: bundle.reasons, exploratoryArms: exploratory }, null, 2)}\n`,
    )
  } else {
    process.stdout.write(`${formatGates(bundle)}\n`)
    if (exploratory.length > 0) {
      process.stdout.write(
        `exploratory arms outside the gate matrix: ${exploratory.join(', ')} (reported, not gated)\n`,
      )
    }
  }
  const providedPassed = (!p1 || p1.verdict === 'pass') && (!p2 || p2.decision === 'promote')
  if (!args.json && (p1 === null || p2 === null)) {
    process.stdout.write(
      `${providedPassed ? 'provided gates: pass' : 'provided gates: fail'}` +
        ' (the combined protocol decision needs both reports)\n',
    )
  }
  return providedPassed ? 0 : 1
}

// Only a direct `node eval/gates.mjs` invocation runs the CLI; importing the
// module (eval/ab.mjs, the selftest, another script) has no side effects.
const invokedDirectly = (() => {
  try {
    return import.meta.url === pathToFileURL(process.argv[1] ?? '').href
  } catch {
    return false
  }
})()

if (invokedDirectly) {
  try {
    process.exitCode = main()
  } catch (error) {
    process.stderr.write(`gates: ${errorMessage(error)}\n`)
    process.exitCode = 2
  }
}

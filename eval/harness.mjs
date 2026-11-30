/**
 * Attempt-aware A/B harness.
 *
 * evaluate() runs every arm × task × repeat combination and, for each run,
 * attempts up to `task.maxAttempts` times until the task passes. It emits one
 * row per attempt plus one derived run per combination, computes per-arm
 * metrics and a structural completeness check, and keeps failed/timeout runs
 * in every metric (explicitly, never silently dropped).
 *
 * Attempt rows may also carry an optional advisory rubric result
 * (LLM-as-a-Judge, `eval/rubric.mjs`). It is aggregated into
 * `metrics[arm].rubric` and printed in its own advisory block, but no gate,
 * MIDR or completeness computation reads it.
 *
 * Library code never writes to the console; eval/ab.mjs owns CLI output.
 */

import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { armUsesMemory, auditTaskLeakage } from './leak.mjs'
import { summarizeRubric } from './rubric.mjs'
import { isSafeSessionId } from './trace-capture.mjs'
import {
  assertComplete,
  costOfRow,
  formatMemoryValue,
  formatStatsReport,
  normalizePrices,
  memoryValue,
  pairedComparison,
  percentile,
  summarizeArm,
} from './stats.mjs'

export { percentile }

export const DEFAULT_MAX_ATTEMPTS = 3

/**
 * Default arms are the three memory modalities the plugin can express through
 * HINDSIGHT_AUTO_INJECT alone. The preregistered gate matrix (including arms
 * that need an agent wrapper) lives in eval/arms.example.json.
 */
export const DEFAULT_ARMS = [
  {
    name: 'A0',
    label: 'no memory',
    description: 'No Hindsight injection at all.',
    env: { HINDSIGHT_AUTO_INJECT: 'none' },
  },
  {
    name: 'A2',
    label: 'reflect',
    description: 'Reflect-before-first-turn injection only.',
    env: { HINDSIGHT_AUTO_INJECT: 'reflect' },
  },
  {
    name: 'A3',
    label: 'pages',
    description: 'Native Pages injection.',
    env: { HINDSIGHT_AUTO_INJECT: 'pages' },
  },
]

function fail(message) {
  throw new TypeError(message)
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || !value.trim()) fail(`${label} must be a non-empty string`)
  return value
}

/** Parse and validate a preregistered primary comparison ("A3:A1" or [A3, A1]). */
export function parsePrimary(primary, armNames) {
  if (primary === null || primary === undefined || primary === '') return null
  let treatment
  let baseline
  if (Array.isArray(primary)) {
    if (primary.length !== 2) fail('primary must contain exactly two arm names')
    ;[treatment, baseline] = primary
  } else if (typeof primary === 'string') {
    const parts = primary.split(':')
    if (parts.length !== 2) fail(`primary must be "ARM:ARM" (got ${JSON.stringify(primary)})`)
    ;[treatment, baseline] = parts
  } else {
    fail('primary must be a string "ARM:ARM" or an array of two arm names')
  }
  treatment = typeof treatment === 'string' ? treatment.trim() : ''
  baseline = typeof baseline === 'string' ? baseline.trim() : ''
  if (!treatment || !baseline) fail(`primary must be "ARM:ARM" (got ${JSON.stringify(primary)})`)
  if (treatment === baseline) fail(`primary must compare two different arms (got ${JSON.stringify(primary)})`)
  if (Array.isArray(armNames) && armNames.length > 0) {
    for (const name of [treatment, baseline]) {
      if (!armNames.includes(name)) {
        fail(
          `primary references unknown arm ${JSON.stringify(name)}; known arms: ${armNames.join(', ')}`,
        )
      }
    }
  }
  return `${treatment}:${baseline}`
}

function normalizeMaxAttempts(value, label, fallback = DEFAULT_MAX_ATTEMPTS) {
  if (value === null || value === undefined) return fallback
  if (!Number.isInteger(value) || value < 1) fail(`${label} must be an integer >= 1`)
  return value
}

function normalizeNow(now) {
  const value = typeof now === 'function' ? now() : now
  const date = value instanceof Date ? value : new Date(value ?? Date.now())
  if (Number.isNaN(date.getTime())) fail('now must produce a valid date')
  return date
}

function normalizeArmList(arms) {
  if (!Array.isArray(arms) || arms.length === 0) fail('evaluate requires a non-empty arms array')
  const names = new Set()
  const normalized = arms.map((arm, index) => {
    if (!arm || typeof arm !== 'object') fail(`arms[${index}] must be an object`)
    const name = assertNonEmptyString(arm.name, `arms[${index}].name`)
    if (names.has(name)) fail(`duplicate arm name ${JSON.stringify(name)}`)
    names.add(name)
    if (arm.env !== undefined && (arm.env === null || typeof arm.env !== 'object' || Array.isArray(arm.env))) {
      fail(`arms[${index}].env must be an object when present`)
    }
    return arm
  })
  return normalized
}

function normalizeTaskList(tasks, defaultMaxAttempts) {
  if (!Array.isArray(tasks) || tasks.length === 0) fail('evaluate requires a non-empty tasks array')
  const ids = new Set()
  return tasks.map((task, index) => {
    if (!task || typeof task !== 'object') fail(`tasks[${index}] must be an object`)
    const id = assertNonEmptyString(task.id, `tasks[${index}].id`)
    if (ids.has(id)) fail(`duplicate task id ${JSON.stringify(id)}`)
    ids.add(id)
    if (typeof task.prompt !== 'string' || !task.prompt) {
      fail(`tasks[${index}].prompt must be a non-empty string`)
    }
    const maxAttempts = normalizeMaxAttempts(
      task.maxAttempts,
      `tasks[${index}].maxAttempts`,
      defaultMaxAttempts,
    )
    return { ...task, maxAttempts }
  })
}

function normalizeUsage(raw, context) {
  if (raw === null || raw === undefined) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) fail(`${context}: usage must be an object or null`)
  const fields = {
    input: raw.input,
    output: raw.output,
    cacheRead: raw.cacheRead,
    cacheWrite: raw.cacheWrite,
  }
  const usage = {}
  for (const [key, value] of Object.entries(fields)) {
    if (value === null || value === undefined) {
      usage[key] = 0
      continue
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      fail(`${context}: usage.${key} must be a non-negative finite number`)
    }
    usage[key] = value
  }
  return usage
}

function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function clipString(value, limit) {
  if (typeof value !== 'string' || !value) return null
  return value.length > limit ? `${value.slice(0, limit)}...` : value
}

/**
 * One attempt row. Exported so tests can pin the report shape directly; the
 * harness itself is the only production caller.
 *
 * `sessionId` is optional and additive: it appears only when the runner passed a
 * safe eval session id (v0.29 trace capture). It is never read by cost, gates or
 * task matching — it exists solely to join an attempt to the plugin's decision
 * traces offline (eval/outcomes.mjs). Runs/rows without it keep their exact
 * pre-v0.29 shape.
 */
export function buildRow({ task, arm, repeat, attempt, outcome, priceTable }) {
  const context = `runTask(${task.id}, ${arm.name}, repeat ${repeat}, attempt ${attempt})`
  const raw = outcome && typeof outcome === 'object' ? outcome : {}
  let passed = raw.passed === true
  let contractError = null
  if (typeof raw.passed !== 'boolean') {
    passed = false
    contractError = 'runner returned no boolean passed flag'
  }
  const usage = normalizeUsage(raw.usage, context)
  const usageTokens = usage
    ? usage.input + usage.output + usage.cacheRead + usage.cacheWrite
    : null
  const explicitTokens = finiteOrNull(raw.tokens)
  let tokens = explicitTokens
  if (tokens === null && usageTokens !== null && usageTokens > 0) tokens = usageTokens
  if (tokens === null && usageTokens === 0) tokens = 0
  const durationMs = finiteOrNull(raw.durationMs)
  const errorParts = []
  if (contractError) errorParts.push(contractError)
  if (typeof raw.error === 'string' && raw.error.trim()) errorParts.push(raw.error.trim())
  const note = clipString(typeof raw.note === 'string' ? raw.note.trim() : null, 1000)

  const row = {
    taskId: task.id,
    arm: arm.name,
    repeat,
    attempt,
    passed,
    tokens,
    usage,
    durationMs,
    cost: null,
    failureSignature: clipString(
      typeof raw.failureSignature === 'string' ? raw.failureSignature.trim() : null,
      160,
    ),
    error: errorParts.length > 0 ? clipString(errorParts.join('; '), 1000) : null,
  }
  row.cost = costOfRow(row, priceTable)
  if (note) row.note = note
  // Optional observational session id for outcome attribution. Format-checked and
  // clipped; a raw/unsafe value is omitted so a report can never carry a
  // malformed correlation token. Not used by any metric or gate.
  const rawSessionId = typeof raw.sessionId === 'string' ? raw.sessionId.trim() : ''
  if (rawSessionId && isSafeSessionId(rawSessionId)) row.sessionId = rawSessionId.slice(0, 200)
  // Optional advisory rubric result. `passed` above is the deterministic gate
  // and is never derived from this object: a rubric can record a perfect score
  // on a failed attempt without changing the row's verdict.
  if (raw.rubric && typeof raw.rubric === 'object' && !Array.isArray(raw.rubric)) {
    row.rubric = raw.rubric
  }
  return row
}

function deriveRun(runRows) {
  const first = runRows[0]
  const passRow = runRows.find((row) => row.passed === true) ?? null
  const tokens = runRows.map((row) => row.tokens).filter((value) => value !== null)
  const costs = runRows.map((row) => row.cost).filter((value) => value !== null)
  const durations = runRows.map((row) => row.durationMs).filter((value) => value !== null)
  return {
    taskId: first.taskId,
    arm: first.arm,
    repeat: first.repeat,
    passed: passRow !== null,
    attempts: runRows.length,
    successAtAttempt: passRow ? passRow.attempt : null,
    tokens: tokens.length > 0 ? tokens.reduce((total, value) => total + value, 0) : null,
    cost: costs.length > 0 ? costs.reduce((total, value) => total + value, 0) : null,
    durationMs: durations.length > 0 ? durations.reduce((total, value) => total + value, 0) : null,
  }
}

function normalizePricesOrZeros(prices) {
  if (prices === null || prices === undefined) return normalizePrices()
  return normalizePrices(prices)
}

/**
 * Run an experiment.
 *
 * @param {object} options
 * @param {Array} options.tasks tasks with `{id, prompt, maxAttempts?}`
 * @param {Array} options.arms arms with `{name, env?, ...}`
 * @param {Function} options.runTask async ({task, arm, repeat, attempt, worktree, fingerprint})
 *   => {passed, tokens?, usage?, durationMs?, note?, failureSignature?, error?,
 *   rubric?} where `rubric` is an optional advisory LLM-judge result carried onto
 *   the row verbatim; it never changes `passed` or any gate statistic.
 * @param {number} [options.repeats=1]
 * @param {Function|number} [options.now=Date.now]
 * @param {string[]} [options.armOrder] exact permutation of arm names to control run order
 * @param {string} [options.primary] preregistered "treatment:baseline" comparison
 * @param {Function} [options.onRow] called with every emitted attempt row
 * @param {object} [options.prices] USD per-million-token prices
 * @param {object} [options.fingerprint] frozen bank fingerprint passed to runTask
 * @param {number} [options.defaultMaxAttempts=3]
 * @param {Function} [options.prepareRun] async ({task, arm, repeat}) => context
 * @param {Function} [options.finishRun] async ({task, arm, repeat, worktree, rows, context})
 * @param {Function} [options.verifyBank] async ({arm, stage}) called before the
 *   first run of each arm and once at the end; a throw aborts the experiment.
 *   Background consolidation can mutate the bank between arms, so a fingerprint
 *   captured before the experiment is not enough on its own.
 * @param {boolean} [options.requireAsOf=false] require every task to declare
 *   `asOf` (the history cutoff) when a memory arm is selected; the CLI sets it
 *   so an experiment cannot run on tasks whose cutoff is unknown.
 */
export async function evaluate(options = {}) {
  const {
    tasks: rawTasks,
    arms: rawArms,
    runTask,
    repeats = 1,
    now = Date.now,
    armOrder,
    primary = null,
    onRow,
    prices = null,
    fingerprint = null,
    defaultMaxAttempts = DEFAULT_MAX_ATTEMPTS,
    prepareRun,
    finishRun,
    verifyBank,
    shouldRun,
  } = options
  if (typeof runTask !== 'function') fail('evaluate requires a runTask function')
  if (onRow !== undefined && typeof onRow !== 'function') fail('onRow must be a function')
  if (prepareRun !== undefined && typeof prepareRun !== 'function') fail('prepareRun must be a function')
  if (finishRun !== undefined && typeof finishRun !== 'function') fail('finishRun must be a function')
  if (verifyBank !== undefined && typeof verifyBank !== 'function') fail('verifyBank must be a function')
  if (shouldRun !== undefined && typeof shouldRun !== 'function') fail('shouldRun must be a function')
  if (!Number.isInteger(repeats) || repeats < 1) fail('repeats must be an integer >= 1')
  const maxAttemptsDefault = normalizeMaxAttempts(defaultMaxAttempts, 'defaultMaxAttempts', DEFAULT_MAX_ATTEMPTS)

  const arms = normalizeArmList(rawArms ?? DEFAULT_ARMS)
  const tasks = normalizeTaskList(rawTasks, maxAttemptsDefault)
  // Evidence that cannot show its own history cutoff is not evidence. When
  // `requireAsOf` is set (the CLI sets it whenever a memory arm is selected),
  // every task must declare `asOf`; any rule violation aborts before the first
  // worktree or agent run.
  const memoryArms = arms.filter((arm) => armUsesMemory(arm))
  const leakage = auditTaskLeakage(tasks, { requireAsOf: options.requireAsOf === true && memoryArms.length > 0 })
  if (!leakage.ok) {
    fail(`task leakage checks failed: ${leakage.problems.join('; ')}`)
  }
  const armNames = arms.map((arm) => arm.name)
  const order = armOrder === undefined || armOrder === null ? armNames : armOrder
  if (!Array.isArray(order)) fail('armOrder must be an array of arm names')
  if (
    order.length !== armNames.length ||
    new Set(order).size !== order.length ||
    armNames.some((name) => !order.includes(name))
  ) {
    fail(`armOrder must be a permutation of the arm names (${armNames.join(', ')})`)
  }
  const primarySpec = parsePrimary(primary, armNames)
  const priceTable = normalizePricesOrZeros(prices)
  const armMap = new Map(arms.map((arm) => [arm.name, arm]))
  const generatedAt = normalizeNow(now).toISOString()

  const rows = []
  const runs = []
  const verifiedArms = new Set()
  for (const task of tasks) {
    for (const armName of order) {
      const arm = armMap.get(armName)
      if (verifyBank && !verifiedArms.has(armName)) {
        await verifyBank({ arm, stage: 'arm-start' })
        verifiedArms.add(armName)
      }
      for (let repeat = 0; repeat < repeats; repeat += 1) {
        if (shouldRun && !shouldRun({ task, arm, repeat })) continue
        let context = null
        if (prepareRun) context = await prepareRun({ task, arm, repeat })
        const runRows = []
        try {
          for (let attempt = 1; attempt <= task.maxAttempts; attempt += 1) {
            let outcome
            try {
              outcome = await runTask({
                task,
                arm,
                repeat,
                attempt,
                previousAttempts: runRows.slice(),
                worktree: context && context.worktree ? context.worktree : null,
                fingerprint: fingerprint ?? null,
              })
            } catch (error) {
              outcome = {
                passed: false,
                error: error instanceof Error ? error.message : String(error),
                failureSignature: 'runner-error',
              }
            }
            const row = buildRow({ task, arm, repeat, attempt, outcome, priceTable })
            rows.push(row)
            runRows.push(row)
            if (onRow) await onRow(row)
            if (row.passed) break
          }
        } finally {
          if (finishRun) {
            await finishRun({
              task,
              arm,
              repeat,
              worktree: context && context.worktree ? context.worktree : null,
              rows: runRows,
              context,
            })
          }
        }
        runs.push(deriveRun(runRows))
      }
    }
  }
  // Final check: catches consolidation that ran while the last arm was working.
  if (verifyBank) await verifyBank({ arm: null, stage: 'end' })

  const metrics = {}
  for (const armName of order) {
    const armRows = rows.filter((row) => row.arm === armName)
    metrics[armName] = summarizeArm(armRows, priceTable)
    // Advisory only: rubric scoring is aggregated next to the arm metrics so a
    // reader can see it, but no statistic below/above is computed from it. The
    // gate (passed), MIDR, cost and completeness keep using deterministic rows.
    const rubric = summarizeRubric(armRows)
    if (rubric) metrics[armName].rubric = rubric
  }
  const completeness = assertComplete(rows, {
    tasks: tasks.map((task) => ({ id: task.id, maxAttempts: task.maxAttempts })),
    arms: order,
    repeats,
    maxAttempts: maxAttemptsDefault,
  })
  // Paired memory value against the no-memory baseline, when the matrix has
  // one. Rows may be empty on a dry run; the helper handles that.
  let memory = null
  try {
    memory = rows.length > 0 ? memoryValue(rows, { baseline: options.memoryBaseline ?? null }) : null
  } catch {
    memory = null
  }

  return {
    generatedAt,
    repeats,
    arms,
    tasks,
    rows,
    runs,
    metrics,
    completeness,
    leakage,
    memory,
    primary: primarySpec,
    prices: priceTable,
  }
}

function formatSigned(value, digits) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return 'n/a'
  const number = Number(value)
  const sign = number > 0 ? '+' : ''
  return `${sign}${number.toFixed(digits)}`
}

function formatMetricDiff(metric, value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return 'n/a'
  if (metric.unit === 'rate') return `${formatSigned(Number(value) * 100, 1)}pp`
  if (metric.unit === 'USD') return formatSigned(value, 4)
  return formatSigned(value, 2)
}

function failureReason(report, run) {
  const rows = Array.isArray(report.rows)
    ? report.rows.filter(
        (row) =>
          row.taskId === run.taskId &&
          row.arm === run.arm &&
          row.repeat === run.repeat,
      )
    : []
  if (rows.length === 0) return 'no attempt rows'
  const last = rows[rows.length - 1]
  if (last.error) return clipString(last.error, 160)
  if (last.failureSignature) return last.failureSignature
  return last.passed === false ? 'failed (no signature)' : 'unknown failure'
}

/**
 * Advisory rubric block. Rows may carry an optional rubric result (LLM-judge
 * scoring); it is printed separately so it can never be read as a gate metric.
 */
function formatRubricBlock(report) {
  const metrics = report.metrics
  if (!metrics || typeof metrics !== 'object') return []
  const entries = []
  for (const arm of report.arms) {
    const stats = metrics[arm.name] && metrics[arm.name].rubric
    if (!stats || typeof stats !== 'object' || typeof stats.rows !== 'number') continue
    entries.push({ name: arm.name, stats })
  }
  if (entries.length === 0) return []
  const width = Math.max(3, ...entries.map((entry) => entry.name.length))
  const lines = [
    'rubric scoring (ADVISORY LLM-as-a-Judge — not part of the deterministic gate, completeness or MIDR):',
  ]
  for (const entry of entries) {
    const stats = entry.stats
    const parts = [`${stats.scored}/${stats.rows} row(s) scored`]
    if (Number.isFinite(stats.scoreMean)) parts.push(`mean ${Number(stats.scoreMean).toFixed(3)}`)
    if (Number.isFinite(stats.passRate)) parts.push(`rubric pass ${Number(stats.passRate).toFixed(1)}%`)
    if (stats.errors > 0) parts.push(`${stats.errors} judge error(s)`)
    if (stats.invalid > 0) parts.push(`${stats.invalid} invalid result(s)`)
    lines.push(`  ${entry.name.padEnd(width)}  ${parts.join(' · ')}`)
  }
  return lines
}

function taskMatrix(report) {
  const lines = []
  const armNames = report.arms.map((arm) => arm.name)
  const byTask = new Map()
  for (const run of report.runs) {
    let entry = byTask.get(run.taskId)
    if (!entry) {
      entry = new Map()
      byTask.set(run.taskId, entry)
    }
    const current = entry.get(run.arm) ?? { runs: 0, solved: 0 }
    current.runs += 1
    if (run.passed) current.solved += 1
    entry.set(run.arm, current)
  }
  const taskIds = [...byTask.keys()].sort()
  if (taskIds.length === 0) return lines
  const width = Math.max(4, ...taskIds.map((id) => id.length))
  const headers = ['task'.padEnd(width), ...armNames.map((name) => name.padStart(9))]
  lines.push(headers.join('  '))
  for (const taskId of taskIds) {
    const cells = armNames.map((arm) => {
      const entry = byTask.get(taskId).get(arm)
      return (entry ? `${entry.solved}/${entry.runs}` : '—').padStart(9)
    })
    lines.push([taskId.padEnd(width), ...cells].join('  '))
  }
  return lines
}

/**
 * Render a human-readable report: arm table, paired comparison for the
 * preregistered primary, completeness warnings, failed/timeout inventory, and
 * a task × arm solved-runs matrix. When attempt rows carry an advisory rubric
 * result, a clearly-labelled advisory rubric block is printed below the arm
 * table; it is never part of the gates or the completeness check.
 */
export function formatReport(report, options = {}) {
  if (!report || typeof report !== 'object') throw new TypeError('formatReport requires a report object')
  if (!Array.isArray(report.arms) || !Array.isArray(report.rows) || !Array.isArray(report.runs)) {
    throw new TypeError('formatReport requires a report with arms, rows and runs arrays')
  }
  const armNames = report.arms.map((arm) => arm.name)
  const primarySpec = parsePrimary(options.primary ?? report.primary ?? null, armNames)
  const seed = options.seed ?? 20260101
  const bootstraps = options.bootstraps ?? 4000
  const alpha = options.alpha ?? 0.05

  const lines = []
  lines.push(`eval report · generated ${report.generatedAt}`)
  lines.push(
    `  ${report.tasks.length} tasks × ${armNames.length} arms × ${report.repeats} repeats` +
      ` · ${report.rows.length} attempt rows · ${report.runs.length} runs`,
  )
  lines.push(`  arms: ${armNames.join(', ')}`)
  lines.push(
    '  failed, errored and timed-out runs are included in every rate and cost (no post-hoc exclusion)',
  )
  lines.push('')
  lines.push(formatStatsReport(report))

  const rubricBlock = formatRubricBlock(report)
  if (rubricBlock.length > 0) {
    lines.push('')
    lines.push(...rubricBlock)
  }

  if (primarySpec) {
    const [treatment, baseline] = primarySpec.split(':')
    const treatmentRows = report.rows.filter((row) => row.arm === treatment)
    const baselineRows = report.rows.filter((row) => row.arm === baseline)
    lines.push('')
    if (treatmentRows.length === 0 || baselineRows.length === 0) {
      lines.push(`paired comparison ${treatment} - ${baseline}: unavailable (one arm has no rows)`)
    } else {
      const comparison = pairedComparison(baselineRows, treatmentRows, {
        seed,
        bootstraps,
        alpha,
        prices: report.prices ?? null,
      })
      lines.push(
        `paired comparison (task-cluster bootstrap, ${comparison.nTasks} tasks, seed ${seed}, ` +
          `${bootstraps} resamples, ${((1 - alpha) * 100).toFixed(0)}% CI): ` +
          `${treatment} (treatment) - ${baseline} (baseline)`,
      )
      lines.push(
        '  negative = treatment lower than baseline (cost/attempts lower is better; success lower is worse)',
      )
      const entries = [
        ['cost/solved', comparison.metrics.costPerSolved],
        ['attempts', comparison.metrics.attempts],
        ['success', comparison.metrics.success],
      ]
      for (const [label, metric] of entries) {
        const signs = metric.signs
        lines.push(
          `  ${label.padEnd(12)} ${formatMetricDiff(metric, metric.meanDiff)}` +
            `  [${formatMetricDiff(metric, metric.ciLow)}, ${formatMetricDiff(metric, metric.ciHigh)}]` +
            `  p=${metric.pValue === null ? 'n/a' : metric.pValue.toFixed(4)}` +
            `  n=${metric.n}  signs +${signs.positive}/-${signs.negative}/0${signs.zero}`,
        )
      }
    }
  }

  const memoryBlock = formatMemoryValue(report.memory)
  if (memoryBlock) {
    lines.push('')
    lines.push(memoryBlock)
  }

  const failedRuns = report.runs.filter((run) => !run.passed)
  failedRuns.sort((a, b) =>
    a.arm === b.arm
      ? a.taskId === b.taskId
        ? a.repeat - b.repeat
        : a.taskId < b.taskId
          ? -1
          : 1
      : a.arm < b.arm
        ? -1
        : 1,
  )
  lines.push('')
  lines.push(
    `failed/timeout runs (${failedRuns.length}/${report.runs.length}), kept in every metric:`,
  )
  if (failedRuns.length === 0) {
    lines.push('  none')
  } else {
    const shown = failedRuns.slice(0, 40)
    for (const run of shown) {
      lines.push(
        `  - ${run.taskId} · ${run.arm} · repeat ${run.repeat} · ${run.attempts} attempt(s)` +
          ` · ${failureReason(report, run)}`,
      )
    }
    if (failedRuns.length > shown.length) {
      lines.push(`  ... and ${failedRuns.length - shown.length} more (see the JSON report)`)
    }
  }

  const matrix = taskMatrix(report)
  if (matrix.length > 0) {
    lines.push('')
    lines.push('task × arm (solved runs / runs):')
    lines.push(...matrix)
  }
  return lines.join('\n')
}

let tempCounter = 0

/** Atomically write the JSON report. */
export function writeReport(report, file) {
  if (!report || typeof report !== 'object') throw new TypeError('writeReport requires a report object')
  if (typeof file !== 'string' || !file.trim()) throw new TypeError('writeReport requires a file path')
  const target = resolve(file)
  mkdirSync(dirname(target), { recursive: true })
  tempCounter += 1
  const temp = `${target}.tmp-${process.pid}-${Date.now().toString(36)}-${tempCounter}`
  try {
    writeFileSync(temp, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    renameSync(temp, target)
  } catch (error) {
    try {
      rmSync(temp, { force: true })
    } catch {
      // Keep the original write error.
    }
    throw new Error(`cannot write report ${target}: ${error && error.message ? error.message : error}`, {
      cause: error,
    })
  }
  return target
}

/** Backwards-compatible helper: summarize rows grouped by arm into one object. */
export function summarize(rows) {
  if (!Array.isArray(rows)) throw new TypeError('summarize requires an array of attempt rows')
  const groups = new Map()
  for (const row of rows) {
    if (!row || typeof row.arm !== 'string') {
      throw new TypeError('summarize requires rows with a string arm')
    }
    const list = groups.get(row.arm) ?? []
    list.push(row)
    groups.set(row.arm, list)
  }
  const result = {}
  for (const arm of [...groups.keys()].sort()) {
    result[arm] = summarizeArm(groups.get(arm))
  }
  return result
}

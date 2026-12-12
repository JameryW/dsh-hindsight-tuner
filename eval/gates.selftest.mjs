#!/usr/bin/env node
/**
 * Offline selftest for `eval/gates.mjs` (P1/P2 acceptance gates).
 *
 * The gate module has an awkward verification problem: its input is a large
 * experimental report, and the failure modes it encodes (a MIDR just over the
 * ceiling, a success CI low one point under -2%, a regression hidden in one
 * task category) are exactly the deltas a hand-rolled fixture would get wrong.
 * This suite therefore builds real reports with `evaluate()` from
 * `eval/harness.mjs` and a deterministic fake `runTask` (one attempt row set per
 * task/arm/repeat/attempt), adds the evidence fields a real run records
 * (completeness, frozen bank fingerprint, cost unit), and then asserts the gate
 * table's verdicts and the CLI exit codes.
 *
 * No network, no real agents, no worktrees, no writes inside the repository:
 * report files for the CLI checks are written to a throwaway temp directory and
 * removed afterwards. Everything here is deterministic (`now` is pinned, the
 * bootstrap seed is `DEFAULT_GATE_OPTIONS.seed`).
 *
 * Run: node eval/gates.selftest.mjs
 */

import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { RISK_CATEGORIES, TASK_CATEGORIES } from './categories.mjs'
import { evaluate } from './harness.mjs'
import {
  DEFAULT_GATE_OPTIONS,
  GATE_ARMS,
  P1_PRIMARY,
  P2_PRIMARY,
  P2_SECONDARY,
  decide,
  evaluateP1,
  evaluateP2,
  formatGates,
  metricOf,
  midrAgainst,
  normalizeGateOptions,
  parseGateArgs,
  rowsForArm,
  rowsForCategory,
  tasksById,
  ungatedArms,
} from './gates.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const GATES_FILE = join(HERE, 'gates.mjs')
const FINGERPRINT = 'ab'.repeat(32)

// ---------------------------------------------------------------------------
// Assertion / reporting helpers
// ---------------------------------------------------------------------------

const failures = []

function fail(message) {
  throw new Error(message)
}

function ok(condition, message) {
  if (!condition) fail(message)
}

function equal(actual, expected, label) {
  if (actual !== expected) fail(`${label}: expected ${describe(expected)}, got ${describe(actual)}`)
}

function approx(actual, expected, tolerance, label) {
  if (typeof actual !== 'number' || Math.abs(actual - expected) > tolerance) {
    fail(`${label}: expected ~${expected} (±${tolerance}), got ${describe(actual)}`)
  }
}

function includes(haystack, needle, label) {
  if (!String(haystack).includes(needle)) {
    fail(`${label}: expected text to contain ${describe(needle)}, got ${describe(String(haystack).slice(0, 400))}`)
  }
}

function deepEqual(actual, expected, label) {
  const left = JSON.stringify(actual)
  const right = JSON.stringify(expected)
  if (left !== right) fail(`${label}: expected ${right}, got ${left}`)
}

function throws(fn, pattern, label) {
  let thrown = null
  try {
    fn()
  } catch (error) {
    thrown = error
  }
  if (thrown === null) fail(`${label}: expected a throw`)
  if (pattern && !pattern.test(String(thrown.message))) {
    fail(`${label}: expected an error matching ${pattern}, got ${describe(thrown.message)}`)
  }
}

function describe(value) {
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function describeError(error) {
  if (!error) return 'unknown error'
  const text = error.stack || error.message || String(error)
  return String(text).split('\n').slice(0, 6).join(' | ')
}

async function group(name, fn) {
  try {
    await fn()
    console.log(`ok ${name}`)
  } catch (error) {
    failures.push({ name, detail: describeError(error) })
    console.log(`not ok ${name}`)
  }
}

// ---------------------------------------------------------------------------
// Synthetic reports (real evaluate() output + the evidence fields a run records)
// ---------------------------------------------------------------------------

const CATEGORY_MIX = [
  ['convention', 5],
  ['needle', 5],
  ['stale-trap', 4],
  ['multi-turn', 3],
  ['no-memory', 3],
]

/** Tasks across all five categories (20 tasks at scale 1, matching the shares). */
function categoryTasks(scale = 1) {
  const tasks = []
  for (const [category, count] of CATEGORY_MIX) {
    for (let index = 1; index <= count * scale; index += 1) {
      tasks.push({ id: `${category}-${index}`, prompt: `fix ${category} task ${index}`, category, maxAttempts: 2 })
    }
  }
  return tasks
}

/** Pass-attempt plan: every task gets `value`, per-task overrides win. */
function planFor(tasks, value, overrides = {}) {
  const plan = {}
  for (const task of tasks) plan[task.id] = value
  return { ...plan, ...overrides }
}

/**
 * Deterministic fake runner. `passAt[arm][taskId]` is the attempt number at
 * which the run passes (null/absent => never); an array is indexed by repeat so
 * a task can solve one repeat out of several. `tokens[arm]` is the per-attempt
 * token count (index clamped), which is also the zero-price cost proxy.
 */
function makeRunner({ passAt, tokens }) {
  return async ({ task, arm, repeat, attempt }) => {
    const armPlan = passAt[arm.name] ?? {}
    const raw = Object.prototype.hasOwnProperty.call(armPlan, task.id) ? armPlan[task.id] : 1
    const passAttempt = Array.isArray(raw) ? (raw[repeat] ?? null) : raw
    const tokenList = tokens[arm.name] ?? [1000]
    const tokenIndex = Math.min(attempt - 1, tokenList.length - 1)
    const passed = typeof passAttempt === 'number' && passAttempt > 0 && attempt >= passAttempt
    return { passed, tokens: tokenList[tokenIndex], durationMs: 5 }
  }
}

async function buildReport({ arms, tasks, repeats = 1, passAt = {}, tokens = {} }) {
  return evaluate({
    tasks,
    arms: arms.map((name) => ({ name, label: name, env: {} })),
    runTask: makeRunner({ passAt, tokens }),
    repeats,
    now: new Date('2026-06-01T00:00:00.000Z'),
  })
}

/**
 * Add the evidence fields `eval/ab.mjs` records around a run: a frozen bank
 * fingerprint (top-level and in `report.bank`) and the experiment cost unit.
 * Completeness comes from `evaluate()` (the real structural check).
 */
function withEvidence(report) {
  return {
    ...report,
    fingerprint: FINGERPRINT,
    bank: {
      apiUrl: 'http://127.0.0.1:9077',
      bankId: 'coding-agent::gates-selftest',
      verified: true,
      fingerprint: FINGERPRINT,
      capturedAt: '2026-01-01T00:00:00.000Z',
    },
    experiment: {
      seed: DEFAULT_GATE_OPTIONS.seed,
      bootstraps: DEFAULT_GATE_OPTIONS.bootstraps,
      costUnit: 'tokens (zero prices: cost = total tokens)',
    },
  }
}

async function buildFixtures() {
  const tasks20 = categoryTasks()
  const tasks50 = Array.from({ length: 50 }, (_, index) => ({
    id: `t${index + 1}`,
    prompt: `task ${index + 1}`,
    maxAttempts: 2,
  }))
  const tasks60 = categoryTasks(3)

  // P1 happy path: A1 solves on attempt 2 (the handwritten-conventions
  // baseline), A3 solves on attempt 1 and injects fewer tokens.
  const p1Happy = withEvidence(
    await buildReport({
      arms: [GATE_ARMS.baseline, GATE_ARMS.pages],
      tasks: tasks20,
      passAt: {
        [GATE_ARMS.baseline]: planFor(tasks20, 2),
        [GATE_ARMS.pages]: planFor(tasks20, 1),
      },
      tokens: { [GATE_ARMS.baseline]: [1000], [GATE_ARMS.pages]: [800] },
    }),
  )

  // P2 happy path: A3/A3-T stabilize on attempt 2, A3-V solves on attempt 1
  // with the smallest payload.
  const p2Happy = withEvidence(
    await buildReport({
      arms: [GATE_ARMS.pages, GATE_ARMS.truncate, GATE_ARMS.view],
      tasks: tasks20,
      passAt: {
        [GATE_ARMS.pages]: planFor(tasks20, 2),
        [GATE_ARMS.truncate]: planFor(tasks20, 2),
        [GATE_ARMS.view]: planFor(tasks20, 1),
      },
      tokens: { [GATE_ARMS.pages]: [1000], [GATE_ARMS.truncate]: [900], [GATE_ARMS.view]: [800] },
    }),
  )

  // P1 attempts not improved: both arms solve on attempt 1, so the paired
  // attempts difference is 0 (the check requires < 0).
  const p1AttemptsFlat = withEvidence(
    await buildReport({
      arms: [GATE_ARMS.baseline, GATE_ARMS.pages],
      tasks: tasks20,
      passAt: {
        [GATE_ARMS.baseline]: planFor(tasks20, 1),
        [GATE_ARMS.pages]: planFor(tasks20, 1),
      },
      tokens: { [GATE_ARMS.baseline]: [1000], [GATE_ARMS.pages]: [800] },
    }),
  )

  // P1 success drop: A3 loses one of two repeats on one task, so its rate drops
  // by 0.5 on 1/20 tasks (weighted MIDR 2.5%, under the ceiling) while the
  // paired success CI low falls below -2%.
  const p1SuccessDrop = withEvidence(
    await buildReport({
      arms: [GATE_ARMS.baseline, GATE_ARMS.pages],
      tasks: tasks20,
      repeats: 2,
      passAt: {
        [GATE_ARMS.baseline]: planFor(tasks20, 1),
        [GATE_ARMS.pages]: planFor(tasks20, 1, { 'convention-1': [1, null] }),
      },
      tokens: { [GATE_ARMS.baseline]: [1000], [GATE_ARMS.pages]: [800] },
    }),
  )

  // P1 MIDR 6%: six of fifty shared tasks each lose one of two repeats. The
  // weighted definition sums the fractional loss (6 * 0.5 = 3) over the
  // baseline-solved weight (50), so the fixture lands exactly on 6%.
  const midrOverrides = {}
  for (const id of ['t1', 't2', 't3', 't4', 't5', 't6']) midrOverrides[id] = [2, null]
  const p1Midr6 = withEvidence(
    await buildReport({
      arms: [GATE_ARMS.baseline, GATE_ARMS.pages],
      tasks: tasks50,
      repeats: 2,
      passAt: {
        [GATE_ARMS.baseline]: planFor(tasks50, 1),
        [GATE_ARMS.pages]: planFor(tasks50, 1, midrOverrides),
      },
      tokens: { [GATE_ARMS.baseline]: [1000], [GATE_ARMS.pages]: [1000] },
    }),
  )

  // P2 cost reduction only 10%: everything else is the happy path.
  const p2Cost10 = withEvidence(
    await buildReport({
      arms: [GATE_ARMS.pages, GATE_ARMS.truncate, GATE_ARMS.view],
      tasks: tasks20,
      passAt: {
        [GATE_ARMS.pages]: planFor(tasks20, 2),
        [GATE_ARMS.truncate]: planFor(tasks20, 2),
        [GATE_ARMS.view]: planFor(tasks20, 1),
      },
      tokens: { [GATE_ARMS.pages]: [1000], [GATE_ARMS.truncate]: [900], [GATE_ARMS.view]: [1800] },
    }),
  )

  // P2 success below truncation: A3-V solves 1 of 2 repeats on two tasks where
  // A3-T solves both, while A3/A1 are no better there (so MIDR stays 0).
  const twoLose = { 'convention-1': [2, null], 'convention-2': [2, null] }
  const twoLoseFast = { 'convention-1': [1, null], 'convention-2': [1, null] }
  const p2SuccessBelow = withEvidence(
    await buildReport({
      arms: [GATE_ARMS.baseline, GATE_ARMS.pages, GATE_ARMS.truncate, GATE_ARMS.view],
      tasks: tasks20,
      repeats: 2,
      passAt: {
        [GATE_ARMS.baseline]: planFor(tasks20, 2, twoLose),
        [GATE_ARMS.pages]: planFor(tasks20, 2, twoLose),
        [GATE_ARMS.truncate]: planFor(tasks20, 2),
        [GATE_ARMS.view]: planFor(tasks20, 1, twoLoseFast),
      },
      tokens: { [GATE_ARMS.baseline]: [1000], [GATE_ARMS.pages]: [1000], [GATE_ARMS.truncate]: [900], [GATE_ARMS.view]: [800] },
    }),
  )

  // P2 category harm: every pooled/paired check passes, but one stale-trap task
  // loses 4 of 5 repeats, i.e. weighted loss 0.8 over 12 stale-trap tasks = 6.7%
  // (> 5%) while the pooled loss is 0.8/60 = 1.3%. A3 loses the same repeats so
  // MIDR vs A3 and the success/A3 comparison stay clean; only the per-category
  // MIDR (measured against A1) can block promotion.
  const categoryHarm = { 'stale-trap-1': [1, null, null, null, null] }
  const p2CategoryHarm = withEvidence(
    await buildReport({
      arms: [GATE_ARMS.baseline, GATE_ARMS.pages, GATE_ARMS.truncate, GATE_ARMS.view],
      tasks: tasks60,
      repeats: 5,
      passAt: {
        [GATE_ARMS.baseline]: planFor(tasks60, 2),
        [GATE_ARMS.pages]: planFor(tasks60, 2, categoryHarm),
        [GATE_ARMS.truncate]: planFor(tasks60, 2),
        [GATE_ARMS.view]: planFor(tasks60, 1, categoryHarm),
      },
      tokens: { [GATE_ARMS.baseline]: [1000], [GATE_ARMS.pages]: [1000], [GATE_ARMS.truncate]: [900], [GATE_ARMS.view]: [800] },
    }),
  )

  // A fingerprint that was captured but not verified in-run: P1 accepts the
  // frozen record, P2 does not (its integrity rule requires the in-run check).
  const p1Unverified = { ...p1Happy, bank: { ...p1Happy.bank, verified: false } }
  const p2Unverified = { ...p2Happy, bank: { ...p2Happy.bank, verified: false } }
  // Evidence failures fail the gate instead of throwing.
  const p1MissingFingerprint = {
    ...p1Happy,
    fingerprint: null,
    bank: { ...p1Happy.bank, fingerprint: null, verified: false },
  }
  const p1Incomplete = {
    ...p1Happy,
    completeness: { ok: false, problems: ['missing run: convention-1 · A3 · repeat 0'] },
  }
  const p2MissingFingerprint = {
    ...p2Happy,
    fingerprint: null,
    bank: { ...p2Happy.bank, fingerprint: null, verified: false },
  }
  // One task without a category: its MIDR cannot be attributed, so the
  // risk-category check must fail rather than silently read a smaller slice.
  const p2Uncategorized = {
    ...p2Happy,
    tasks: p2Happy.tasks.map((task) => (task.id === 'convention-1' ? { ...task, category: undefined } : task)),
  }

  return {
    tasks20,
    p1Happy,
    p2Happy,
    p1AttemptsFlat,
    p1SuccessDrop,
    p1Midr6,
    p2Cost10,
    p2SuccessBelow,
    p2CategoryHarm,
    p1Unverified,
    p2Unverified,
    p1MissingFingerprint,
    p1Incomplete,
    p2MissingFingerprint,
    p2Uncategorized,
  }
}

// ---------------------------------------------------------------------------
// Gate helpers / option validation / argument parsing
// ---------------------------------------------------------------------------

function helperChecks(fixtures) {
  ok(Object.isFrozen(DEFAULT_GATE_OPTIONS), 'DEFAULT_GATE_OPTIONS is frozen')
  deepEqual(
    Object.keys(DEFAULT_GATE_OPTIONS).sort(),
    ['attemptsAlpha', 'bootstraps', 'categoryMidrThreshold', 'costRatioCeiling', 'costReduction', 'midrThreshold', 'nonInferiorityMargin', 'seed'],
    'DEFAULT_GATE_OPTIONS covers the preregistered table',
  )
  equal(DEFAULT_GATE_OPTIONS.midrThreshold, 0.05, 'MIDR ceiling default')
  equal(DEFAULT_GATE_OPTIONS.nonInferiorityMargin, 0.02, 'non-inferiority margin default')
  equal(DEFAULT_GATE_OPTIONS.costReduction, 0.15, 'cost reduction default')
  equal(DEFAULT_GATE_OPTIONS.costRatioCeiling, 1.05, 'cost ratio ceiling default')
  equal(DEFAULT_GATE_OPTIONS.seed, 20260101, 'bootstrap seed default')

  // rowsForArm / metricOf / tasksById / rowsForCategory are tolerant of partial
  // reports but reject a non-object report.
  equal(rowsForArm(fixtures.p1Happy, GATE_ARMS.pages).length, 20, 'A3 rows')
  equal(rowsForArm(fixtures.p1Happy, 'A2').length, 0, 'missing arm has no rows')
  equal(rowsForArm({}, GATE_ARMS.pages).length, 0, 'missing rows array tolerated')
  throws(() => rowsForArm(null, GATE_ARMS.pages), /rowsForArm: report must be a report object/, 'rowsForArm rejects null')
  throws(() => rowsForArm([], GATE_ARMS.pages), /rowsForArm: report must be a report object/, 'rowsForArm rejects an array')

  equal(metricOf(fixtures.p1Happy, GATE_ARMS.pages, 'costPerSolved'), 800, 'A3 cost per solved')
  equal(metricOf(fixtures.p1Happy, GATE_ARMS.baseline, 'costPerSolved'), 2000, 'A1 cost per solved')
  equal(metricOf(fixtures.p1Happy, 'A9', 'costPerSolved'), null, 'unknown arm metric')
  equal(metricOf({ metrics: { A3: { costPerSolved: null } } }, 'A3', 'costPerSolved'), null, 'null metric stays null')
  equal(metricOf({}, 'A3', 'costPerSolved'), null, 'missing metrics tolerated')
  throws(() => metricOf('report', 'A3', 'costPerSolved'), /metricOf: report must be a report object/, 'metricOf rejects a string')

  const tasks = tasksById(fixtures.p1Happy)
  equal(tasks.size, 20, 'tasksById size')
  equal(tasks.get('convention-1').category, 'convention', 'task category recorded')
  equal(tasksById({ tasks: ['x', { id: 'y' }] }).size, 2, 'string and object task entries')
  equal(tasksById({}).size, 0, 'missing tasks array tolerated')
  throws(() => tasksById(null), /tasksById: report must be a report object/, 'tasksById rejects null')

  const staleTrapRows = rowsForCategory(fixtures.p1Happy, 'stale-trap')
  equal(new Set(staleTrapRows.map((row) => row.taskId)).size, 4, 'stale-trap task ids')
  equal(rowsForCategory(fixtures.p1Happy, 'stale_trap').length, staleTrapRows.length, 'category aliases normalize')
  equal(rowsForCategory(fixtures.p1Happy, 'no-such-category').length, 0, 'unknown category has no rows')
  throws(() => rowsForCategory(undefined, 'convention'), /rowsForCategory: report must be a report object/, 'rowsForCategory rejects undefined')

  // Option merging and validation.
  const custom = normalizeGateOptions({ midrThreshold: 0.1, bootstraps: 100, costRatioCeiling: 1.2 })
  equal(custom.midrThreshold, 0.1, 'midr override')
  equal(custom.bootstraps, 100, 'bootstraps override')
  equal(custom.costRatioCeiling, 1.2, 'cost ratio override')
  equal(custom.costReduction, DEFAULT_GATE_OPTIONS.costReduction, 'unspecified values keep defaults')
  throws(() => normalizeGateOptions({ midrThreshold: 2 }), /rate in \[0, 1\]/, 'rate above 1 rejected')
  throws(() => normalizeGateOptions({ attemptsAlpha: 0 }), /rate in \(0, 1\)/, 'alpha 0 rejected')
  throws(() => normalizeGateOptions({ bootstraps: 0 }), /integer >= 1/, 'bootstraps 0 rejected')
  throws(() => normalizeGateOptions({ seed: Number.NaN }), /finite number/, 'NaN seed rejected')
  throws(() => normalizeGateOptions([]), /must be an object/, 'array options rejected')

  // CLI argument parsing (same parser main() uses).
  const parsed = parseGateArgs([
    '--p1',
    'p1.json',
    '--p2=p2.json',
    '--baseline-report',
    'base.json',
    '--midr-threshold',
    '0.1',
    '--cost-ratio',
    '1.2',
    '--json',
  ])
  equal(parsed.p1, 'p1.json', '--p1 parsed')
  equal(parsed.p2, 'p2.json', '--p2=value parsed')
  equal(parsed.baselineReport, 'base.json', '--baseline-report parsed')
  equal(parsed.options.midrThreshold, 0.1, '--midr-threshold parsed')
  equal(parsed.options.costRatioCeiling, 1.2, '--cost-ratio parsed')
  equal(parsed.json, true, '--json parsed')
  equal(parseGateArgs(['--help']).help, true, '--help parsed')
  throws(() => parseGateArgs(['--bogus']), /unknown argument/, 'unknown flag rejected')
  throws(() => parseGateArgs(['--p1']), /requires a value/, 'missing value rejected')
  throws(() => parseGateArgs(['--midr-threshold', '1.5']), /rate between 0 and 1/, 'bad rate rejected')
  throws(() => parseGateArgs(['--attempts-alpha', '0']), /strictly between 0 and 1/, 'bad alpha rejected')
}

// ---------------------------------------------------------------------------
// MIDR helper
// ---------------------------------------------------------------------------

function attemptRow(taskId, arm, repeat, attempt, passed) {
  return { taskId, arm, repeat, attempt, passed, tokens: 10, usage: null, durationMs: 1, cost: 10 }
}

function midrChecks() {
  const baselineRows = [
    attemptRow('t1', 'A1', 0, 1, true),
    attemptRow('t2', 'A1', 0, 1, true),
    attemptRow('t3', 'A1', 0, 1, true),
    attemptRow('t4', 'A1', 0, 1, true),
  ]
  const treatmentRows = [
    attemptRow('t1', 'A3', 0, 1, true),
    attemptRow('t2', 'A3', 0, 1, true),
    attemptRow('t3', 'A3', 0, 1, true),
    attemptRow('t4', 'A3', 0, 1, false),
  ]
  const result = midrAgainst([...baselineRows, ...treatmentRows], 'A1', 'A3')
  equal(result.available, true, 'MIDR is available')
  equal(result.tasks, 4, 'four shared tasks')
  approx(result.midr, 0.25, 1e-9, 'MIDR = weighted regressed / baseline-solved')
  deepEqual(result.regressedTaskIds, ['t4'], 'regressed task recorded')

  const noBaseline = midrAgainst(treatmentRows, 'A1', 'A3')
  equal(noBaseline.available, false, 'missing baseline is unavailable')
  includes(noBaseline.reason, 'A1 baseline rows unavailable', 'missing baseline reason')
  equal(noBaseline.midr, null, 'unavailable MIDR is null')

  const noTreatment = midrAgainst(baselineRows, 'A1', 'A3')
  equal(noTreatment.available, false, 'missing treatment is unavailable')
  includes(noTreatment.reason, 'A3 treatment rows unavailable', 'missing treatment reason')

  const disjoint = midrAgainst([...baselineRows, attemptRow('t9', 'A3', 0, 1, true)], 'A1', 'A3')
  equal(disjoint.available, false, 'no shared tasks is unavailable')
  includes(disjoint.reason, 'no shared tasks', 'no shared tasks reason')

  // Malformed rows are ignored, not fatal: one junk entry must not hide the
  // measurable MIDR.
  const tolerant = midrAgainst([...baselineRows, ...treatmentRows, { nope: true }, null], 'A1', 'A3')
  equal(tolerant.available, true, 'malformed rows are ignored')
  approx(tolerant.midr, 0.25, 1e-9, 'MIDR unchanged by junk rows')

  throws(() => midrAgainst(null, 'A1', 'A3'), /requires an array of attempt rows/, 'non-array rows rejected')
}

// ---------------------------------------------------------------------------
// P1 gate
// ---------------------------------------------------------------------------

function findCheck(result, id) {
  return result.checks.find((check) => check.id === id)
}

function checkIds(result) {
  return result.checks.map((check) => check.id)
}

function passingIds(result) {
  return result.checks.filter((check) => !check.passed).map((check) => check.id)
}

function p1Checks(fixtures) {
  const happy = evaluateP1(fixtures.p1Happy)
  equal(happy.gate, 'P1', 'gate id')
  equal(happy.primary, P1_PRIMARY, 'preregistered primary')
  equal(happy.verdict, 'pass', 'happy P1 verdict')
  equal(happy.recommendation, 'proceed-to-P2', 'happy P1 recommendation')
  equal(happy.problems.length, 0, 'no P1 problems')
  deepEqual(
    checkIds(happy),
    ['p1-midr', 'p1-success-noninferiority', 'p1-attempts-improved', 'p1-cost-recorded', 'p1-integrity'],
    'P1 check table',
  )
  ok(happy.checks.every((check) => check.passed), 'every P1 check passes')
  equal(happy.midr.vsA1.available, true, 'MIDR available')
  equal(happy.midr.vsA1.tasks, 20, 'MIDR shared tasks')
  approx(happy.midr.vsA1.midr, 0, 1e-9, 'MIDR zero')
  approx(happy.metrics.success.ciLow, 0, 1e-9, 'success CI low')
  approx(happy.metrics.attempts.meanDiff, -1, 1e-9, 'paired attempts mean diff')
  equal(happy.metrics.attempts.mean, -1, 'metrics.attempts.mean aliases meanDiff')
  ok(happy.metrics.attempts.pValue < 0.05, 'attempts p-value below alpha')
  equal(happy.completeness, true, 'completeness recorded')
  equal(happy.fingerprint, FINGERPRINT, 'fingerprint recorded')

  // MIDR 6%: above the 5% ceiling => fail + stop.
  const midrOver = evaluateP1(fixtures.p1Midr6)
  equal(midrOver.verdict, 'fail', 'MIDR 6% fails P1')
  equal(midrOver.recommendation, 'stop', 'failed P1 stops')
  approx(midrOver.midr.vsA1.midr, 0.06, 1e-9, 'MIDR is 6%')
  const midrCheck = findCheck(midrOver, 'p1-midr')
  equal(midrCheck.passed, false, 'p1-midr fails')
  approx(midrCheck.observed, 0.06, 1e-9, 'p1-midr measured value')
  equal(midrCheck.threshold, 0.05, 'p1-midr threshold')
  includes(midrCheck.detail, '6.0%', 'p1-midr prints the measured rate')

  // Success non-inferiority: CI low below -2% fails even though MIDR is at the
  // ceiling (5%).
  const drop = evaluateP1(fixtures.p1SuccessDrop)
  equal(drop.verdict, 'fail', 'success drop fails P1')
  const successCheck = findCheck(drop, 'p1-success-noninferiority')
  equal(successCheck.passed, false, 'p1-success-noninferiority fails')
  ok(successCheck.observed < -0.02, `CI low below -2% (got ${successCheck.observed})`)
  equal(successCheck.threshold, -0.02, 'non-inferiority threshold')
  equal(findCheck(drop, 'p1-midr').passed, true, 'MIDR at the 5% ceiling still passes')

  // Attempts not improved: the only failing P1 check.
  const flat = evaluateP1(fixtures.p1AttemptsFlat)
  equal(flat.verdict, 'fail', 'flat attempts fail P1')
  deepEqual(passingIds(flat), ['p1-attempts-improved'], 'only attempts improved fails')
  approx(findCheck(flat, 'p1-attempts-improved').observed, 0, 1e-9, 'attempts mean diff is 0')

  // Missing evidence fails the integrity check (never throws).
  const noFingerprint = evaluateP1(fixtures.p1MissingFingerprint)
  equal(noFingerprint.verdict, 'fail', 'missing fingerprint fails P1')
  equal(noFingerprint.fingerprint, null, 'fingerprint is null')
  equal(findCheck(noFingerprint, 'p1-integrity').passed, false, 'p1-integrity fails')
  includes(findCheck(noFingerprint, 'p1-integrity').detail, 'fingerprint', 'integrity names the fingerprint')
  const incomplete = evaluateP1(fixtures.p1Incomplete)
  equal(findCheck(incomplete, 'p1-integrity').passed, false, 'incomplete report fails integrity')
  includes(findCheck(incomplete, 'p1-integrity').detail, 'completeness.ok is not true', 'integrity names completeness')

  const captureOnly = evaluateP1(fixtures.p1Unverified)
  equal(captureOnly.verdict, 'pass', 'P1 accepts a captured (not in-run verified) fingerprint')
  equal(findCheck(captureOnly, 'p1-integrity').passed, true, 'P1 integrity passes on the frozen record')
  includes(findCheck(captureOnly, 'p1-integrity').detail, 'captured (not verified)', 'integrity says it was not verified')

  // A report with no usable rows fails every measured check with a reason.
  const empty = evaluateP1({ rows: [], tasks: [], metrics: {}, completeness: { ok: true }, fingerprint: FINGERPRINT })
  equal(empty.verdict, 'fail', 'empty report fails P1')
  deepEqual(checkIds(empty), checkIds(happy), 'empty report keeps the check table')
  equal(passingIds(empty).length, 4, 'four measured checks fail')
  includes(findCheck(empty, 'p1-midr').detail, 'A1 baseline rows unavailable', 'empty report names the baseline')

  throws(() => evaluateP1(null), /evaluateP1: report must be a report object/, 'P1 rejects null report')
  throws(() => evaluateP1([]), /evaluateP1: report must be a report object/, 'P1 rejects array report')
  throws(() => evaluateP1('report'), /evaluateP1: report must be a report object/, 'P1 rejects string report')
}

// ---------------------------------------------------------------------------
// P2 gate
// ---------------------------------------------------------------------------

function p2Checks(fixtures) {
  const happy = evaluateP2(fixtures.p2Happy, {}, { baselineReport: fixtures.p1Happy })
  equal(happy.gate, 'P2', 'gate id')
  equal(happy.primary, P2_PRIMARY, 'P2 primary')
  equal(happy.secondary, P2_SECONDARY, 'P2 secondary')
  equal(happy.verdict, 'pass', 'happy P2 verdict')
  equal(happy.decision, 'promote', 'happy P2 decision')
  equal(happy.midr.baselineSource, 'baseline-report', 'A1 rows come from the P1 report')
  deepEqual(
    checkIds(happy),
    [
      'p2-midr-vs-a1',
      'p2-midr-vs-a3',
      'p2-success-vs-a3t',
      'p2-success-vs-a3',
      'p2-attempts',
      'p2-cost',
      'p2-integrity',
      'p2-midr-risk-categories',
    ],
    'P2 check table',
  )
  ok(happy.checks.every((check) => check.passed), 'every P2 check passes')
  equal(happy.problems.length, 0, 'no P2 problems')
  approx(happy.metrics.costReduction, 0.6, 1e-9, 'cost reduction vs A3')
  approx(happy.metrics.costRatio, 800 / 1800, 1e-6, 'cost ratio vs A3-T')
  equal(happy.metrics.attempts.view, 1, 'A3-V attempts')
  equal(happy.fingerprint, FINGERPRINT, 'P2 fingerprint recorded')
  equal(happy.midr.vsA1.available, true, 'MIDR vs A1 available')
  for (const category of RISK_CATEGORIES) {
    equal(happy.midr.byCategory[category].available, true, `${category} MIDR available`)
    approx(happy.midr.byCategory[category].midr, 0, 1e-9, `${category} MIDR zero`)
  }

  // Cost reduction only 10% => the cost check fails and the decision is opt-in.
  const cost10 = evaluateP2(fixtures.p2Cost10, {}, { baselineReport: fixtures.p1Happy })
  equal(cost10.verdict, 'fail', 'cost 10% fails P2')
  equal(cost10.decision, 'opt-in', 'cost 10% keeps the feature opt-in')
  deepEqual(passingIds(cost10), ['p2-cost'], 'only p2-cost fails')
  includes(findCheck(cost10, 'p2-cost').detail, '10.0%', 'cost detail prints the reduction')
  approx(findCheck(cost10, 'p2-cost').observed, 0.1, 1e-9, 'p2-cost measured reduction')

  // Success below A3-T (mean < -2%) => opt-in, no MIDR harm.
  const below = evaluateP2(fixtures.p2SuccessBelow)
  equal(below.verdict, 'fail', 'success below truncation fails P2')
  equal(below.decision, 'opt-in', 'success below truncation is opt-in')
  deepEqual(passingIds(below), ['p2-success-vs-a3t'], 'only the A3-T success check fails')
  equal(findCheck(below, 'p2-attempts').passed, true, 'attempts check still passes')
  ok(findCheck(below, 'p2-success-vs-a3t').observed < -0.02, 'mean difference below the margin')
  equal(below.midr.baselineSource, 'report', 'A1 rows from the P2 report win')

  // Per-category MIDR: pooled checks pass, the stale-trap slice does not.
  const categoryHarm = evaluateP2(fixtures.p2CategoryHarm)
  equal(categoryHarm.decision, 'rollback', 'category MIDR above the ceiling rolls back')
  deepEqual(passingIds(categoryHarm), ['p2-midr-risk-categories'], 'only the category check fails')
  ok(categoryHarm.midr.vsA1.midr <= DEFAULT_GATE_OPTIONS.midrThreshold, 'pooled MIDR vs A1 is within budget')
  ok(categoryHarm.midr.vsA3.midr <= DEFAULT_GATE_OPTIONS.midrThreshold, 'pooled MIDR vs A3 is within budget')
  approx(categoryHarm.midr.byCategory['stale-trap'].midr, 0.8 / 12, 1e-4, 'stale-trap weighted MIDR is 6.7%')
  approx(categoryHarm.midr.byCategory['no-memory'].midr, 0, 1e-9, 'no-memory MIDR is zero')
  const categoryCheck = findCheck(categoryHarm, 'p2-midr-risk-categories')
  equal(categoryCheck.passed, false, 'risk-category check fails')
  approx(categoryCheck.observed, 0.8 / 12, 1e-4, 'risk-category observed value')
  includes(categoryCheck.detail, 'stale-trap', 'category detail names stale-trap')

  // A3 rows missing => MIDR(A3-V | A3) cannot be verified.
  const noPages = {
    ...fixtures.p2Happy,
    rows: fixtures.p2Happy.rows.filter((row) => row.arm !== GATE_ARMS.pages),
    metrics: { ...fixtures.p2Happy.metrics },
  }
  delete noPages.metrics[GATE_ARMS.pages]
  const noPagesResult = evaluateP2(noPages, {}, { baselineReport: fixtures.p1Happy })
  equal(findCheck(noPagesResult, 'p2-midr-vs-a3').passed, false, 'missing A3 rows fails MIDR vs A3')
  includes(findCheck(noPagesResult, 'p2-midr-vs-a3').detail, 'A3 baseline rows unavailable', 'names the missing A3 arm')
  equal(noPagesResult.decision, 'opt-in', 'unverifiable MIDR keeps the feature opt-in')

  // No A1 rows anywhere => the documented reason, decision opt-in.
  const noBaseline = evaluateP2(fixtures.p2Happy)
  const midrA1 = findCheck(noBaseline, 'p2-midr-vs-a1')
  equal(midrA1.passed, false, 'missing A1 rows fails MIDR vs A1')
  includes(midrA1.detail, 'A1 baseline rows unavailable', 'documented A1 baseline reason')
  equal(noBaseline.midr.baselineSource, null, 'no baseline source')
  equal(noBaseline.decision, 'opt-in', 'unverifiable P2 MIDR is opt-in')
  equal(findCheck(noBaseline, 'p2-midr-vs-a3').passed, true, 'MIDR vs A3 still available')

  // Uncategorized task => promotion cannot be verified.
  const uncategorized = evaluateP2(fixtures.p2Uncategorized, {}, { baselineReport: fixtures.p1Happy })
  const uncategorizedCheck = findCheck(uncategorized, 'p2-midr-risk-categories')
  equal(uncategorizedCheck.passed, false, 'uncategorized task fails the category check')
  includes(uncategorizedCheck.detail, 'uncategorized', 'detail names uncategorized tasks')
  includes(uncategorizedCheck.detail, 'convention-1', 'detail names the task')
  equal(uncategorized.decision, 'opt-in', 'uncategorized tasks never promote')

  // Missing fingerprint => integrity fails.
  const noFingerprint = evaluateP2(fixtures.p2MissingFingerprint, {}, { baselineReport: fixtures.p1Happy })
  equal(noFingerprint.verdict, 'fail', 'missing fingerprint fails P2')
  equal(findCheck(noFingerprint, 'p2-integrity').passed, false, 'p2-integrity fails')
  equal(noFingerprint.fingerprint, null, 'P2 fingerprint is null')
  equal(noFingerprint.decision, 'opt-in', 'missing evidence keeps the feature opt-in')

  // P2 requires the fingerprint to have been verified in-run.
  const unverified = evaluateP2(fixtures.p2Unverified, {}, { baselineReport: fixtures.p1Happy })
  equal(findCheck(unverified, 'p2-integrity').passed, false, 'P2 rejects a capture-only fingerprint')
  includes(findCheck(unverified, 'p2-integrity').detail, 'not verified in-run', 'P2 names the verification rule')
  equal(unverified.verdict, 'fail', 'capture-only fingerprint fails P2')
  equal(unverified.decision, 'opt-in', 'capture-only fingerprint keeps the feature opt-in')

  throws(() => evaluateP2(null), /evaluateP2: report must be a report object/, 'P2 rejects null report')
  throws(
    () => evaluateP2(fixtures.p2Happy, {}, { baselineReport: [] }),
    /evaluateP2: baselineReport must be a report object/,
    'P2 rejects an invalid baseline report',
  )
}

// ---------------------------------------------------------------------------
// decide() + formatGates()
// ---------------------------------------------------------------------------

function decisionChecks(fixtures) {
  const p1 = evaluateP1(fixtures.p1Happy)
  const p1Flat = evaluateP1(fixtures.p1AttemptsFlat)
  const p1Midr = evaluateP1(fixtures.p1Midr6)
  const p2 = evaluateP2(fixtures.p2Happy, {}, { baselineReport: fixtures.p1Happy })
  const p2Cost = evaluateP2(fixtures.p2Cost10, {}, { baselineReport: fixtures.p1Happy })
  const p2Category = evaluateP2(fixtures.p2CategoryHarm)

  const promote = decide({ p1, p2 })
  equal(promote.decision, 'promote', 'both gates pass => promote')
  equal(promote.reasons.length, 0, 'promote has no reasons')
  equal(promote.p1, p1, 'p1 carried through')
  equal(promote.p2, p2, 'p2 carried through')

  const p1Only = decide({ p1 })
  equal(p1Only.decision, 'opt-in', 'P1 alone cannot promote')
  equal(p1Only.p2, null, 'p2 is null')
  includes(p1Only.reasons.join(' '), 'P2 not provided', 'P2-not-provided reason')

  const p2Only = decide({ p2 })
  equal(p2Only.decision, 'opt-in', 'P2 alone cannot promote without P1')
  includes(p2Only.reasons.join(' '), 'P1 not provided', 'P1-not-provided reason')

  const blocked = decide({ p1: p1Flat, p2 })
  equal(blocked.decision, 'opt-in', 'failed P1 blocks P2 promotion')
  includes(blocked.reasons.join(' '), 'P1 failed', 'names the failed P1')
  includes(blocked.reasons.join(' '), 'p1-attempts-improved', 'names the failing P1 check')

  const midrRollback = decide({ p1: p1Midr, p2 })
  equal(midrRollback.decision, 'rollback', 'P1 MIDR above the ceiling => rollback')
  includes(midrRollback.reasons.join(' '), 'p1-midr', 'rollback names the P1 MIDR check')

  const categoryRollback = decide({ p1, p2: p2Category })
  equal(categoryRollback.decision, 'rollback', 'risk-category MIDR above the ceiling => rollback')
  includes(categoryRollback.reasons.join(' '), 'p2-midr-risk-categories', 'rollback names the category check')

  const optIn = decide({ p1, p2: p2Cost })
  equal(optIn.decision, 'opt-in', 'non-MIDR P2 failure is opt-in')
  includes(optIn.reasons.join(' '), 'p2-cost', 'names the failing P2 check')

  const nothing = decide({})
  equal(nothing.decision, 'opt-in', 'no evidence => opt-in')
  equal(nothing.p1, null, 'no p1')
  equal(nothing.p2, null, 'no p2')

  throws(() => decide({ p1: 'nope' }), /p1 must be a gate result object/, 'decide rejects a non-object p1')

  // formatGates(): check marks, measured values, verdict/decision, reasons.
  const promoteText = formatGates(promote)
  includes(promoteText, 'P1 memory source value', 'P1 block')
  includes(promoteText, 'P2 injection view / budget', 'P2 block')
  includes(promoteText, 'PASS', 'check marks')
  includes(promoteText, 'verdict: pass', 'verdict line')
  includes(promoteText, 'recommendation: proceed-to-P2', 'P1 recommendation')
  includes(promoteText, 'decision: promote', 'decision line')
  includes(promoteText, 'MIDR', 'measured MIDR value')

  const rollbackText = formatGates(midrRollback)
  includes(rollbackText, 'FAIL', 'failure marks')
  includes(rollbackText, 'decision: rollback', 'rollback decision')
  includes(rollbackText, 'reasons:', 'reasons block')
  includes(rollbackText, 'p1-midr', 'rollback reason names the check')

  const singleText = formatGates(p1)
  includes(singleText, 'verdict: pass', 'single-gate verdict')
  includes(singleText, 'recommendation: proceed-to-P2', 'single-gate recommendation')
  ok(!singleText.includes('decision:'), 'single gate has no protocol decision')

  throws(() => formatGates(null), /gate result object/, 'formatGates rejects null')
}

// ---------------------------------------------------------------------------
// CLI (spawned, offline, temp files only)
// ---------------------------------------------------------------------------

function writeJsonReport(directory, name, report) {
  const file = join(directory, name)
  writeFileSync(file, `${JSON.stringify(report)}\n`, 'utf8')
  return file
}

function runCli(args) {
  const result = spawnSync(process.execPath, [GATES_FILE, ...args], {
    cwd: HERE,
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
  })
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error ?? null,
  }
}

function parseCliJson(result, label) {
  try {
    return JSON.parse(result.stdout)
  } catch (error) {
    fail(`${label}: stdout is not a single JSON object (${describeError(error)})`)
    return null
  }
}

function cliChecks(fixtures, tempRoot) {
  const directory = join(tempRoot, 'reports')
  mkdirSync(directory, { recursive: true })
  const files = {
    p1Happy: writeJsonReport(directory, 'p1-happy.json', fixtures.p1Happy),
    p1Flat: writeJsonReport(directory, 'p1-flat.json', fixtures.p1AttemptsFlat),
    p1Midr6: writeJsonReport(directory, 'p1-midr6.json', fixtures.p1Midr6),
    p2Happy: writeJsonReport(directory, 'p2-happy.json', fixtures.p2Happy),
    p2Cost10: writeJsonReport(directory, 'p2-cost10.json', fixtures.p2Cost10),
    p2Category: writeJsonReport(directory, 'p2-category.json', fixtures.p2CategoryHarm),
  }

  // --help exits 0 and documents every required flag.
  const help = runCli(['--help'])
  equal(help.status, 0, '--help exits 0')
  for (const flag of ['--p1', '--p2', '--baseline-report', '--midr-threshold', '--noninferiority-margin', '--attempts-alpha', '--cost-reduction', '--cost-ratio', '--json']) {
    includes(help.stdout, flag, `--help lists ${flag}`)
  }

  // Usage errors exit 2.
  const missingReports = runCli([])
  equal(missingReports.status, 2, 'no reports exits 2')
  includes(missingReports.stderr, 'at least one of --p1 or --p2', 'usage names the missing reports')
  const unknownFlag = runCli(['--bogus'])
  equal(unknownFlag.status, 2, 'unknown flag exits 2')
  includes(unknownFlag.stderr, 'unknown argument', 'unknown flag reason')
  const missingValue = runCli(['--p1'])
  equal(missingValue.status, 2, 'missing value exits 2')
  includes(missingValue.stderr, 'requires a value', 'missing value reason')
  const baselineOnly = runCli(['--baseline-report', files.p1Happy])
  equal(baselineOnly.status, 2, '--baseline-report without --p2 exits 2')
  includes(baselineOnly.stderr, 'requires --p2', 'baseline-report dependency reason')

  // Both gates pass => exit 0 and promote in the JSON payload.
  const happy = runCli(['--p1', files.p1Happy, '--p2', files.p2Happy, '--baseline-report', files.p1Happy, '--json'])
  equal(happy.status, 0, 'happy path exits 0')
  const happyPayload = parseCliJson(happy, 'happy path')
  equal(happyPayload.p1.verdict, 'pass', 'JSON p1 verdict')
  equal(happyPayload.p2.decision, 'promote', 'JSON p2 decision')
  equal(happyPayload.decision, 'promote', 'combined JSON decision')
  equal(happyPayload.reasons.length, 0, 'promote has no reasons')
  equal(happyPayload.options.midrThreshold, DEFAULT_GATE_OPTIONS.midrThreshold, 'JSON echoes resolved options')

  equal(Array.isArray(happyPayload.exploratoryArms), true, 'JSON carries the exploratory arm list')
  equal(happyPayload.exploratoryArms.length, 0, 'a report of the gate matrix has no exploratory arms')

  // A report carrying an arm the matrix does not judge must say so.
  const withCandidate = writeJsonReport(directory, 'p2-exploratory.json', {
    ...fixtures.p2Happy,
    arms: [...fixtures.p2Happy.arms, { arm: 'A3-H' }],
  })
  const candidateJson = runCli(['--p2', withCandidate, '--baseline-report', files.p1Happy, '--json'])
  equal(candidateJson.status, 0, 'the extra arm does not change the gate result')
  deepEqual(parseCliJson(candidateJson, 'exploratory arm').exploratoryArms, ['A3-H'], 'the arm is named in JSON')
  const candidateText = runCli(['--p2', withCandidate, '--baseline-report', files.p1Happy])
  includes(candidateText.stdout, 'exploratory arms outside the gate matrix: A3-H', 'the text report names it too')
  includes(candidateText.stdout, 'reported, not gated', 'and says it was not judged')

  const happyText = runCli(['--p1', files.p1Happy, '--p2', files.p2Happy, '--baseline-report', files.p1Happy])
  equal(happyText.status, 0, 'text happy path exits 0')
  includes(happyText.stdout, 'PASS', 'text report has check marks')
  includes(happyText.stdout, 'verdict: pass', 'text report has a verdict')
  includes(happyText.stdout, 'decision: promote', 'text report has the decision')

  // A single report passes on its own (exit 0) but cannot promote.
  const p1Only = runCli(['--p1', files.p1Happy, '--json'])
  equal(p1Only.status, 0, 'P1-only pass exits 0')
  const p1OnlyPayload = parseCliJson(p1Only, 'P1 only')
  equal(p1OnlyPayload.p2, null, 'P1-only has no P2 result')
  equal(p1OnlyPayload.decision, 'opt-in', 'P1-only protocol decision is opt-in')
  includes(p1OnlyPayload.reasons.join(' '), 'P2 not provided', 'P1-only names the missing P2')

  const p1OnlyText = runCli(['--p1', files.p1Happy])
  equal(p1OnlyText.status, 0, 'P1-only text exits 0')
  includes(p1OnlyText.stdout, 'provided gates: pass', 'P1-only explains the exit code')

  const p2Only = runCli(['--p2', files.p2Happy, '--baseline-report', files.p1Happy, '--json'])
  equal(p2Only.status, 0, 'P2-only promote exits 0')
  const p2OnlyPayload = parseCliJson(p2Only, 'P2 only')
  equal(p2OnlyPayload.p2.decision, 'promote', 'P2-only gate decision is promote')
  equal(p2OnlyPayload.decision, 'opt-in', 'P2-only protocol decision is opt-in')
  includes(p2OnlyPayload.reasons.join(' '), 'P1 not provided', 'P2-only names the missing P1')

  // Failing gates exit 1.
  const failingP1 = runCli(['--p1', files.p1Flat])
  equal(failingP1.status, 1, 'failing P1 exits 1')
  includes(failingP1.stdout, 'p1-attempts-improved', 'text report names the failing check')
  includes(failingP1.stdout, 'verdict: fail', 'text report shows the failing verdict')

  const rollback = runCli(['--p1', files.p1Midr6, '--p2', files.p2Happy, '--baseline-report', files.p1Happy, '--json'])
  equal(rollback.status, 1, 'MIDR rollback exits 1')
  equal(parseCliJson(rollback, 'rollback').decision, 'rollback', 'combined decision is rollback')

  const categoryRollback = runCli(['--p2', files.p2Category, '--json'])
  equal(categoryRollback.status, 1, 'category rollback exits 1')
  equal(parseCliJson(categoryRollback, 'category rollback').p2.decision, 'rollback', 'category decision')

  // Threshold flags feed the table: 10% reduction passes at --cost-reduction 0.05.
  const relaxedCost = runCli([
    '--p2',
    files.p2Cost10,
    '--baseline-report',
    files.p1Happy,
    '--cost-reduction',
    '0.05',
    '--json',
  ])
  equal(relaxedCost.status, 0, 'relaxed cost gate exits 0')
  equal(parseCliJson(relaxedCost, 'relaxed cost').p2.decision, 'promote', 'cost check flips with the flag')

  const echo = runCli(['--p1', files.p1Happy, '--midr-threshold', '0.4', '--json'])
  equal(echo.status, 0, 'threshold echo exits 0')
  const echoPayload = parseCliJson(echo, 'threshold echo')
  equal(echoPayload.options.midrThreshold, 0.4, 'threshold flag is echoed')
  includes(echoPayload.reasons.join(' '), 'P2 not provided', 'threshold echo keeps the P1-only reason')

  // Read/parse errors exit 2 with a precise message.
  const badFile = join(directory, 'bad.json')
  writeFileSync(badFile, '{ this is not json', 'utf8')
  const invalidJson = runCli(['--p1', badFile])
  equal(invalidJson.status, 2, 'invalid JSON exits 2')
  includes(invalidJson.stderr, 'invalid JSON', 'invalid JSON reason')
  const missingFile = runCli(['--p1', join(directory, 'does-not-exist.json')])
  equal(missingFile.status, 2, 'unreadable report exits 2')
  includes(missingFile.stderr, 'cannot read', 'unreadable report reason')
  const arrayReport = join(directory, 'array.json')
  writeFileSync(arrayReport, '[]\n', 'utf8')
  const notObject = runCli(['--p1', arrayReport])
  equal(notObject.status, 2, 'array report exits 2')
  includes(notObject.stderr, 'must be a JSON object', 'array report reason')
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  let fixtures = null
  await group('synthetic reports', async () => {
    fixtures = await buildFixtures()
    ok(fixtures.p1Happy.completeness.ok, 'P1 fixture is complete')
    ok(fixtures.p2Happy.completeness.ok, 'P2 fixture is complete')
    equal(fixtures.p1Happy.rows[0].taskId, fixtures.p1Happy.tasks[0].id, 'rows come from evaluate()')
    deepEqual(
      [...new Set(fixtures.p1Happy.tasks.map((task) => task.category))].sort(),
      [...TASK_CATEGORIES].sort(),
      'fixtures cover all five task categories',
    )
    ok(
      fixtures.p2CategoryHarm.tasks.filter((task) => task.category === 'stale-trap').length === 12,
      'category fixture has 12 stale-trap tasks (1/12 regressed > 5%)',
    )
  })
  if (fixtures === null) {
    for (const failure of failures) console.error(`FAIL ${failure.name}: ${failure.detail}`)
    console.error('gates: synthetic report setup failed')
    process.exitCode = 1
    return
  }

  await group('gate helpers, options and CLI parsing', () => helperChecks(fixtures))
  await group('midrAgainst()', () => midrChecks())
  await group('P1 gate (A3:A1)', () => p1Checks(fixtures))
  await group('P2 gate (A3-V:A3-T)', () => p2Checks(fixtures))
  await group('decide() and formatGates()', () => decisionChecks(fixtures))
  await group('exploratory arms are reported, not gated', () => {
    // A3-U, A3-R and A3-H run beside the pinned arms. If a report carries one,
    // the gate cannot judge it, so it has to say so instead of staying silent.
    equal(ungatedArms(null).length, 0, 'no report, no arms')
    equal(ungatedArms({}).length, 0, 'no arms field')
    deepEqual(ungatedArms({ arms: [{ arm: 'A3-T' }, { arm: 'A3-V' }] }), [], 'the gate matrix itself is gated')
    deepEqual(
      ungatedArms({ arms: [{ arm: 'A3-T' }, { arm: 'A3-H' }, { arm: 'A3-U' }, { arm: 'A3-H' }] }),
      ['A3-H', 'A3-U'],
      'an unknown arm is listed once, in report order',
    )
  })

  const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-eval-gates-selftest-'))
  try {
    await group('gates CLI', () => cliChecks(fixtures, tempRoot))
  } finally {
    try {
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
    } catch (error) {
      process.stderr.write(`gates selftest: could not remove ${tempRoot}: ${error && error.message}\n`)
    }
  }

  if (failures.length > 0) {
    for (const failure of failures) process.stderr.write(`FAIL ${failure.name}: ${failure.detail}\n`)
    process.stderr.write(`gates: ${failures.length} check group(s) failed\n`)
    process.exitCode = 1
  } else {
    console.log('gates: all checks passed')
  }
}

main().catch((error) => {
  process.stderr.write(`gates selftest: setup failed: ${describeError(error)}\n`)
  process.exitCode = 1
})

/**
 * Task taxonomy for the P1/P2 evidence protocol.
 *
 * A memory experiment that only counts "tasks solved" can pass while memory is
 * actively harmful on a subset: bulk convention questions improve, stale pages
 * drag the model away from the current tree, and a plain algorithm task pays
 * only the injection tax. The P1/P2 protocol therefore requires every task to
 * declare one of five prototypes, and the promotion gate reads the per-category
 * MIDR (memory-induced degradation rate) on the two categories that hide
 * regressions: `stale-trap` and `no-memory`.
 *
 * The target shares below are preregistered, not measured: they are the mix the
 * task set is written to, so a set that accidentally drifts toward "tasks where
 * memory helps" cannot quietly become the evidence base. `auditCategoryBalance`
 * reports the drift; the gate refuses promotion when the two risk categories are
 * missing because their MIDR cannot be verified.
 *
 * Zero dependencies, pure functions, no console output.
 */

/** The five task prototypes. Names are stable: reports and gate output use them. */
export const TASK_CATEGORIES = Object.freeze([
  'convention',
  'needle',
  'stale-trap',
  'multi-turn',
  'no-memory',
])

/**
 * Preregistered mix for a balanced task set.
 *
 * convention  — implicit repository conventions / historical constraints, only
 *               in commits and Pages: the P1 memory-value case.
 * needle      — a large multi-page recall whose answer sits after the first mass
 *               of text: the P2 prefix-truncation discriminator.
 * stale-trap  — the bank still holds a superseded interface/config while the
 *               tree moved on: the MIDR stress case.
 * multi-turn  — 4-6 tool interactions, possibly context compaction: repeat/delta
 *               and re-entry behaviour.
 * no-memory   — a local fix that needs no history: the pure injection tax, where
 *               MIDR must stay at zero.
 */
export const CATEGORY_SHARE_TARGETS = Object.freeze({
  convention: 0.25,
  needle: 0.25,
  'stale-trap': 0.2,
  'multi-turn': 0.15,
  'no-memory': 0.15,
})

/** Categories whose local MIDR blocks promotion (the plan's "risk categories"). */
export const RISK_CATEGORIES = Object.freeze(['stale-trap', 'no-memory'])

const ALIASES = new Map([
  ['convention', 'convention'],
  ['conventions', 'convention'],
  ['implicit-conventions', 'convention'],
  ['needle', 'needle'],
  ['long-noise', 'needle'],
  ['needle-in-haystack', 'needle'],
  ['stale-trap', 'stale-trap'],
  ['stale_trap', 'stale-trap'],
  ['stale', 'stale-trap'],
  ['stale-trap-midr', 'stale-trap'],
  ['multi-turn', 'multi-turn'],
  ['multi_turn', 'multi-turn'],
  ['multiturn', 'multi-turn'],
  ['long-horizon', 'multi-turn'],
  ['no-memory', 'no-memory'],
  ['no_memory', 'no-memory'],
  ['nomemory', 'no-memory'],
  ['local-only', 'no-memory'],
])

/**
 * Normalize a raw category to its canonical name.
 * Returns null for a missing value and the raw string for an unknown one, so an
 * audit can tell "this task forgot the field" apart from "this task misspelled
 * one of the five names".
 */
export function normalizeCategory(raw) {
  if (raw === null || raw === undefined) return null
  if (typeof raw !== 'string') return String(raw)
  const key = raw.trim().toLowerCase()
  if (!key) return null
  return ALIASES.get(key) ?? key
}

/** Canonical category of a task object, or null when absent/invalid. */
export function categoryOf(task) {
  const canonical = normalizeCategory(task && typeof task === 'object' ? task.category : undefined)
  return canonical !== null && TASK_CATEGORIES.includes(canonical) ? canonical : null
}

/** Count and share of each canonical category (invalid values counted as `invalid`). */
export function categoryDistribution(tasks) {
  const list = Array.isArray(tasks) ? tasks : []
  const counts = Object.fromEntries(TASK_CATEGORIES.map((category) => [category, 0]))
  let missing = 0
  const invalid = []
  for (const task of list) {
    const canonical = normalizeCategory(task && typeof task === 'object' ? task.category : undefined)
    if (canonical === null) {
      missing += 1
    } else if (TASK_CATEGORIES.includes(canonical)) {
      counts[canonical] += 1
    } else {
      invalid.push({ id: typeof task?.id === 'string' ? task.id : null, category: canonical })
    }
  }
  const total = list.length
  const shares = Object.fromEntries(
    TASK_CATEGORIES.map((category) => [category, total > 0 ? round(counts[category] / total, 4) : 0]),
  )
  return { total, counts, shares, missing, invalid }
}

/** Tasks belonging to one canonical category. */
export function tasksInCategory(tasks, category) {
  const wanted = normalizeCategory(category)
  const list = Array.isArray(tasks) ? tasks : []
  return list.filter((task) => categoryOf(task) === wanted)
}

/**
 * Audit a task set against the preregistered category mix.
 *
 * Hard problems are structural: an unknown category name means the set cannot
 * be read against the plan. Balance drift is a warning by default because a
 * screening set is allowed to be tuned; passing `strict: true` turns drift and
 * missing categories into problems, which the confirmation set must not have.
 */
export function auditCategoryBalance(tasks, { tolerance = 0.1, strict = false } = {}) {
  if (!Number.isFinite(tolerance) || tolerance < 0 || tolerance > 1) {
    throw new TypeError(`auditCategoryBalance: tolerance must be between 0 and 1 (got ${JSON.stringify(tolerance)})`)
  }
  const distribution = categoryDistribution(tasks)
  const problems = []
  const warnings = []
  if (distribution.invalid.length > 0) {
    for (const entry of distribution.invalid) {
      problems.push(
        `task ${entry.id ? JSON.stringify(entry.id) : '(no id)'} has unknown category ${JSON.stringify(entry.category)}; expected one of ${TASK_CATEGORIES.join(', ')}`,
      )
    }
  }
  const listed = distribution.total - distribution.missing
  if (listed === 0) {
    problems.push(`no task declares a category; expected one of ${TASK_CATEGORIES.join(', ')}`)
  } else {
    const missingShare = distribution.total > 0 ? distribution.missing / distribution.total : 0
    if (distribution.missing > 0) {
      const message = `${distribution.missing}/${distribution.total} task(s) (${(missingShare * 100).toFixed(1)}%) declare no category`
      if (strict) problems.push(message)
      else warnings.push(message)
    }
    if (strict) {
      for (const category of TASK_CATEGORIES) {
        if (distribution.counts[category] === 0) {
          problems.push(`category ${category} has no task in a strict task set; its local MIDR cannot be verified`)
        }
      }
    }
    for (const category of TASK_CATEGORIES) {
      const target = CATEGORY_SHARE_TARGETS[category]
      const actual = distribution.shares[category]
      const drift = round(actual - target, 4)
      if (Math.abs(drift) > tolerance) {
        const message = `category ${category} is ${(actual * 100).toFixed(1)}% of the set, target ${(target * 100).toFixed(1)}% (drift ${(drift * 100).toFixed(1)}pp > ${(tolerance * 100).toFixed(0)}pp)`
        if (strict) problems.push(message)
        else warnings.push(message)
      }
    }
  }
  return {
    ok: problems.length === 0,
    strict,
    tolerance,
    total: distribution.total,
    counts: distribution.counts,
    shares: distribution.shares,
    missing: distribution.missing,
    targets: { ...CATEGORY_SHARE_TARGETS },
    problems,
    warnings,
  }
}

function round(value, digits = 4) {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

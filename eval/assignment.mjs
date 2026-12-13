#!/usr/bin/env node
/**
 * Deterministic randomized assignment planning for P2R (v0.46, experimental).
 *
 * WHY: P1/P2 are paired designs (every task runs under every arm). A later P2R
 * cost/effect question may want one randomized arm per task/repeat instead of
 * the full matrix. Randomization must be reproducible and balanced, or the
 * result is neither auditable nor comparable. This module plans and validates
 * that assignment; it does not run anything and does not claim counterfactual
 * identification.
 *
 * Design: stratified by task category (or `uncategorized`), arms are assigned
 * greedily to the currently least-used arm within each category, with ties
 * broken deterministically by a sha256-based shuffle of the seed. That keeps
 * per-category arm counts within one (when the category size allows) while
 * remaining fully reproducible. No wall clock, no network, no model.
 *
 * What it does NOT do: estimate propensities, run the harness, or produce a
 * causal effect. A manifest is a plan; `eval/ab.mjs --assignment` consumes it in
 * a later/experimental mode, and the usual counterfactual caveats still apply.
 */
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ASSIGNMENT_SCHEMA = 'dsh-hindsight-tuner/random-assignment@1'
export const DEFAULT_ASSIGNMENT_SEED = 1
const MAX_REPEATS = 100
const MAX_ARMS = 32

function sha256(text) {
  return createHash('sha256').update(String(text)).digest()
}

/** Deterministic 32-bit integer stream from a seed + key. */
function hashInt(seed, key) {
  const digest = sha256(`${seed}\u0000${key}`)
  return digest.readUInt32BE(0)
}

/** Fisher-Yates with deterministic hash bytes (no Math.random). */
function shuffle(items, seed, key) {
  const out = [...items]
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = hashInt(seed, `${key}\u0000${i}`) % (i + 1)
    const tmp = out[i]
    out[i] = out[j]
    out[j] = tmp
  }
  return out
}

function fail(message) {
  throw new Error(message)
}

function normalizeTasks(tasks) {
  if (!Array.isArray(tasks) || tasks.length === 0) fail('tasks must be a non-empty array')
  const seen = new Set()
  return tasks.map((task, index) => {
    if (!task || typeof task !== 'object' || Array.isArray(task)) fail(`tasks[${index}] must be an object`)
    const id = typeof task.id === 'string' ? task.id.trim() : ''
    if (!id) fail(`tasks[${index}].id must be a non-empty string`)
    if (seen.has(id)) fail(`duplicate task id ${JSON.stringify(id)}`)
    seen.add(id)
    const category = typeof task.category === 'string' && task.category.trim()
      ? task.category.trim()
      : 'uncategorized'
    return { id, category }
  })
}

function normalizeArms(arms) {
  if (!Array.isArray(arms) || arms.length === 0) fail('arms must be a non-empty array')
  const names = []
  for (const raw of arms) {
    const name = typeof raw === 'string' ? raw.trim() : (raw && typeof raw === 'object' ? String(raw.name ?? '').trim() : '')
    if (!name) fail('every arm must be a non-empty string or {name}')
    if (!names.includes(name)) names.push(name)
  }
  if (names.length > MAX_ARMS) fail(`at most ${MAX_ARMS} arms are supported`)
  return names
}

/**
 * Plan a balanced randomized assignment.
 *
 * @param {{tasks: object[], arms: (string|object)[], seed?: number|string, repeats?: number}} options
 */
export function planAssignment({ tasks, arms, seed = DEFAULT_ASSIGNMENT_SEED, repeats = 1 } = {}) {
  const taskList = normalizeTasks(tasks)
  const armNames = normalizeArms(arms)
  if (!Number.isInteger(repeats) || repeats < 1 || repeats > MAX_REPEATS) {
    fail(`repeats must be an integer between 1 and ${MAX_REPEATS}`)
  }
  const seedText = String(seed)
  const armOrder = shuffle(armNames, seedText, 'arms')

  // Group by category so balance is assessed (and enforced) per stratum.
  const byCategory = new Map()
  for (const task of taskList) {
    if (!byCategory.has(task.category)) byCategory.set(task.category, [])
    byCategory.get(task.category).push(task)
  }

  const assignments = []
  for (const [category, categoryTasks] of [...byCategory.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const counts = new Map(armOrder.map((arm) => [arm, 0]))
    for (let repeat = 0; repeat < repeats; repeat += 1) {
      const shuffledTasks = shuffle(categoryTasks, seedText, `tasks:${category}:${repeat}`)
      for (const task of shuffledTasks) {
        // Least-used arm wins; armOrder breaks ties deterministically.
        let chosen = armOrder[0]
        for (const arm of armOrder) {
          if (counts.get(arm) < counts.get(chosen)) chosen = arm
        }
        counts.set(chosen, counts.get(chosen) + 1)
        assignments.push({ taskId: task.id, category, repeat, arm: chosen })
      }
    }
  }
  assignments.sort((a, b) => (a.taskId === b.taskId ? a.repeat - b.repeat : a.taskId.localeCompare(b.taskId)))

  const balanceByCategory = {}
  for (const category of [...byCategory.keys()].sort()) {
    balanceByCategory[category] = Object.fromEntries(
      armOrder.map((arm) => [arm, assignments.filter((entry) => entry.category === category && entry.arm === arm).length]),
    )
  }

  return {
    schema: ASSIGNMENT_SCHEMA,
    design: 'stratified-balanced-randomized',
    seed,
    arms: [...armNames],
    repeats,
    tasks: taskList.map((task) => task.id),
    assignments,
    balance: { byCategory: balanceByCategory },
    counterfactual: false,
    notes: [
      'randomized plan only: it does not estimate propensities or identify causal effects',
      'balance is enforced per category; small categories may have unequal arm counts',
    ],
  }
}

/**
 * Validate a manifest against the intended task set/arms/repeats.
 *
 * @returns {{ok: boolean, errors: string[]}}
 */
export function validateAssignment(manifest, { tasks, arms, repeats = 1 } = {}) {
  const errors = []
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { ok: false, errors: ['assignment must be an object'] }
  }
  if (manifest.schema !== ASSIGNMENT_SCHEMA) errors.push(`schema must be ${ASSIGNMENT_SCHEMA}`)
  if (manifest.design !== 'stratified-balanced-randomized') errors.push('design must be stratified-balanced-randomized')
  let taskList
  let armNames
  try {
    taskList = normalizeTasks(tasks)
    armNames = normalizeArms(arms)
  } catch (error) {
    return { ok: false, errors: [String(error?.message ?? error)] }
  }
  if (!Number.isInteger(repeats) || repeats < 1 || repeats > MAX_REPEATS) errors.push('repeats must be a positive integer')
  for (const expected of [...armNames].sort()) {
    if (!Array.isArray(manifest.arms) || !manifest.arms.includes(expected)) errors.push(`manifest is missing arm ${expected}`)
  }
  if (Array.isArray(manifest.arms)) {
    for (const arm of manifest.arms) if (!armNames.includes(arm)) errors.push(`manifest has unknown arm ${arm}`)
  }
  if (manifest.repeats !== repeats) errors.push(`manifest repeats ${manifest.repeats} != expected ${repeats}`)
  const entries = Array.isArray(manifest.assignments) ? manifest.assignments : null
  if (!entries) {
    errors.push('assignments must be an array')
    return { ok: false, errors: [...new Set(errors)] }
  }
  const taskById = new Map(taskList.map((task) => [task.id, task]))
  const seen = new Set()
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) { errors.push('assignment entry must be an object'); continue }
    const taskId = typeof entry.taskId === 'string' ? entry.taskId : ''
    const arm = typeof entry.arm === 'string' ? entry.arm : ''
    const task = taskById.get(taskId)
    if (!task) { errors.push(`unknown task ${JSON.stringify(taskId)}`); continue }
    if (!armNames.includes(arm)) { errors.push(`unknown arm ${JSON.stringify(arm)}`); continue }
    if (!Number.isInteger(entry.repeat) || entry.repeat < 0 || entry.repeat >= repeats) { errors.push(`bad repeat for ${taskId}`); continue }
    if (typeof entry.category === 'string' && entry.category.trim() !== '' && entry.category !== task.category) {
      errors.push(`category mismatch for ${taskId}`)
    }
    const key = `${taskId}\u0000${entry.repeat}`
    if (seen.has(key)) errors.push(`duplicate assignment for ${taskId} repeat ${entry.repeat}`)
    seen.add(key)
  }
  for (const task of taskList) {
    for (let repeat = 0; repeat < repeats; repeat += 1) {
      if (!seen.has(`${task.id}\u0000${repeat}`)) errors.push(`missing assignment for ${task.id} repeat ${repeat}`)
    }
  }
  // Balance check per category: max-min <= 1 unless the category is absent
  // from the manifest (already an error). Small categories are allowed to be
  // uneven only by one. Group by the task list's true category so a tampered
  // entry.category cannot hide an imbalance.
  const byCategory = new Map()
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue
    const task = taskById.get(entry.taskId)
    if (!task) continue
    const category = task.category
    if (!byCategory.has(category)) byCategory.set(category, [])
    byCategory.get(category).push(entry)
  }
  for (const [category, entriesForCategory] of byCategory) {
    const armCounts = armNames.map((arm) => entriesForCategory.filter((entry) => entry.arm === arm).length)
    if (Math.max(...armCounts) - Math.min(...armCounts) > 1) errors.push(`category ${category} is not balanced within one`)
  }
  return { ok: errors.length === 0, errors: [...new Set(errors)] }
}

/** Map taskId+repeat to arm for harness filtering. */
export function assignmentLookup(manifest) {
  if (!manifest || !Array.isArray(manifest.assignments)) fail('assignment manifest has no assignments')
  const map = new Map()
  for (const entry of manifest.assignments) map.set(`${entry.taskId}\u0000${entry.repeat}`, entry.arm)
  return map
}

export const USAGE = `Usage: node eval/assignment.mjs --tasks <file> --arms <csv> [--seed N] [--repeats N] --out <file> [--json] [--help]

Plan a deterministic, category-stratified randomized arm assignment (experimental
P2R tooling). This writes/validates a plan only; it does not run the harness and
does not estimate causal effects. Freeze the seed and manifest before any run.
`

function parseArgs(argv) {
  const out = { arms: [], seed: DEFAULT_ASSIGNMENT_SEED, repeats: 1, json: false }
  const parseArms = (value) => String(value ?? '').split(',').map((part) => part.trim()).filter(Boolean)
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--tasks') out.tasks = argv[++i]
    else if (arg.startsWith('--tasks=')) out.tasks = arg.slice('--tasks='.length)
    else if (arg === '--arms') out.arms = parseArms(argv[++i])
    else if (arg.startsWith('--arms=')) out.arms = parseArms(arg.slice('--arms='.length))
    else if (arg === '--seed') out.seed = argv[++i]
    else if (arg.startsWith('--seed=')) out.seed = arg.slice('--seed='.length)
    else if (arg === '--repeats') out.repeats = Number(argv[++i])
    else if (arg.startsWith('--repeats=')) out.repeats = Number(arg.slice('--repeats='.length))
    else if (arg === '--out') out.out = argv[++i]
    else if (arg.startsWith('--out=')) out.out = arg.slice('--out='.length)
    else if (arg === '--json') out.json = true
    else if (arg === '--help' || arg === '-h') out.help = true
    else throw new Error(`unknown option ${arg}`)
  }
  return out
}

export async function main(argv = []) {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(USAGE)
    return 0
  }
  let args
  try {
    args = parseArgs(argv)
  } catch (error) {
    process.stderr.write(`assignment: ${String(error?.message ?? error)}\n\n${USAGE}`)
    return 1
  }
  if (!args.tasks || !args.out) {
    process.stderr.write(`assignment: --tasks and --out are required\n\n${USAGE}`)
    return 1
  }
  try {
    // Local import of the task reader keeps the planner CLI aligned with the
    // harness parser (env expansion included).
    const { readTasks } = await import('./ab.mjs')
    const tasks = readTasks(args.tasks)
    if (!Array.isArray(args.arms) || args.arms.length === 0) throw new Error('--arms must name at least one arm')
    const manifest = planAssignment({ tasks, arms: args.arms, seed: args.seed, repeats: args.repeats })
    const check = validateAssignment(manifest, { tasks, arms: args.arms, repeats: args.repeats })
    if (!check.ok) throw new Error(`generated manifest is invalid: ${check.errors.join('; ')}`)
    writeFileSync(args.out, `${JSON.stringify(manifest, null, 2)}\n`)
    if (args.json) process.stdout.write(`${JSON.stringify({ ok: true, out: args.out, manifest }, null, 2)}\n`)
    else {
      process.stdout.write(
        `assignment: ${manifest.assignments.length} unit(s) · ${manifest.arms.length} arm(s) · seed ${manifest.seed} · ${args.out}\n`,
      )
    }
    return 0
  } catch (error) {
    process.stderr.write(`assignment: ${String(error?.message ?? error)}\n`)
    return 1
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => process.exit(code))
}

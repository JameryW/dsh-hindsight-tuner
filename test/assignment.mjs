#!/usr/bin/env node
/**
 * Randomized assignment planner tests (v0.46, experimental P2R).
 *
 * Pins that an assignment is reproducible, category-balanced, complete and
 * validated against the task set/arms/repeats, that the harness `shouldRun`
 * hook actually restricts execution, and that the CLI writes a manifest without
 * touching a model/network.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  ASSIGNMENT_SCHEMA,
  assignmentLookup,
  planAssignment,
  validateAssignment,
} from '../eval/assignment.mjs'
import { evaluate } from '../eval/harness.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const scratch = mkdtempSync(join(tmpdir(), 'dsh-assignment-test-'))
process.on('exit', () => rmSync(scratch, { recursive: true, force: true }))

const checks = []
async function check(name, body) {
  try {
    await body()
    checks.push(name)
    console.log(`ok   ${name}`)
  } catch (error) {
    console.error(`FAIL ${name}`)
    throw error
  }
}

function tasks() {
  return [
    { id: 'a1', category: 'convention', prompt: 'p', cwd: scratch, check: 'true' },
    { id: 'a2', category: 'convention', prompt: 'p', cwd: scratch, check: 'true' },
    { id: 'a3', category: 'convention', prompt: 'p', cwd: scratch, check: 'true' },
    { id: 'b1', category: 'needle', prompt: 'p', cwd: scratch, check: 'true' },
    { id: 'b2', category: 'needle', prompt: 'p', cwd: scratch, check: 'true' },
  ]
}

await check('the same seed/task/arm set produces a byte-identical plan', () => {
  const one = planAssignment({ tasks: tasks(), arms: ['A0', 'A3'], seed: 42, repeats: 2 })
  const two = planAssignment({ tasks: tasks(), arms: ['A0', 'A3'], seed: 42, repeats: 2 })
  assert.equal(one.schema, ASSIGNMENT_SCHEMA)
  assert.deepEqual(one, two)
  const other = planAssignment({ tasks: tasks(), arms: ['A0', 'A3'], seed: 43, repeats: 2 })
  assert.notDeepEqual(one.assignments, other.assignments)
})

await check('one arm is assigned per task/repeat and per-category counts differ by at most one', () => {
  const manifest = planAssignment({ tasks: tasks(), arms: ['A0', 'A3'], seed: 7, repeats: 2 })
  assert.equal(manifest.assignments.length, 10)
  const seen = new Set()
  for (const entry of manifest.assignments) {
    const key = `${entry.taskId}\u0000${entry.repeat}`
    assert.equal(seen.has(key), false, `duplicate ${key}`)
    seen.add(key)
    assert.ok(['A0', 'A3'].includes(entry.arm))
  }
  for (const [category, counts] of Object.entries(manifest.balance.byCategory)) {
    const values = Object.values(counts)
    assert.ok(Math.max(...values) - Math.min(...values) <= 1, `${category} balance ${JSON.stringify(counts)}`)
  }
  assert.equal(manifest.counterfactual, false)
})

await check('validation accepts the generated manifest and rejects missing/duplicate/unknown entries', () => {
  const list = tasks()
  const manifest = planAssignment({ tasks: list, arms: ['A0', 'A3'], seed: 7 })
  assert.deepEqual(validateAssignment(manifest, { tasks: list, arms: ['A0', 'A3'], repeats: 1 }), { ok: true, errors: [] })
  const missing = { ...manifest, assignments: manifest.assignments.slice(0, -1) }
  assert.equal(validateAssignment(missing, { tasks: list, arms: ['A0', 'A3'], repeats: 1 }).ok, false)
  const duplicate = { ...manifest, assignments: [...manifest.assignments, manifest.assignments[0]] }
  assert.equal(validateAssignment(duplicate, { tasks: list, arms: ['A0', 'A3'], repeats: 1 }).ok, false)
  const wrongArm = { ...manifest, assignments: manifest.assignments.map((entry, index) => index === 0 ? { ...entry, arm: 'ZZ' } : entry) }
  assert.equal(validateAssignment(wrongArm, { tasks: list, arms: ['A0', 'A3'], repeats: 1 }).ok, false)
  const tamperedCategory = {
    ...manifest,
    assignments: manifest.assignments.map((entry, index) => (
      entry.category === 'convention'
        ? { ...entry, arm: 'A0', category: index === 0 ? 'fake-cat' : entry.category }
        : entry
    )),
  }
  const tamperedCheck = validateAssignment(tamperedCategory, { tasks: list, arms: ['A0', 'A3'], repeats: 1 })
  assert.equal(tamperedCheck.ok, false)
  assert.ok(tamperedCheck.errors.some((err) => err.includes('category mismatch')))
  assert.ok(tamperedCheck.errors.some((err) => err.includes('not balanced within one')))
})

await check('lookup maps task/repeat to its assigned arm', () => {
  const manifest = planAssignment({ tasks: tasks(), arms: ['A0', 'A3'], seed: 7 })
  const lookup = assignmentLookup(manifest)
  assert.equal(lookup.size, 5)
  for (const entry of manifest.assignments) {
    assert.equal(lookup.get(`${entry.taskId}\u0000${entry.repeat}`), entry.arm)
  }
})

await check('harness evaluate honors shouldRun and emits only assigned rows', async () => {
  const report = await evaluate({
    tasks: [
      { id: 't1', prompt: 'p', maxAttempts: 1 },
      { id: 't2', prompt: 'p', maxAttempts: 1 },
    ],
    arms: [
      { name: 'A0', env: { HINDSIGHT_AUTO_INJECT: 'none' } },
      { name: 'A3', env: { HINDSIGHT_AUTO_INJECT: 'pages' } },
    ],
    runTask: async () => ({ passed: true, tokens: 1 }),
    shouldRun: ({ task, arm }) => (task.id === 't1' ? arm.name === 'A0' : arm.name === 'A3'),
  })
  assert.equal(report.rows.length, 2)
  assert.equal(report.runs.length, 2)
  assert.deepEqual(
    report.rows.map((row) => `${row.taskId}:${row.arm}`),
    ['t1:A0', 't2:A3'],
  )
})

await check('the CLI writes a validated manifest and rejects an unknown task set', () => {
  const taskFile = join(scratch, 'tasks.json')
  writeFileSync(taskFile, JSON.stringify({ tasks: tasks() }) + '\n')
  const out = join(scratch, 'plan.json')
  const run = spawnSync(process.execPath, [
    join(ROOT, 'eval', 'assignment.mjs'),
    '--tasks', taskFile,
    '--arms', 'A0,A3',
    '--seed', '9',
    '--out', out,
  ], { cwd: ROOT, encoding: 'utf8' })
  assert.equal(run.status, 0, run.stderr)
  assert.ok(existsSync(out))
  const manifest = JSON.parse(readFileSync(out, 'utf8'))
  assert.equal(manifest.schema, ASSIGNMENT_SCHEMA)
  assert.deepEqual(validateAssignment(manifest, { tasks: tasks(), arms: ['A0', 'A3'], repeats: 1 }), { ok: true, errors: [] })
  const bad = spawnSync(process.execPath, [join(ROOT, 'eval', 'assignment.mjs'), '--tasks', taskFile], {
    cwd: ROOT,
    encoding: 'utf8',
  })
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /--tasks and --out are required/)
  const missingArms = spawnSync(process.execPath, [join(ROOT, 'eval', 'assignment.mjs'), `--tasks=${taskFile}`, `--out=${out}`], {
    cwd: ROOT,
    encoding: 'utf8',
  })
  assert.equal(missingArms.status, 1)
  assert.match(missingArms.stderr, /--arms must name at least one arm/)
  assert.equal(missingArms.stderr.includes('TypeError'), false)
})

console.log(`\nassignment: ${checks.length} checks passed`)

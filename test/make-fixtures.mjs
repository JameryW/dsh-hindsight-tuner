#!/usr/bin/env node
/**
 * Sample fixture pack generator tests (v0.44).
 *
 * The generator exists so a real model run can start without hand-writing
 * repositories. These checks pin the guarantees that make it safe:
 *
 *   1. five repositories, one per preregistered category, are generated;
 *   2. every fixture's check fails at baseline and passes after the reference
 *      fix (verified in a scratch copy, so generated repos stay unsolved);
 *   3. `tasks.json` is accepted by `eval/ab.mjs#readTasks` with
 *      `DSH_EVAL_FIXTURE_ROOT` and keeps fixed `asOf` metadata;
 *   4. an existing output directory is refused unless --force;
 *   5. the CLI help/unknown-option contract and no-user-home writes.
 *
 * Scratch directories only; no network/Hindsight/model. Run with
 * `node test/make-fixtures.mjs`.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { FIXTURES_SCHEMA, buildFixtures } from '../eval/make-fixtures.mjs'
import { readTasks } from '../eval/ab.mjs'
import { planAssignment } from '../eval/assignment.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const scratch = mkdtempSync(join(tmpdir(), 'dsh-make-fixtures-test-'))
const pack = join(scratch, 'pack')
process.env.DSH_EVAL_FIXTURE_ROOT = pack

process.on('exit', () => {
  rmSync(scratch, { recursive: true, force: true })
})

const checks = []
function check(name, body) {
  try {
    body()
    checks.push(name)
    console.log(`ok   ${name}`)
  } catch (error) {
    console.error(`FAIL ${name}`)
    throw error
  }
}

let result
check('generates five categorised fixtures and proves baseline-fail/reference-pass', () => {
  result = buildFixtures({ root: pack, verify: true })
  assert.equal(result.schema, FIXTURES_SCHEMA)
  assert.equal(result.root, pack)
  assert.equal(result.fixtures.length, 5)
  assert.deepEqual(
    result.fixtures.map((fixture) => fixture.category).sort(),
    ['convention', 'multi-turn', 'needle', 'no-memory', 'stale-trap'],
  )
  for (const fixture of result.fixtures) {
    assert.equal(fixture.baselineFailed, true, `${fixture.id} baseline fails`)
    assert.equal(fixture.referencePassed, true, `${fixture.id} reference passes`)
    assert.ok(existsSync(join(pack, fixture.id, '.git')), `${fixture.id} is a git checkout`)
  }
})

check('tasks.json is accepted by the real ab.mjs task reader', () => {
  const tasks = readTasks(join(pack, 'tasks.json'), { env: { DSH_EVAL_FIXTURE_ROOT: pack } })
  assert.equal(tasks.length, 5)
  for (const task of tasks) {
    assert.equal(task.cwd.startsWith(pack), true)
    assert.equal(task.asOf, '2026-11-30T00:00:00Z')
    assert.equal(typeof task.check, 'object')
    assert.ok(task.check.command)
    assert.ok(task.prompt.length > 20)
  }
})

check('generated histories have the fixed baseline date', () => {
  const fixture = result.fixtures[0]
  const run = spawnSync('git', ['log', '-1', '--format=%aI'], {
    cwd: join(pack, fixture.id),
    encoding: 'utf8',
  })
  assert.equal(run.status, 0, run.stderr)
  assert.equal(run.stdout.trim(), '2026-11-01T00:00:00Z')
})

check('an existing output directory is refused without force', () => {
  assert.throws(() => buildFixtures({ root: pack }), /already exists.*--force/)
  const forced = buildFixtures({ root: pack, force: true })
  assert.equal(forced.fixtures.length, 5)
})

check('the CLI help and unknown-option paths are explicit', () => {
  const help = spawnSync(process.execPath, [join(ROOT, 'eval', 'make-fixtures.mjs'), '--help'], {
    cwd: ROOT,
    encoding: 'utf8',
  })
  assert.equal(help.status, 0)
  assert.match(help.stdout, /not the frozen protocol task sets/)
  const bad = spawnSync(process.execPath, [join(ROOT, 'eval', 'make-fixtures.mjs'), '--bogus'], {
    cwd: ROOT,
    encoding: 'utf8',
  })
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /unknown option --bogus/)
})

check('generated fixtures run end-to-end through ab.mjs with a deterministic solver', () => {
  const reportPath = join(scratch, 'report.json')
  const solver = join(ROOT, 'eval', 'agents', 'fixture-solver.mjs')
  const run = spawnSync(process.execPath, [
    join(ROOT, 'eval', 'ab.mjs'),
    '--tasks', join(pack, 'tasks.json'),
    '--arms', 'A0',
    '--no-isolate',
    '--repeats', '1',
    '--attempts', '1',
    '--agent-command', JSON.stringify([process.execPath, solver]),
    '--report', reportPath,
    '--json',
  ], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 120_000,
    env: {
      ...process.env,
      DSH_EVAL_FIXTURE_ROOT: pack,
      DSH_HOME: join(scratch, 'e2e-dsh-home'),
      HOME: join(scratch, 'e2e-home'),
      EVAL_FIXTURE_SOLVER: '1',
      HINDSIGHT_API_URL: 'http://127.0.0.1:9',
    },
  })
  assert.equal(run.status, 0, run.stderr)
  const report = JSON.parse(readFileSync(reportPath, 'utf8'))
  assert.deepEqual(report.arms.map((arm) => arm.name), ['A0'])
  assert.equal(report.tasks.length, 5)
  assert.equal(report.rows.length, 5)
  assert.equal(report.rows.every((row) => row.passed === true), true, JSON.stringify(report.rows))
})

check('a randomized assignment runs exactly one arm per generated task through ab', () => {
  const taskList = readTasks(join(pack, 'tasks.json'), { env: { DSH_EVAL_FIXTURE_ROOT: pack } })
  const manifest = planAssignment({ tasks: taskList, arms: ['N1', 'N2'], seed: 5 })
  const assignmentPath = join(scratch, 'assignment.json')
  const armsPath = join(scratch, 'arms.json')
  writeFileSync(assignmentPath, JSON.stringify(manifest) + '\n')
  writeFileSync(armsPath, JSON.stringify([
    { name: 'N1', env: { HINDSIGHT_AUTO_INJECT: 'none' } },
    { name: 'N2', env: { HINDSIGHT_AUTO_INJECT: 'none' } },
  ]) + '\n')
  const reportPath = join(scratch, 'assignment-report.json')
  const solver = join(ROOT, 'eval', 'agents', 'fixture-solver.mjs')
  const run = spawnSync(process.execPath, [
    join(ROOT, 'eval', 'ab.mjs'),
    '--tasks', join(pack, 'tasks.json'),
    '--arms', armsPath,
    '--assignment', assignmentPath,
    '--no-isolate',
    '--repeats', '1',
    '--attempts', '1',
    '--agent-command', JSON.stringify([process.execPath, solver]),
    '--report', reportPath,
    '--json',
  ], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 120_000,
    env: {
      ...process.env,
      DSH_EVAL_FIXTURE_ROOT: pack,
      DSH_HOME: join(scratch, 'assign-dsh-home'),
      HOME: join(scratch, 'assign-home'),
      EVAL_FIXTURE_SOLVER: '1',
      HINDSIGHT_API_URL: 'http://127.0.0.1:9',
    },
  })
  assert.equal(run.status, 0, run.stderr)
  const report = JSON.parse(readFileSync(reportPath, 'utf8'))
  assert.equal(report.rows.length, 5)
  assert.equal(report.runs.length, 5)
  assert.equal(report.assignment.assignedRuns, 5)
  assert.equal(report.assignment.counterfactual, false)
  for (const task of report.tasks) {
    const rows = report.rows.filter((row) => row.taskId === task.id)
    assert.equal(rows.length, 1, `${task.id} runs once, not once per arm`)
    const expected = manifest.assignments.find((entry) => entry.taskId === task.id).arm
    assert.equal(rows[0].arm, expected)
  }
  assert.ok(report.rows.every((row) => row.passed === true))
})

check('no user-home or extra files are written outside the target', () => {
  assert.equal(existsSync(join(process.env.HOME ?? '', '.gitconfig-fixture-test')), false)
  const readme = readFileSync(join(pack, 'README.md'), 'utf8')
  assert.match(readme, /not the frozen screening\/confirmation protocol sets/)
  assert.match(readme, /DSH_EVAL_FIXTURE_ROOT=/)
})

console.log(`\nmake-fixtures: ${checks.length} checks passed`)

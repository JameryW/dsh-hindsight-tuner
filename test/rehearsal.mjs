/**
 * Offline eval rehearsal tests (v0.41).
 *
 * The rehearsal is the only place the P1/P2 harness runs a real subprocess
 * end-to-end without a model. These checks pin:
 *
 *   1. a full fixture+ab+report run passes two rows through the mock agent;
 *   2. token usage from the agent is captured in the report;
 *   3. the scratch directory is removed by default and kept with `--keep`;
 *   4. the CLI JSON/help/unknown-option contract;
 *   5. the mock agent itself refuses to run unless explicitly enabled and writes
 *      only its designated file.
 *
 * No network, no model, no Hindsight daemon; scratch directories only.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { REHEARSAL_SCHEMA, USAGE, runRehearsal } from '../eval/rehearsal.mjs'

const ROOT = resolve(import.meta.dirname, '..')
const MOCK = join(ROOT, 'eval', 'agents', 'mock.mjs')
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

check('a default rehearsal runs the mock agent through ab.mjs and passes every row', () => {
  const result = runRehearsal()
  assert.equal(result.schema, REHEARSAL_SCHEMA)
  assert.equal(result.ok, true, result.error ?? result.stderr)
  assert.equal(result.tasks, 2)
  assert.deepEqual(result.arms, ['A0'])
  assert.equal(result.rows, 2)
  assert.equal(result.passed, 2)
  assert.equal(result.failed, 0)
  assert.equal(result.workDir, null, 'scratch directory is removed by default')
  assert.equal(result.reportPath, null)
  assert.equal(result.error, null)
})

check('the report captures agent token usage and a deterministic check pass', () => {
  const result = runRehearsal({ keep: true })
  assert.equal(result.ok, true, result.error ?? result.stderr)
  assert.ok(result.reportPath && existsSync(result.reportPath), 'kept report exists')
  const report = JSON.parse(readFileSync(result.reportPath, 'utf8'))
  assert.deepEqual(report.arms.map((arm) => arm.name), ['A0'])
  assert.equal(report.tasks.length, 2)
  assert.equal(report.rows.length, 2)
  for (const row of report.rows) {
    assert.equal(row.passed, true)
    assert.equal(row.arm, 'A0')
    assert.ok(row.usage && row.usage.input > 0, 'agent input tokens captured')
    assert.ok(row.usage && row.usage.output > 0, 'agent output tokens captured')
    assert.ok(row.durationMs >= 0)
  }
  rmSync(result.workDir, { recursive: true, force: true })
})

check('the CLI prints a JSON summary and exits 0', () => {
  const run = spawnSync(process.execPath, [join(ROOT, 'eval', 'rehearsal.mjs'), '--json'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 120_000,
  })
  assert.equal(run.status, 0, run.stderr)
  const parsed = JSON.parse(run.stdout)
  assert.equal(parsed.schema, REHEARSAL_SCHEMA)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.rows, 2)
})

check('the CLI help and unknown-option paths are explicit', () => {
  const help = spawnSync(process.execPath, [join(ROOT, 'eval', 'rehearsal.mjs'), '--help'], {
    cwd: ROOT,
    encoding: 'utf8',
  })
  assert.equal(help.status, 0)
  assert.equal(help.stdout, USAGE)
  assert.match(help.stdout, /proves the harness plumbing only/)
  const bad = spawnSync(process.execPath, [join(ROOT, 'eval', 'rehearsal.mjs'), '--bogus'], {
    cwd: ROOT,
    encoding: 'utf8',
  })
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /unknown option --bogus/)
})

check('the mock agent refuses to run without EVAL_MOCK_AGENT=1', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mock-refuse-'))
  try {
    const run = spawnSync(process.execPath, [MOCK], { cwd: dir, encoding: 'utf8' })
    assert.equal(run.status, 2)
    assert.match(run.stderr, /rehearsal-only/)
    assert.equal(existsSync(join(dir, 'done.txt')), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

check('the mock agent writes only its designated file and reports usage', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mock-run-'))
  try {
    const run = spawnSync(process.execPath, [MOCK], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, EVAL_MOCK_AGENT: '1', EVAL_MOCK_FILE: 'custom.txt' },
    })
    assert.equal(run.status, 0, run.stderr)
    assert.equal(readFileSync(join(dir, 'custom.txt'), 'utf8'), 'rehearsal-ok\n')
    assert.equal(existsSync(join(dir, 'done.txt')), false)
    const payload = JSON.parse(run.stdout)
    assert.equal(payload.usage.input_tokens, 12)
    assert.equal(payload.usage.output_tokens, 3)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

console.log(`\nrehearsal: ${checks.length} checks passed`)

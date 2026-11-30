#!/usr/bin/env node
/**
 * Offline end-to-end rehearsal of the P1/P2 evaluation pipeline (v0.41).
 *
 * WHY this exists: every harness layer (task validation, worktree/cwd handling,
 * prompt delivery, agent subprocess, deterministic check, token/usage capture,
 * report rows, cleanup) could regress while the eval unit tests stay green,
 * because a real run needs a model or a fixture the user has to prepare. This
 * command builds a throwaway git repository, a two-task set, and runs
 * `eval/ab.mjs` against a deterministic mock agent (no network, no model), then
 * validates the produced report. It proves the plumbing, not memory benefit.
 *
 * What is deliberately NOT exercised: Hindsight injection/recall (the rehearsal
 * uses arm A0 / no memory), decision traces, outcome joins, P1/P2 gates against
 * a real agent, and any effect of memory. Those still require real fixtures and
 * a real model. The report's rows only show "a deterministic check passed after
 * a real subprocess ran in the task cwd".
 *
 * Zero-dependency ESM; scratch directories only; temp home/DSH_HOME prevent
 * user-profile writes; works on macOS/Linux/Windows.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Schema of the rehearsal summary. */
export const REHEARSAL_SCHEMA = 'dsh-hindsight-tuner/eval-rehearsal@1'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const REPO_ROOT = resolve(HERE, '..')
const AB = join(HERE, 'ab.mjs')
const MOCK_AGENT = join(HERE, 'agents', 'mock.mjs')

/** Bounded subprocess output so a broken harness cannot flood a transcript. */
const MAX_CAPTURE_CHARS = 20_000
const TASK_CATEGORIES = Object.freeze(['convention', 'no-memory'])

function clip(text, limit = MAX_CAPTURE_CHARS) {
  const value = String(text ?? '')
  return value.length > limit ? `${value.slice(0, limit)}\n[… truncated]` : value
}

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    cwd: options.cwd ?? REPO_ROOT,
    env: options.env ?? process.env,
    encoding: 'utf8',
    timeout: options.timeoutMs ?? 120_000,
    windowsHide: true,
  })
}

function writeFixtureRepo(dir) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'README.md'), '# Rehearsal fixture\n\nA throwaway repository for the offline eval rehearsal.\n')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'rehearsal-fixture', private: true }, null, 2) + '\n')
  const git = (args) => {
    const result = run('git', args, { cwd: dir, timeoutMs: 30_000 })
    if (result.status !== 0) {
      throw new Error(`git ${args.join(' ')} failed: ${clip(result.stderr || result.stdout, 500)}`)
    }
  }
  git(['init', '-q'])
  git(['config', 'user.email', 'rehearsal@example.invalid'])
  git(['config', 'user.name', 'Eval Rehearsal'])
  git(['add', 'README.md', 'package.json'])
  git(['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'rehearsal fixture'])
}

/** Write a two-task set whose check only proves the mock agent's file exists. */
function writeTasks(dir, repo) {
  const tasks = TASK_CATEGORIES.map((category, index) => ({
    id: `rehearsal-${category}`,
    prompt: `Offline rehearsal task ${index + 1}: create the file named by EVAL_MOCK_FILE.`,
    cwd: repo,
    category,
    check: ['node', '-e', "process.exit(require('node:fs').existsSync('done.txt') ? 0 : 1)"],
  }))
  const path = join(dir, 'tasks.json')
  writeFileSync(path, JSON.stringify({ tasks }, null, 2) + '\n')
  return path
}

/**
 * Run the offline rehearsal.
 *
 * @param {{keep?: boolean, timeoutMs?: number, env?: object}} [options]
 * @returns {{schema: string, ok: boolean, rows: number, passed: number,
 *   failed: number, tasks: number, arms: string[], reportPath: string|null,
 *   workDir: string|null, error: string|null, stderr: string}}
 */
export function runRehearsal(options = {}) {
  const keep = options.keep === true
  const timeoutMs = Number.isSafeInteger(options.timeoutMs) && options.timeoutMs > 0
    ? Math.min(options.timeoutMs, 600_000)
    : 120_000
  const base = mkdtempSync(join(tmpdir(), 'dsh-eval-rehearsal-'))
  const home = join(base, 'home')
  const workDir = join(base, 'work')
  const reportPath = join(workDir, 'report.json')
  const result = {
    schema: REHEARSAL_SCHEMA,
    ok: false,
    rows: 0,
    passed: 0,
    failed: 0,
    tasks: TASK_CATEGORIES.length,
    arms: ['A0'],
    reportPath: null,
    workDir: null,
    error: null,
    stderr: '',
  }

  try {
    mkdirSync(home, { recursive: true })
    mkdirSync(workDir, { recursive: true })
    const repo = join(workDir, 'repo')
    writeFixtureRepo(repo)
    const tasksPath = writeTasks(workDir, repo)
    const env = {
      ...process.env,
      ...(options.env ?? {}),
      HOME: home,
      USERPROFILE: home,
      DSH_HOME: join(home, '.dsh'),
      // A0 disables injection; point the URL at a closed loopback port so an
      // accidental HTTP call fails fast instead of reaching a live daemon.
      HINDSIGHT_API_URL: 'http://127.0.0.1:9',
      EVAL_MOCK_AGENT: '1',
      EVAL_MOCK_FILE: 'done.txt',
    }
    const runResult = run(process.execPath, [
      AB,
      '--tasks', tasksPath,
      '--arms', 'A0',
      '--no-isolate',
      '--repeats', '1',
      '--attempts', '1',
      '--agent-command', JSON.stringify([process.execPath, MOCK_AGENT]),
      '--report', reportPath,
      '--json',
    ], { cwd: REPO_ROOT, env, timeoutMs })
    const stderr = `${runResult.stderr ?? ''}${runResult.stdout ? `\n[stdout]\n${runResult.stdout}` : ''}`
    result.stderr = clip(stderr, 4000)
    if (runResult.error) throw new Error(`rehearsal subprocess failed: ${runResult.error.message}`)
    if (runResult.status !== 0) throw new Error(`rehearsal ab.mjs exited ${runResult.status}: ${clip(stderr, 800)}`)

    let report
    try {
      report = JSON.parse(readFileSync(reportPath, 'utf8'))
    } catch (error) {
      throw new Error(`rehearsal report is not readable JSON: ${String(error?.message ?? error)}`)
    }
    const rows = Array.isArray(report.rows) ? report.rows : []
    result.rows = rows.length
    result.passed = rows.filter((row) => row && row.passed === true).length
    result.failed = result.rows - result.passed
    if (!Array.isArray(report.arms) || report.arms.length !== 1 || report.arms[0]?.name !== 'A0') {
      throw new Error('rehearsal report does not contain exactly the A0 arm')
    }
    if (!Array.isArray(report.tasks) || report.tasks.length !== TASK_CATEGORIES.length) {
      throw new Error(`rehearsal report has ${report.tasks?.length ?? 0} task(s), expected ${TASK_CATEGORIES.length}`)
    }
    if (result.rows !== TASK_CATEGORIES.length) {
      throw new Error(`rehearsal report has ${result.rows} row(s), expected ${TASK_CATEGORIES.length}`)
    }
    if (result.failed !== 0) throw new Error(`rehearsal has ${result.failed} failed row(s)`)
    const usageRows = rows.filter((row) => row && row.usage && Number.isInteger(row.usage.input) && row.usage.input > 0)
    if (usageRows.length !== rows.length) throw new Error('rehearsal rows did not capture the mock agent token usage')
    result.ok = true
    result.reportPath = reportPath
    result.workDir = workDir
    return result
  } catch (error) {
    result.error = String(error?.message ?? error)
    return result
  } finally {
    if (!keep) {
      try {
        rmSync(base, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 })
      } catch {
        // Cleanup is best effort; the rehearsal result already says whether it
        // passed. A leaked temp directory is not user data.
      }
      result.reportPath = null
      result.workDir = null
    }
  }
}

export const USAGE = `Usage: node eval/rehearsal.mjs [--json] [--keep] [--help]

Run the P1/P2 harness end-to-end against a throwaway git fixture and a
deterministic mock agent. No model, network, Hindsight call or user profile is
used. This proves the harness plumbing only: worktree/cwd, prompt delivery,
agent subprocess, deterministic check, token capture, report rows and cleanup.

Options:
  --json    print the rehearsal summary as JSON
  --keep    keep the scratch directory (report path is printed)
  --help    show this help
`

export function main(argv = []) {
  const args = Array.isArray(argv) ? argv : []
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write(USAGE)
    return 0
  }
  const unknown = args.filter((arg) => arg !== '--json' && arg !== '--keep')
  if (unknown.length > 0) {
    process.stderr.write(`rehearsal: unknown option ${unknown[0]}\n\n${USAGE}`)
    return 1
  }
  const result = runRehearsal({ keep: args.includes('--keep') })
  if (args.includes('--json')) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  } else if (result.ok) {
    process.stdout.write(
      `rehearsal: ok · ${result.rows} row(s) · ${result.passed} passed · ` +
        `${result.tasks} task(s) × ${result.arms.join(',')} · mock agent (no model, no network)\n`,
    )
    if (result.reportPath) process.stdout.write(`report: ${result.reportPath}\n`)
  } else {
    process.stderr.write(`rehearsal: failed · ${result.error ?? 'unknown error'}\n`)
    if (result.stderr) process.stderr.write(`${result.stderr}\n`)
    return 1
  }
  return result.ok ? 0 : 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)))
}

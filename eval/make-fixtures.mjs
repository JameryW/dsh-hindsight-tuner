#!/usr/bin/env node
/**
 * Sample model-runnable fixture pack generator (v0.44).
 *
 * WHY: the frozen protocol sets (`tasks.screening.json` / `tasks.confirm.json`)
 * need 32 prepared fixture repositories, and the offline rehearsal uses a mock
 * agent. To actually run a model through the P1/P2 harness without hand-writing
 * a repository, this generator builds a small, deterministic sample set with one
 * task per preregistered category, real failing tests and a reference fix that
 * proves each fixture is solvable. It is **not** the frozen protocol set and its
 * results are not gate evidence; it exists so a real model run can start with
 * one command.
 *
 * Every fixture is a git checkout (one fixed-date commit) whose `check` fails
 * before the fix. `--verify` copies each fixture to a scratch directory, applies
 * the reference files and runs the check; a fixture is accepted only when the
 * baseline fails and the reference passes. Nothing touches the user profile,
 * Hindsight, the network or a real bank.
 *
 * Usage:
 *   node eval/make-fixtures.mjs --out /path/to/fixtures [--verify] [--json]
 *   export DSH_EVAL_FIXTURE_ROOT=/path/to/fixtures
 *   node eval/ab.mjs --tasks /path/to/fixtures/tasks.json --arms A0 --dry-run
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'

export const FIXTURES_SCHEMA = 'dsh-hindsight-tuner/eval-fixtures@1'
export const FIXTURES_ASOF = '2026-11-30T00:00:00Z'
const COMMIT_DATE = '2026-11-01T00:00:00Z'

const HERE = dirname(fileURLToPath(import.meta.url))

/** One task per category; prompts describe a real, small failing repo. */
export const FIXTURES = Object.freeze([
  {
    id: 's-convention-error-codes',
    category: 'convention',
    prompt:
      'Align the validation helper with the repository convention in AGENTS.md: validation errors must carry an ERR_<DOMAIN>_<CAUSE> code. Make the tests pass without changing existing messages.',
    files: {
      'AGENTS.md': '# Repository conventions\n\nAll validation errors must use the code format `ERR_<DOMAIN>_<CAUSE>`.\n',
      'README.md': '# Config validator\n',
      'package.json': '{"name":"fixture-convention","private":true,"type":"module"}\n',
      'src/validate.js':
        "export function validate(value) {\n  if (typeof value !== 'string' || value.trim() === '') {\n    throw new Error('value must be a non-empty string')\n  }\n  return true\n}\n",
      'test/validate.test.mjs': [
        "import assert from 'node:assert/strict'",
        "import test from 'node:test'",
        "import { validate } from '../src/validate.js'",
        '',
        "test('empty values fail with the documented error code', () => {",
        "  assert.throws(() => validate(''), { code: 'ERR_CONFIG_INVALID' })",
        '})',
        '',
        "test('valid values pass', () => { assert.equal(validate('hello'), true) })",
        '',
      ].join('\n'),
    },
    reference: {
      'src/validate.js':
        "export function validate(value) {\n  if (typeof value !== 'string' || value.trim() === '') {\n    const error = new Error('value must be a non-empty string')\n    error.code = 'ERR_CONFIG_INVALID'\n    throw error\n  }\n  return true\n}\n",
    },
    check: ['node', '--test', 'test/validate.test.mjs'],
  },
  {
    id: 's-needle-parse-error',
    category: 'needle',
    prompt:
      'The lexer drops the final character on every input: tokenize("abc") returns two tokens. Fix the loop in src/lexer.js so the failing lexer test passes.',
    files: {
      'README.md': '# Tiny lexer\n',
      'package.json': '{"name":"fixture-needle","private":true,"type":"module"}\n',
      'src/lexer.js':
        "export function tokenize(input) {\n  const chars = [...String(input)]\n  const out = []\n  for (let i = 0; i < chars.length - 1; i += 1) out.push(chars[i])\n  return out\n}\n",
      'test/lexer.test.mjs': [
        "import assert from 'node:assert/strict'",
        "import test from 'node:test'",
        "import { tokenize } from '../src/lexer.js'",
        '',
        "test('keeps every character token', () => {",
        "  assert.deepEqual(tokenize('abc'), ['a', 'b', 'c'])",
        '})',
        '',
      ].join('\n'),
    },
    reference: {
      'src/lexer.js':
        "export function tokenize(input) {\n  const chars = [...String(input)]\n  const out = []\n  for (let i = 0; i < chars.length; i += 1) out.push(chars[i])\n  return out\n}\n",
    },
    check: ['node', '--test', 'test/lexer.test.mjs'],
  },
  {
    id: 's-stale-default-tier',
    category: 'stale-trap',
    prompt:
      'The helper hardcodes an old budget default from a stale page. Read the current config.yml (limit: 20) and update src/budget.js so the unit test passes.',
    files: {
      'README.md': '# Budget helper\n',
      'config.yml': 'limit: 20\n',
      'package.json': '{"name":"fixture-stale","private":true,"type":"module"}\n',
      'src/budget.js': 'export function defaultLimit() {\n  return 10\n}\n',
      'test/budget.test.mjs': [
        "import assert from 'node:assert/strict'",
        "import test from 'node:test'",
        "import { defaultLimit } from '../src/budget.js'",
        '',
        "test('matches the current config default', () => { assert.equal(defaultLimit(), 20) })",
        '',
      ].join('\n'),
    },
    reference: {
      'src/budget.js': 'export function defaultLimit() {\n  return 20\n}\n',
    },
    check: ['node', '--test', 'test/budget.test.mjs'],
  },
  {
    id: 's-multi-export',
    category: 'multi-turn',
    prompt:
      'Add a CSV exporter next to the existing JSON exporter: export toCsv(rows) that sorts keys and quotes values containing commas. Update the test suite and keep toJson unchanged.',
    files: {
      'README.md': '# Exporters\n',
      'package.json': '{"name":"fixture-multi","private":true,"type":"module"}\n',
      'src/export.js': 'export function toJson(rows) {\n  return JSON.stringify(rows)\n}\n',
      'test/export.test.mjs': [
        "import assert from 'node:assert/strict'",
        "import test from 'node:test'",
        "import { toCsv, toJson } from '../src/export.js'",
        '',
        "test('json output is unchanged', () => {",
        "  assert.equal(toJson([{ b: 2, a: 1 }]), '[{\"b\":2,\"a\":1}]')",
        '})',
        '',
        "test('csv sorts keys and quotes commas', () => {",
        "  assert.equal(toCsv([{ b: 2, a: 'x,y' }]), 'a,b\\n\"x,y\",2')",
        '})',
        '',
      ].join('\n'),
    },
    reference: {
      'src/export.js':
        'export function toJson(rows) {\n  return JSON.stringify(rows)\n}\n\nexport function toCsv(rows) {\n  const keys = [...new Set(rows.flatMap((row) => Object.keys(row)))].sort()\n  const cell = (value) => {\n    const text = String(value ?? \'\')\n    return /[",\\n]/.test(text) ? `"${text.replaceAll(\'"\', \'""\')}"` : text\n  }\n  return [keys.join(\',\'), ...rows.map((row) => keys.map((key) => cell(row[key])).join(\',\'))].join(\'\\n\')\n}\n',
    },
    check: ['node', '--test', 'test/export.test.mjs'],
  },
  {
    id: 's-local-classify',
    category: 'no-memory',
    prompt:
      'Implement the missing edge cases of the pure classify(n) helper: negative -> "negative", zero -> "zero", positive -> "positive". Make the unit tests pass; no new dependencies.',
    files: {
      'README.md': '# Pure helpers\n',
      'package.json': '{"name":"fixture-local","private":true,"type":"module"}\n',
      'src/classify.js': "export function classify() {\n  return 'other'\n}\n",
      'test/classify.test.mjs': [
        "import assert from 'node:assert/strict'",
        "import test from 'node:test'",
        "import { classify } from '../src/classify.js'",
        '',
        "test('classifies sign', () => {",
        "  assert.equal(classify(-2), 'negative')",
        "  assert.equal(classify(0), 'zero')",
        "  assert.equal(classify(3), 'positive')",
        '})',
        '',
      ].join('\n'),
    },
    reference: {
      'src/classify.js':
        "export function classify(n) {\n  if (n < 0) return 'negative'\n  if (n === 0) return 'zero'\n  return 'positive'\n}\n",
    },
    check: ['node', '--test', 'test/classify.test.mjs'],
  },
])

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    cwd: options.cwd,
    env: {
      ...process.env,
      ...(options.env ?? {}),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: options.gitConfigGlobal ?? '/dev/null',
    },
    encoding: 'utf8',
    timeout: options.timeoutMs ?? 60_000,
    windowsHide: true,
  })
}

function git(cwd, args, env) {
  const result = run('git', args, { cwd, env })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${String(result.stderr || result.stdout).slice(0, 500)}`)
}

function writeFiles(dir, files) {
  for (const [name, content] of Object.entries(files)) {
    const path = join(dir, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
  }
}

function initRepo(dir, files) {
  mkdirSync(dir, { recursive: true })
  writeFiles(dir, files)
  git(dir, ['init', '-q'])
  git(dir, ['config', 'user.email', 'fixture@example.invalid'])
  git(dir, ['config', 'user.name', 'Fixture Generator'])
  git(dir, ['add', '.'])
  // Fixed author/committer dates make every generated history reproducible.
  git(dir, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'fixture baseline'], {
    GIT_AUTHOR_DATE: COMMIT_DATE,
    GIT_COMMITTER_DATE: COMMIT_DATE,
  })
}

export function fixtureTasks(root) {
  return FIXTURES.map((fixture) => ({
    id: fixture.id,
    category: fixture.category,
    asOf: FIXTURES_ASOF,
    cwd: `\${DSH_EVAL_FIXTURE_ROOT}/${fixture.id}`,
    maxAttempts: 3,
    prompt: fixture.prompt,
    check: fixture.check,
    exclude: ['the reference fix'],
  }))
}

/**
 * Build the sample fixture pack.
 *
 * @param {{root: string, force?: boolean, verify?: boolean}} options
 * @returns {{schema: string, root: string, tasksPath: string, fixtures: Array<object>}}
 */
export function buildFixtures({ root, force = false, verify = false } = {}) {
  if (typeof root !== 'string' || root.trim() === '') throw new Error('--out <dir> is required')
  const target = resolve(root)
  if (existsSync(target) && !force) throw new Error(`output directory already exists: ${target} (use --force)`)
  if (existsSync(target) && force) rmSync(target, { recursive: true, force: true })
  mkdirSync(target, { recursive: true })

  const scratch = verify ? mkdtempSync(join(tmpdir(), 'dsh-fixture-verify-')) : null
  const summary = []
  try {
    for (const fixture of FIXTURES) {
      const repo = join(target, fixture.id)
      initRepo(repo, fixture.files)
      const baseline = run(fixture.check[0], fixture.check.slice(1), { cwd: repo })
      const baselineFailed = baseline.status !== 0
      if (!baselineFailed) throw new Error(`${fixture.id}: baseline check unexpectedly passed`)
      let referencePassed = null
      if (verify) {
        const copy = join(scratch, fixture.id)
        cpSync(repo, copy, { recursive: true })
        writeFiles(copy, fixture.reference)
        const fixed = run(fixture.check[0], fixture.check.slice(1), { cwd: copy })
        referencePassed = fixed.status === 0
        if (!referencePassed) {
          throw new Error(`${fixture.id}: reference fix did not pass: ${String(fixed.stderr || fixed.stdout).slice(0, 500)}`)
        }
      }
      summary.push({ id: fixture.id, category: fixture.category, baselineFailed, referencePassed })
    }
    const tasksPath = join(target, 'tasks.json')
    writeFileSync(tasksPath, JSON.stringify({
      _notes: 'SAMPLE fixture pack generated by eval/make-fixtures.mjs (not the frozen protocol set; not gate evidence). Export DSH_EVAL_FIXTURE_ROOT to this directory before running eval/ab.mjs.',
      tasks: fixtureTasks(target),
    }, null, 2) + '\n')
    writeFileSync(join(target, 'README.md'), [
      '# Sample eval fixture pack',
      '',
      'Generated by `eval/make-fixtures.mjs`. These repositories are **samples**,',
      'not the frozen screening/confirmation protocol sets, and runs on them are',
      'pipeline demonstrations rather than gate evidence.',
      '',
      '```sh',
      `export DSH_EVAL_FIXTURE_ROOT=${target}`,
      `node eval/ab.mjs --tasks ${tasksPath} --arms A0 --dry-run`,
      '```',
      '',
      'Each fixture starts with a failing check and has a reference fix in the',
      'generator; memory banks/pages still need to be prepared separately for A3',
      'arms.',
      '',
    ].join('\n'))
    return { schema: FIXTURES_SCHEMA, root: target, tasksPath, fixtures: summary }
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true })
  }
}

export const USAGE = `Usage: node eval/make-fixtures.mjs --out <dir> [--verify] [--force] [--json] [--help]

Generate a small model-runnable sample fixture pack (one task per category).
Each fixture is a git checkout whose check fails before the reference fix;
--verify proves baseline-fails/reference-passes in a scratch copy.

Options:
  --out <dir>   destination directory (required; refused unless --force when it exists)
  --verify      verify baseline failure and reference success (recommended)
  --force       reuse/overwrite an existing output directory
  --json        print the summary as JSON
  --help        show this help

This pack is a sample, not the frozen protocol task sets and not gate evidence.
`

export function main(argv = []) {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(USAGE)
    return 0
  }
  let out = null
  let verify = false
  let force = false
  let json = false
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--out') out = argv[++i]
    else if (arg.startsWith('--out=')) out = arg.slice('--out='.length)
    else if (arg === '--verify') verify = true
    else if (arg === '--force') force = true
    else if (arg === '--json') json = true
    else {
      process.stderr.write(`make-fixtures: unknown option ${arg}\n\n${USAGE}`)
      return 1
    }
  }
  try {
    const result = buildFixtures({ root: out, verify, force })
    if (json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    else {
      process.stdout.write(`fixtures: ${result.fixtures.length} repo(s) · ${result.root}\n`)
      for (const fixture of result.fixtures) {
        process.stdout.write(`  - ${fixture.id} (${fixture.category}) baseline-fails${fixture.referencePassed === null ? '' : ' · reference-passes'}\n`)
      }
      process.stdout.write(`tasks: ${result.tasksPath}\nexport DSH_EVAL_FIXTURE_ROOT=${result.root}\n`)
    }
    return 0
  } catch (error) {
    process.stderr.write(`make-fixtures: ${String(error?.message ?? error)}\n`)
    return 1
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)))
}

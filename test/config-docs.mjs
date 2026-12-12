/**
 * Tests for the configuration/documentation drift guard.
 *
 * The README Configuration table is generated from `scripts/config-reference.mjs`,
 * the real schema defaults (`normalizeConfig({}, {})`) and the shipped
 * `cordis.patch.yml` row. A guard that never fails is not a guard, so half of
 * these cases deliberately break a copy of the repository and assert the checker
 * names the drifted field. Everything runs against `mkdtemp` copies: the real
 * README and the real shipped row are never modified here.
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { normalizeConfig } from '../index.js'
import { CONFIG_RULES } from '../lib/validate.js'
import { CONFIG_REFERENCE } from '../scripts/config-reference.mjs'
import {
  ABSENT,
  README_END_MARKER,
  README_START_MARKER,
  checkConfigDocs,
  formatValue,
  parseCordisPatchConfig,
  parseYamlSubset,
  renderConfigTable,
  writeConfigTable,
} from '../scripts/check-config-docs.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..')
const cliPath = join(repoRoot, 'scripts', 'check-config-docs.mjs')
const readmeSource = readFileSync(join(repoRoot, 'README.md'), 'utf8')
const ymlSource = readFileSync(join(repoRoot, 'cordis.patch.yml'), 'utf8')
const defaults = normalizeConfig({}, {})

let checks = 0
function ok(message) {
  checks += 1
  console.log(`ok ${message}`)
}

function runCli(args) {
  return spawnSync(process.execPath, [cliPath, ...args], { encoding: 'utf8', timeout: 120_000 })
}

function read(file) {
  return readFileSync(file, 'utf8')
}

function write(file, text) {
  writeFileSync(file, text)
}

function replaceInFile(file, from, to) {
  const text = read(file)
  assert.ok(text.includes(from), `fixture contains ${JSON.stringify(from)}`)
  write(file, text.replace(from, to))
}

/** A temporary checkout holding only the two files the checker reads. */
function withTempRepo(run) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-config-docs-'))
  try {
    write(join(dir, 'README.md'), readmeSource)
    write(join(dir, 'cordis.patch.yml'), ymlSource)
    return run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// YAML subset parser: this one file's grammar only
// ---------------------------------------------------------------------------
const scripted = parseCordisPatchConfig(`
# DSH bundle layer; comments are not values.
- insert:
    - id: hindsight-tuner
      name: '@jameryw/dsh-hindsight-tuner'
      config:
        prewarmDaemon: true # the first turn must not pay the cold start
        autoSeed: false
        maxInjectTokens: 2400
        repeatThreshold: 0.9
        autoInject: recall
        pageTriggerType: cron
        pageTriggerCron: '0 3 * * *' # quoted, spaces kept
        toolGuideExtra: 'prefer page ids # not a comment'
        budgetTiers:
          light: 800
          normal: 1400
          deep: 2400
`)
assert.equal(scripted.prewarmDaemon, true, 'a boolean parses as a boolean')
assert.equal(scripted.autoSeed, false, 'false is not the string "false"')
assert.equal(scripted.maxInjectTokens, 2400, 'an integer parses as a number')
assert.equal(scripted.repeatThreshold, 0.9, 'a float parses as a number')
assert.equal(scripted.autoInject, 'recall', 'a bare enum string stays a string')
assert.equal(scripted.pageTriggerType, 'cron')
assert.equal(scripted.pageTriggerCron, '0 3 * * *', 'a single-quoted cron keeps its spaces')
assert.equal(scripted.toolGuideExtra, 'prefer page ids # not a comment', '# inside quotes is data')
assert.deepEqual(scripted.budgetTiers, { light: 800, normal: 1400, deep: 2400 }, 'a nested config map parses')
assert.equal(Object.hasOwn(scripted, 'insert'), false, 'the row id/name wrapper is not leaked into the config')
ok('parser: comments, booleans, numbers, quoted cron, inline # and a nested budgetTiers map')

assert.deepEqual(
  parseCordisPatchConfig(`
- insert:
    - id: hindsight-tuner
      name: '@jameryw/dsh-hindsight-tuner'
`),
  {},
  'a row without a config block yields {} instead of throwing',
)
assert.deepEqual(parseCordisPatchConfig('# nothing to configure\n\n'), {}, 'an empty patch has no shipped config')
assert.equal(parseYamlSubset(''), null, 'an empty document parses to null')
const twoRows = parseCordisPatchConfig(`
- insert:
    - id: another-plugin
      config:
        autoTune: false
    - id: hindsight-tuner
      config:
        autoTune: true
`)
assert.equal(twoRows.autoTune, true, 'the hindsight-tuner row wins over an earlier row')
ok('parser: missing config block, empty input and multi-row selection')

// ---------------------------------------------------------------------------
// Real checkout: the committed README must pass as-is
// ---------------------------------------------------------------------------
const real = checkConfigDocs({ root: repoRoot })
assert.equal(real.ok, true, `expected no problems, got:\n${real.problems.join('\n')}`)
assert.equal(real.rows, CONFIG_REFERENCE.length, 'every reference row is rendered')
assert.ok(real.shippedKeys.includes('maxInjectTokens'), 'the shipped row was parsed')
assert.ok(readmeSource.includes(README_START_MARKER) && readmeSource.includes(README_END_MARKER), 'README carries the block markers')
assert.ok(real.table.startsWith('| Field | Default | Shipped row | Meaning |'), 'the table has the pinned columns')
ok('real checkout: README table matches schema defaults and the shipped row')

// The defaults must come from an explicit empty environment: a developer shell
// with HINDSIGHT_TUNER_MAX_INJECT_TOKENS set must not change the documented table.
const savedEnv = process.env.HINDSIGHT_TUNER_MAX_INJECT_TOKENS
process.env.HINDSIGHT_TUNER_MAX_INJECT_TOKENS = '99'
try {
  const isolated = checkConfigDocs({ root: repoRoot })
  assert.equal(isolated.defaults.maxInjectTokens, defaults.maxInjectTokens, 'ambient env cannot move the schema default')
  assert.equal(isolated.defaults.maxInjectTokens, 3000, 'the schema default is the normalizer value')
  assert.equal(isolated.ok, true, 'the guard still passes with a poisoned environment')
} finally {
  if (savedEnv === undefined) delete process.env.HINDSIGHT_TUNER_MAX_INJECT_TOKENS
  else process.env.HINDSIGHT_TUNER_MAX_INJECT_TOKENS = savedEnv
}
ok('defaults: derived from normalizeConfig({}, {}) and immune to HINDSIGHT_TUNER_* env overrides')

// ---------------------------------------------------------------------------
// Renderer: values derived, objects formatted, absent values rendered as —
// ---------------------------------------------------------------------------
const sampleTable = renderConfigTable({
  rows: [
    { field: 'budgetTiers', group: 'injection', meaning: 'tier ceilings' },
    { field: 'pageTriggerCron', group: 'general', meaning: 'cron', defaultFrom: 'none' },
    { field: 'sourceKind', group: 'injection', meaning: 'message kind' },
  ],
  defaults: { budgetTiers: { light: 800, normal: 1600, deep: 3000 }, sourceKind: 'plugin:hindsight' },
  shipped: { budgetTiers: { light: 800, normal: 1400, deep: 2400 }, pageTriggerCron: '0 3 * * *' },
})
assert.match(sampleTable, /\| `budgetTiers` \| `\{ light: 800, normal: 1600, deep: 3000 \}` \| `\{ light: 800, normal: 1400, deep: 2400 \}` \|/)
assert.match(sampleTable, /\| `pageTriggerCron` \| — \| `0 3 \* \* \*` \|/, 'a field without a schema default renders —')
assert.match(sampleTable, /\| `sourceKind` \| `plugin:hindsight` \| — \|/, 'a key the shipped row omits renders —')
assert.equal(formatValue(undefined), ABSENT)
assert.equal(formatValue(null), ABSENT)
assert.equal(formatValue(false), '`false`', 'false is a value, not absence')
const sampleLines = sampleTable.split('\n')
assert.ok(sampleLines[2].startsWith('| `pageTriggerCron`'), 'general rows precede injection rows (group rank)')
assert.ok(sampleLines[3].startsWith('| `budgetTiers`'), 'rows keep declaration order inside a group')
ok('renderer: group ordering, code-formatted values, object formatting and — for absence')

// ---------------------------------------------------------------------------
// Negative cases — each must fail and name the drifted field
// ---------------------------------------------------------------------------

// (a) the shipped row changes but the README table is not regenerated.
withTempRepo((dir) => {
  replaceInFile(join(dir, 'cordis.patch.yml'), 'maxInjectTokens: 2400', 'maxInjectTokens: 2000')
  const drifted = checkConfigDocs({ root: dir })
  assert.equal(drifted.ok, false, 'a stale shipped value must fail the check')
  assert.ok(
    drifted.problems.some((problem) => problem.includes('maxInjectTokens') && problem.includes('stale')),
    `expected a stale-row problem naming maxInjectTokens, got:\n${drifted.problems.join('\n')}`,
  )
  ok('negative: a changed shipped-row value fails, naming the field')
})

// (a2) shipped value has the wrong type: renders identically, must still fail.
withTempRepo((dir) => {
  replaceInFile(join(dir, 'cordis.patch.yml'), 'maxInjectTokens: 2400', "maxInjectTokens: '2400'")
  const typed = checkConfigDocs({ root: dir })
  assert.equal(typed.ok, false, 'a string where the schema default is a number must fail')
  assert.ok(
    typed.problems.some((problem) => problem.includes('maxInjectTokens') && problem.includes('string')),
    `expected a type-parity problem naming maxInjectTokens, got:\n${typed.problems.join('\n')}`,
  )
  ok('negative: an enum/string shipped value where the schema default is an integer fails')
})

// (b) someone hand-edits a table cell.
withTempRepo((dir) => {
  replaceInFile(join(dir, 'README.md'), '| `autoTune` | `true` |', '| `autoTune` | `false` |')
  const edited = checkConfigDocs({ root: dir })
  assert.equal(edited.ok, false, 'a hand-edited cell must fail the check')
  assert.ok(
    edited.problems.some((problem) => problem.includes('autoTune') && problem.includes('Default')),
    `expected a stale-cell problem naming autoTune, got:\n${edited.problems.join('\n')}`,
  )
  ok('negative: a hand-edited README table cell fails, naming the field')
})

// (c) someone deletes a row for a key the shipped row sets.
withTempRepo((dir) => {
  const lines = read(join(dir, 'README.md')).split('\n')
  const withoutRow = lines.filter((line) => !line.startsWith('| `prewarmDaemon` |')).join('\n')
  assert.notEqual(withoutRow, lines.join('\n'), 'the fixture actually removed the row')
  write(join(dir, 'README.md'), withoutRow)
  const missing = checkConfigDocs({ root: dir })
  assert.equal(missing.ok, false, 'a removed row must fail the check')
  assert.ok(
    missing.problems.some((problem) => problem.includes('prewarmDaemon') && problem.includes('missing')),
    `expected a missing-row problem naming prewarmDaemon, got:\n${missing.problems.join('\n')}`,
  )
  ok('negative: a removed README table row fails, naming the missing field')
})

// (d) a CONFIG_RULES key exists but the reference has no descriptor for it.
const withoutRule = CONFIG_REFERENCE.filter((row) => row.field !== 'serverMode')
const ruleGone = checkConfigDocs({ root: repoRoot, rows: withoutRule })
assert.equal(ruleGone.ok, false, 'an undocumented CONFIG_RULES key must fail the check')
assert.ok(
  ruleGone.problems.some((problem) => problem.includes('CONFIG_RULES') && problem.includes('serverMode')),
  `expected a coverage problem naming serverMode, got:\n${ruleGone.problems.join('\n')}`,
)
ok('negative: a CONFIG_RULES key missing from CONFIG_REFERENCE fails')

// (e) a descriptor is removed for a key the shipped row sets.
const withoutShipped = CONFIG_REFERENCE.filter((row) => row.field !== 'prewarmDaemon')
const shippedGone = checkConfigDocs({ root: repoRoot, rows: withoutShipped })
assert.equal(shippedGone.ok, false, 'an undocumented shipped key must fail the check')
assert.ok(
  shippedGone.problems.some((problem) => problem.includes('prewarmDaemon') && problem.includes('ships')),
  `expected a shipped-coverage problem naming prewarmDaemon, got:\n${shippedGone.problems.join('\n')}`,
)
ok('negative: a shipped key with no documented row fails')

// (f) a misspelled field with defaultFrom:'none' must not hide behind —.
const misspelled = [
  ...CONFIG_REFERENCE,
  { field: 'maxInjectTokes', group: 'injection', defaultFrom: 'none', meaning: 'typo' },
]
const typo = checkConfigDocs({ root: repoRoot, rows: misspelled })
assert.equal(typo.ok, false, 'a misspelled field must fail the check')
assert.ok(
  typo.problems.some((problem) => problem.includes('maxInjectTokes') && problem.includes('misspelled')),
  `expected a typo problem naming maxInjectTokes, got:\n${typo.problems.join('\n')}`,
)
ok("negative: a misspelled field marked defaultFrom:'none' is not silently rendered as —")

// ---------------------------------------------------------------------------
// --write then --check, and the CLI contract
// ---------------------------------------------------------------------------
withTempRepo((dir) => {
  replaceInFile(join(dir, 'cordis.patch.yml'), 'maxInjectTokens: 2400', 'maxInjectTokens: 2000')

  const before = runCli(['--root', dir])
  assert.equal(before.status, 1, 'a stale copy exits 1')
  assert.match(before.stderr, /maxInjectTokens/, 'the failure names the drifted field')
  assert.match(before.stderr, /--write/, 'the failure says how to fix it')

  const writeResult = writeConfigTable({ root: dir })
  assert.equal(writeResult.changed, true, '--write reports that it changed the block')
  assert.equal(writeResult.rows, CONFIG_REFERENCE.length)

  const afterWrite = checkConfigDocs({ root: dir })
  assert.equal(afterWrite.ok, true, `after --write the copy must pass, got:\n${afterWrite.problems.join('\n')}`)
  assert.ok(read(join(dir, 'README.md')).includes('maxInjectTokens` | `3000` | `2000`'), 'the regenerated row carries the new shipped value')

  const cliWrite = runCli(['--root', dir, '--write'])
  assert.equal(cliWrite.status, 0, cliWrite.stderr)
  assert.match(cliWrite.stdout, /left unchanged/, 'a second --write is idempotent')

  const cliCheck = runCli([`--root=${dir}`])
  assert.equal(cliCheck.status, 0, cliCheck.stderr)
  assert.match(cliCheck.stdout, /^ok config docs: /)

  const cliJson = runCli(['--root', dir, '--json'])
  assert.equal(cliJson.status, 0, cliJson.stderr)
  const payload = JSON.parse(cliJson.stdout)
  assert.equal(payload.ok, true)
  assert.deepEqual(payload.problems, [])
  assert.ok(payload.table.startsWith('| Field | Default | Shipped row | Meaning |'))
  ok('--write regenerates only the marked block and the following --check passes; --json parses')
})

// A release is only documented if all three files agree. 0.121 shipped a
// changelog entry and a roadmap row but the audit that caught it was manual, so
// it is a check now: the shipped version must appear in both places.
{
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'))
  const changelog = readFileSync(join(repoRoot, 'CHANGELOG.md'), 'utf8')
  const architecture = readFileSync(join(repoRoot, 'docs', 'ARCHITECTURE.md'), 'utf8')
  assert.ok(
    changelog.includes(`\n## ${pkg.version}\n`),
    `CHANGELOG.md has a section for ${pkg.version}`,
  )
  assert.ok(
    new RegExp(`^\\| ${pkg.version.split('.').slice(0, 2).join('\\.')} \\|`, 'm').test(architecture),
    `docs/ARCHITECTURE.md has a roadmap row for ${pkg.version}`,
  )
  // The roadmap is the release index: oldest first, one row per version.
  const roadmapVersions = [...architecture.matchAll(/^\| (\d+\.\d+) \|/gm)].map((match) => match[1])
  assert.ok(roadmapVersions.length > 20, `the roadmap lists releases (got ${roadmapVersions.length})`)
  assert.equal(
    new Set(roadmapVersions).size,
    roadmapVersions.length,
    'no version appears twice in the roadmap',
  )
  // Compare major/minor as integers: `0.100` is the hundredth minor, not 0.1.
  const order = (value) => value.split('.').map((part) => Number(part))
  for (let index = 1; index < roadmapVersions.length; index += 1) {
    const [prevMajor, prevMinor] = order(roadmapVersions[index - 1])
    const [major, minor] = order(roadmapVersions[index])
    const ascending = prevMajor < major || (prevMajor === major && prevMinor <= minor)
    assert.ok(
      ascending,
      `the roadmap is ordered: ${roadmapVersions[index - 1]} then ${roadmapVersions[index]}`,
    )
  }
  ok('the shipped version is in CHANGELOG.md and the ARCHITECTURE roadmap, and the roadmap is ordered')
}

// The committed README passes the CLI unchanged, and bad arguments are a usage
// error (exit 2) rather than a confusing drift report.
const realCli = runCli(['--root', repoRoot])
assert.equal(realCli.status, 0, realCli.stderr)
assert.match(realCli.stdout, /^ok config docs: /)
const usage = runCli(['--nope'])
assert.equal(usage.status, 2, 'an unknown flag is a usage error')
assert.match(usage.stderr, /usage:/)
ok('CLI: the committed README passes and bad arguments exit 2')

console.log(`config-docs: ${checks} check groups passed`)
console.log('config-docs: all checks passed')

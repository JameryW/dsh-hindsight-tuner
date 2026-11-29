#!/usr/bin/env node
/**
 * Journal isolation regression test.
 *
 * Proves the two halves of the eval-pollution fix without touching the real
 * `~/.dsh`:
 *
 * 1. Path resolution: the journal lives under `<DSH_HOME>/storages/...` and falls
 *    back to `<home>/.dsh` only when DSH_HOME is unset, so a throwaway HOME keeps
 *    every synthetic row inside this test's scratch directory.
 * 2. Bank-filtered summaries: `summarizeTunerJournal({ bank })` counts only this
 *    repository's rows plus the bankless per-turn governor events, and drops
 *    other banks and `eval-*` sessions. That is what `scripts/verify-live.mjs`
 *    now reads, so eval traffic can no longer make its governed check pass.
 * 3. `eval/ab.mjs`'s `prepareDshHome()`: an explicit DSH_HOME is respected, an
 *    unset one becomes a scratch home that is cleaned up again.
 * 4. End-to-end: a mock Hindsight daemon + a mixed journal, then the real
 *    `scripts/verify-live.mjs --json` must report the filtered governed count.
 *
 * Zero dependencies. Run: node test/isolation.mjs
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const scratch = mkdtempSync(join(tmpdir(), 'dsh-hindsight-isolation-'))
const ENV_KEYS = [
  'DSH_HOME',
  'HOME',
  'USERPROFILE',
  'HINDSIGHT_CONFIG',
  'HINDSIGHT_DIAG_FILE',
  'HINDSIGHT_API_URL',
  'HINDSIGHT_API_TOKEN',
  'HINDSIGHT_API_PORT',
  'HINDSIGHT_BANK_ID',
  'HINDSIGHT_AUTO_INJECT',
  'HINDSIGHT_DISABLED',
  'DSH_PROFILE',
  'DSH_PROFILE_DIR',
  // The verify-live child probes a running DSH web GUI only when this is set.
  // A developer shell that exports it must not make this test depend on a GUI.
  'DSH_WEB_URL',
]
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]))
const checks = []
let log = null
let configFile = null

function pass(name) {
  checks.push(name)
}

function restoreEnv() {
  // Flush while DSH_HOME still points at the scratch home: log.js also flushes
  // on process exit, and restoring the caller's home first would write any
  // pending row there.
  try {
    log?.flushJournal()
  } catch {
    // The assertions below report the primary failure.
  }
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

function runNode(args, options) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      ...options,
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
    child.on('error', rejectRun)
    child.on('close', (code) => resolveRun({ code, stdout, stderr }))
  })
}

/** Child env without every ambient Hindsight/DSH override the tests do not set themselves. */
function cleanChildEnv(extra) {
  const env = { ...process.env, ...extra }
  for (const key of ENV_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(extra, key)) delete env[key]
  }
  return env
}

function iso(ms) {
  return new Date(Date.now() - ms).toISOString()
}

function jsonLines(rows) {
  return `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`
}

const conventionalHome = join(homedir(), '.dsh')
const fakeHome = join(scratch, 'fake-home')

try {
  // -------------------------------------------------------------------------
  // (1) Path resolution: no DSH_HOME falls back to <home>/.dsh, and a fake HOME
  //     keeps the default journal inside this test's scratch directory.
  // -------------------------------------------------------------------------
  delete process.env.DSH_HOME
  process.env.HOME = fakeHome
  // Windows os.homedir() follows USERPROFILE, not HOME.
  process.env.USERPROFILE = fakeHome

  configFile = await import('../lib/config-file.js')
  log = await import('../lib/log.js')

  const fakeDshHome = join(fakeHome, '.dsh')
  assert.equal(configFile.dshHome(), fakeDshHome, 'dshHome() falls back to <HOME>/.dsh when DSH_HOME is unset')
  const defaultTunerDir = configFile.tunerDir()
  assert.equal(defaultTunerDir, join(fakeDshHome, 'storages', 'dsh-hindsight-tuner'), 'tunerDir() lives under DSH_HOME')
  assert.notEqual(defaultTunerDir, join(conventionalHome, 'storages', 'dsh-hindsight-tuner'), 'the fallback does not reach the caller real home')
  assert.ok(defaultTunerDir.startsWith(scratch), 'the fallback journal stays inside the scratch HOME')
  pass('DSH_HOME unset resolves the journal under <HOME>/.dsh, contained by the scratch HOME')

  const defaultJournal = join(defaultTunerDir, 'tuner.jsonl')
  mkdirSync(defaultTunerDir, { recursive: true })
  writeFileSync(defaultJournal, jsonLines([
    { ts: iso(120_000), event: 'activated', autoTune: false, cap: 3000, recall: 2000, budgetPolicy: 'adaptive' },
    { ts: iso(110_000), event: 'inject_capped', before: 3000, after: 2000, session: 'session-default-home' },
  ]))
  const defaultSummary = log.summarizeTunerJournal({ windowHours: 24 })
  assert.equal(defaultSummary.path, defaultJournal, 'summary.path is the resolved default journal')
  assert.equal(defaultSummary.activated, 1, 'the default-home journal is read')
  assert.equal(defaultSummary.capped, 1, 'the default-home journal is read (capped rows)')
  pass('default-home journal path is read without touching the real ~/.dsh')

  // -------------------------------------------------------------------------
  // (2) Explicit DSH_HOME: a mixed journal, bank-filtered summary semantics.
  // -------------------------------------------------------------------------
  const dshHome = join(scratch, 'dsh-home')
  process.env.DSH_HOME = dshHome
  assert.equal(configFile.dshHome(), dshHome, 'an explicit DSH_HOME wins over HOME')

  const targetBank = 'coding-agent::isolation-fixture'
  const otherBank = 'coding-agent::other-project'
  const journal = join(dshHome, 'storages', 'dsh-hindsight-tuner', 'tuner.jsonl')
  mkdirSync(dirname(journal), { recursive: true })
  const rows = [
    // Live-looking rows for the target repository.
    { ts: iso(90_000), event: 'activated', autoTune: false, cap: 3000, recall: 2000, budgetPolicy: 'adaptive', repeatPolicy: 'skip' },
    { ts: iso(85_000), event: 'tier_selected', tier: 'deep', session: 'session-isolation-a' },
    { ts: iso(80_000), event: 'inject_capped', before: 3000, after: 1800, session: 'session-isolation-a' },
    { ts: iso(78_000), event: 'inject_capped', before: 2400, after: 1500, session: 'session-isolation-b' },
    { ts: iso(60_000), event: 'builtin_inject_ok', chars: 1200, bank: targetBank },
    // Eval noise that used to feed the live journal: eval-* sessions and banks.
    { ts: iso(75_000), event: 'inject_capped', before: 3000, after: 900, session: 'eval-1795900000000' },
    { ts: iso(55_000), event: 'builtin_inject_ok', chars: 700, bank: targetBank, session: 'eval-1795900000001' },
    ...Array.from({ length: 10 }, (_, index) => ({
      ts: iso(50_000 + index),
      event: 'builtin_inject_ok',
      chars: 999,
      bank: 'eval-compat-bank',
    })),
    ...Array.from({ length: 5 }, (_, index) => ({
      ts: iso(40_000 + index),
      event: 'tier_selected',
      tier: 'shallow',
      bank: otherBank,
    })),
    { ts: iso(35_000), event: 'inject_view', blocks: 4, kept: 2, omitted: 2, bank: otherBank },
    { ts: iso(30_000), event: 'builtin_retain_ok', count: 1, bank: 'eval-ant-bank' },
  ]
  writeFileSync(journal, jsonLines(rows))

  const filtered = log.summarizeTunerJournal({ windowHours: 24, bank: targetBank })
  assert.equal(filtered.path, journal, 'summary.path is the DSH_HOME journal')
  assert.equal(filtered.activated, 1, 'bankless activation rows still count (process-scoped event)')
  assert.equal(filtered.tierSelected, 1, 'only the target bank tier_selected row counts')
  assert.equal(filtered.capped, 2, 'bankless governor capped rows count, eval-* session rows do not')
  assert.equal(filtered.builtin.injected, 1, 'target-bank builtin_inject_ok counts once; eval-* banks/sessions do not')
  assert.equal(filtered.builtin.lastInject?.chars, 1200, 'the live target-bank injection is the newest counted one')
  assert.equal(filtered.viewed, 0, 'another bank inject_view row is excluded')
  assert.equal(filtered.builtin.retainOk, 0, 'an eval-* bank retain row is excluded')
  pass('summarizeTunerJournal({ bank }) counts only the target bank and drops eval-* sessions/banks')

  const governedFiltered = filtered.tierSelected + filtered.capped + filtered.skipped + filtered.deltas + filtered.reentered + filtered.viewed
  assert.equal(governedFiltered, 3, 'the filtered governed count is the 3 live target-bank hook events')

  const unfiltered = log.summarizeTunerJournal({ windowHours: 24 })
  assert.equal(unfiltered.builtin.injected, 12, 'without a bank filter the 10 eval-bank rows and both eval-session rows are included')
  assert.equal(unfiltered.tierSelected, 6, 'without a bank filter other-bank tier rows are included')
  assert.equal(unfiltered.capped, 3, 'without a bank filter the eval-session capped row is included')
  assert.equal(unfiltered.viewed, 1, 'without a bank filter other-bank view rows are included')
  const governedUnfiltered = unfiltered.tierSelected + unfiltered.capped + unfiltered.skipped + unfiltered.deltas + unfiltered.reentered + unfiltered.viewed
  assert.equal(governedUnfiltered, 10, 'the unfiltered governed count is inflated by eval/other-bank traffic (10 vs 3)')
  pass('without bank filtering the same journal inflates governed events 3 -> 10 (the bug this guards)')

  const otherOnly = log.summarizeTunerJournal({ windowHours: 24, bank: otherBank })
  assert.equal(otherOnly.tierSelected, 6, 'a different bank sees its own 5 tier rows plus the bankless per-turn tier event')
  assert.equal(otherOnly.viewed, 1, 'a different bank sees only its own view rows')
  assert.equal(otherOnly.builtin.injected, 0, 'a different bank sees none of the target bank injections')
  pass('bank filtering is per target bank, not a global drop')

  // record() must follow DSH_HOME too, and must never land in the fallback file.
  log.record({ event: 'isolation_probe', bank: targetBank })
  log.flushJournal()
  assert.match(readFileSync(journal, 'utf8'), /"event":"isolation_probe"/, 'record() + flushJournal() append to the DSH_HOME journal')
  assert.equal(
    readFileSync(defaultJournal, 'utf8').includes('isolation_probe'),
    false,
    'a write under DSH_HOME never lands in the default-home journal',
  )
  const afterProbe = log.summarizeTunerJournal({ windowHours: 24, bank: targetBank })
  assert.equal(afterProbe.capped, 2, 'the probe row does not disturb counted events')
  pass('record() follows DSH_HOME and leaves the default-home journal untouched')

  // -------------------------------------------------------------------------
  // (3) eval/ab.mjs prepareDshHome(): explicit home respected, unset home is a
  //     scratch directory removed again.
  // -------------------------------------------------------------------------
  const { prepareDshHome } = await import('../eval/ab.mjs')

  const autoEnv = {}
  const autoHome = prepareDshHome({ env: autoEnv })
  assert.equal(autoHome.isolated, true, 'an unset DSH_HOME is isolated')
  assert.equal(autoEnv.DSH_HOME, autoHome.path, 'prepareDshHome() exports the scratch home through the env object')
  assert.equal(dirname(autoHome.path), autoHome.root, 'the scratch home lives under the per-run directory')
  assert.ok(existsSync(autoHome.path), 'the scratch home exists before agents run')
  autoHome.cleanup()
  assert.equal(Object.prototype.hasOwnProperty.call(autoEnv, 'DSH_HOME'), false, 'cleanup() removes its own DSH_HOME override')
  assert.equal(existsSync(autoHome.root), false, 'cleanup() removes the per-run directory')
  pass('prepareDshHome() isolates an unset DSH_HOME and cleans the scratch directory up')

  const explicitPath = join(scratch, 'explicit-home')
  const explicitEnv = { DSH_HOME: explicitPath }
  const keptHome = prepareDshHome({ env: explicitEnv })
  assert.equal(keptHome.isolated, false, 'an explicit DSH_HOME is not isolated')
  assert.equal(keptHome.path, explicitPath, 'an explicit DSH_HOME is used as-is')
  assert.equal(keptHome.root, null, 'no scratch directory is created for an explicit DSH_HOME')
  keptHome.cleanup()
  assert.equal(explicitEnv.DSH_HOME, explicitPath, 'cleanup() never touches an explicit DSH_HOME')
  pass('prepareDshHome() respects an explicitly set DSH_HOME')

  // `node eval/ab.mjs --dry-run` with no DSH_HOME must not fail (and announces
  // the scratch journal home instead of silently writing the real one).
  const dryTasks = join(scratch, 'dry-tasks.json')
  writeFileSync(dryTasks, JSON.stringify({
    tasks: [{ id: 'iso', prompt: 'noop', cwd: scratch, check: ['node', '-e', 'process.exit(0)'] }],
  }))
  const dryRun = await runNode(
    [join(ROOT, 'eval', 'ab.mjs'), '--tasks', dryTasks, '--arms', 'A0', '--dry-run', '--json'],
    { cwd: scratch, env: cleanChildEnv({ HOME: fakeHome, USERPROFILE: fakeHome }) },
  )
  assert.equal(dryRun.code, 0, `ab --dry-run exits 0 without DSH_HOME (stderr: ${dryRun.stderr.trim()})`)
  assert.match(dryRun.stderr, /DSH_HOME is unset; this run journals to /, 'ab announces the scratch journal home')
  const plan = JSON.parse(dryRun.stdout)
  assert.equal(plan.plannedRuns, 1, 'ab dry-run plan parses')
  pass('eval/ab.mjs --dry-run works with DSH_HOME unset and announces the scratch home')

  // -------------------------------------------------------------------------
  // (4) End-to-end: verify-live must report the filtered governed count.
  // -------------------------------------------------------------------------
  let serverMode = 'seeded'
  const server = createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"status":"ok"}')
      return
    }
    if (req.url?.includes('/pages/tree') || req.url?.includes('/knowledge-base/tree')) {
      if (serverMode === 'seeded') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ bank_id: targetBank, roots: [{ id: 'p1', title: 'Overview' }] }))
      } else {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end('{"detail":"Not Found"}')
      }
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  try {
    const verifyDir = join(scratch, 'verify-live')
    mkdirSync(verifyDir, { recursive: true })
    const configPath = join(verifyDir, 'coding-agent.json')
    writeFileSync(configPath, JSON.stringify({
      apiUrl: baseUrl,
      bankId: targetBank,
      dynamicBankId: false,
    }))
    const verify = await runNode(
      [join(ROOT, 'scripts', 'verify-live.mjs'), '--json'],
      {
        cwd: verifyDir,
        env: cleanChildEnv({
          HOME: fakeHome,
          USERPROFILE: fakeHome,
          DSH_HOME: dshHome,
          HINDSIGHT_CONFIG: configPath,
          HINDSIGHT_DIAG_FILE: join(verifyDir, 'missing-diag.jsonl'),
        }),
      },
    )
    assert.equal(verify.code, 0, `verify-live exits 0 against the mock daemon (stderr: ${verify.stderr.trim()})`)
    const data = JSON.parse(verify.stdout)
    assert.equal(data.passed, true, 'verify-live reports every hard check as passing')
    const byName = (name) => data.results.find((result) => result.name === name)
    assert.equal(byName('bank').status, 'pass', 'the mock bank is reported as seeded')
    assert.equal(byName('recall').status, 'pass', 'the target bank builtin injection is reported as successful recall')
    const tuner = byName('tuner')
    assert.equal(tuner.status, 'pass', `tuner check passes (detail: ${tuner.detail})`)
    assert.match(
      tuner.detail,
      /3 governed event\(s\) \(1 tiered · 2 capped · 0 skipped\)/,
      'verify-live counts only this bank governed events (3, not the unfiltered 10)',
    )
    assert.doesNotMatch(tuner.detail, /10 governed event/, 'eval/other-bank rows did not feed the governed count')
    pass('verify-live --json passes with the bank-filtered journal (governed 3, unfiltered would be 10)')
  } finally {
    await new Promise((resolveClose) => server.close(resolveClose))
  }

  assert.equal(checks.length, 10, 'expected number of isolation checks ran')
  process.stdout.write(`isolation test: ${checks.length} checks passed\n`)
} catch (error) {
  process.stderr.write(`isolation test FAILED: ${error?.stack ?? error}\n`)
  process.exitCode = 1
} finally {
  restoreEnv()
  try {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  } catch {
    // Best effort: the assertions already ran.
  }
}

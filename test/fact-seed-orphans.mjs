#!/usr/bin/env node
/**
 * Seed-state orphan/degraded summary regression test (v0.39.0).
 *
 * Why this exists: after terminal pruning (v0.37) or a fact losing `verified`,
 * the local seed-state can track fact ids that no longer exist (orphaned) or
 * that reconcile would tombstone (degraded). A plain "tracked N" line looks
 * healthy; operators need read-only visibility before bank documents disappear.
 *
 * Coverage:
 * - zero/absent/wrong-bank/corrupt state; object vs array bank entries;
 * - all-live verified; absent → orphaned; present non-verified (including
 *   terminal) → degraded; mixed sorted counts; bounded ID arrays (≤20);
 * - malformed entries/facts never throw and are reported as bounded errors;
 * - claim-free/trap getters; deterministic output;
 * - `hindsight_fact action="stats"` appends ` · N orphaned · M degraded` only
 *   when > 0, preserves the unreadable-seed-state marker, writes nothing and
 *   journals nothing.
 *
 * Scratch `DSH_HOME`/`HINDSIGHT_CONFIG`/`HINDSIGHT_TUNER_FACT_DIR` only; the
 * config points at an unreachable loopback and stats is local-only, so any
 * accidental HTTP would fail the check. Run: `node test/fact-seed-orphans.mjs`.
 */

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const scratch = mkdtempSync(join(tmpdir(), 'dsh-hindsight-fact-seed-orphans-'))

const ENV_KEYS = [
  'DSH_HOME',
  'HINDSIGHT_CONFIG',
  'HINDSIGHT_DIAG_FILE',
  'HINDSIGHT_API_URL',
  'HINDSIGHT_API_TOKEN',
  'HINDSIGHT_API_PORT',
  'HINDSIGHT_BANK_ID',
  'HINDSIGHT_BANK_ID_TEMPLATE',
  'HINDSIGHT_DISABLED',
  'HINDSIGHT_RETAIN_SESSIONS',
  'HINDSIGHT_AUTO_INJECT',
  'DSH_PROFILE',
  'DSH_PROFILE_DIR',
  'DSH_WEB_URL',
  'HINDSIGHT_TUNER_FACT_DIR',
]
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]))

process.env.DSH_HOME = join(scratch, 'home')
process.env.HINDSIGHT_CONFIG = join(scratch, 'coding-agent.json')
delete process.env.HINDSIGHT_DIAG_FILE
delete process.env.HINDSIGHT_API_URL
delete process.env.HINDSIGHT_API_TOKEN
delete process.env.HINDSIGHT_API_PORT
delete process.env.HINDSIGHT_BANK_ID
delete process.env.HINDSIGHT_BANK_ID_TEMPLATE
delete process.env.HINDSIGHT_DISABLED
delete process.env.HINDSIGHT_RETAIN_SESSIONS
delete process.env.HINDSIGHT_AUTO_INJECT
delete process.env.DSH_PROFILE
delete process.env.DSH_PROFILE_DIR
delete process.env.DSH_WEB_URL
process.env.HINDSIGHT_TUNER_FACT_DIR = join(scratch, 'facts')

const facts = await import('../lib/facts/index.js')
const {
  MAX_ORPHAN_IDS,
  createFactRecord,
  createFactRegistry,
  createFileFactStore,
  emptySeedState,
  factIdFor,
  normalizeFactInput,
  readSeedState,
  seedStatePath,
  setBankState,
  summarizeSeedOrphans,
  writeSeedState,
} = facts
const { flushJournal } = await import('../lib/log.js')

let checks = 0

function check(name, body) {
  try {
    body()
    checks += 1
    console.log(`ok   ${name}`)
  } catch (error) {
    console.error(`FAIL ${name}`)
    throw error
  }
}

async function checkAsync(name, body) {
  try {
    await body()
    checks += 1
    console.log(`ok   ${name}`)
  } catch (error) {
    console.error(`FAIL ${name}`)
    throw error
  }
}

const NOW_ISO = '2026-11-30T12:00:00.000Z'
const CLAIM_MARKER = 'CLAIM-SECRET-ORPHAN-MARKER'
const EVIDENCE_MARKER = 'secret-evidence-orphan-uri'
const ZERO = {
  tracked: 0,
  live: 0,
  orphaned: 0,
  degraded: 0,
  orphanedIds: [],
  degradedIds: [],
  errors: [],
}

function makeFact(label, status = 'verified') {
  const input = normalizeFactInput({
    type: 'convention',
    claim: `${CLAIM_MARKER} ${label}`,
    scope: { projectId: 'orphan-project' },
    evidenceRefs: [{ type: 'source-code', uri: `lib/${EVIDENCE_MARKER}.js` }],
  })
  const record = createFactRecord(input, { factId: factIdFor(input), now: NOW_ISO })
  return { ...record, status }
}

function snapshot(records) {
  const map = {}
  for (const record of records) map[record.factId] = record
  return { schema: 'dsh-hindsight-tuner/fact-registry@1', revision: 1, updatedAt: NOW_ISO, facts: map }
}

function entriesFrom(records) {
  const map = {}
  for (const record of records) map[record.factId] = { factId: record.factId }
  return map
}

function fullSeedEntry(factId, statusAtSeed = 'verified') {
  return {
    factId,
    documentId: `factdoc-${factId}`,
    revision: 1,
    statusAtSeed,
    contentHash: 'a'.repeat(64),
    seededAt: NOW_ISO,
    updatedAt: NOW_ISO,
  }
}

const journalPath = join(process.env.DSH_HOME, 'storages', 'dsh-hindsight-tuner', 'tuner.jsonl')

function journalRows() {
  try {
    flushJournal()
  } catch {
    // diagnostics only
  }
  if (!existsSync(journalPath)) return []
  return readFileSync(journalPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line)
      } catch {
        return null
      }
    })
    .filter(Boolean)
}

process.on('exit', () => {
  try {
    flushJournal()
  } catch {
    // diagnostics only
  }
  try {
    rmSync(scratch, { recursive: true, force: true })
  } catch {
    // test-only cleanup
  }
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

// ---------------------------------------------------------------------------
// summarizeSeedOrphans
// ---------------------------------------------------------------------------

check('orphans: absent/empty/wrong-bank state returns the exact zero shape', () => {
  const live = makeFact('live baseline')
  const factsSource = snapshot([live])
  for (const state of [null, undefined, {}, emptySeedState()]) {
    assert.deepEqual(summarizeSeedOrphans(state, 'bank-a', factsSource), ZERO)
  }
  assert.deepEqual(summarizeSeedOrphans({ entries: {} }, 'bank-a', factsSource), ZERO)
  const state = emptySeedState()
  setBankState(state, 'bank-a', { entries: [fullSeedEntry(live.factId)], updatedAt: NOW_ISO })
  assert.deepEqual(summarizeSeedOrphans(state, 'other-bank', factsSource), ZERO)
  assert.equal(summarizeSeedOrphans(state, 'bank-a', factsSource).tracked, 1)
})

check('orphans: corrupt state reports bounded errors, never throws', () => {
  const factsSource = snapshot([makeFact('corrupt context')])
  const corruptPath = join(scratch, 'states', 'corrupt.json')
  mkdirSync(dirname(corruptPath), { recursive: true })
  writeFileSync(corruptPath, '{not json', 'utf8')
  const corrupt = readSeedState({ path: corruptPath })
  assert.ok(corrupt.error)
  let summary
  assert.doesNotThrow(() => { summary = summarizeSeedOrphans(corrupt, 'bank-a', factsSource) })
  assert.equal(summary.tracked, 0)
  assert.equal(summary.orphaned, 0)
  assert.ok(summary.errors.some((message) => /unreadable/.test(message)))
  assert.ok(summary.errors.length <= 10)
  let garbage
  assert.doesNotThrow(() => { garbage = summarizeSeedOrphans('garbage', 'bank-a', factsSource) })
  assert.deepEqual(garbage, ZERO)
})

check('orphans: object and array bank entries are equivalent', () => {
  const a = makeFact('array entry a')
  const b = makeFact('array entry b', 'candidate')
  const factsSource = snapshot([a, b])
  const entries = [fullSeedEntry(a.factId), fullSeedEntry(b.factId)]
  const objectState = { entries: Object.fromEntries(entries.map((entry) => [entry.factId, entry])) }
  const arrayState = { entries }
  assert.deepEqual(summarizeSeedOrphans(objectState, 'bank-a', factsSource), summarizeSeedOrphans(arrayState, 'bank-a', factsSource))
})

check('orphans: all live verified entries are healthy', () => {
  const a = makeFact('healthy a')
  const b = makeFact('healthy b')
  const summary = summarizeSeedOrphans({ entries: entriesFrom([a, b]) }, 'bank-a', snapshot([a, b]))
  assert.deepEqual(summary, { ...ZERO, tracked: 2, live: 2 })
})

check('orphans: an absent fact is orphaned, a present non-verified fact is degraded', () => {
  const liveVerified = makeFact('live verified')
  const candidate = makeFact('present candidate', 'candidate')
  const invalidated = makeFact('present invalidated', 'invalidated')
  const superseded = makeFact('present superseded', 'superseded')
  const deleted = makeFact('deleted from registry')
  const factsSource = snapshot([liveVerified, candidate, invalidated, superseded])
  const summary = summarizeSeedOrphans({
    entries: entriesFrom([liveVerified, candidate, invalidated, superseded, deleted]),
  }, 'bank-a', factsSource)
  assert.equal(summary.tracked, 5)
  assert.equal(summary.live, 4, 'live includes present-but-degraded facts')
  assert.equal(summary.orphaned, 1)
  assert.equal(summary.degraded, 3, 'candidate/invalidated/superseded are all not verified')
  assert.deepEqual(summary.orphanedIds, [deleted.factId])
  assert.deepEqual(summary.degradedIds, [candidate.factId, invalidated.factId, superseded.factId].sort())
})

check('orphans: mixed counts are sorted and deterministically bounded to 20 ids', () => {
  const allFacts = Array.from({ length: 60 }, (_, index) => makeFact(`bulk fact ${index}`))
  const presentLive = allFacts.slice(0, 30).map((fact, index) => (
    index < 5 ? fact : { ...fact, status: index % 2 === 0 ? 'candidate' : 'unverified' }
  ))
  const presentById = Object.fromEntries(presentLive.map((fact) => [fact.factId, fact]))
  const tracked = allFacts.map((fact) => fact)
  const factsSource = { facts: presentById }
  // 30 tracked ids are absent (allFacts[30..59]), 25 present non-verified, 5 verified.
  const summary = summarizeSeedOrphans({ entries: entriesFrom(tracked) }, 'bank-a', factsSource)
  assert.equal(summary.tracked, 60)
  assert.equal(summary.orphaned, 30)
  assert.equal(summary.degraded, 25)
  assert.equal(summary.live, 30)
  assert.equal(summary.orphanedIds.length, MAX_ORPHAN_IDS)
  assert.equal(summary.degradedIds.length, MAX_ORPHAN_IDS)
  assert.deepEqual(summary.orphanedIds, summary.orphanedIds.slice().sort())
  assert.deepEqual(summary.degradedIds, summary.degradedIds.slice().sort())
  assert.deepEqual(summarizeSeedOrphans({ entries: entriesFrom(tracked) }, 'bank-a', factsSource), summary)
})

check('orphans: malformed entries/facts are ignored with bounded errors, never throw', () => {
  const healthy = makeFact('healthy amid malformed')
  const missing = makeFact('missing amid malformed')
  const badFactId = { factId: 'not-a-fact-id', status: 'verified' }
  const badStatus = { factId: healthy.factId, status: 'not-a-status' }
  let summary
  assert.doesNotThrow(() => {
    summary = summarizeSeedOrphans(
      { entries: [null, {}, { factId: 'bad' }, healthy, missing] },
      'bank-a',
      [null, {}, badFactId, badStatus, healthy],
    )
  })
  assert.equal(summary.tracked, 2)
  assert.equal(summary.orphaned, 1)
  assert.equal(summary.degraded, 0)
  assert.ok(summary.errors.length >= 2)
  assert.ok(summary.errors.length <= 10)
  assert.equal(summary.orphanedIds.length, 1)

  // Missing facts source is an error, not "everything is orphaned".
  const noFacts = summarizeSeedOrphans({ entries: entriesFrom([healthy]) }, 'bank-a', undefined)
  assert.equal(noFacts.orphaned, 0)
  assert.ok(noFacts.errors.some((message) => /no fact registry snapshot/.test(message)))
  const badSource = summarizeSeedOrphans({ entries: entriesFrom([healthy]) }, 'bank-a', 'garbage')
  assert.equal(badSource.tracked, 0)
  assert.ok(badSource.errors.length > 0)
})

check('orphans: duplicate tracked ids count once; factsSource shapes are equivalent', () => {
  const a = makeFact('shape a')
  const b = makeFact('shape b', 'unverified')
  const entries = [fullSeedEntry(a.factId), fullSeedEntry(a.factId), fullSeedEntry(b.factId)]
  const summary = summarizeSeedOrphans({ entries }, 'bank-a', snapshot([a, b]))
  assert.equal(summary.tracked, 2)
  assert.equal(summary.degraded, 1)

  const map = { [a.factId]: a, [b.factId]: b }
  const expected = summarizeSeedOrphans({ entries }, 'bank-a', { facts: map })
  assert.deepEqual(summarizeSeedOrphans({ entries }, 'bank-a', map), expected)
  assert.deepEqual(summarizeSeedOrphans({ entries }, 'bank-a', [a, b]), expected)
  const single = summarizeSeedOrphans({ entries: entriesFrom([a]) }, 'bank-a', a)
  assert.equal(single.tracked, 1)
  assert.equal(single.live, 1)
})

check('orphans: only factId/status are read, so claim/evidence text never leaks', () => {
  const fact = makeFact('trap fact')
  const trappedFact = { ...fact }
  Object.defineProperty(trappedFact, 'claim', { get() { throw new Error('claim must not be read') } })
  Object.defineProperty(trappedFact, 'evidenceRefs', { get() { throw new Error('evidence must not be read') } })
  Object.defineProperty(trappedFact, 'verificationReasons', { get() { throw new Error('reasons must not be read') } })
  const entry = { factId: fact.factId }
  Object.defineProperty(entry, 'documentId', { get() { throw new Error('documentId must not be read') } })
  Object.defineProperty(entry, 'contentHash', { get() { throw new Error('contentHash must not be read') } })
  let summary
  assert.doesNotThrow(() => { summary = summarizeSeedOrphans({ entries: [entry] }, 'bank-a', [trappedFact]) })
  assert.deepEqual(summary, { ...ZERO, tracked: 1, live: 1 })
  assert.equal(JSON.stringify(summary).includes(CLAIM_MARKER), false)
  assert.equal(JSON.stringify(summary).includes(EVIDENCE_MARKER), false)
})

// ---------------------------------------------------------------------------
// hindsight_fact action="stats"
// ---------------------------------------------------------------------------

mkdirSync(dirname(process.env.HINDSIGHT_CONFIG), { recursive: true })
writeFileSync(process.env.HINDSIGHT_CONFIG, JSON.stringify({
  serverMode: 'self-hosted',
  // Unreachable loopback: stats is local; accidental HTTP would fail.
  apiUrl: 'http://127.0.0.1:1',
  apiToken: 'orphan-test-token',
  bankId: 'orphan-bank',
}, null, 2), 'utf8')

const { registerHindsightTools } = await import('../lib/memory-lane.js')
const tools = []
registerHindsightTools({ tools: { register(definition) { tools.push(definition) } } }, {
  allowMemoryRetain: true,
  factRegistry: true,
})
const factTool = tools.find((tool) => tool.name === 'hindsight_fact')
const workspace = join(scratch, 'workspace')
mkdirSync(workspace, { recursive: true })
const toolExec = { agent: { session: { header: { cwd: workspace } } } }

function clearJournal() {
  flushJournal()
  if (existsSync(journalPath)) rmSync(journalPath, { force: true })
}

function writeSeedFile(entries) {
  const state = emptySeedState()
  setBankState(state, 'orphan-bank', { entries, updatedAt: NOW_ISO })
  writeSeedState(state, { path: seedStatePath() })
}

const passingValidators = {
  validateAll: async () => ({
    results: [{ index: 0, status: 'pass', validatorId: 'orphan-test', method: 'test-method' }],
    coverage: {
      total: 1, passed: 1, failed: 0, unknown: 0,
      evidenceRefs: [{ index: 0, type: 'source-code', status: 'pass', validatorId: 'orphan-test', method: 'test-method' }],
    },
    allPassed: true,
    anyFailed: false,
    unknowns: [],
  }),
}

await checkAsync('tool stats: healthy tracked ids keep the old seed line and write nothing', async () => {
  clearJournal()
  const store = createFileFactStore()
  const registry = createFactRegistry({ store })
  const verified = registry.add({
    type: 'convention',
    claim: `${CLAIM_MARKER} tool healthy fact`,
    scope: { projectId: 'orphan-project' },
    evidenceRefs: [{ type: 'source-code', uri: `lib/${EVIDENCE_MARKER}.js`, contentHash: 'a'.repeat(64) }],
  })
  await registry.promote(verified.factId, { validators: passingValidators })
  writeSeedFile([fullSeedEntry(verified.factId)])
  const storeBytes = readFileSync(store.path, 'utf8')
  const seedBytes = readFileSync(seedStatePath(), 'utf8')
  const beforeJournal = journalRows().length
  const output = await factTool.execute({ action: 'stats' }, toolExec)
  assert.match(output, /seed: 1 tracked document\(s\) in bank orphan-bank/)
  assert.equal(output.includes('orphaned'), false)
  assert.equal(output.includes('degraded'), false)
  assert.equal(output.includes(CLAIM_MARKER), false)
  assert.equal(readFileSync(store.path, 'utf8'), storeBytes)
  assert.equal(readFileSync(seedStatePath(), 'utf8'), seedBytes)
  assert.equal(journalRows().length, beforeJournal)
})

await checkAsync('tool stats: appends "N orphaned · M degraded" when seed-state and registry disagree', async () => {
  clearJournal()
  const store = createFileFactStore()
  const registry = createFactRegistry({ store })
  const verified = registry.add({
    type: 'convention',
    claim: `${CLAIM_MARKER} tool verified fact`,
    scope: { projectId: 'orphan-project' },
    evidenceRefs: [{ type: 'source-code', uri: `lib/${EVIDENCE_MARKER}-2.js`, contentHash: 'b'.repeat(64) }],
  })
  await registry.promote(verified.factId, { validators: passingValidators })
  const candidate = registry.add({
    type: 'decision',
    claim: `${CLAIM_MARKER} tool candidate fact`,
    scope: { projectId: 'orphan-project' },
    evidenceRefs: [],
  })
  const prunedAway = makeFact('tool pruned-away fact')
  writeSeedFile([
    fullSeedEntry(verified.factId),
    fullSeedEntry(candidate.factId),
    fullSeedEntry(prunedAway.factId),
  ])
  const storeBytes = readFileSync(store.path, 'utf8')
  const seedBytes = readFileSync(seedStatePath(), 'utf8')
  const beforeJournal = journalRows().length
  const output = await factTool.execute({ action: 'stats' }, toolExec)
  assert.match(output, /seed: 3 tracked document\(s\) in bank orphan-bank · updated 2026-11-30T12:00:00\.000Z · 1 orphaned · 1 degraded/)
  assert.equal(output.includes(CLAIM_MARKER), false)
  assert.equal(output.includes(EVIDENCE_MARKER), false)
  assert.equal(readFileSync(store.path, 'utf8'), storeBytes)
  assert.equal(readFileSync(seedStatePath(), 'utf8'), seedBytes)
  assert.equal(journalRows().length, beforeJournal)
})

await checkAsync('tool stats: corrupt seed state keeps the unreadable marker and adds no suffix', async () => {
  clearJournal()
  mkdirSync(dirname(seedStatePath()), { recursive: true })
  writeFileSync(seedStatePath(), '{not json', 'utf8')
  const storeBytes = readFileSync(createFileFactStore().path, 'utf8')
  const beforeJournal = journalRows().length
  const output = await factTool.execute({ action: 'stats' }, toolExec)
  assert.match(output, /seed: no tracked documents in bank orphan-bank · seed-state unreadable \(local\)/)
  assert.equal(output.includes('orphaned'), false)
  assert.equal(output.includes('degraded'), false)
  assert.equal(readFileSync(createFileFactStore().path, 'utf8'), storeBytes)
  assert.equal(journalRows().length, beforeJournal)
})

// ---------------------------------------------------------------------------
// Cleanup + summary
// ---------------------------------------------------------------------------

for (const [key, value] of savedEnv) {
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

console.log(`\n${checks} checks passed`)

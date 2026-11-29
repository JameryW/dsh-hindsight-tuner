#!/usr/bin/env node
/**
 * Fact registry reporting/headroom regression test (v0.35.0).
 *
 * What this pins:
 *
 * - `summarizeFactRegistry()` is claim-free and deterministic: zero-filled
 *   status/type vocabularies, verified/terminal/candidate/unverified/quarantined
 *   counters, project aggregation sorted by count desc then id with a top-ten
 *   bound, multi-project detection, branch echo, headroom and the near-limit
 *   threshold (`ceil(maxFacts * ratio)`), malformed input counted in `errors`
 *   instead of throwing.
 * - `summarizeSeedStateForBank()` returns a zero shape for missing/corrupt/
 *   wrong-bank state and claim-free tracked/updatedAt/status counts otherwise.
 * - `formatFactRegistryStats()` renders stable, claim-free text including the
 *   near-limit warning.
 * - The `hindsight_fact action="stats"` tool works on an empty and a populated
 *   registry, adds one seed line, resolves no HTTP, writes nothing, and emits no
 *   journal rows.
 *
 * Scratch `DSH_HOME`/`HINDSIGHT_CONFIG`/`HINDSIGHT_TUNER_FACT_DIR` only; no
 * network server is needed (any accidental HTTP would fail against the
 * unreachable loopback URL in the scratch config). Zero dependencies.
 * Run: `node test/fact-stats.mjs`.
 */

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const scratch = mkdtempSync(join(tmpdir(), 'dsh-hindsight-fact-stats-'))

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

const facts = await import('../lib/facts/index.js')
const {
  FACT_STATS_SCHEMA,
  FACT_STATUSES,
  FACT_TYPES,
  MAX_FACTS,
  createFactRecord,
  createFileFactStore,
  createFactRegistry,
  emptySeedState,
  factIdFor,
  formatFactRegistryStats,
  normalizeFactInput,
  readSeedState,
  seedStatePath,
  setBankState,
  summarizeFactRegistry,
  summarizeSeedStateForBank,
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
const CLAIM_MARKER = 'CLAIM-SECRET-STATS-MARKER'
const EVIDENCE_MARKER = 'secret-evidence-uri'

function makeFact(claim, { status = 'verified', type = 'convention', projectId = 'stats-p1', branch, tenantId, taskId } = {}) {
  const scope = { projectId, ...(branch ? { branch } : {}), ...(tenantId ? { tenantId } : {}), ...(taskId ? { taskId } : {}) }
  const input = normalizeFactInput({
    type,
    claim: `${CLAIM_MARKER} ${claim}`,
    scope,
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

// ---------------------------------------------------------------------------
// summarizeFactRegistry / formatFactRegistryStats
// ---------------------------------------------------------------------------

check('stats: empty registry is a fully zero-filled deterministic report', () => {
  const stats = summarizeFactRegistry({ facts: {} })
  assert.equal(stats.schema, FACT_STATS_SCHEMA)
  assert.equal(stats.schema, 'dsh-hindsight-tuner/fact-stats@1')
  assert.equal(stats.total, 0)
  assert.deepEqual(Object.keys(stats.byStatus), [...FACT_STATUSES])
  assert.deepEqual(Object.keys(stats.byType), [...FACT_TYPES])
  assert.equal(Object.values(stats.byStatus).every((count) => count === 0), true)
  assert.equal(Object.values(stats.byType).every((count) => count === 0), true)
  assert.equal(stats.verified, 0)
  assert.equal(stats.terminal, 0)
  assert.equal(stats.multiProject, false)
  assert.equal(stats.projectCount, 0)
  assert.deepEqual(stats.projects, [])
  assert.equal(stats.branch, null)
  assert.equal(stats.maxFacts, MAX_FACTS)
  assert.equal(stats.headroom, MAX_FACTS)
  assert.equal(stats.nearLimit, false)
  assert.deepEqual(stats.errors, [])
  const text = formatFactRegistryStats(stats)
  assert.match(text, new RegExp(`^Fact registry: 0/${MAX_FACTS} facts \\(0% used\\) · headroom ${MAX_FACTS}`))
  assert.match(text, /statuses: verified 0 · candidate 0 · unverified 0 · quarantined 0 · terminal 0/)
  assert.match(text, /types: none/)
  assert.match(text, /projects: none/)
  assert.match(text, /branch: \(unknown\)/)
})

check('stats: one fact reports status/type/project/branch and headroom', () => {
  const fact = makeFact('single fact', { projectId: 'solo-project', branch: 'feature/x' })
  const stats = summarizeFactRegistry(snapshot([fact]), { branch: '  feature/x  ' })
  assert.equal(stats.total, 1)
  assert.equal(stats.verified, 1)
  assert.equal(stats.terminal, 0)
  assert.equal(stats.byType.convention, 1)
  assert.equal(stats.multiProject, false)
  assert.equal(stats.projectCount, 1)
  assert.deepEqual(stats.projects, [{ projectId: 'solo-project', count: 1, verified: 1 }])
  assert.equal(stats.branch, 'feature/x', 'branch is echoed trimmed')
  assert.equal(stats.headroom, MAX_FACTS - 1)
  assert.equal(stats.nearLimit, false)
})

check('stats: mixed statuses/types produce exact counters', () => {
  const records = [
    makeFact('verified convention', { status: 'verified', type: 'convention' }),
    makeFact('candidate decision', { status: 'candidate', type: 'decision' }),
    makeFact('unverified preference', { status: 'unverified', type: 'preference' }),
    makeFact('quarantined hypothesis', { status: 'quarantined', type: 'hypothesis' }),
    makeFact('superseded procedure', { status: 'superseded', type: 'procedure' }),
    makeFact('invalidated experience', { status: 'invalidated', type: 'experience' }),
  ]
  const stats = summarizeFactRegistry(snapshot(records))
  assert.equal(stats.total, 6)
  for (const status of ['verified', 'candidate', 'unverified', 'quarantined', 'superseded', 'invalidated']) {
    assert.equal(stats.byStatus[status], 1, `${status} counter`)
  }
  for (const type of ['convention', 'decision', 'preference', 'hypothesis', 'procedure', 'experience']) {
    assert.equal(stats.byType[type], 1, `${type} counter`)
  }
  assert.equal(stats.verified, 1)
  assert.equal(stats.candidate, 1)
  assert.equal(stats.unverified, 1)
  assert.equal(stats.quarantined, 1)
  assert.equal(stats.terminal, 2, 'superseded + invalidated')
})

check('stats: projects are sorted count-desc then id, top ten with omitted count', () => {
  const records = []
  // p0 has 5 facts, p1..p11 have one each -> top ten = p0 + p1..p9 (id order).
  for (let index = 0; index < 5; index += 1) {
    records.push(makeFact(`project zero fact ${index}`, { projectId: 'project-00' }))
  }
  for (let index = 1; index <= 11; index += 1) {
    records.push(makeFact(`spread fact ${index}`, { projectId: `project-${String(index).padStart(2, '0')}` }))
  }
  const stats = summarizeFactRegistry(snapshot(records))
  assert.equal(stats.projectCount, 12)
  assert.equal(stats.multiProject, true)
  assert.equal(stats.projects.length, 10)
  assert.equal(stats.projectsOmitted, 2)
  assert.equal(stats.projects[0].projectId, 'project-00')
  assert.equal(stats.projects[0].count, 5)
  assert.equal(stats.projects[0].verified, 5)
  assert.equal(stats.projects[1].projectId, 'project-01')
  assert.equal(stats.projects[9].projectId, 'project-09')
  const omittedIds = ['project-10', 'project-11']
  for (const id of omittedIds) {
    assert.equal(stats.projects.some((row) => row.projectId === id), false)
  }

  // Equal counts fall back to project-id order deterministically.
  const tie = summarizeFactRegistry(snapshot([
    makeFact('tie b', { projectId: 'proj-b' }),
    makeFact('tie a', { projectId: 'proj-a' }),
  ]))
  assert.deepEqual(tie.projects.map((row) => row.projectId), ['proj-a', 'proj-b'])
  const twoProjectsVerified = summarizeFactRegistry(snapshot([
    makeFact('verified project a', { projectId: 'proj-a' }),
    makeFact('candidate project b', { status: 'candidate', projectId: 'proj-b' }),
  ]))
  assert.deepEqual(twoProjectsVerified.projects, [
    { projectId: 'proj-a', count: 1, verified: 1 },
    { projectId: 'proj-b', count: 1, verified: 0 },
  ])
})

check('stats: multiProject ignores empty project ids but still counts the facts', () => {
  const noProject = { ...makeFact('missing project scope'), scope: { projectId: '' } }
  const oneProject = makeFact('has project scope', { projectId: 'only' })
  const missingScope = { ...makeFact('no scope object'), scope: {} }
  const stats = summarizeFactRegistry([noProject, oneProject, missingScope])
  assert.equal(stats.total, 3)
  assert.equal(stats.projectCount, 1)
  assert.equal(stats.multiProject, false)
  assert.deepEqual(stats.projects, [{ projectId: 'only', count: 1, verified: 1 }])
})

check('stats: headroom and nearLimit use ceil(maxFacts * ratio) boundaries', () => {
  const recordSet = (count) => Array.from({ length: count }, (_, index) => makeFact(`boundary fact ${index}`))
  const low = summarizeFactRegistry(snapshot(recordSet(7)), { maxFacts: 10 })
  assert.equal(low.headroom, 3)
  assert.equal(low.nearLimit, false, '7 < ceil(8)')
  const boundary = summarizeFactRegistry(snapshot(recordSet(8)), { maxFacts: 10 })
  assert.equal(boundary.headroom, 2)
  assert.equal(boundary.nearLimit, true, '8 >= ceil(8)')
  const full = summarizeFactRegistry(snapshot(recordSet(10)), { maxFacts: 10 })
  assert.equal(full.headroom, 0)
  assert.equal(full.nearLimit, true)
  const custom = summarizeFactRegistry(snapshot(recordSet(5)), { maxFacts: 10, nearLimitRatio: 0.5 })
  assert.equal(custom.nearLimit, true, 'ceil(5) reached')
  const invalidRatio = summarizeFactRegistry(snapshot(recordSet(8)), { maxFacts: 10, nearLimitRatio: 3 })
  assert.equal(invalidRatio.nearLimit, true, 'invalid ratio falls back to 0.8')
  const invalidMax = summarizeFactRegistry(snapshot(recordSet(1)), { maxFacts: 0 })
  assert.equal(invalidMax.maxFacts, MAX_FACTS)
  assert.equal(invalidMax.headroom, MAX_FACTS - 1)
})

check('stats: malformed sources/records never throw and are counted in bounded errors', () => {
  const valid = makeFact('valid among malformed')
  const cases = [
    'garbage',
    42,
    null,
    undefined,
    [null, { not: 'a fact' }, valid],
    { facts: { broken: null, alsoBroken: 7, [valid.factId]: valid } },
    { foo: 'bar' },
  ]
  for (const input of cases) {
    let stats
    assert.doesNotThrow(() => { stats = summarizeFactRegistry(input) })
    assert.equal(stats.schema, FACT_STATS_SCHEMA)
    assert.ok(Array.isArray(stats.errors))
    assert.ok(stats.errors.length <= 10)
  }
  const halfMalformed = summarizeFactRegistry([null, { not: 'a fact' }, valid])
  assert.equal(halfMalformed.total, 1)
  assert.equal(halfMalformed.verified, 1)
  assert.ok(halfMalformed.errors.some((message) => /malformed fact record/.test(message)))
  const snapshotWithBad = summarizeFactRegistry({
    facts: { broken: null, alsoBroken: 7, [valid.factId]: valid },
  })
  assert.equal(snapshotWithBad.total, 1)
  assert.ok(snapshotWithBad.errors.length > 0)
})

check('stats: accepts snapshot/map/array/single shapes identically', () => {
  const first = makeFact('shape one', { projectId: 'shape-a' })
  const second = makeFact('shape two', { projectId: 'shape-b', status: 'candidate' })
  const map = { [first.factId]: first, [second.factId]: second }
  const expected = summarizeFactRegistry({ facts: map })
  assert.deepEqual(summarizeFactRegistry(map), expected)
  assert.deepEqual(summarizeFactRegistry([first, second]), expected)
  const single = summarizeFactRegistry(first)
  assert.equal(single.total, 1)
  assert.equal(single.projectCount, 1)
})

check('stats: reporting is deterministic and never reads claim/evidence fields', () => {
  const records = [
    makeFact('deterministic one'),
    makeFact('deterministic two', { status: 'invalidated' }),
  ]
  const first = summarizeFactRegistry(snapshot(records))
  const second = summarizeFactRegistry(snapshot(records))
  assert.equal(JSON.stringify(first), JSON.stringify(second))
  assert.equal(formatFactRegistryStats(first), formatFactRegistryStats(second))
  assert.equal(JSON.stringify(first).includes(CLAIM_MARKER), false)
  assert.equal(JSON.stringify(first).includes(EVIDENCE_MARKER), false)
  assert.equal(formatFactRegistryStats(first).includes(CLAIM_MARKER), false)
  assert.equal(formatFactRegistryStats(first).includes(EVIDENCE_MARKER), false)

  // Trap getters prove the summariser touches only factId/status/type/scope.
  const input = normalizeFactInput({
    type: 'convention',
    claim: `${CLAIM_MARKER} trap`,
    scope: { projectId: 'trap-project' },
    evidenceRefs: [],
  })
  const trap = { ...createFactRecord(input, { factId: factIdFor(input), now: NOW_ISO }) }
  Object.defineProperty(trap, 'claim', { get() { throw new Error('claim must not be read') } })
  Object.defineProperty(trap, 'evidenceRefs', { get() { throw new Error('evidence must not be read') } })
  Object.defineProperty(trap, 'verificationReasons', { get() { throw new Error('reasons must not be read') } })
  let trapStats
  assert.doesNotThrow(() => { trapStats = summarizeFactRegistry([trap]) })
  assert.equal(trapStats.total, 1)
  assert.equal(trapStats.candidate, 1, 'created facts start as candidates')
})

check('stats: near-limit format warns and lists projects/branch without claims', () => {
  const records = Array.from({ length: 8 }, (_, index) => makeFact(`format fact ${index}`, { projectId: 'format-project' }))
  const stats = summarizeFactRegistry(snapshot(records), { maxFacts: 10, branch: 'main' })
  const text = formatFactRegistryStats(stats)
  assert.match(text, /^Fact registry: 8\/10 facts \(80% used\) · headroom 2/)
  assert.match(text, /warning: registry is near its 10-fact limit/)
  assert.match(text, /projects: 1 total · format-project 8 \(8 verified\)/)
  assert.match(text, /branch: main/)
  assert.equal(text.includes(CLAIM_MARKER), false)
  assert.equal(text.includes(EVIDENCE_MARKER), false)
  const calm = formatFactRegistryStats(summarizeFactRegistry(snapshot(records.slice(0, 2)), { maxFacts: 10 }))
  assert.equal(calm.includes('warning:'), false)
})

// ---------------------------------------------------------------------------
// summarizeSeedStateForBank
// ---------------------------------------------------------------------------

check('seed-state: absent/corrupt/wrong-bank state returns the zero shape', () => {
  const zero = { tracked: 0, updatedAt: null, statuses: {} }
  for (const input of [null, undefined, {}, 'garbage', 42, { banks: {} }]) {
    assert.deepEqual(summarizeSeedStateForBank(input, 'bank-a'), zero)
  }
  assert.deepEqual(summarizeSeedStateForBank(emptySeedState(), 'bank-a'), zero)
  assert.deepEqual(summarizeSeedStateForBank(emptySeedState(), ''), zero)
  const corruptPath = join(scratch, 'states', 'corrupt.json')
  mkdirSync(dirname(corruptPath), { recursive: true })
  writeFileSync(corruptPath, '{not json', 'utf8')
  const corrupt = readSeedState({ path: corruptPath })
  assert.ok(corrupt.error)
  assert.deepEqual(summarizeSeedStateForBank(corrupt, 'bank-a'), zero)
})

check('seed-state: tracked entries report count, updatedAt and status mix', () => {
  const first = makeFact('seed tracked one')
  const second = makeFact('seed tracked two', { status: 'invalidated' })
  const entries = [
    {
      factId: first.factId,
      documentId: `factdoc-${first.factId}`,
      revision: 1,
      statusAtSeed: 'verified',
      contentHash: 'a'.repeat(64),
      seededAt: NOW_ISO,
      updatedAt: NOW_ISO,
    },
    {
      factId: second.factId,
      documentId: `factdoc-${second.factId}`,
      revision: 2,
      statusAtSeed: 'invalidated',
      contentHash: 'b'.repeat(64),
      seededAt: NOW_ISO,
      updatedAt: NOW_ISO,
    },
  ]
  const state = emptySeedState()
  setBankState(state, 'bank-a', { entries, updatedAt: NOW_ISO })
  const summary = summarizeSeedStateForBank(state, 'bank-a')
  assert.equal(summary.tracked, 2)
  assert.equal(summary.updatedAt, NOW_ISO)
  assert.equal(summary.statuses.verified, 1)
  assert.equal(summary.statuses.invalidated, 1)
  assert.equal(summary.statuses.candidate, 0, 'known statuses are zero-filled')
  assert.deepEqual(summarizeSeedStateForBank({ entries, updatedAt: NOW_ISO }), summary, 'bank state accepted directly')
  const missing = summarizeSeedStateForBank(state, 'other-bank')
  assert.deepEqual(missing, { tracked: 0, updatedAt: null, statuses: {} })
})

// ---------------------------------------------------------------------------
// hindsight_fact action="stats"
// ---------------------------------------------------------------------------

mkdirSync(dirname(process.env.HINDSIGHT_CONFIG), { recursive: true })
writeFileSync(process.env.HINDSIGHT_CONFIG, JSON.stringify({
  serverMode: 'self-hosted',
  // Unreachable loopback: any accidental HTTP from stats would fail loudly.
  apiUrl: 'http://127.0.0.1:1',
  apiToken: 'stats-test-token',
  bankId: 'stats-bank',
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

await checkAsync('tool stats: empty registry works, shows unknown branch and no seed line docs', async () => {
  const store = createFileFactStore()
  assert.equal(existsSync(store.path), false)
  const before = journalRows()
  const output = await factTool.execute({ action: 'stats' }, toolExec)
  assert.match(output, new RegExp(`^Fact registry: 0/${MAX_FACTS} facts`))
  assert.match(output, /statuses: verified 0 · candidate 0/)
  assert.match(output, /projects: none/)
  assert.match(output, /branch: \(unknown\)/)
  assert.match(output, /seed: no tracked documents in bank stats-bank/)
  assert.equal(output.includes(CLAIM_MARKER), false)
  assert.equal(existsSync(store.path), false, 'stats wrote no registry file')
  assert.deepEqual(journalRows(), before, 'stats emitted no journal rows')
})

await checkAsync('tool stats: populated registry + seed state are summarised read-only', async () => {
  const store = createFileFactStore()
  const registry = createFactRegistry({ store })
  const passingValidators = {
    validateAll: async () => ({
      results: [{ index: 0, status: 'pass', validatorId: 'stats-test', method: 'test-method' }],
      coverage: {
        total: 1, passed: 1, failed: 0, unknown: 0,
        evidenceRefs: [{ index: 0, type: 'source-code', status: 'pass', validatorId: 'stats-test', method: 'test-method' }],
      },
      allPassed: true,
      anyFailed: false,
      unknowns: [],
    }),
  }
  const verifiedA = registry.add({
    type: 'convention',
    claim: `${CLAIM_MARKER} tool stats verified one`,
    scope: { projectId: 'stats-p1' },
    evidenceRefs: [{ type: 'source-code', uri: `lib/${EVIDENCE_MARKER}-1.js`, contentHash: 'a'.repeat(64) }],
  })
  const verifiedB = registry.add({
    type: 'architecture-fact',
    claim: `${CLAIM_MARKER} tool stats verified two`,
    scope: { projectId: 'stats-p2' },
    evidenceRefs: [{ type: 'source-code', uri: `lib/${EVIDENCE_MARKER}-2.js`, contentHash: 'b'.repeat(64) }],
  })
  const candidate = registry.add({
    type: 'decision',
    claim: `${CLAIM_MARKER} tool stats candidate`,
    scope: { projectId: 'stats-p1' },
    evidenceRefs: [],
  })
  await registry.promote(verifiedA.factId, { validators: passingValidators })
  await registry.promote(verifiedB.factId, { validators: passingValidators })
  assert.equal(registry.get(candidate.factId).status, 'candidate')

  // Local seed bookkeeping for this bank (claim-free entries only).
  const statePath = seedStatePath()
  const seedState = emptySeedState()
  setBankState(seedState, 'stats-bank', {
    entries: [
      {
        factId: verifiedA.factId,
        documentId: `factdoc-${verifiedA.factId}`,
        revision: 2,
        statusAtSeed: 'verified',
        contentHash: 'c'.repeat(64),
        seededAt: NOW_ISO,
        updatedAt: NOW_ISO,
      },
    ],
    updatedAt: NOW_ISO,
  })
  writeSeedState(seedState, { path: statePath })
  const registryBytes = readFileSync(store.path, 'utf8')
  const seedBytes = readFileSync(statePath, 'utf8')
  const beforeJournal = journalRows()

  const output = await factTool.execute({ action: 'stats' }, toolExec)
  assert.match(output, new RegExp(`^Fact registry: 3/${MAX_FACTS} facts`))
  assert.match(output, /statuses: verified 2 · candidate 1 · unverified 0 · quarantined 0 · terminal 0/)
  assert.match(output, /types: convention 1 · architecture-fact 1 · decision 1/)
  assert.match(output, /projects: 2 total · stats-p1 2 \(1 verified\) · stats-p2 1 \(1 verified\)/)
  assert.match(output, /seed: 1 tracked document\(s\) in bank stats-bank/)
  assert.equal(output.includes(CLAIM_MARKER), false, 'tool stats never prints claims')
  assert.equal(output.includes(EVIDENCE_MARKER), false, 'tool stats never prints evidence')
  assert.equal(readFileSync(store.path, 'utf8'), registryBytes, 'stats did not rewrite the registry')
  assert.equal(readFileSync(statePath, 'utf8'), seedBytes, 'stats did not rewrite the seed state')
  assert.deepEqual(journalRows(), beforeJournal, 'stats emitted no journal rows')
})

// ---------------------------------------------------------------------------
// Cleanup + summary
// ---------------------------------------------------------------------------

for (const [key, value] of savedEnv) {
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

console.log(`\n${checks} checks passed`)

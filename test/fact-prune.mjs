#!/usr/bin/env node
/**
 * Terminal-fact pruning regression test (v0.37.0).
 *
 * What this pins:
 *
 * - `planFactPrune()` is terminal-only (non-terminal status selection throws),
 *   respects the age gate (`updatedAt` with `createdAt` fallback, 0 = any age),
 *   protects candidates referenced by a *retained* fact's `supersedes` array
 *   (transitively, but not when the only referrer is itself deleted), applies a
 *   deterministic fact-id order + limit with `droppedByLimit`, accepts
 *   snapshot/map/array/single shapes, never throws on malformed input, reads no
 *   claim/evidence text, and formats claim-free reports.
 * - `registry.prune()` dry-run writes nothing and does not bump the revision; a
 *   real run re-plans under the store lock, deletes exactly the safe candidates,
 *   bumps the revision once, emits exactly `fact_pruned {count}`, and a no-op
 *   returns the same revision without an event.
 * - `hindsight_fact action="prune"` defaults to a plan (no confirm), applies only
 *   with `confirm:true` and not `dryRun:true`, emits one journal row via the
 *   registry on a removal, rejects invalid arguments as text, and never touches
 *   the network.
 *
 * Scratch `DSH_HOME`/`HINDSIGHT_CONFIG`/`HINDSIGHT_TUNER_FACT_DIR` only; there is
 * no mock server and the config points at an unreachable loopback URL, so any
 * accidental HTTP would fail the check. Zero dependencies.
 * Run: `node test/fact-prune.mjs`.
 */

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const scratch = mkdtempSync(join(tmpdir(), 'dsh-hindsight-fact-prune-'))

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
  DEFAULT_OLDER_THAN_DAYS,
  FactValidationError,
  MAX_PRUNE_LIMIT,
  PRUNE_TERMINAL_STATUSES,
  createFactRegistry,
  createFileFactStore,
  formatFactPruneReport,
  planFactPrune,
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

const NOW = '2026-11-30T12:00:00.000Z'
const DAY_MS = 24 * 60 * 60 * 1000
const OLD = new Date(Date.parse(NOW) - 90 * DAY_MS).toISOString()
const RECENT = new Date(Date.parse(NOW) - 10 * DAY_MS).toISOString()
const CUTOFF = new Date(Date.parse(NOW) - 30 * DAY_MS).toISOString()
const CLAIM_MARKER = 'CLAIM-SECRET-PRUNE-MARKER'
const EVIDENCE_MARKER = 'secret-evidence-prune-uri'

function rawFact(idChar, {
  status = 'invalidated',
  updatedAt = OLD,
  createdAt = updatedAt,
  supersedes = [],
} = {}) {
  return {
    factId: `fact-${idChar.repeat(16)}`,
    status,
    type: 'convention',
    scope: { projectId: 'prune-project' },
    supersedes,
    updatedAt,
    createdAt,
    claim: `${CLAIM_MARKER} ${idChar}`,
    evidenceRefs: [{ type: 'source-code', uri: `lib/${EVIDENCE_MARKER}.js` }],
  }
}

function idOf(idChar) {
  return `fact-${idChar.repeat(16)}`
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
// planFactPrune
// ---------------------------------------------------------------------------

check('plan: only terminal statuses are candidates and counts are exact', () => {
  const records = [
    rawFact('a', { status: 'superseded' }),
    rawFact('b', { status: 'invalidated' }),
    rawFact('c', { status: 'verified' }),
    rawFact('d', { status: 'candidate' }),
    rawFact('e', { status: 'quarantined' }),
  ]
  const plan = planFactPrune(records, { now: NOW, olderThanDays: 30 })
  assert.equal(plan.schema, 'dsh-hindsight-tuner/fact-prune-plan@1')
  assert.equal(plan.total, 5)
  assert.equal(plan.terminal, 2)
  assert.deepEqual(plan.statuses, [...PRUNE_TERMINAL_STATUSES])
  assert.equal(plan.cutoff, CUTOFF)
  assert.deepEqual(plan.candidates.map((entry) => entry.factId), [idOf('a'), idOf('b')])
  assert.equal(plan.candidates.every((entry) => entry.ageDays === 90), true)
  assert.equal(plan.skippedByStatus, 3)
  assert.equal(plan.skippedByAge, 0)
  assert.deepEqual(plan.protected, [])
  assert.equal(plan.droppedByLimit, 0)
  assert.deepEqual(plan.errors, [])
})

check('plan: non-terminal status selections are rejected; terminal subsets normalize', () => {
  const records = [rawFact('a', { status: 'superseded' }), rawFact('b', { status: 'invalidated' })]
  assert.throws(() => planFactPrune(records, { statuses: ['verified'] }), FactValidationError)
  assert.throws(() => planFactPrune(records, { statuses: ['candidate', 'invalidated'] }), FactValidationError)
  assert.throws(() => planFactPrune(records, { statuses: ['nope'] }), FactValidationError)
  const onlyInvalidated = planFactPrune(records, { now: NOW, statuses: ['invalidated'] })
  assert.deepEqual(onlyInvalidated.statuses, ['invalidated'])
  assert.deepEqual(onlyInvalidated.candidates.map((entry) => entry.factId), [idOf('b')])
  assert.equal(onlyInvalidated.skippedByStatus, 1, 'superseded is outside the selected statuses')
  assert.throws(() => planFactPrune(records, { statuses: 'superseded-nope' }), FactValidationError)
})

check('plan: age gate uses updatedAt then createdAt, boundary inclusive, 0 = any past age', () => {
  const atCutoff = rawFact('a', { updatedAt: CUTOFF })
  const oneMsYounger = rawFact('b', { updatedAt: new Date(Date.parse(CUTOFF) + 1).toISOString() })
  const older = rawFact('c', { updatedAt: new Date(Date.parse(CUTOFF) - 1000).toISOString() })
  const fallbackCreatedAt = { ...rawFact('d'), updatedAt: 'not-a-timestamp', createdAt: OLD }
  const noTimestamps = { ...rawFact('e'), updatedAt: null, createdAt: undefined }
  const boundary = planFactPrune([atCutoff, oneMsYounger, older, fallbackCreatedAt, noTimestamps], {
    now: NOW,
    olderThanDays: 30,
  })
  assert.deepEqual(
    boundary.candidates.map((entry) => entry.factId).sort(),
    [idOf('a'), idOf('c'), idOf('d')].sort(),
  )
  assert.equal(boundary.skippedByAge, 2, 'one millisecond younger + missing timestamps')
  assert.deepEqual(boundary.candidates.find((entry) => entry.factId === idOf('d')).updatedAt, OLD)

  const anyAge = planFactPrune([rawFact('f', { updatedAt: RECENT })], { now: NOW, olderThanDays: 0 })
  assert.equal(anyAge.candidates.length, 1, '0 days admits a recent fact')
  const future = planFactPrune([rawFact('1', { updatedAt: '2026-12-31T00:00:00.000Z' })], {
    now: NOW,
    olderThanDays: 0,
  })
  assert.equal(future.candidates.length, 0, 'future-dated facts cannot prove age')
  assert.equal(future.skippedByAge, 1)
})

check('plan: retained supersedes references protect chains, deleted referrers do not', () => {
  const retained = rawFact('c', { status: 'verified', supersedes: [idOf('a')] })
  const a = rawFact('a', { status: 'superseded' })
  const e = rawFact('e', { status: 'invalidated', supersedes: [idOf('d')] })
  const d = rawFact('d', { status: 'invalidated' })
  const plan = planFactPrune([retained, a, e, d], { now: NOW, olderThanDays: 30, limit: 100 })
  assert.deepEqual(plan.candidates.map((entry) => entry.factId), [idOf('d'), idOf('e')])
  assert.deepEqual(plan.protected, [{ factId: idOf('a'), reason: 'referenced-by-retained-fact' }])

  // Transitive: retained -> e; e -> d, so both terminal targets stay.
  const retainedE = rawFact('f', { status: 'verified', supersedes: [idOf('e')] })
  const transitive = planFactPrune([retainedE, e, d], { now: NOW, olderThanDays: 30, limit: 100 })
  assert.deepEqual(transitive.candidates, [])
  assert.deepEqual(transitive.protected.map((entry) => entry.factId).sort(), [idOf('d'), idOf('e')].sort())
})

check('plan: limit keeps deterministic first candidates and respects chain safety', () => {
  const records = ['a', 'b', 'c', 'd', 'e'].map((char) => rawFact(char))
  const first = planFactPrune(records, { now: NOW, olderThanDays: 30, limit: 2 })
  const second = planFactPrune(records, { now: NOW, olderThanDays: 30, limit: 2 })
  assert.deepEqual(first, second, 'identical input produces identical plan')
  assert.deepEqual(first.candidates.map((entry) => entry.factId), [idOf('a'), idOf('b')])
  assert.equal(first.droppedByLimit, 3)

  // Deleting d would dangle surviving e, so the planner keeps d and deletes e.
  const chainLimited = planFactPrune([
    rawFact('d'),
    rawFact('e', { supersedes: [idOf('d')] }),
  ], { now: NOW, olderThanDays: 30, limit: 1 })
  assert.deepEqual(chainLimited.candidates.map((entry) => entry.factId), [idOf('e')])
  assert.deepEqual(chainLimited.protected, [])
  assert.equal(chainLimited.droppedByLimit, 1)
})

check('plan: malformed input never throws, is counted in bounded errors, and claims are never read', () => {
  for (const input of ['garbage', 42, null, undefined, { foo: 'bar' }]) {
    let plan
    assert.doesNotThrow(() => { plan = planFactPrune(input) })
    assert.equal(plan.total, 0)
    assert.ok(Array.isArray(plan.errors))
  }
  const valid = rawFact('a')
  const mixed = planFactPrune([null, { not: 'a fact' }, { factId: 'invalid-id', status: 'invalidated' }, valid])
  assert.equal(mixed.total, 1)
  assert.equal(mixed.candidates.length, 1)
  assert.ok(mixed.errors.some((message) => /malformed fact record/.test(message)))
  assert.ok(mixed.errors.length <= 10)
  const snapshotWithBad = planFactPrune({ facts: { broken: null, also: 7, [valid.factId]: valid } })
  assert.equal(snapshotWithBad.total, 1)
  assert.ok(snapshotWithBad.errors.length > 0)

  const trap = { ...rawFact('b'), status: 'invalidated' }
  Object.defineProperty(trap, 'claim', { get() { throw new Error('claim must not be read') } })
  Object.defineProperty(trap, 'evidenceRefs', { get() { throw new Error('evidence must not be read') } })
  Object.defineProperty(trap, 'verificationReasons', { get() { throw new Error('reasons must not be read') } })
  let trapPlan
  assert.doesNotThrow(() => { trapPlan = planFactPrune([trap], { now: NOW }) })
  assert.equal(trapPlan.total, 1)
  assert.equal(trapPlan.candidates.length, 1)
  assert.equal(JSON.stringify(trapPlan).includes(CLAIM_MARKER), false)
  assert.equal(JSON.stringify(trapPlan).includes(EVIDENCE_MARKER), false)
})

check('plan: invalid options throw FactValidationError', () => {
  const records = [rawFact('a')]
  for (const options of [
    { olderThanDays: -1 },
    { olderThanDays: 3651 },
    { olderThanDays: 1.5 },
    { limit: 0 },
    { limit: MAX_PRUNE_LIMIT + 1 },
    { limit: 1.5 },
    { statuses: ['verified'] },
    { now: 'not-a-date' },
    { now: Number.NaN },
  ]) {
    assert.throws(() => planFactPrune(records, options), FactValidationError)
  }
  assert.throws(() => planFactPrune(records, 'options'), FactValidationError)
  assert.equal(planFactPrune(records).olderThanDays, DEFAULT_OLDER_THAN_DAYS)
})

check('plan: accepts snapshot/map/array/single shapes equivalently', () => {
  const first = rawFact('a')
  const second = rawFact('b', { status: 'superseded' })
  const map = { [first.factId]: first, [second.factId]: second }
  const expected = planFactPrune({ facts: map }, { now: NOW })
  assert.deepEqual(planFactPrune(map, { now: NOW }), expected)
  assert.deepEqual(planFactPrune([first, second], { now: NOW }), expected)
  const single = planFactPrune(first, { now: NOW })
  assert.equal(single.total, 1)
  assert.equal(single.candidates.length, 1)
})

check('plan: formatFactPruneReport is bounded and claim-free for plan and removal results', () => {
  const records = [
    rawFact('a'),
    rawFact('b'),
    rawFact('c', { status: 'verified', supersedes: [idOf('a')] }),
  ]
  const plan = planFactPrune(records, { now: NOW, olderThanDays: 30 })
  const planText = formatFactPruneReport(plan)
  assert.match(planText, /^Fact prune plan: 1 candidate\(s\) · protected 1/)
  assert.match(planText, /cutoff: 2026-10-31T12:00:00\.000Z · olderThanDays: 30 · limit: 100/)
  assert.match(planText, /protected: 1 \(referenced-by-retained-fact\)/)
  assert.equal(planText.includes(CLAIM_MARKER), false)
  assert.equal(planText.includes(EVIDENCE_MARKER), false)

  const removalText = formatFactPruneReport({ ...plan, dryRun: false, planned: plan.candidates, removed: [idOf('b')] })
  assert.match(removalText, /^Fact prune: removed 1 fact\(s\) · planned 1/)
  assert.equal(removalText.includes(CLAIM_MARKER), false)
  assert.equal(formatFactPruneReport(null), 'Fact prune: unavailable.')
  const scrubbedReport = formatFactPruneReport({
    candidates: [{ factId: 'fact-1', status: 'invalidated', updatedAt: NOW, ageDays: 1 }],
    errors: ['bad\u0000control\x1bsequence'],
  })
  assert.equal(/[\u0000\x1b]/.test(scrubbedReport), false, 'multiple control chars scrubbed in prune report')
})

// ---------------------------------------------------------------------------
// registry.prune
// ---------------------------------------------------------------------------

const store = createFileFactStore()
const events = []
const registry = createFactRegistry({
  store,
  onEvent(event, payload) { events.push({ event, payload }) },
})
const supersededOld = registry.add({ type: 'convention', claim: 'old claim to supersede', scope: { projectId: 'prune-project' }, evidenceRefs: [] })
const successor = registry.add({ type: 'convention', claim: 'successor claim', scope: { projectId: 'prune-project' }, evidenceRefs: [] })
registry.supersede(supersededOld.factId, successor.factId)
const invalidA = registry.add({ type: 'convention', claim: 'old invalidated claim a', scope: { projectId: 'prune-project' }, evidenceRefs: [] })
const invalidB = registry.add({ type: 'decision', claim: 'old invalidated claim b', scope: { projectId: 'prune-project' }, evidenceRefs: [] })
registry.invalidate(invalidA.factId, { reason: 'prune test a' })
registry.invalidate(invalidB.factId, { reason: 'prune test b' })
const FUTURE_NOW = '2030-01-01T00:00:00.000Z'

await checkAsync('registry: dry-run plans, writes nothing, never bumps the revision or emits', async () => {
  const beforeRevision = registry.snapshot().revision
  const beforeBytes = readFileSync(store.path, 'utf8')
  const beforeEvents = events.length
  const result = await registry.prune({ now: FUTURE_NOW, olderThanDays: 0, dryRun: true })
  assert.equal(result.ok, true)
  assert.equal(result.dryRun, true)
  assert.deepEqual(result.removed, [])
  assert.equal(result.revision, beforeRevision)
  assert.deepEqual(result.planned.map((entry) => entry.factId).sort(), [invalidA.factId, invalidB.factId].sort())
  assert.deepEqual(result.protected, [{ factId: supersededOld.factId, reason: 'referenced-by-retained-fact' }])
  assert.equal(readFileSync(store.path, 'utf8'), beforeBytes, 'dry-run rewrote bytes')
  assert.equal(registry.snapshot().revision, beforeRevision)
  assert.equal(events.length, beforeEvents, 'dry-run emitted no event')
  assert.equal(store.load().facts[supersededOld.factId] !== undefined, true)
})

await checkAsync('registry: real run removes exactly candidates, bumps revision once and emits one count-only event', async () => {
  const before = registry.snapshot()
  const result = await registry.prune({ now: FUTURE_NOW, olderThanDays: 0, dryRun: false })
  assert.equal(result.ok, true)
  assert.equal(result.dryRun, false)
  assert.deepEqual(result.removed.slice().sort(), [invalidA.factId, invalidB.factId].sort())
  assert.equal(result.revision, before.revision + 1)
  const after = store.load()
  assert.equal(after.facts[invalidA.factId], undefined)
  assert.equal(after.facts[invalidB.factId], undefined)
  assert.equal(after.facts[supersededOld.factId] !== undefined, true, 'protected superseded fact remains')
  assert.equal(after.facts[successor.factId] !== undefined, true, 'retained successor remains')
  const pruneEvents = events.filter((entry) => entry.event === 'fact_pruned')
  assert.equal(pruneEvents.length, 1)
  assert.deepEqual(pruneEvents[0].payload, { count: 2 })
  assert.equal(JSON.stringify(pruneEvents[0].payload).includes(CLAIM_MARKER), false)
})

await checkAsync('registry: a no-op prune returns the same revision and emits nothing', async () => {
  const beforeRevision = registry.snapshot().revision
  const beforeBytes = readFileSync(store.path, 'utf8')
  const beforeEvents = events.length
  const result = await registry.prune({ now: FUTURE_NOW, olderThanDays: 0, dryRun: false })
  assert.equal(result.ok, true)
  assert.deepEqual(result.removed, [])
  assert.equal(result.revision, beforeRevision)
  assert.equal(readFileSync(store.path, 'utf8'), beforeBytes)
  assert.equal(registry.snapshot().revision, beforeRevision)
  assert.equal(events.length, beforeEvents)
})

// ---------------------------------------------------------------------------
// hindsight_fact action="prune"
// ---------------------------------------------------------------------------

mkdirSync(dirname(process.env.HINDSIGHT_CONFIG), { recursive: true })
writeFileSync(process.env.HINDSIGHT_CONFIG, JSON.stringify({
  serverMode: 'self-hosted',
  // Unreachable loopback: prune is local; any accidental HTTP would fail.
  apiUrl: 'http://127.0.0.1:1',
  apiToken: 'prune-test-token',
  bankId: 'prune-bank',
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

function bytesOfStore() {
  return readFileSync(store.path, 'utf8')
}

function addTerminalFact(claim) {
  const fact = registry.add({ type: 'convention', claim, scope: { projectId: 'prune-project' }, evidenceRefs: [] })
  registry.invalidate(fact.factId, { reason: `prune tool ${claim}` })
  return fact
}

await checkAsync('tool prune: default plan (no confirm) is read-only and shows protection', async () => {
  const toolFact = addTerminalFact('tool plan default')
  const beforeRevision = registry.snapshot().revision
  const beforeBytes = bytesOfStore()
  const beforeJournal = journalRows().length
  const output = await factTool.execute({ action: 'prune', olderThanDays: 0 }, toolExec)
  assert.match(output, /^Fact prune plan: 1 candidate\(s\)/)
  assert.match(output, /protected 1/)
  assert.ok(output.includes(toolFact.factId))
  assert.match(output, /olderThanDays: 0/)
  assert.equal(registry.snapshot().revision, beforeRevision, 'plan did not bump revision')
  assert.equal(bytesOfStore(), beforeBytes, 'plan did not rewrite facts')
  assert.equal(journalRows().length, beforeJournal, 'plan emitted no journal row')
  assert.equal(output.includes(CLAIM_MARKER), false)
})

await checkAsync('tool prune: confirm removes exactly the candidates and journals one count-only row', async () => {
  const toolFact = addTerminalFact('tool confirm removal')
  const invalidatedIds = Object.values(registry.snapshot().facts)
    .filter((fact) => fact.status === 'invalidated')
    .map((fact) => fact.factId)
    .sort()
  assert.ok(invalidatedIds.includes(toolFact.factId))
  const beforeRevision = registry.snapshot().revision
  const beforeJournal = journalRows().length
  const output = await factTool.execute({
    action: 'prune', olderThanDays: 0, confirm: true,
  }, toolExec)
  assert.match(output, new RegExp(`^Fact prune: removed ${invalidatedIds.length} fact\\(s\\)`))
  assert.equal(registry.snapshot().revision, beforeRevision + 1)
  for (const factId of invalidatedIds) {
    assert.equal(registry.get(factId), null, 'the confirmed candidate is gone')
  }
  assert.equal(registry.get(supersededOld.factId).status, 'superseded', 'protected superseded fact remains')
  assert.equal(registry.get(successor.factId).status, 'candidate', 'retained successor remains')
  const rows = journalRows().slice(beforeJournal)
  const pruneRows = rows.filter((row) => row.event === 'fact_pruned')
  assert.equal(pruneRows.length, 1, 'exactly one journal row (registry event, not duplicated)')
  assert.equal(pruneRows[0].count, invalidatedIds.length)
  assert.equal(JSON.stringify(rows).includes(CLAIM_MARKER), false)
  assert.equal(output.includes(CLAIM_MARKER), false)
})

await checkAsync('tool prune: dryRun:true with confirm:true is still a plan and writes nothing', async () => {
  const toolFact = addTerminalFact('tool dry run wins')
  const beforeRevision = registry.snapshot().revision
  const beforeBytes = bytesOfStore()
  const beforeJournal = journalRows().length
  const output = await factTool.execute({
    action: 'prune', olderThanDays: 0, confirm: true, dryRun: true,
  }, toolExec)
  assert.match(output, /^Fact prune plan: 1 candidate\(s\)/)
  assert.ok(output.includes(toolFact.factId))
  assert.equal(registry.snapshot().revision, beforeRevision)
  assert.equal(bytesOfStore(), beforeBytes)
  assert.equal(journalRows().length, beforeJournal)
  assert.equal(registry.get(toolFact.factId).status, 'invalidated', 'dryRun+confirm did not delete')
})

await checkAsync('tool prune: invalid arguments return actionable text with zero writes', async () => {
  const beforeRevision = registry.snapshot().revision
  const beforeBytes = bytesOfStore()
  const beforeJournal = journalRows().length
  const cases = [
    [{ action: 'prune', statuses: ['verified'] }, /statuses may only contain terminal statuses/],
    [{ action: 'prune', statuses: 'invalidated' }, /statuses must be an array/],
    [{ action: 'prune', olderThanDays: -1 }, /olderThanDays must be an integer between 0 and 3650/],
    [{ action: 'prune', olderThanDays: 4000 }, /olderThanDays must be an integer between 0 and 3650/],
    [{ action: 'prune', olderThanDays: 1.5 }, /olderThanDays must be an integer/],
    [{ action: 'prune', limit: 0 }, /limit must be an integer between 1 and 200/],
    [{ action: 'prune', limit: 201 }, /limit must be an integer between 1 and 200/],
    [{ action: 'prune', dryRun: 'yes' }, /dryRun must be a boolean/],
    [{ action: 'prune', confirm: 'yes' }, /confirm must be a boolean/],
  ]
  for (const [args, pattern] of cases) {
    // eslint-disable-next-line no-await-in-loop
    const output = await factTool.execute(args, toolExec)
    assert.match(output, pattern)
    assert.equal(output.includes(CLAIM_MARKER), false)
  }
  assert.equal(registry.snapshot().revision, beforeRevision)
  assert.equal(bytesOfStore(), beforeBytes)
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

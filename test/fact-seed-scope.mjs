#!/usr/bin/env node
/**
 * Scope-filtered fact seeding/reconcile regression test (v0.33.0).
 *
 * The failure this pins: a registry shared per DSH_HOME can hold verified facts
 * for several projects; before v0.33 the only safe choices were "refuse" or
 * "publish the whole registry". v0.33 adds an exact `scope` filter so a seed or
 * reconcile can target one tenant/project/branch/task, while reconciliation
 * stays deletion-safe: when a filter is active, a tracked document whose fact is
 * missing or outside the filter is *deferred*, never deleted, because the local
 * seed state does not record scopes.
 *
 * Coverage:
 * - `matchesFactScope()` exact/partial/trim/undefined-key/empty-filter semantics.
 * - `selectSeedableFacts()`/`seedVerifiedFacts()`: only matching docs, skipped
 *   `scope-mismatch` counts, dry-run zero transport, claim-free summaries.
 * - `planFactSeed()`/`reconcileFactSeeds()`: filtered upserts/removals, deferred
 *   removals for out-of-scope/missing tracked entries, state preserved for those
 *   entries, no-filter behavior unchanged.
 * - Tool: multi-project refusal without a filter, scope.projectId proceeds with
 *   only that project's documents, allProjects+scope still filters, scope
 *   validation returns text, journal has `scopeFilterKeys` only (no claims).
 *
 * Scratch `DSH_HOME`/`HINDSIGHT_CONFIG`/`HINDSIGHT_TUNER_FACT_DIR` only, mock
 * Hindsight on 127.0.0.1. Zero dependencies. Run: `node test/fact-seed-scope.mjs`.
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const scratch = mkdtempSync(join(tmpdir(), 'dsh-hindsight-fact-seed-scope-'))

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
  FactValidationError,
  createFactRecord,
  createFileFactStore,
  createFactRegistry,
  emptySeedState,
  factDocumentId,
  getBankState,
  normalizeFactInput,
  readSeedState,
  seedStatePath,
  setBankState,
  writeSeedState,
} = facts
const {
  matchesFactScope,
  planFactSeed,
  reconcileFactSeeds,
  seedReconcileSummary,
  seedSummary,
  seedVerifiedFacts,
  selectSeedableFacts,
} = await import('../lib/facts/seed.js')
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

const NOW = Date.parse('2026-11-30T12:00:00.000Z')
const NOW_ISO = new Date(NOW).toISOString()
const HASH_A = 'a'.repeat(64)

function makeFact(claim, scope, overrides = {}) {
  const input = normalizeFactInput({
    type: 'convention',
    claim,
    scope,
    evidenceRefs: [],
  })
  const record = createFactRecord(input, {
    factId: overrides.factId ?? facts.factIdFor(input),
    now: NOW_ISO,
  })
  return {
    ...record,
    status: 'verified',
    verificationMethod: 'evidence-policy@1;validators=test',
    verifiedAt: NOW_ISO,
    ...overrides,
  }
}

function snapshot(records) {
  const map = {}
  for (const record of records) map[record.factId] = record
  return { schema: 'dsh-hindsight-tuner/fact-registry@1', revision: 1, updatedAt: NOW_ISO, facts: map }
}

function trackedEntry(fact, { contentHash = HASH_A, revision = fact.revision, seededAt = NOW_ISO } = {}) {
  return {
    factId: fact.factId,
    documentId: factDocumentId(fact.factId),
    revision,
    statusAtSeed: 'verified',
    contentHash,
    seededAt,
    updatedAt: seededAt,
  }
}

function entriesFor(records, options = {}) {
  const entries = {}
  for (const record of records) entries[record.factId] = trackedEntry(record, options)
  return entries
}

/**
 * Render hashes for facts as the planner would compute them, so "unchanged"
 * fixtures compare against real content hashes instead of a fake constant.
 */
function baselineHashes(collection) {
  const plan = planFactSeed({ facts: collection, bankState: { entries: {} }, now: NOW })
  const hashes = {}
  for (const item of plan.upserts) hashes[item.factId] = item.contentHash
  return hashes
}

function entriesWithBaselineHashes(records, collection, overrides = {}) {
  const hashes = baselineHashes(collection)
  const entries = {}
  for (const record of records) {
    entries[record.factId] = trackedEntry(record, { contentHash: hashes[record.factId] ?? HASH_A })
  }
  return { ...entries, ...overrides }
}

function bankStatePath(name) {
  const dir = join(scratch, 'states')
  mkdirSync(dir, { recursive: true })
  return join(dir, `${name}.json`)
}

function stateWithEntries(bankId, entries, updatedAt = NOW_ISO) {
  const state = emptySeedState()
  setBankState(state, bankId, { entries, updatedAt })
  return state
}

const FAKE_VALIDATORS = {
  validateAll: async () => ({
    results: [{ index: 0, status: 'pass', validatorId: 'seed-scope-test', method: 'test-method' }],
    coverage: {
      total: 1, passed: 1, failed: 0, unknown: 0,
      evidenceRefs: [{ index: 0, type: 'source-code', status: 'pass', validatorId: 'seed-scope-test', method: 'test-method' }],
    },
    allPassed: true,
    anyFailed: false,
    unknowns: [],
  }),
}

// ---------------------------------------------------------------------------
// matchesFactScope / selectSeedableFacts
// ---------------------------------------------------------------------------

check('scope: matchesFactScope is exact per supplied field and ignores undefined keys', () => {
  const fact = makeFact('scope match claim', {
    projectId: 'proj-a',
    branch: 'main',
    taskId: 'task-1',
    tenantId: 'tenant-x',
  })
  assert.equal(matchesFactScope(fact, { projectId: 'proj-a' }), true)
  assert.equal(matchesFactScope(fact, { projectId: ' proj-a ' }), true, 'filter values are trimmed')
  assert.equal(matchesFactScope(fact, { projectId: 'proj-b' }), false)
  assert.equal(matchesFactScope(fact, { projectId: 'proj-a', branch: 'main' }), true)
  assert.equal(matchesFactScope(fact, { projectId: 'proj-a', branch: 'dev' }), false)
  assert.equal(matchesFactScope(fact, { projectId: 'proj-a', branch: undefined }), true, 'undefined keys are ignored')
  assert.equal(matchesFactScope(fact, { branch: 'main' }), true, 'partial filter without projectId is allowed')
  assert.equal(matchesFactScope(fact, { tenantId: 'tenant-x', taskId: 'task-1' }), true)
  assert.equal(matchesFactScope(fact, {}), true, 'empty filter means no filter')
  assert.equal(matchesFactScope(fact, null), true)
  assert.equal(matchesFactScope({ scope: {} }, { projectId: 'proj-a' }), false)
  assert.equal(matchesFactScope({ ...fact, scope: { projectId: '  proj-a  ' } }, { projectId: 'proj-a' }), true)
  assert.throws(() => matchesFactScope(fact, 'proj-a'), FactValidationError)
  assert.throws(() => matchesFactScope(fact, { projectId: 42 }), FactValidationError)
})

check('scope: selection keeps only matching facts and reports skipped-by-scope', () => {
  const a1 = makeFact('select scope a1', { projectId: 'proj-a' })
  const a2 = makeFact('select scope a2', { projectId: 'proj-a' }, { status: 'candidate' })
  const b1 = makeFact('select scope b1', { projectId: 'proj-b' })
  const c1 = makeFact('select scope c1', { projectId: 'proj-c', branch: 'main' })
  const collection = snapshot([a1, a2, b1, c1])

  const filtered = selectSeedableFacts(collection, { scope: { projectId: 'proj-a' }, now: NOW })
  assert.deepEqual(filtered.facts.map((fact) => fact.factId), [a1.factId])
  assert.deepEqual(filtered.scope, { projectId: 'proj-a' })
  assert.equal(filtered.skippedByScope, 2, 'proj-b and proj-c verified facts are outside the filter')
  assert.equal(filtered.skipped.filter((row) => row.reason === 'scope-mismatch').length, 2)
  assert.equal(filtered.skippedByStatus.candidate, 1)

  const branchFiltered = selectSeedableFacts(collection, { scope: { branch: 'main' }, now: NOW })
  assert.deepEqual(branchFiltered.facts.map((fact) => fact.factId), [c1.factId])

  const unfiltered = selectSeedableFacts(collection, { now: NOW })
  assert.equal(unfiltered.facts.length, 3)
  assert.equal(unfiltered.skippedByScope, 0)

  const widerStatuses = selectSeedableFacts(collection, {
    statuses: ['verified', 'candidate'],
    scope: { projectId: 'proj-a' },
    now: NOW,
  })
  assert.equal(widerStatuses.facts.length, 2)
})

check('scope: injected seed sends only matching documents and is claim-free/idempotent', async () => {
  const a1 = makeFact('SCOPED-CLAIM-MARKER seed a1', { projectId: 'proj-a' })
  const b1 = makeFact('SCOPED-CLAIM-MARKER seed b1', { projectId: 'proj-b' })
  const collection = snapshot([a1, b1])
  const calls = []
  const retain = async (options) => {
    calls.push(options)
    return { ok: true, status: 200, operationId: 'op-scoped' }
  }
  const result = await seedVerifiedFacts({
    apiUrl: 'http://127.0.0.1:9',
    bankId: 'scope-seed-bank',
    facts: collection,
    scope: { projectId: 'proj-a' },
    now: NOW,
    retain,
  })
  assert.equal(result.ok, true)
  assert.equal(result.count, 1)
  assert.equal(result.skipped.byScope, 1)
  assert.deepEqual(result.scope, { projectId: 'proj-a' })
  assert.deepEqual(result.documentIds, [factDocumentId(a1.factId)])
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].items.map((item) => item.document_id), [factDocumentId(a1.factId)])
  const summary = seedSummary(result)
  assert.match(summary, /upserted 1 fact document/)
  assert.match(summary, /1 scope-mismatch/)
  assert.equal(`${summary} ${JSON.stringify(result)}`.includes('SCOPED-CLAIM-MARKER'), false)

  const second = await seedVerifiedFacts({
    facts: collection, dryRun: true, scope: { projectId: 'proj-a' }, now: NOW,
  })
  assert.equal(second.dryRun, true)
  assert.deepEqual(second.documentIds, result.documentIds, 'same snapshot + filter = same document ids')
})

// ---------------------------------------------------------------------------
// planFactSeed: filtered removals/deferrals
// ---------------------------------------------------------------------------

const planA1 = makeFact('plan scope a1 unchanged', { projectId: 'proj-a' })
const planA2 = makeFact('plan scope a2 invalidated', { projectId: 'proj-a' }, { status: 'invalidated' })
const planA3 = makeFact('plan scope a3 verified changed', { projectId: 'proj-a' })
const planB1 = makeFact('plan scope b1 invalidated', { projectId: 'proj-b' }, { status: 'invalidated' })
const planB2 = makeFact('plan scope b2 verified', { projectId: 'proj-b' })
const planMissing = makeFact('plan scope missing fact', { projectId: 'proj-a' })

check('plan: filtered plan upserts/removes only in-scope facts and defers out-of-scope/missing ones', () => {
  const collection = snapshot([planA1, planA2, planA3, planB1, planB2])
  const hashes = baselineHashes(collection)
  const entries = entriesFor([planA1, planA3, planA2, planB1, planB2, planMissing])
  for (const fact of [planA1, planA2, planB1, planB2]) {
    entries[fact.factId] = trackedEntry(fact, { contentHash: hashes[fact.factId] ?? HASH_A })
  }
  entries[planA3.factId] = trackedEntry(planA3, { contentHash: hashes[planA3.factId], revision: 99 })
  const plan = planFactSeed({
    facts: collection,
    bankState: { entries },
    scope: { projectId: 'proj-a' },
    now: NOW,
  })
  assert.deepEqual(plan.scope, { projectId: 'proj-a' })
  assert.deepEqual(plan.upserts.map((item) => item.factId), [planA3.factId], 'only matching changed facts upsert')
  assert.deepEqual(plan.removals.map((item) => item.factId), [planA2.factId], 'only matching degraded facts are removed')
  assert.equal(plan.removals[0].reason, 'status-invalidated')
  assert.equal(plan.deferredRemovals, 3, 'out-of-scope B1/B2 and the missing tracked entry are deferred')
  assert.equal(plan.skippedByScope, 1, 'out-of-scope verified B2 is skipped')
  assert.equal(plan.skipped.some((row) => row.reason === 'scope-mismatch'), true)
})

check('plan: no filter keeps the historical removal behavior exactly', () => {
  const collection = snapshot([planA1, planA2, planA3, planB1, planB2])
  const hashes = baselineHashes(collection)
  const entries = entriesFor([planA1, planA3, planA2, planB1, planB2, planMissing])
  for (const fact of [planA1, planA2, planB1, planB2]) {
    entries[fact.factId] = trackedEntry(fact, { contentHash: hashes[fact.factId] ?? HASH_A })
  }
  entries[planA3.factId] = trackedEntry(planA3, { contentHash: hashes[planA3.factId], revision: 99 })
  const plan = planFactSeed({ facts: collection, bankState: { entries }, now: NOW })
  assert.equal(plan.scope, null)
  assert.equal(plan.deferredRemovals, 0)
  assert.equal(plan.removals.length, 3, 'invalidated A2/B1 and missing entry are all removed without a filter')
  assert.deepEqual(plan.upserts.map((item) => item.factId), [planA3.factId])
  assert.equal(plan.skippedByScope, 0)
})

await checkAsync('reconcile: filtered dry run plans counts with zero transport and no state write', async () => {
  const path = bankStatePath('dry-run-filtered')
  const entries = entriesFor([planA1, planA2, planB1, planMissing])
  const collection = snapshot([planA1, planA2, planB1])
  let retainCalls = 0
  let removeCalls = 0
  const result = await reconcileFactSeeds({
    apiUrl: 'http://127.0.0.1:9',
    bankId: 'scope-dry-bank',
    facts: collection,
    state: stateWithEntries('scope-dry-bank', entries),
    path,
    scope: { projectId: 'proj-a' },
    dryRun: true,
    now: NOW,
    retain: async () => { retainCalls += 1; return { ok: true, status: 200 } },
    remove: async () => { removeCalls += 1; return { ok: true, status: 200 } },
  })
  assert.equal(result.ok, true)
  assert.equal(result.dryRun, true)
  assert.equal(result.upserted, 1, 'A1 needs a first upsert (tombstone hash does not match)')
  assert.equal(result.removed, 1, 'invalidated A2 is planned for removal')
  assert.equal(result.deferredRemovals, 2, 'out-of-scope B1 and missing tracked entries are deferred')
  assert.equal(result.skippedByScope, 0, 'the only out-of-scope fact is also invalidated (status skip wins)')
  assert.equal(result.scope.projectId, 'proj-a')
  assert.equal(retainCalls, 0)
  assert.equal(removeCalls, 0)
  assert.equal(existsSync(path), false)
  assert.match(seedReconcileSummary(result), /deferred removal/)
})

await checkAsync('reconcile: filtered real run updates in-scope docs and preserves out-of-scope tombstones', async () => {
  const path = bankStatePath('real-filtered')
  const bankId = 'scope-real-bank'
  const localA1 = makeFact('reconcile scope a1 unchanged', { projectId: 'proj-a' })
  const localA2 = makeFact('reconcile scope a2 invalidated', { projectId: 'proj-a' }, { status: 'invalidated' })
  const localA3 = makeFact('reconcile scope a3 changed', { projectId: 'proj-a' })
  const localB1 = makeFact('reconcile scope b1 invalidated', { projectId: 'proj-b' }, { status: 'invalidated' })
  const localMissing = makeFact('reconcile scope missing', { projectId: 'proj-a' })
  const collection = snapshot([localA1, localA2, localA3, localB1])
  const hashes = baselineHashes(collection)
  const entries = entriesFor([localA1, localA2, localA3, localB1, localMissing])
  for (const fact of [localA1, localA2, localB1]) {
    entries[fact.factId] = trackedEntry(fact, { contentHash: hashes[fact.factId] ?? HASH_A })
  }
  entries[localA3.factId] = trackedEntry(localA3, { contentHash: hashes[localA3.factId], revision: 99 })
  // Seed an existing state file with all entries so the reconcile persists.
  writeSeedState(stateWithEntries(bankId, entries), { path })
  const retained = []
  const removed = []
  const result = await reconcileFactSeeds({
    apiUrl: 'http://127.0.0.1:9',
    bankId,
    facts: collection,
    path,
    scope: { projectId: 'proj-a' },
    now: NOW,
    retain: async (options) => {
      retained.push(...options.items.map((item) => item.document_id))
      return { ok: true, status: 200 }
    },
    remove: async (options) => {
      removed.push(options.documentId)
      return { ok: true, status: 200 }
    },
  })
  assert.equal(result.ok, true)
  assert.deepEqual(retained, [factDocumentId(localA3.factId)], 'only the in-scope changed fact is upserted')
  assert.deepEqual(removed, [factDocumentId(localA2.factId)], 'only the in-scope invalidated fact is deleted')
  assert.equal(result.removed, 1)
  assert.equal(result.deferredRemovals, 2, 'out-of-scope invalidated B1 and missing entry are deferred')
  const state = readSeedState({ path })
  assert.equal(state.error, null)
  const kept = getBankState(state, bankId).entries
  assert.ok(kept[localB1.factId], 'out-of-scope tombstone preserved')
  assert.ok(kept[localMissing.factId], 'missing-fact tombstone preserved while filtered')
  assert.ok(kept[localA1.factId])
  assert.ok(kept[localA3.factId])
  assert.equal(kept[localA2.factId], undefined, 'removed in-scope tombstone is gone')

  // Unfiltered reconcile now finally removes B1 and the missing entry.
  const unfilteredRemoved = []
  const unfiltered = await reconcileFactSeeds({
    apiUrl: 'http://127.0.0.1:9',
    bankId,
    facts: collection,
    path,
    now: NOW,
    retain: async () => ({ ok: true, status: 200 }),
    remove: async (options) => {
      unfilteredRemoved.push(options.documentId)
      return { ok: true, status: 200 }
    },
  })
  assert.equal(unfiltered.ok, true)
  assert.equal(unfiltered.removed, 2, 'unfiltered run removes B1 and the missing entry')
  assert.equal(unfiltered.deferredRemovals, 0)
  assert.equal(getBankState(readSeedState({ path }), bankId).entries[localB1.factId], undefined)
})

await checkAsync('reconcile: filtered run with only out-of-scope entries is a no-op with deferred count', async () => {
  const path = bankStatePath('only-deferred')
  const bankId = 'scope-only-deferred-bank'
  const bFact = makeFact('only-scope b invalidated', { projectId: 'proj-b' }, { status: 'invalidated' })
  const entries = entriesFor([bFact])
  let calls = 0
  const result = await reconcileFactSeeds({
    apiUrl: 'http://127.0.0.1:9',
    bankId,
    facts: snapshot([bFact]),
    state: stateWithEntries(bankId, entries),
    path,
    scope: { projectId: 'proj-a' },
    now: NOW,
    retain: async () => { calls += 1; return { ok: true, status: 200 } },
    remove: async () => { calls += 1; return { ok: true, status: 200 } },
  })
  assert.equal(result.ok, true)
  assert.equal(result.upserted, 0)
  assert.equal(result.removed, 0)
  assert.equal(result.deferredRemovals, 1)
  assert.equal(calls, 0)
})

// ---------------------------------------------------------------------------
// Tool integration
// ---------------------------------------------------------------------------

const requests = []
let failPosts = false
const mockServer = createServer((req, res) => {
  const chunks = []
  req.on('data', (chunk) => chunks.push(chunk))
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8')
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname
    let body = null
    if (raw) {
      try {
        body = JSON.parse(raw)
      } catch {
        body = null
      }
    }
    requests.push({ method: req.method, pathname, body })
    if (req.method === 'POST' && pathname.endsWith('/memories')) {
      res.writeHead(failPosts ? 500 : 200, { 'content-type': 'application/json' })
      res.end(failPosts ? '{"detail":"mock scoped retain failure"}' : JSON.stringify({ operation_id: `op-scoped-${requests.length}` }))
      return
    }
    if (req.method === 'DELETE' && /\/documents\/[^/]+$/.test(pathname)) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"deleted":true}')
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end('{"detail":"not found"}')
  })
})
await new Promise((resolveListen) => mockServer.listen(0, '127.0.0.1', resolveListen))
const apiUrl = `http://127.0.0.1:${mockServer.address().port}`

function resetRequests() {
  requests.length = 0
  failPosts = false
}

function posts() {
  return requests.filter((request) => request.method === 'POST')
}

function deletes() {
  return requests.filter((request) => request.method === 'DELETE')
}

const journalPath = join(process.env.DSH_HOME, 'storages', 'dsh-hindsight-tuner', 'tuner.jsonl')
const workspace = join(scratch, 'workspace')
mkdirSync(workspace, { recursive: true })
writeFileSync(process.env.HINDSIGHT_CONFIG, JSON.stringify({
  serverMode: 'self-hosted',
  apiUrl,
  apiToken: 'scope-token-2',
  bankId: 'scoped-bank',
  observationScopes: 'shared',
}, null, 2))

function readJournalRows() {
  flushJournal()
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

function clearJournal() {
  flushJournal()
  if (existsSync(journalPath)) unlinkSync(journalPath)
}

const store = createFileFactStore()
const registry = createFactRegistry({ store })
const toolFacts = {
  a1: registry.add({
    type: 'convention',
    claim: 'SCOPED-CLAIM-MARKER project-a convention one',
    scope: { projectId: 'proj-a', branch: 'main' },
    evidenceRefs: [{ type: 'source-code', uri: 'a1.js', contentHash: 'a'.repeat(64) }],
  }),
  a2: registry.add({
    type: 'architecture-fact',
    claim: 'SCOPED-CLAIM-MARKER project-a architecture two',
    scope: { projectId: 'proj-a' },
    evidenceRefs: [{ type: 'source-code', uri: 'a2.js', contentHash: 'b'.repeat(64) }],
  }),
  b1: registry.add({
    type: 'decision',
    claim: 'SCOPED-CLAIM-MARKER project-b decision one',
    scope: { projectId: 'proj-b' },
    evidenceRefs: [{ type: 'git-diff', uri: 'b1.js', commitSha: 'abcdef1' }],
  }),
  c1: registry.add({
    type: 'convention',
    claim: 'SCOPED-CLAIM-MARKER project-c candidate',
    scope: { projectId: 'proj-c' },
    evidenceRefs: [],
  }),
}
for (const fact of [toolFacts.a1, toolFacts.a2, toolFacts.b1]) {
  // eslint-disable-next-line no-await-in-loop
  await registry.promote(fact.factId, { validators: FAKE_VALIDATORS })
}
assert.equal(registry.get(toolFacts.c1.factId).status, 'candidate')

const { registerHindsightTools } = await import('../lib/memory-lane.js')
const tools = []
registerHindsightTools({ tools: { register(definition) { tools.push(definition) } } }, {
  allowMemoryRetain: true,
  factRegistry: true,
  observationScopes: 'shared',
})
const factTool = tools.find((tool) => tool.name === 'hindsight_fact')
const toolExec = { agent: { session: { header: { cwd: workspace } } } }

await checkAsync('tool: schema exposes the optional exact scope object', async () => {
  assert.ok(factTool)
  const scopeSchema = factTool.parameters.properties.scope
  assert.equal(scopeSchema.type, 'object')
  assert.deepEqual(Object.keys(scopeSchema.properties).sort(), ['branch', 'projectId', 'taskId', 'tenantId'])
  assert.equal(scopeSchema.required, undefined)
})

await checkAsync('tool: multi-project refusal now points at the scope-filter alternative', async () => {
  clearJournal()
  resetRequests()
  const refused = await factTool.execute({ action: 'seed', dryRun: true }, toolExec)
  assert.match(refused, /^Refused: verified facts span 2 project scopes/)
  assert.match(refused, /scope: \{projectId\}/)
  assert.match(refused, /allProjects: true/)
  assert.equal(posts().length, 0)
  const rows = readJournalRows().filter((row) => row.event === 'fact_seed_scope_refused')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].projectCount, 2)
})

await checkAsync('tool: scope.projectId proceeds filtered without allProjects and sends only that project', async () => {
  clearJournal()
  resetRequests()
  const dry = await factTool.execute({
    action: 'seed', dryRun: true, scope: { projectId: ' proj-a ' },
  }, toolExec)
  assert.match(dry, /fact seed dry run: would upsert 2 document\(s\)/)
  assert.match(dry, /1 scope-mismatch/)
  assert.equal(posts().length, 0, 'scoped dry run performs zero HTTP')
  assert.equal(existsSync(seedStatePath()), false, 'scoped dry run writes no seed state')

  resetRequests()
  const real = await factTool.execute({ action: 'seed', scope: { projectId: 'proj-a' } }, toolExec)
  assert.match(real, /fact seed: upserted 2 fact document\(s\)/)
  assert.equal(posts().length, 1)
  assert.equal(posts()[0].body.items.length, 2)
  const ids = posts()[0].body.items.map((item) => item.document_id).sort()
  assert.deepEqual(ids, [factDocumentId(toolFacts.a1.factId), factDocumentId(toolFacts.a2.factId)].sort())
  assert.equal(ids.includes(factDocumentId(toolFacts.b1.factId)), false, 'project-b document is not published')
  const rows = readJournalRows()
  const okRow = rows.find((row) => row.event === 'fact_seed_ok')
  assert.ok(okRow)
  assert.equal(okRow.scopeFilterKeys, 1)
  assert.equal(okRow.projectCount, 2)
  assert.equal(JSON.stringify(rows).includes('SCOPED-CLAIM-MARKER'), false, 'journal never includes claims')
})

await checkAsync('tool: allProjects bypass with a scope still applies the scope filter', async () => {
  clearJournal()
  resetRequests()
  const dry = await factTool.execute({
    action: 'seed', dryRun: true, allProjects: true, scope: { projectId: 'proj-b' },
  }, toolExec)
  assert.match(dry, /fact seed dry run: would upsert 1 document\(s\)/)
  assert.equal(dry.includes(factDocumentId(toolFacts.a1.factId)), false)
  assert.equal(posts().length, 0)
})

await checkAsync('tool: scope validation returns text before any HTTP/state work', async () => {
  clearJournal()
  resetRequests()
  const notObject = await factTool.execute({ action: 'seed', dryRun: true, scope: 'proj-a' }, toolExec)
  assert.match(notObject, /scope must be an object/)
  const unknownKey = await factTool.execute({ action: 'seed', dryRun: true, scope: { project: 'proj-a' } }, toolExec)
  assert.match(unknownKey, /scope has unknown field "project"/)
  const badValue = await factTool.execute({ action: 'seed', dryRun: true, scope: { projectId: 42 } }, toolExec)
  assert.match(badValue, /scope\.projectId must be a string/)
  assert.equal(posts().length, 0)
  assert.equal(existsSync(seedStatePath()), false)
})

await checkAsync('tool: scoped reconcile removes only the scoped tombstone and preserves the other project', async () => {
  clearJournal()
  resetRequests()
  if (existsSync(seedStatePath())) unlinkSync(seedStatePath())
  const seeded = await factTool.execute({ action: 'seed', mode: 'reconcile', allProjects: true }, toolExec)
  assert.match(seeded, /upserted 3/)
  assert.equal(posts().length, 3, 'reconcile maps one request per fact when seeding state')
  assert.ok(existsSync(seedStatePath()))

  registry.invalidate(toolFacts.a1.factId, { reason: 'scoped test degradation a' })
  registry.invalidate(toolFacts.b1.factId, { reason: 'scoped test degradation b' })
  resetRequests()
  clearJournal()

  const scoped = await factTool.execute({
    action: 'seed', mode: 'reconcile', scope: { projectId: 'proj-a' },
  }, toolExec)
  assert.match(scoped, /upserted 0, unchanged 1, removed 1/)
  assert.equal(deletes().length, 1)
  assert.equal(deletes()[0].pathname, `/v1/default/banks/scoped-bank/documents/${factDocumentId(toolFacts.a1.factId)}`)
  const rows = readJournalRows()
  const reconcileRow = rows.find((row) => row.event === 'fact_seed_reconcile')
  assert.ok(reconcileRow)
  assert.equal(reconcileRow.scopeFilterKeys, 1)
  assert.equal(JSON.stringify(rows).includes('SCOPED-CLAIM-MARKER'), false)
  const state = readSeedState({ path: seedStatePath() })
  const bankEntries = getBankState(state, 'scoped-bank').entries
  assert.ok(bankEntries[toolFacts.a2.factId])
  assert.ok(bankEntries[toolFacts.b1.factId], 'out-of-scope project-b tombstone preserved')
  assert.equal(bankEntries[toolFacts.a1.factId], undefined)

  // The remaining project-b tombstone can be reconciled with its own filter.
  resetRequests()
  const scopedB = await factTool.execute({
    action: 'seed', mode: 'reconcile', scope: { projectId: 'proj-b' },
  }, toolExec)
  assert.match(scopedB, /removed 1/)
  assert.equal(deletes().length, 1)
  assert.equal(deletes()[0].pathname, `/v1/default/banks/scoped-bank/documents/${factDocumentId(toolFacts.b1.factId)}`)
})

// ---------------------------------------------------------------------------
// Cleanup + summary
// ---------------------------------------------------------------------------

await new Promise((resolveClose) => mockServer.close(resolveClose))
flushJournal()
for (const [key, value] of savedEnv) {
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

console.log(`\n${checks} checks passed`)

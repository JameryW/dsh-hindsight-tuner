#!/usr/bin/env node
/**
 * Fact seed reconciliation regression test (v0.28.0).
 *
 * What this pins:
 *
 * - `lib/facts/seed-state.js`: default path/env override, stable bank keys,
 *   atomic round-trip, tolerant reads (missing/corrupt/wrong-schema/invalid
 *   entry => empty banks + error, never a partially trusted set), field
 *   allow-listing (claim text cannot reach the state file), and deterministic
 *   bounds pruning (newest banks/entries kept).
 * - `planFactSeed()`: new facts upsert; same revision+hash is unchanged; a
 *   changed revision OR changed rendered hash upserts; tracked facts that are
 *   invalidated/superseded/removed plan removals; no state means no removals;
 *   status filter and limit semantics; deterministic ordering.
 * - `reconcileFactSeeds()`: dry run performs zero HTTP and writes no state;
 *   upserts are mapped per fact; deletions happen only for state-managed
 *   documents; failed upserts are not recorded and block deletions; failed
 *   deletions keep their tombstone for retry; corrupt state disables deletions;
 *   failures are returned, never thrown.
 * - The `hindsight_fact action="seed"` tool: additive `mode:"reconcile"` with
 *   the old upsert default preserved, journal counts (`fact_seed_reconcile`,
 *   `fact_seed_failed`) without claim text, and state written only on a real
 *   run.
 *
 * Everything runs offline in a scratch `DSH_HOME`/`HINDSIGHT_CONFIG`/
 * `HINDSIGHT_TUNER_FACT_DIR` with a local mock Hindsight server. The real user
 * home is never touched. Zero dependencies. Run: `node test/fact-reconcile.mjs`.
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const scratch = mkdtempSync(join(tmpdir(), 'dsh-hindsight-fact-reconcile-'))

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
  FACT_SEED_STATE_SCHEMA,
  FACT_STATUSES,
  MAX_SEED_STATE_BANKS,
  MAX_SEED_STATE_ENTRIES,
  bankStateKey,
  createFactRecord,
  createFactRegistry,
  createFileFactStore,
  emptySeedState,
  factDocumentId,
  factIdFor,
  getBankState,
  normalizeFactInput,
  planFactSeed,
  readSeedState,
  reconcileFactSeeds,
  seedReconcileSummary,
  seedStatePath,
  setBankState,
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

function makeFact(claim, overrides = {}) {
  const input = normalizeFactInput({
    type: 'convention',
    claim,
    scope: { projectId: 'reconcile-project' },
    evidenceRefs: [],
  })
  const record = createFactRecord(input, {
    factId: overrides.factId ?? factIdFor(input),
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

function stateWithBank(bankId, entries, updatedAt = NOW_ISO) {
  const state = emptySeedState()
  setBankState(state, bankId, { entries, updatedAt })
  return state
}

function entryFor(upsert, seededAt = NOW_ISO) {
  return {
    factId: upsert.factId,
    documentId: upsert.document_id,
    revision: upsert.revision,
    statusAtSeed: 'verified',
    contentHash: upsert.contentHash,
    seededAt,
    updatedAt: seededAt,
  }
}

function statePathFor(name) {
  const dir = join(scratch, 'states')
  mkdirSync(dir, { recursive: true })
  return join(dir, `${name}.json`)
}

// ---------------------------------------------------------------------------
// Mock Hindsight server: POST /memories upsert + DELETE /documents/:id
// ---------------------------------------------------------------------------

const requests = []
const failPostDocumentIds = new Set()
const failDeleteDocumentIds = new Set()
let mockMode = 'ok'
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
    const memoryMatch = /^\/v1\/default\/banks\/([^/]+)\/memories$/.exec(pathname)
    if (req.method === 'POST' && memoryMatch) {
      const documentIds = (body?.items ?? []).map((item) => item?.document_id).filter(Boolean)
      requests.push({ kind: 'post', bank: decodeURIComponent(memoryMatch[1]), body, documentIds })
      if (mockMode === 'fail' || documentIds.some((id) => failPostDocumentIds.has(id))) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end('{"detail":"mock retain failure"}')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ operation_id: `op-reconcile-${requests.length}` }))
      return
    }
    const documentMatch = /^\/v1\/default\/banks\/([^/]+)\/documents\/([^/]+)$/.exec(pathname)
    if (req.method === 'DELETE' && documentMatch) {
      const documentId = decodeURIComponent(documentMatch[2])
      requests.push({ kind: 'delete', bank: decodeURIComponent(documentMatch[1]), documentId })
      if (mockMode === 'fail' || failDeleteDocumentIds.has(documentId)) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end('{"detail":"mock delete failure"}')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ deleted: true }))
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end('{"detail":"not found"}')
  })
})
await new Promise((resolveListen) => mockServer.listen(0, '127.0.0.1', resolveListen))
const apiUrl = `http://127.0.0.1:${mockServer.address().port}`

function resetServer() {
  requests.length = 0
  failPostDocumentIds.clear()
  failDeleteDocumentIds.clear()
  mockMode = 'ok'
}

function posts() {
  return requests.filter((request) => request.kind === 'post')
}

function deletes() {
  return requests.filter((request) => request.kind === 'delete')
}

// ---------------------------------------------------------------------------
// Seed state module
// ---------------------------------------------------------------------------

check('state: default path honours HINDSIGHT_TUNER_FACT_DIR and an explicit dir', () => {
  const expected = join(process.env.HINDSIGHT_TUNER_FACT_DIR, 'seed-state.json')
  assert.equal(seedStatePath(), expected)
  assert.equal(seedStatePath('relative-dir').endsWith(join('relative-dir', 'seed-state.json')), true)
  assert.equal(FACT_SEED_STATE_SCHEMA, 'dsh-hindsight-tuner/fact-seed-state@1')
  const keyA = bankStateKey('bank-a')
  assert.match(keyA, /^bank-[0-9a-f]{16}$/)
  assert.equal(bankStateKey('bank-a'), keyA, 'bank key is stable')
  assert.notEqual(bankStateKey('bank-b'), keyA)
  assert.throws(() => bankStateKey(''), TypeError)
  assert.equal(getBankState(emptySeedState(), 'bank-a').entries !== undefined, true)
  assert.deepEqual(getBankState(emptySeedState(), 'bank-a').entries, {})
})

check('state: setBankState/getBankState round-trip and allow-list entry fields', () => {
  const record = makeFact('State roundtrip fact')
  const plan = planFactSeed({ facts: snapshot([record]), bankState: { entries: {} }, now: NOW })
  const state = emptySeedState()
  const bank = setBankState(state, 'bank-a', {
    entries: [{
      ...entryFor(plan.upserts[0]),
      claim: 'SECRET claim text must never be persisted',
      apiToken: 'secret-token',
    }],
    updatedAt: NOW_ISO,
  })
  assert.equal(state.banks[bankStateKey('bank-a')].bankId, 'bank-a')
  const read = getBankState(state, 'bank-a')
  const entry = read.entries[record.factId]
  assert.ok(entry)
  assert.deepEqual(
    Object.keys(entry).sort(),
    ['contentHash', 'documentId', 'factId', 'revision', 'seededAt', 'statusAtSeed', 'updatedAt'].sort(),
  )
  assert.equal(JSON.stringify(entry).includes('SECRET'), false)
  assert.equal(JSON.stringify(entry).includes('secret-token'), false)
  assert.equal(read.updatedAt, NOW_ISO)
})

check('state: write/read round-trip is atomic and only stores allow-listed fields', () => {
  const record = makeFact('Write read roundtrip fact')
  const plan = planFactSeed({ facts: snapshot([record]), bankState: { entries: {} }, now: NOW })
  const path = statePathFor('roundtrip')
  const state = stateWithBank('bank-a', [entryFor(plan.upserts[0])])
  const written = writeSeedState(state, { path })
  assert.equal(written.ok, true)
  assert.equal(written.error, null)
  assert.equal(existsSync(path), true)
  const raw = JSON.parse(readFileSync(path, 'utf8'))
  assert.equal(raw.schema, FACT_SEED_STATE_SCHEMA)
  const rawEntry = raw.banks[bankStateKey('bank-a')].entries[record.factId]
  assert.equal(rawEntry.documentId, factDocumentId(record.factId))
  assert.equal(rawEntry.revision, 1)
  assert.match(rawEntry.contentHash, /^[0-9a-f]{64}$/)
  assert.equal('claim' in rawEntry, false)
  const read = readSeedState({ path })
  assert.equal(read.error, null)
  assert.equal(read.exists, true)
  assert.deepEqual(read.banks, raw.banks)
})

check('state: missing/corrupt/invalid files are tolerated but never partially trusted', () => {
  const missing = readSeedState({ path: statePathFor('does-not-exist') })
  assert.equal(missing.error, null)
  assert.equal(missing.exists, false)
  assert.deepEqual(missing.banks, {})

  const corruptPath = statePathFor('corrupt')
  writeFileSync(corruptPath, '{"schema":"dsh-hindsight-tuner/fact-seed-state@1","banks":{', 'utf8')
  const corrupt = readSeedState({ path: corruptPath })
  assert.ok(corrupt.error)
  assert.match(corrupt.error, /not valid JSON/)
  assert.deepEqual(corrupt.banks, {})

  const wrongSchemaPath = statePathFor('wrong-schema')
  writeFileSync(wrongSchemaPath, JSON.stringify({ schema: 'other/schema@1', banks: {} }), 'utf8')
  const wrongSchema = readSeedState({ path: wrongSchemaPath })
  assert.ok(wrongSchema.error)
  assert.deepEqual(wrongSchema.banks, {})

  // Two entries, one with a forbidden claim-like field: the whole file is
  // rejected (empty banks), because the read path authorises deletions.
  const partialPath = statePathFor('partial')
  const record = makeFact('Partial trust fact')
  const plan = planFactSeed({ facts: snapshot([record]), bankState: { entries: {} }, now: NOW })
  const entry = entryFor(plan.upserts[0])
  const badFactId = `fact-${'c'.repeat(16)}`
  const badEntry = { ...entry, factId: badFactId, documentId: factDocumentId(badFactId), claim: 'nope' }
  writeFileSync(partialPath, JSON.stringify({
    schema: FACT_SEED_STATE_SCHEMA,
    banks: {
      [bankStateKey('bank-a')]: {
        bankId: 'bank-a',
        updatedAt: NOW_ISO,
        entries: { [entry.factId]: entry, [badFactId]: badEntry },
      },
    },
  }), 'utf8')
  const partial = readSeedState({ path: partialPath })
  assert.ok(partial.error)
  assert.match(partial.error, /unknown field "claim"/)
  assert.deepEqual(partial.banks, {}, 'one bad entry invalidates the whole state file')
})

check('state: writes are bounded by bank/entry limits with deterministic pruning', () => {
  const state = emptySeedState()
  for (let index = 0; index < MAX_SEED_STATE_BANKS + 5; index += 1) {
    const fact = makeFact(`Pruned bank fact ${index}`)
    const plan = planFactSeed({ facts: snapshot([fact]), bankState: { entries: {} }, now: NOW })
    setBankState(state, `bank-${index}`, {
      entries: [entryFor(plan.upserts[0], new Date(NOW + index).toISOString())],
      updatedAt: new Date(NOW + index).toISOString(),
    })
  }
  const path = statePathFor('bounded-banks')
  const written = writeSeedState(state, { path })
  assert.equal(written.ok, true)
  const read = readSeedState({ path })
  assert.equal(read.error, null)
  assert.equal(Object.keys(read.banks).length, MAX_SEED_STATE_BANKS)
  assert.equal(bankStateKey('bank-0') in read.banks, false, 'oldest bank is pruned')
  assert.equal(bankStateKey(`bank-${MAX_SEED_STATE_BANKS + 4}`) in read.banks, true, 'newest bank is kept')

  const entries = []
  for (let index = 0; index < MAX_SEED_STATE_ENTRIES + 5; index += 1) {
    const factId = `fact-${index.toString(16).padStart(16, '0')}`
    entries.push({
      factId,
      documentId: `factdoc-${factId}`,
      revision: 1,
      statusAtSeed: 'verified',
      contentHash: 'a'.repeat(64),
      seededAt: new Date(NOW + index).toISOString(),
      updatedAt: new Date(NOW + index).toISOString(),
    })
  }
  const bigPath = statePathFor('bounded-entries')
  const bigWrite = writeSeedState(stateWithBank('bank-big', entries), { path: bigPath })
  assert.equal(bigWrite.ok, true)
  assert.ok(bigWrite.pruned.entries >= 5)
  const bigRead = readSeedState({ path: bigPath })
  assert.equal(bigRead.error, null)
  const kept = getBankState(bigRead, 'bank-big').entries
  assert.equal(Object.keys(kept).length, MAX_SEED_STATE_ENTRIES)
  assert.equal(kept[entries[0].factId], undefined, 'oldest entries are pruned')
  assert.ok(kept[entries[entries.length - 1].factId])
})

// ---------------------------------------------------------------------------
// planFactSeed
// ---------------------------------------------------------------------------

check('plan: new verified facts become deterministic upserts', () => {
  const first = makeFact('Plan new fact one')
  const second = makeFact('Plan new fact two')
  const plan = planFactSeed({ facts: snapshot([second, first]), bankState: { entries: {} }, now: NOW })
  assert.equal(plan.upserts.length, 2)
  assert.equal(plan.unchanged.length, 0)
  assert.equal(plan.removals.length, 0)
  const ids = plan.upserts.map((item) => item.factId)
  assert.deepEqual(ids, ids.slice().sort(), 'deterministic fact-id order')
  for (const item of plan.upserts) {
    assert.equal(item.document_id, factDocumentId(item.factId))
    assert.match(item.contentHash, /^[0-9a-f]{64}$/)
    assert.equal(item.bytes, Buffer.byteLength(item.content))
    assert.ok(item.content.includes(`[[fact:${item.factId}]]`))
  }
  assert.ok(plan.bytes > 0)
})

check('plan: same revision+hash is unchanged, a changed revision/hash upserts', () => {
  const record = makeFact('Plan unchanged fact')
  const first = planFactSeed({ facts: snapshot([record]), bankState: { entries: {} }, now: NOW })
  const entries = { [record.factId]: entryFor(first.upserts[0]) }
  const unchanged = planFactSeed({ facts: snapshot([record]), bankState: { entries }, now: NOW })
  assert.equal(unchanged.unchanged.length, 1)
  assert.equal(unchanged.upserts.length, 0)
  assert.equal(unchanged.removals.length, 0)

  const changedRevision = { ...record, revision: 2 }
  const revisionPlan = planFactSeed({ facts: snapshot([changedRevision]), bankState: { entries }, now: NOW })
  assert.equal(revisionPlan.upserts.length, 1)
  assert.equal(revisionPlan.unchanged.length, 0)

  // Same revision but different rendered content (e.g. edited claim) still
  // needs an upsert because the bank document changed.
  const changedContent = { ...record, claim: 'Plan unchanged fact, edited' }
  const contentPlan = planFactSeed({ facts: snapshot([changedContent]), bankState: { entries }, now: NOW })
  assert.equal(contentPlan.upserts.length, 1)
  assert.notEqual(contentPlan.upserts[0].contentHash, first.upserts[0].contentHash)
})

check('plan: tracked degraded or missing facts plan removals; verified stays', () => {
  const verified = makeFact('Plan still verified fact')
  const invalidated = makeFact('Plan invalidated fact', { status: 'invalidated' })
  const superseded = makeFact('Plan superseded fact', { status: 'superseded' })
  const candidate = makeFact('Plan candidate fact', { status: 'candidate' })
  const missing = makeFact('Plan missing fact')
  const fresh = planFactSeed({
    facts: snapshot([verified, invalidated, superseded, candidate]),
    bankState: { entries: {} },
    now: NOW,
  })
  const entries = {}
  for (const fact of [verified, invalidated, superseded, candidate, missing]) {
    entries[fact.factId] = {
      factId: fact.factId,
      documentId: factDocumentId(fact.factId),
      revision: fact.revision,
      statusAtSeed: 'verified',
      contentHash: 'b'.repeat(64),
      seededAt: NOW_ISO,
      updatedAt: NOW_ISO,
    }
  }
  const plan = planFactSeed({
    facts: snapshot([verified, invalidated, superseded, candidate]),
    bankState: { entries },
    now: NOW,
  })
  assert.equal(plan.upserts.length, 1, 'verified fact with an unknown hash is re-upserted')
  const reasons = Object.fromEntries(plan.removals.map((removal) => [removal.factId, removal.reason]))
  assert.equal(reasons[invalidated.factId], 'status-invalidated')
  assert.equal(reasons[superseded.factId], 'status-superseded')
  assert.equal(reasons[candidate.factId], 'status-candidate')
  assert.equal(reasons[missing.factId], 'fact-missing')
  assert.equal(reasons[verified.factId], undefined)
  assert.equal(plan.removals.length, 4)
  assert.equal(fresh.upserts.length, 1, 'a state-less plan only publishes currently verified facts')
})

check('plan: no state means no removals, even for degraded/missing facts', () => {
  const invalidated = makeFact('Plan no-state invalidated fact', { status: 'invalidated' })
  const plan = planFactSeed({ facts: snapshot([invalidated]), bankState: null, now: NOW })
  assert.equal(plan.removals.length, 0)
  assert.equal(plan.upserts.length, 0)
  assert.equal(plan.skippedByStatus.invalidated, 1)
  const emptyEntries = planFactSeed({ facts: snapshot([invalidated]), bankState: { entries: {} }, now: NOW })
  assert.equal(emptyEntries.removals.length, 0)

  // A missing facts source is "no information", not "empty registry": it must
  // never tombstone a tracked document (a bug guard against accidental deletes).
  const tracked = {
    entries: {
      'fact-0123456789abcdef': {
        factId: 'fact-0123456789abcdef',
        documentId: 'factdoc-fact-0123456789abcdef',
        revision: 1,
        contentHash: 'a'.repeat(64),
      },
    },
  }
  assert.equal(planFactSeed({ facts: undefined, bankState: tracked, now: NOW }).removals.length, 0)
  assert.equal(planFactSeed({ facts: 'garbage', bankState: tracked, now: NOW }).removals.length, 0)
})

check('plan: status filter, limit and byte caps are honoured without deleting', () => {
  const records = [0, 1, 2].map((index) => makeFact(`Plan bounded fact ${index}`))
  const limited = planFactSeed({ facts: snapshot(records), bankState: { entries: {} }, limit: 2, now: NOW })
  assert.equal(limited.upserts.length, 2)
  assert.equal(limited.droppedByLimit, 1)

  const unverified = makeFact('Plan status-filter unverified fact', { status: 'unverified' })
  const entries = {}
  for (const record of [unverified]) {
    entries[record.factId] = {
      factId: record.factId,
      documentId: factDocumentId(record.factId),
      revision: record.revision,
      statusAtSeed: 'verified',
      contentHash: 'c'.repeat(64),
      seededAt: NOW_ISO,
      updatedAt: NOW_ISO,
    }
  }
  const filtered = planFactSeed({
    facts: snapshot([unverified]),
    bankState: { entries },
    statuses: ['verified', 'unverified'],
    now: NOW,
  })
  assert.equal(filtered.removals.length, 0)
  assert.equal(filtered.upserts.length, 1)

  const defaultStatuses = planFactSeed({ facts: snapshot([unverified]), bankState: { entries }, now: NOW })
  assert.equal(defaultStatuses.removals.length, 1)
  assert.equal(defaultStatuses.removals[0].reason, 'status-unverified')

  // A changed tracked fact beyond the limit is dropped, not removed; its
  // tombstone remains for a later catch-up run.
  const tracked = {}
  for (const record of records) {
    tracked[record.factId] = {
      factId: record.factId,
      documentId: factDocumentId(record.factId),
      revision: record.revision,
      statusAtSeed: 'verified',
      contentHash: 'e'.repeat(64),
      seededAt: NOW_ISO,
      updatedAt: NOW_ISO,
    }
  }
  const changedRecords = records.map((record) => ({ ...record, revision: record.revision + 1 }))
  const capped = planFactSeed({
    facts: snapshot(changedRecords),
    bankState: { entries: tracked },
    limit: 1,
    now: NOW,
  })
  assert.equal(capped.upserts.length, 1)
  assert.equal(capped.droppedByLimit, 2)
  assert.equal(capped.removals.length, 0, 'over-limit facts are deferred, never tombstoned')

  const byteCapped = planFactSeed({
    facts: snapshot(records),
    bankState: { entries: {} },
    maxBytes: 50,
    now: NOW,
  })
  assert.equal(byteCapped.upserts.length, 0)
  assert.equal(byteCapped.droppedByBytes, 3)
})

check('plan: repeated planning is byte-identical and bounded', () => {
  const records = [makeFact('Deterministic planning A'), makeFact('Deterministic planning B')]
  const first = planFactSeed({ facts: snapshot(records), bankState: { entries: {} }, now: NOW })
  const second = planFactSeed({ facts: snapshot(records), bankState: { entries: {} }, now: NOW })
  assert.equal(JSON.stringify(first), JSON.stringify(second))
  assert.ok(planFactSeed({ facts: snapshot(records), bankState: null, limit: 9999, now: NOW }).limit <= 100)
})

// ---------------------------------------------------------------------------
// reconcileFactSeeds: dry run and injected transports
// ---------------------------------------------------------------------------

await checkAsync('reconcile: dry run plans counts with zero transport and zero state write', async () => {
  const path = statePathFor('dry-run')
  const record = makeFact('Reconcile dry-run fact')
  let retainCalls = 0
  let removeCalls = 0
  const result = await reconcileFactSeeds({
    apiUrl,
    bankId: 'reconcile-dry-bank',
    facts: snapshot([record]),
    path,
    dryRun: true,
    now: NOW,
    retain: async () => { retainCalls += 1; return { ok: true, status: 200 } },
    remove: async () => { removeCalls += 1; return { ok: true, status: 200 } },
  })
  assert.equal(result.ok, true)
  assert.equal(result.dryRun, true)
  assert.equal(result.upserted, 1)
  assert.equal(result.removed, 0)
  assert.equal(result.statePath, path)
  assert.deepEqual(result.planned.upserts, [record.factId])
  assert.equal(retainCalls, 0)
  assert.equal(removeCalls, 0)
  assert.equal(existsSync(path), false, 'dry run must not create the state file')
  assert.equal(posts().length, 0)
  assert.match(seedReconcileSummary(result), /fact seed reconcile dry run: would upsert 1/)
})

await checkAsync('reconcile: injected transports persist state, skip unchanged and remove tombstones', async () => {
  const path = statePathFor('injected')
  const bankId = 'reconcile-injected-bank'
  const keptFact = makeFact('Reconcile injected kept fact')
  const degradedFact = makeFact('Reconcile injected degraded fact')
  const retainCalls = []
  const removeCalls = []
  const retain = async (options) => {
    retainCalls.push(options)
    return { ok: true, status: 200, operationId: 'op-injected' }
  }
  const remove = async (options) => {
    removeCalls.push(options)
    return { ok: true, status: 200 }
  }
  const first = await reconcileFactSeeds({
    apiUrl, bankId, facts: snapshot([keptFact, degradedFact]), path, now: NOW, retain, remove,
  })
  assert.equal(first.ok, true)
  assert.equal(first.upserted, 2)
  assert.equal(first.removed, 0)
  assert.equal(retainCalls.length, 2, 'one retain call per planned fact for per-fact result mapping')
  assert.deepEqual(retainCalls.map((call) => call.items.length), [1, 1])
  assert.equal(existsSync(path), true)
  const state = readSeedState({ path })
  assert.equal(state.error, null)
  const bank = getBankState(state, bankId)
  assert.equal(Object.keys(bank.entries).length, 2)
  assert.equal(bank.entries[keptFact.factId].contentHash.length, 64)

  const second = await reconcileFactSeeds({
    apiUrl, bankId, facts: snapshot([keptFact, degradedFact]), path, now: NOW, retain, remove,
  })
  assert.equal(second.ok, true)
  assert.equal(second.upserted, 0)
  assert.equal(second.unchanged, 2)
  assert.equal(retainCalls.length, 2, 'unchanged facts make no upsert calls')

  const third = await reconcileFactSeeds({
    apiUrl,
    bankId,
    facts: snapshot([keptFact, { ...degradedFact, status: 'invalidated' }]),
    path,
    now: NOW,
    retain,
    remove,
  })
  assert.equal(third.ok, true)
  assert.equal(third.removed, 1)
  assert.deepEqual(removeCalls.map((call) => call.documentId), [factDocumentId(degradedFact.factId)])
  const after = readSeedState({ path })
  assert.equal(getBankState(after, bankId).entries[degradedFact.factId], undefined)
  assert.ok(getBankState(after, bankId).entries[keptFact.factId])
})

await checkAsync('reconcile: failed upserts are not recorded and block deletions', async () => {
  const path = statePathFor('failed-upserts')
  const bankId = 'reconcile-failure-bank'
  const stable = makeFact('Reconcile failure stable fact')
  const changed = makeFact('Reconcile failure changed fact')
  const removed = makeFact('Reconcile failure removed fact')
  const brandNew = makeFact('Reconcile failure brand new fact')
  const staleEntries = {}
  for (const fact of [stable, changed, removed]) {
    staleEntries[fact.factId] = {
      factId: fact.factId,
      documentId: factDocumentId(fact.factId),
      revision: 1,
      statusAtSeed: 'verified',
      contentHash: 'd'.repeat(64),
      seededAt: NOW_ISO,
      updatedAt: NOW_ISO,
    }
  }
  const state = stateWithBank(bankId, staleEntries)
  writeSeedState(state, { path })
  const failIds = new Set([factDocumentId(changed.factId), factDocumentId(brandNew.factId)])
  const retain = async (options) => {
    if (failIds.has(options.items[0].document_id)) return { ok: false, status: 503, error: 'mock post failed' }
    return { ok: true, status: 200 }
  }
  let removeCalls = 0
  const remove = async () => { removeCalls += 1; return { ok: true, status: 200 } }
  const result = await reconcileFactSeeds({
    apiUrl,
    bankId,
    facts: snapshot([stable, { ...changed, claim: 'Reconcile failure changed fact edited' }, { ...removed, status: 'invalidated' }, brandNew]),
    path,
    now: NOW,
    retain,
    remove,
  })
  assert.equal(result.ok, false)
  assert.equal(result.failedUpserts.length, 2)
  assert.equal(result.failedUpserts.some((failure) => failure.factId === changed.factId), true)
  assert.equal(result.failedUpserts.some((failure) => failure.factId === brandNew.factId), true)
  assert.equal(result.failedUpserts[0].status, 503)
  assert.equal(result.removed, 0, 'deletions are deferred while the upsert phase is incomplete')
  assert.equal(removeCalls, 0)
  const after = readSeedState({ path })
  const entries = getBankState(after, bankId).entries
  assert.equal(entries[changed.factId].contentHash, 'd'.repeat(64), 'failed upsert keeps the previous tombstone')
  assert.ok(entries[removed.factId], 'deferred removal keeps its tombstone')
  assert.equal(entries[brandNew.factId], undefined, 'a failed first-time upsert is not recorded')
  assert.match(seedReconcileSummary(result), /fact seed reconcile failed/)
})

await checkAsync('reconcile: failed deletions keep their tombstone and retry next run', async () => {
  const path = statePathFor('failed-deletes')
  const bankId = 'reconcile-delete-failure-bank'
  const firstFact = makeFact('Reconcile delete failure fact one')
  const secondFact = makeFact('Reconcile delete failure fact two')
  const seedCalls = []
  const retain = async () => { seedCalls.push(1); return { ok: true, status: 200 } }
  await reconcileFactSeeds({
    apiUrl, bankId, facts: snapshot([firstFact, secondFact]), path, now: NOW, retain,
    remove: async () => ({ ok: true, status: 200 }),
  })
  const assertEntries = () => getBankState(readSeedState({ path }), bankId).entries
  const failingDelete = factDocumentId(firstFact.factId)
  const calls = []
  const remove = async (options) => {
    calls.push(options.documentId)
    if (options.documentId === failingDelete) return { ok: false, status: 500, error: 'delete refused' }
    return { ok: true, status: 200 }
  }
  const degradedFacts = snapshot([
    { ...firstFact, status: 'invalidated' },
    { ...secondFact, status: 'superseded' },
  ])
  const result = await reconcileFactSeeds({
    apiUrl, bankId, facts: degradedFacts, path, now: NOW, retain, remove,
  })
  assert.equal(result.ok, false)
  assert.equal(result.removed, 1)
  assert.equal(result.failedRemovals.length, 1)
  assert.equal(result.failedRemovals[0].factId, firstFact.factId)
  assert.equal(calls.length, 2)
  const entries = assertEntries()
  assert.ok(entries[firstFact.factId], 'failed deletion keeps its entry for retry')
  assert.equal(entries[secondFact.factId], undefined)

  const retry = await reconcileFactSeeds({
    apiUrl,
    bankId,
    facts: degradedFacts,
    path,
    now: NOW,
    retain,
    remove: async () => ({ ok: true, status: 200 }),
  })
  assert.equal(retry.ok, true)
  assert.equal(retry.removed, 1)
  assert.equal(assertEntries()[firstFact.factId], undefined)
})

await checkAsync('reconcile: missing bankId/apiUrl is reported before any transport call', async () => {
  const path = statePathFor('missing-config')
  const fact = makeFact('Reconcile missing config fact')
  let calls = 0
  const retain = async () => { calls += 1; return { ok: true, status: 200 } }
  const noBank = await reconcileFactSeeds({
    apiUrl, facts: snapshot([fact]), path, now: NOW, retain,
    remove: async () => ({ ok: true, status: 200 }),
  })
  assert.equal(noBank.ok, false)
  assert.match(noBank.error, /requires bankId/)
  const noUrl = await reconcileFactSeeds({
    bankId: 'bank-a', facts: snapshot([fact]), path, now: NOW, retain,
    remove: async () => ({ ok: true, status: 200 }),
  })
  assert.equal(noUrl.ok, false)
  assert.match(noUrl.error, /requires apiUrl/)
  assert.equal(calls, 0)
})

// ---------------------------------------------------------------------------
// reconcileFactSeeds against the local mock Hindsight server
// ---------------------------------------------------------------------------

await checkAsync('reconcile: real transport seeds, records state, and a second run is a no-op', async () => {
  resetServer()
  const path = statePathFor('real-first')
  const bankId = 'reconcile-real-bank'
  const first = makeFact('Reconcile real fact one')
  const second = makeFact('Reconcile real fact two')
  const result = await reconcileFactSeeds({
    apiUrl,
    apiToken: 'reconcile-token',
    bankId,
    facts: snapshot([first, second]),
    path,
    now: NOW,
  })
  assert.equal(result.ok, true)
  assert.equal(result.upserted, 2)
  assert.equal(result.removed, 0)
  assert.equal(posts().length, 2, 'one upsert request per planned fact')
  for (const request of posts()) {
    assert.equal(request.bank, bankId)
    assert.equal(request.body.async, true)
    assert.equal(request.body.items[0].tags.includes('source:fact'), true)
  }
  const state = readSeedState({ path })
  assert.equal(state.error, null)
  const entries = getBankState(state, bankId).entries
  assert.deepEqual(
    Object.keys(entries).sort(),
    [first.factId, second.factId].sort(),
  )

  resetServer()
  const again = await reconcileFactSeeds({
    apiUrl,
    apiToken: 'reconcile-token',
    bankId,
    facts: snapshot([first, second]),
    path,
    now: NOW,
  })
  assert.equal(again.ok, true)
  assert.equal(again.upserted, 0)
  assert.equal(again.unchanged, 2)
  assert.equal(requests.length, 0, 'a second reconcile of unchanged facts never touches HTTP')
})

await checkAsync('reconcile: invalidation deletes the tracked document and removes its tombstone', async () => {
  resetServer()
  const path = statePathFor('real-degraded')
  const bankId = 'reconcile-real-bank-2'
  const kept = makeFact('Reconcile real kept fact')
  const degraded = makeFact('Reconcile real degraded fact')
  await reconcileFactSeeds({
    apiUrl, apiToken: 'reconcile-token', bankId, facts: snapshot([kept, degraded]), path, now: NOW,
  })
  resetServer()
  const result = await reconcileFactSeeds({
    apiUrl,
    apiToken: 'reconcile-token',
    bankId,
    facts: snapshot([kept, { ...degraded, status: 'invalidated' }]),
    path,
    now: NOW,
  })
  assert.equal(result.ok, true)
  assert.equal(result.upserted, 0)
  assert.equal(result.removed, 1)
  assert.equal(deletes().length, 1)
  assert.equal(deletes()[0].documentId, factDocumentId(degraded.factId))
  const entries = getBankState(readSeedState({ path }), bankId).entries
  assert.equal(entries[degraded.factId], undefined)
  assert.ok(entries[kept.factId])
})

await checkAsync('reconcile: corrupt state disables deletions and is replaced only by a successful run', async () => {
  resetServer()
  const path = statePathFor('corrupt-safety')
  writeFileSync(path, '{not valid json', 'utf8')
  const bankId = 'reconcile-corrupt-bank'
  const fact = makeFact('Reconcile corrupt-state fact')
  const read = readSeedState({ path })
  assert.ok(read.error)
  const result = await reconcileFactSeeds({
    apiUrl,
    apiToken: 'reconcile-token',
    bankId,
    facts: snapshot([fact]),
    path,
    now: NOW,
  })
  assert.equal(result.ok, true)
  assert.equal(result.upserted, 1)
  assert.equal(result.removed, 0)
  assert.equal(deletes().length, 0, 'a corrupt state file must never authorise deletions')
  assert.ok(result.stateReadError)
  const rewritten = readSeedState({ path })
  assert.equal(rewritten.error, null)
  assert.equal(Object.keys(getBankState(rewritten, bankId).entries).length, 1)
})

await checkAsync('reconcile: an empty registry with no state is a no-op with no HTTP and no state file', async () => {
  resetServer()
  const path = statePathFor('empty-noop')
  const result = await reconcileFactSeeds({
    apiUrl,
    bankId: 'reconcile-empty-bank',
    facts: snapshot([]),
    path,
    now: NOW,
  })
  assert.equal(result.ok, true)
  assert.equal(result.upserted, 0)
  assert.equal(result.unchanged, 0)
  assert.equal(result.removed, 0)
  assert.equal(requests.length, 0)
  assert.equal(existsSync(path), false)
  assert.match(seedReconcileSummary(result), /upserted 0, unchanged 0, removed 0/)
})

// ---------------------------------------------------------------------------
// hindsight_fact action="seed" mode=reconcile
// ---------------------------------------------------------------------------

const journalPath = join(process.env.DSH_HOME, 'storages', 'dsh-hindsight-tuner', 'tuner.jsonl')
const workspace = join(scratch, 'workspace')
mkdirSync(workspace, { recursive: true })
writeFileSync(process.env.HINDSIGHT_CONFIG, JSON.stringify({
  serverMode: 'self-hosted',
  apiUrl,
  apiToken: 'reconcile-tool-token',
  bankId: 'reconcile-tool-bank',
  observationScopes: 'shared',
}, null, 2))

const store = createFileFactStore()
const registry = createFactRegistry({ store })
const passValidators = {
  validateAll: async () => ({
    results: [{ index: 0, status: 'pass', validatorId: 'test-validator', method: 'test-method' }],
    coverage: {
      total: 1, passed: 1, failed: 0, unknown: 0,
      evidenceRefs: [{ index: 0, type: 'source-code', status: 'pass', validatorId: 'test-validator', method: 'test-method' }],
    },
    allPassed: true,
    anyFailed: false,
    unknowns: [],
  }),
}
const toolFactA = registry.add({
  type: 'convention',
  claim: 'Tool reconcile publishes verified conventions only',
  scope: { projectId: 'reconcile-tool-project' },
  evidenceRefs: [{ type: 'source-code', uri: 'lib/facts/seed.js', contentHash: 'a'.repeat(64) }],
})
const toolFactB = registry.add({
  type: 'architecture-fact',
  claim: 'Reconciled fact documents carry dotsh fact anchors',
  scope: { projectId: 'reconcile-tool-project' },
  evidenceRefs: [{ type: 'source-code', uri: 'lib/facts/seed-state.js', contentHash: 'b'.repeat(64) }],
})
await registry.promote(toolFactA.factId, { validators: passValidators })
await registry.promote(toolFactB.factId, { validators: passValidators })

const { registerHindsightTools } = await import('../lib/memory-lane.js')
const tools = []
registerHindsightTools({ tools: { register(definition) { tools.push(definition) } } }, {
  allowMemoryRetain: true,
  factRegistry: true,
  observationScopes: 'shared',
})
const factTool = tools.find((tool) => tool.name === 'hindsight_fact')
const toolExec = { agent: { session: { header: { cwd: workspace } } } }
const defaultStatePath = seedStatePath()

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

await checkAsync('tool: mode enum is additive with upsert as the default', async () => {
  assert.ok(factTool)
  assert.deepEqual(factTool.parameters.properties.mode.enum, ['upsert', 'reconcile'])
  assert.equal(factTool.parameters.properties.mode.type, 'string')
  // Default (no mode) must remain the v0.27 upsert behavior.
  if (existsSync(defaultStatePath)) unlinkSync(defaultStatePath)
  resetServer()
  const output = await factTool.execute({ action: 'seed', dryRun: true }, toolExec)
  assert.match(output, /fact seed dry run: would upsert 2 document\(s\)/)
  assert.equal(posts().length, 0)
  assert.equal(existsSync(defaultStatePath), false)
  const badMode = await factTool.execute({ action: 'seed', mode: 'merge' }, toolExec)
  assert.match(badMode, /unknown mode "merge"/)
  assert.equal(posts().length, 0, 'an invalid mode never reaches the bank')
})

await checkAsync('tool: reconcile dry run journals counts and writes no state; real run writes state', async () => {
  if (existsSync(journalPath)) unlinkSync(journalPath)
  if (existsSync(defaultStatePath)) unlinkSync(defaultStatePath)
  resetServer()
  const dryOutput = await factTool.execute({ action: 'seed', mode: 'reconcile', dryRun: true }, toolExec)
  assert.match(dryOutput, /fact seed reconcile dry run: would upsert 2, keep 0 unchanged, remove 0/)
  assert.equal(requests.length, 0, 'dry reconcile must not contact the bank')
  assert.equal(existsSync(defaultStatePath), false, 'dry reconcile must not write state')
  const dryRows = readJournalRows().filter((row) => row.event === 'fact_seed_reconcile')
  assert.equal(dryRows.length, 1)
  assert.equal(dryRows[0].dryRun, true)
  assert.equal(dryRows[0].upserted, 2)
  assert.equal(dryRows[0].bank, 'reconcile-tool-bank')

  resetServer()
  const realOutput = await factTool.execute({ action: 'seed', mode: 'reconcile' }, toolExec)
  assert.match(realOutput, /fact seed reconcile: upserted 2, unchanged 0, removed 0 in bank reconcile-tool-bank/)
  assert.equal(posts().length, 2)
  assert.equal(existsSync(defaultStatePath), true)
  const state = readSeedState({ path: defaultStatePath })
  assert.equal(state.error, null)
  assert.equal(Object.keys(getBankState(state, 'reconcile-tool-bank').entries).length, 2)

  // Second run: no HTTP, no journal claim text.
  resetServer()
  const secondOutput = await factTool.execute({ action: 'seed', mode: 'reconcile' }, toolExec)
  assert.match(secondOutput, /upserted 0, unchanged 2, removed 0/)
  assert.equal(requests.length, 0)
  const rows = readJournalRows()
  const reconcileRows = rows.filter((row) => row.event === 'fact_seed_reconcile')
  assert.ok(reconcileRows.length >= 3)
  assert.equal(JSON.stringify(rows).includes('Tool reconcile publishes verified conventions only'), false)
  assert.equal(JSON.stringify(rows).includes('[[fact:'), false)

  // A degraded fact is tombstoned on the next reconcile.
  registry.invalidate(toolFactA.factId, { reason: 'test degradation' })
  resetServer()
  const degradedOutput = await factTool.execute({ action: 'seed', mode: 'reconcile' }, toolExec)
  assert.match(degradedOutput, /upserted 0, unchanged 1, removed 1/)
  assert.equal(deletes().length, 1)
  assert.equal(deletes()[0].documentId, factDocumentId(toolFactA.factId))
  const finalState = readSeedState({ path: defaultStatePath })
  assert.equal(getBankState(finalState, 'reconcile-tool-bank').entries[toolFactA.factId], undefined)
  const failedRows = readJournalRows().filter((row) => row.event === 'fact_seed_failed')
  assert.equal(failedRows.length, 0)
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

#!/usr/bin/env node
/**
 * Fact seed bridge regression test (v0.27.0).
 *
 * What this pins:
 *
 * - Anchors (`lib/facts/anchor.js`): canonical/collision fact ids are accepted,
 *   malformed ids are rejected loudly by `factAnchor()`, extraction is ordered,
 *   deduped and bounded on both the id count and the scanned input length, and
 *   stripping removes only the machine marker.
 * - Seeding (`lib/facts/seed.js`): only selected statuses are published
 *   (default `verified`), in deterministic fact-id order; per-document and batch
 *   byte caps hold; `document_id` is stable so a repeated seed is an upsert of
 *   the same backend document; dry runs perform zero HTTP; failures come back
 *   as `{ok:false}` values instead of thrown errors; rendered documents carry
 *   exactly one anchor, no full content hashes / file bodies / secret-looking
 *   payloads, and a claim cannot smuggle a second fact's anchor into the text.
 * - The real transport (`retainMemories`) posts one batch to
 *   `/v1/default/banks/{bank}/memories` with `async: true`, the seed tags and
 *   stable document ids against a local mock Hindsight server.
 * - The `hindsight_fact` native tool action `seed`: dry run plans ids without a
 *   request, the real run journals `fact_seed_dry_run`/`fact_seed_ok` without
 *   claim text, refusals happen under the existing retention gates, and invalid
 *   status arguments come back as text.
 *
 * Everything runs offline with scratch `DSH_HOME`/`HINDSIGHT_CONFIG`/
 * `HINDSIGHT_TUNER_FACT_DIR` directories, so the real user home is never
 * touched. Zero dependencies. Run: `node test/fact-seed.mjs`.
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const scratch = mkdtempSync(join(tmpdir(), 'dsh-hindsight-fact-seed-'))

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

// Isolate every tuner path BEFORE importing plugin modules that may resolve a
// storage directory at call time.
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
  EVIDENCE_TYPES,
  FACT_ANCHOR_PREFIX,
  FACT_ANCHOR_SUFFIX,
  FACT_SEED_SCHEMA,
  FACT_SEED_TAGS,
  FACT_STATUSES,
  FactValidationError,
  MAX_ANCHOR_IDS,
  MAX_ANCHOR_SCAN_CHARS,
  MAX_SEED_DOC_BYTES,
  MAX_SEED_FACTS,
  MAX_SEED_TOTAL_BYTES,
  createFactRecord,
  createFactRegistry,
  createFileFactStore,
  extractFactIds,
  factAnchor,
  factDocumentId,
  factIdFor,
  isFactId,
  normalizeFactInput,
  renderFactDocument,
  seedSummary,
  seedVerifiedFacts,
  selectSeedableFacts,
  stripFactAnchors,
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

function sha256(text) {
  return createHash('sha256').update(text).digest('hex')
}

const NOW = Date.parse('2026-11-30T00:00:00.000Z')

function makeFact(overrides = {}, options = {}) {
  const input = normalizeFactInput({
    type: 'convention',
    claim: 'Use zero-dependency ESM in every module',
    scope: { projectId: 'seed-project' },
    evidenceRefs: [{
      type: 'source-code',
      uri: 'lib/facts/seed.js',
      contentHash: sha256('registry seed source'),
    }],
    ...overrides,
  })
  return createFactRecord(input, {
    factId: options.factId ?? factIdFor(input),
    now: new Date(NOW).toISOString(),
  })
}

function verifiedFact(overrides = {}, options = {}) {
  const record = makeFact(overrides, options)
  return {
    ...record,
    status: 'verified',
    verificationMethod: 'evidence-policy@1;validators=file',
    verifiedAt: new Date(NOW - 86_400_000).toISOString(),
  }
}

function factCollection(records) {
  const map = {}
  for (const record of records) map[record.factId] = record
  return { schema: 'dsh-hindsight-tuner/fact-registry@1', revision: 7, updatedAt: new Date(NOW).toISOString(), facts: map }
}

function anchorId(index) {
  return `fact-${(index + 1).toString(16).padStart(16, '0')}`
}

// ---------------------------------------------------------------------------
// Mock Hindsight server (only the retain endpoint the seed bridge uses)
// ---------------------------------------------------------------------------

const serverRequests = []
let mockMode = 'ok'
const mockServer = createServer((req, res) => {
  const chunks = []
  req.on('data', (chunk) => chunks.push(chunk))
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8')
    let body = null
    if (raw) {
      try {
        body = JSON.parse(raw)
      } catch {
        body = null
      }
    }
    serverRequests.push({ method: req.method, url: req.url, headers: req.headers, body })
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname
    if (mockMode === 'fail') {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end('{"detail":"mock seed failure"}')
      return
    }
    if (req.method === 'POST' && pathname.endsWith('/memories')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ operation_id: 'op-fact-seed-1' }))
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end('{"detail":"not found"}')
  })
})
await new Promise((resolveListen) => mockServer.listen(0, '127.0.0.1', resolveListen))
const apiUrl = `http://127.0.0.1:${mockServer.address().port}`

function seedRequests() {
  return serverRequests.filter((request) => request.method === 'POST' && String(request.url).includes('/memories'))
}

// ---------------------------------------------------------------------------
// Anchor helpers
// ---------------------------------------------------------------------------

check('anchor: isFactId accepts canonical and collision ids, rejects junk', () => {
  assert.equal(isFactId('fact-0123456789abcdef'), true)
  assert.equal(isFactId('fact-0123456789abcdef-2'), true)
  assert.equal(isFactId('fact-0123456789abcdef-999'), true)
  assert.equal(isFactId('fact-ABCDEF0123456789'), true, 'format check is case-insensitive')
  assert.equal(isFactId(' fact-0123456789abcdef '), true)
  for (const bad of [
    'fact-xyz', 'fact-0123', 'fact-0123456789abcde', 'fact-0123456789abcdef-1000',
    'fact-0123456789abcdef-', 'fact-', '', null, undefined, 42, {},
  ]) {
    assert.equal(isFactId(bad), false, `expected ${JSON.stringify(bad)} to be rejected`)
  }
})

check('anchor: factAnchor emits the exact token and throws on malformed ids', () => {
  const id = 'fact-0123456789abcdef'
  assert.equal(factAnchor(id), '[[fact:fact-0123456789abcdef]]')
  assert.equal(factAnchor('fact-ABCDEF0123456789'), '[[fact:fact-abcdef0123456789]]', 'canonicalised to lowercase')
  assert.equal(factAnchor('fact-0123456789abcdef-3'), '[[fact:fact-0123456789abcdef-3]]')
  assert.ok(factAnchor(id).startsWith(FACT_ANCHOR_PREFIX))
  assert.ok(factAnchor(id).endsWith(FACT_ANCHOR_SUFFIX))
  assert.throws(() => factAnchor('fact-nope'), TypeError)
  assert.throws(() => factAnchor(null), TypeError)
})

check('anchor: extractFactIds is ordered, deduped, lowercase and bounded', () => {
  const text = [
    'first [[fact:fact-0123456789abcdef]]',
    'again [[fact:FACT-0123456789ABCDEF]]',
    'plus [[fact:fact-aaaaaaaaaaaaaaaa-2]]',
    'and unrelated text',
  ].join('\n')
  assert.deepEqual(extractFactIds(text), ['fact-0123456789abcdef', 'fact-aaaaaaaaaaaaaaaa-2'])
  assert.deepEqual(extractFactIds(''), [])
  assert.deepEqual(extractFactIds(null), [])
  assert.deepEqual(extractFactIds(42), [])
  const many = Array.from({ length: MAX_ANCHOR_IDS + 8 }, (_, index) => `[[fact:${anchorId(index)}]]`).join(' ')
  assert.equal(extractFactIds(many).length, MAX_ANCHOR_IDS)
  const pastScan = `${'x'.repeat(MAX_ANCHOR_SCAN_CHARS)}[[fact:fact-0123456789abcdef]]`
  assert.deepEqual(extractFactIds(pastScan), [], 'anchors beyond the scan ceiling are ignored')
})

check('anchor: stripFactAnchors removes only anchor tokens', () => {
  const stripped = stripFactAnchors('before [[fact:fact-0123456789abcdef]] middle [[fact:fact-aaaaaaaaaaaaaaaa]] after')
  assert.equal(stripped.includes('[[fact:'), false)
  assert.equal(stripped.includes('before'), true)
  assert.equal(stripped.includes('middle'), true)
  assert.equal(stripped.includes('after'), true)
  assert.equal(stripFactAnchors('no anchors here'), 'no anchors here')
  assert.equal(stripFactAnchors(null), '')
})

// ---------------------------------------------------------------------------
// Seed constants, document ids and rendering
// ---------------------------------------------------------------------------

check('seed: schema, bounds and default tags are the frozen v0.27 contract', () => {
  assert.equal(FACT_SEED_SCHEMA, 'dsh-hindsight-tuner/fact-seed@1')
  assert.equal(MAX_SEED_FACTS, 100)
  assert.equal(MAX_SEED_DOC_BYTES, 8000)
  assert.equal(MAX_SEED_TOTAL_BYTES, 200_000)
  assert.deepEqual([...FACT_SEED_TAGS], ['source:fact', 'source:fact-registry', 'harness:dsh'])
  assert.ok(Object.isFrozen(FACT_SEED_TAGS))
  assert.deepEqual([...EVIDENCE_TYPES].includes('source-code'), true)
})

check('seed: factDocumentId is stable, backend-safe and rejects malformed ids', () => {
  const id = 'fact-0123456789abcdef'
  assert.equal(factDocumentId(id), 'factdoc-fact-0123456789abcdef')
  assert.equal(factDocumentId(id), factDocumentId(id))
  assert.match(factDocumentId(id), /^[a-z0-9][a-z0-9-]*$/)
  assert.equal(factDocumentId('fact-ABCDEF0123456789'), 'factdoc-fact-abcdef0123456789')
  assert.notEqual(factDocumentId('fact-0123456789abcdef-2'), factDocumentId(id))
  assert.throws(() => factDocumentId('fact-nope'), TypeError)
  assert.throws(() => factDocumentId(null), TypeError)
})

check('seed: renderFactDocument carries one anchor, identity, claim, validity and evidence pointers', () => {
  const fact = verifiedFact({
    claim: 'The fact registry stores claims with evidence refs',
    scope: { projectId: 'seed-project', branch: 'main', taskId: 'task-18' },
    evidenceRefs: [{
      type: 'source-code',
      uri: 'lib/facts/seed.js',
      contentHash: 'b'.repeat(64),
      commitSha: 'abcdef1234567',
      result: 'pass',
      validatorId: 'file',
    }],
    validity: { introducedAtCommit: '1234567abcdef', expiresAt: NOW + 86_400_000 },
  })
  const document = renderFactDocument(fact, { now: NOW })
  const lines = document.split('\n')
  assert.equal(lines[0].startsWith('# Fact:'), true)
  assert.equal(lines.includes(factAnchor(fact.factId)), true, 'anchor is on its own line')
  assert.ok(document.includes(FACT_SEED_SCHEMA), 'schema marker present')
  assert.ok(document.includes('- type: convention'))
  assert.ok(document.includes('- status: verified'))
  assert.ok(document.includes('project=seed-project'))
  assert.ok(document.includes('branch=main'))
  assert.ok(document.includes('task=task-18'))
  assert.ok(document.includes(fact.claim), 'claim text included (bounded)')
  assert.ok(document.includes('introduced at: 1234567abcdef'))
  assert.ok(document.includes('expires: 2026-12-01T00:00:00.000Z'))
  assert.ok(document.includes('[source-code]'))
  assert.ok(document.includes('lib/facts/seed.js'))
  assert.ok(document.includes('commit abcdef1234567'))
  assert.ok(document.includes(`sha256 ${'b'.repeat(16)}…`), 'only the hash prefix is rendered')
  assert.ok(document.includes('result=pass'))
  assert.ok(document.includes('validator=file'))
  assert.ok(document.includes('method: evidence-policy@1;validators=file'))
  assert.ok(document.includes('verified at: 2026-11-29T00:00:00.000Z'))
  assert.equal(document.endsWith('\n'), true)
  assert.equal(document.includes('b'.repeat(64)), false, 'the full content hash is never rendered')

  const secretUri = verifiedFact({
    claim: 'Evidence URI contains a credential-like query',
    evidenceRefs: [{
      type: 'source-code',
      uri: 'lib/private.js?token=super-secret-value&mode=read',
      contentHash: 'e'.repeat(64),
    }],
  })
  const secretDocument = renderFactDocument(secretUri, { now: NOW })
  assert.equal(secretDocument.includes('super-secret-value'), false, 'URI credentials are redacted')
  assert.ok(secretDocument.includes('token=[redacted]'))
})

check('seed: rendered claims cannot smuggle a second anchor', () => {
  const fact = verifiedFact({
    claim: 'Use [[fact:fact-aaaaaaaaaaaaaaaa]] markers in prose',
    evidenceRefs: [{
      type: 'source-code',
      uri: 'lib/[[fact:fact-bbbbbbbbbbbbbbbb]].js',
      contentHash: 'c'.repeat(64),
    }],
  })
  const document = renderFactDocument(fact, { now: NOW })
  assert.deepEqual(extractFactIds(document), [fact.factId], 'only the rendered fact id is attributable')
  assert.ok(document.includes('[ [fact:'), 'anchor opener is defanged rather than removed (text stays readable)')
})

check('seed: renderFactDocument stays inside the byte ceiling and keeps the anchor', () => {
  const evidenceRefs = Array.from({ length: 8 }, (_, index) => ({
    type: 'source-code',
    uri: `lib/very/long/evidence/path-${index}/${'y'.repeat(150)}.js`,
    contentHash: 'd'.repeat(64),
    commitSha: 'abcdef1',
    result: 'pass',
    validatorId: `validator-${index}`,
  }))
  const fact = verifiedFact({
    claim: 'A long claim '.repeat(150),
    evidenceRefs,
    validity: { expiresAt: NOW + 86_400_000 },
  })
  const document = renderFactDocument(fact, { now: NOW })
  assert.ok(Buffer.byteLength(document) <= MAX_SEED_DOC_BYTES, `bounded document (${Buffer.byteLength(document)} bytes)`)
  assert.equal(extractFactIds(document).includes(fact.factId), true)
  assert.ok(document.includes(FACT_SEED_SCHEMA))

  const tight = renderFactDocument(fact, { now: NOW, maxBytes: 1400 })
  assert.ok(Buffer.byteLength(tight) <= 1400)
  assert.equal(extractFactIds(tight).includes(fact.factId), true, 'anchor survives aggressive clipping')
  assert.equal(extractFactIds(tight).length, 1)

  // Astral surrogate pairs clip without splitting surrogates and preserve defanged anchors
  const astralFact = verifiedFact({
    claim: `${'🚀'.repeat(200)} [[fact:${fact.factId}]]`,
    scope: { projectId: '🚀'.repeat(150) },
  })
  const astralDoc = renderFactDocument(astralFact, { now: NOW })
  assert.equal(extractFactIds(astralDoc).length, 1)
  assert.equal(astralDoc.includes('\uFFFD'), false)
})

check('seed: expiry is annotated as (expired) without embedding the current clock', () => {
  const expired = verifiedFact({ validity: { expiresAt: NOW - 1000 } })
  const future = verifiedFact({ claim: 'Still valid claim for the future', validity: { expiresAt: NOW + 86_400_000 } })
  assert.ok(renderFactDocument(expired, { now: NOW }).includes('(expired)'))
  assert.equal(renderFactDocument(future, { now: NOW }).includes('(expired)'), false)
  const first = renderFactDocument(future, { now: NOW })
  const second = renderFactDocument(future, { now: NOW + 120_000 })
  assert.equal(first, second, 'rendering is byte-stable while the fact and expiry state are unchanged')
})

// ---------------------------------------------------------------------------
// Selection
// ---------------------------------------------------------------------------

check('seed: selection publishes only verified facts by default, in fact-id order', () => {
  const verifiedA = verifiedFact({ claim: 'Verified convention alpha' })
  const verifiedB = verifiedFact({ claim: 'Verified convention beta' })
  const candidate = makeFact({ claim: 'Candidate convention gamma' })
  const unverified = { ...makeFact({ claim: 'Unverified convention delta' }), status: 'unverified' }
  const quarantined = { ...makeFact({ claim: 'Quarantined convention epsilon' }), status: 'quarantined' }
  const superseded = { ...makeFact({ claim: 'Superseded convention zeta' }), status: 'superseded' }
  const records = [verifiedB, candidate, verifiedA, unverified, quarantined, superseded]
  const selection = selectSeedableFacts(records, { now: NOW })
  const expectedIds = [verifiedA.factId, verifiedB.factId].sort()
  assert.deepEqual(selection.facts.map((record) => record.factId), expectedIds)
  assert.equal(selection.items.length, 2)
  assert.equal(selection.skippedByStatus.candidate, 1)
  assert.equal(selection.skippedByStatus.unverified, 1)
  assert.equal(selection.skippedByStatus.quarantined, 1)
  assert.equal(selection.skippedByStatus.superseded, 1)
  assert.ok(selection.bytes > 0)
  for (const item of selection.items) {
    assert.equal(item.document_id, factDocumentId(item.factId))
    assert.ok(item.content.includes(factAnchor(item.factId)))
    assert.equal(item.bytes, Buffer.byteLength(item.content))
  }
})

check('seed: selection accepts explicit statuses and multiple collection shapes', () => {
  const verified = verifiedFact({ claim: 'Status filter verified fact' })
  const unverified = { ...makeFact({ claim: 'Status filter unverified fact' }), status: 'unverified' }
  const records = [verified, unverified]
  const both = selectSeedableFacts(records, { statuses: ['verified', 'unverified'], now: NOW })
  assert.equal(both.facts.length, 2)
  assert.deepEqual(both.statuses, ['verified', 'unverified'])
  assert.equal(selectSeedableFacts(factCollection(records), { now: NOW }).facts.length, 1)
  const map = { [verified.factId]: verified }
  assert.equal(selectSeedableFacts(map, { now: NOW }).facts.length, 1)
  assert.equal(selectSeedableFacts(verified, { now: NOW }).facts.length, 1)
  assert.equal(selectSeedableFacts(null, { now: NOW }).facts.length, 0)
  assert.throws(() => selectSeedableFacts(records, { statuses: ['bogus'] }), FactValidationError)
  assert.throws(() => selectSeedableFacts(records, { statuses: [] }), FactValidationError)
})

check('seed: selection is capped by limit and by the total byte budget', () => {
  const records = [0, 1, 2].map((index) => verifiedFact({ claim: `Bounded seed convention number ${index}` }))
  const limited = selectSeedableFacts(records, { limit: 2, now: NOW })
  assert.equal(limited.facts.length, 2)
  assert.equal(limited.droppedByLimit, 1)

  const baseline = selectSeedableFacts(records, { now: NOW })
  assert.equal(baseline.facts.length, 3)
  const cap = baseline.items[0].bytes + 10
  const byteCapped = selectSeedableFacts(records, { maxBytes: cap, now: NOW })
  assert.equal(byteCapped.facts.length, 1, 'only the first document fits the tiny batch budget')
  assert.equal(byteCapped.droppedByBytes, 2)
  assert.ok(byteCapped.bytes <= cap)

  const overLimit = selectSeedableFacts(records, { limit: 9999, now: NOW })
  assert.equal(overLimit.limit, MAX_SEED_FACTS)
})

check('seed: invalid records are skipped and reported, never crash a selection', () => {
  const verified = verifiedFact({ claim: 'Valid fact among invalid records' })
  const selection = selectSeedableFacts([null, { not: 'a fact' }, verified], { now: NOW })
  assert.equal(selection.facts.length, 1)
  assert.equal(selection.invalidRecords, 1)
  assert.equal(selection.skipped.length, 1)
  assert.equal(selection.skipped[0].reason, 'not a registry fact record')
})

// ---------------------------------------------------------------------------
// seedVerifiedFacts with an injected retain
// ---------------------------------------------------------------------------

await checkAsync('seed: injected retain receives stable items, tags and batch options', async () => {
  const first = verifiedFact({ claim: 'Injected retain fact one' })
  const second = verifiedFact({ claim: 'Injected retain fact two' })
  const snapshot = factCollection([first, second])
  const calls = []
  const result = await seedVerifiedFacts({
    apiUrl: 'http://127.0.0.1:9',
    apiToken: 'seed-token',
    tokenProvider: () => 'fresh-token',
    bankId: 'fact-seed-bank',
    facts: snapshot,
    tags: ['custom:tag', 'source:fact'],
    observationScopes: 'shared',
    timeoutMs: 1234,
    now: NOW,
    retain: async (options) => {
      calls.push(options)
      return { ok: true, status: 202, operationId: 'op-injected-1', count: options.items.length }
    },
  })
  assert.equal(result.ok, true)
  assert.equal(result.status, 202)
  assert.equal(result.operationId, 'op-injected-1')
  assert.equal(result.count, 2)
  assert.equal(result.dryRun, false)
  assert.equal(result.bankId, 'fact-seed-bank')
  assert.equal(result.documentIds.length, 2)
  assert.ok(result.bytes > 0)
  assert.deepEqual(result.tags, ['source:fact', 'source:fact-registry', 'harness:dsh', 'custom:tag'])
  assert.match(seedSummary(result), /fact seed: upserted 2 fact document\(s\)/)
  assert.equal(calls.length, 1)
  const call = calls[0]
  assert.equal(call.apiUrl, 'http://127.0.0.1:9')
  assert.equal(call.apiToken, 'seed-token')
  assert.equal(typeof call.tokenProvider, 'function')
  assert.equal(call.tokenProvider(), 'fresh-token')
  assert.equal(call.bankId, 'fact-seed-bank')
  assert.equal(call.async, true)
  assert.equal(call.observationScopes, 'shared')
  assert.equal(call.timeoutMs, 1234)
  assert.deepEqual(call.tags, result.tags)
  assert.equal(call.items.length, 2)
  for (const item of call.items) {
    assert.deepEqual(Object.keys(item), ['content', 'document_id'])
    assert.match(item.document_id, /^factdoc-fact-[0-9a-f]{16}(?:-\d+)?$/)
    assert.ok(item.content.includes(factAnchor(item.document_id.slice('factdoc-'.length))))
  }

  const secondRun = await seedVerifiedFacts({
    apiUrl: 'http://127.0.0.1:9', bankId: 'fact-seed-bank', facts: snapshot, now: NOW,
    retain: async (options) => { calls.push(options); return { ok: true, status: 200 } },
  })
  assert.deepEqual(secondRun.documentIds, result.documentIds, 'repeated seeds target the same document ids')
  assert.deepEqual(calls[1].items, calls[0].items, 'repeated seeds send byte-identical documents')
})

await checkAsync('seed: dry run plans ids and performs zero retain/HTTP calls', async () => {
  const first = verifiedFact({ claim: 'Dry run planned fact one' })
  const second = verifiedFact({ claim: 'Dry run planned fact two' })
  let calls = 0
  const before = seedRequests().length
  const result = await seedVerifiedFacts({
    facts: factCollection([first, second]),
    dryRun: true,
    now: NOW,
    retain: async () => {
      calls += 1
      return { ok: true, status: 200 }
    },
  })
  assert.equal(result.ok, true)
  assert.equal(result.dryRun, true)
  assert.equal(result.status, 0)
  assert.equal(result.count, 2)
  assert.equal(result.documentIds.length, 2)
  assert.equal(calls, 0)
  assert.equal(seedRequests().length, before, 'dry run must not hit the mock server')
  assert.match(seedSummary(result), /fact seed dry run: would upsert 2 document\(s\)/)
  assert.match(seedSummary(result), /factdoc-fact-/)
})

await checkAsync('seed: empty verification set is a successful no-op', async () => {
  let calls = 0
  const result = await seedVerifiedFacts({
    bankId: 'fact-seed-bank',
    apiUrl: 'http://127.0.0.1:9',
    facts: factCollection([makeFact({ claim: 'Candidate only, never seeded' })]),
    retain: async () => { calls += 1; return { ok: true, status: 200 } },
  })
  assert.equal(result.ok, true)
  assert.equal(result.count, 0)
  assert.deepEqual(result.documentIds, [])
  assert.equal(result.bytes, 0)
  assert.equal(calls, 0)
  assert.equal(result.skipped.byStatus.candidate, 1)
  assert.match(seedSummary(result), /no seedable facts/)
})

await checkAsync('seed: retain failures and missing targets are values, never thrown errors', async () => {
  const target = verifiedFact({ claim: 'Failure path seed fact' })
  const failing = await seedVerifiedFacts({
    apiUrl: 'http://127.0.0.1:9',
    bankId: 'fact-seed-bank',
    facts: factCollection([target]),
    now: NOW,
    retain: async () => ({ ok: false, status: 500, error: 'mock backend exploded' }),
  })
  assert.equal(failing.ok, false)
  assert.equal(failing.status, 500)
  assert.match(failing.error, /mock backend exploded/)
  assert.match(seedSummary(failing), /fact seed failed \(500\)/)

  const throwing = await seedVerifiedFacts({
    apiUrl: 'http://127.0.0.1:9',
    bankId: 'fact-seed-bank',
    facts: factCollection([target]),
    now: NOW,
    retain: async () => { throw new Error('transport gone') },
  })
  assert.equal(throwing.ok, false)
  assert.match(throwing.error, /transport gone/)

  let calls = 0
  const retainSpy = async () => { calls += 1; return { ok: true, status: 200 } }
  const noBank = await seedVerifiedFacts({ apiUrl: 'http://127.0.0.1:9', facts: factCollection([target]), retain: retainSpy })
  assert.equal(noBank.ok, false)
  assert.equal(noBank.status, 400)
  assert.match(noBank.error, /requires bankId/)
  const noUrl = await seedVerifiedFacts({ bankId: 'fact-seed-bank', facts: factCollection([target]), retain: retainSpy })
  assert.equal(noUrl.ok, false)
  assert.match(noUrl.error, /requires apiUrl/)
  assert.equal(calls, 0, 'invalid real seeds never call the transport')
})

await checkAsync('seed: over-limit seed reports the cap without dropping verified facts silently', async () => {
  const records = [0, 1, 2].map((index) => verifiedFact({ claim: `Over-limit seed fact ${index}` }))
  const result = await seedVerifiedFacts({
    facts: factCollection(records),
    dryRun: true,
    limit: 1,
    now: NOW,
  })
  assert.equal(result.count, 1)
  assert.equal(result.documentIds.length, 1)
  assert.equal(result.skipped.droppedByLimit, 2)
  assert.match(seedSummary(result), /2 over limit/)
})

// ---------------------------------------------------------------------------
// Real retainMemories through the local mock Hindsight server
// ---------------------------------------------------------------------------

await checkAsync('seed: real retainMemories posts one async batch with stable ids and tags', async () => {
  const first = verifiedFact({ claim: 'Real transport fact one' })
  const second = verifiedFact({ claim: 'Real transport fact two' })
  const snapshot = factCollection([first, second])
  serverRequests.length = 0
  mockMode = 'ok'
  const result = await seedVerifiedFacts({
    apiUrl,
    apiToken: 'seed-token',
    bankId: 'fact-seed-bank',
    facts: snapshot,
    tags: ['custom:transport-tag'],
    now: NOW,
  })
  assert.equal(result.ok, true)
  assert.equal(result.status, 200)
  assert.equal(result.operationId, 'op-fact-seed-1')
  assert.equal(result.count, 2)
  const requests = seedRequests()
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, '/v1/default/banks/fact-seed-bank/memories')
  assert.equal(requests[0].headers.authorization, 'Bearer seed-token')
  assert.equal(requests[0].body.async, true)
  assert.equal('tags' in requests[0].body, false, 'tags live on items, not at the request top level')
  assert.equal(requests[0].body.items.length, 2)
  assert.deepEqual(
    requests[0].body.items.map((item) => item.document_id),
    result.documentIds,
  )
  for (const item of requests[0].body.items) {
    assert.ok(item.content.includes('[[fact:fact-'))
    assert.ok(item.tags.includes('source:fact'))
    assert.ok(item.tags.includes('source:fact-registry'))
    assert.ok(item.tags.includes('harness:dsh'))
    assert.ok(item.tags.includes('custom:transport-tag'))
    assert.equal(item.async, undefined)
  }

  // Second seed: same ids and same bytes => backend sees an upsert request.
  const firstItems = requests[0].body.items
  serverRequests.length = 0
  const secondRun = await seedVerifiedFacts({
    apiUrl,
    apiToken: 'seed-token',
    bankId: 'fact-seed-bank',
    facts: snapshot,
    tags: ['custom:transport-tag'],
    now: NOW,
  })
  assert.equal(secondRun.ok, true)
  assert.deepEqual(secondRun.documentIds, result.documentIds)
  const secondItems = seedRequests()[0].body.items
  assert.deepEqual(secondItems.map((item) => item.document_id), firstItems.map((item) => item.document_id))
  assert.deepEqual(secondItems.map((item) => item.content), firstItems.map((item) => item.content))
})

await checkAsync('seed: a 500 from the retain endpoint surfaces ok:false without throwing', async () => {
  const fact = verifiedFact({ claim: 'Server failure seed fact' })
  mockMode = 'fail'
  serverRequests.length = 0
  let result
  try {
    result = await seedVerifiedFacts({
      apiUrl,
      apiToken: 'seed-token',
      bankId: 'fact-seed-bank',
      facts: factCollection([fact]),
      now: NOW,
    })
  } finally {
    mockMode = 'ok'
  }
  assert.equal(result.ok, false)
  assert.equal(result.status, 500)
  assert.equal(typeof result.error, 'string')
  assert.ok(result.error.length > 0)
  assert.equal(result.count, 1, 'the planned items are still reported for diagnosis')
  assert.equal(seedRequests().length, 1)
})

// ---------------------------------------------------------------------------
// hindsight_fact action: seed
// ---------------------------------------------------------------------------

const journalPath = join(process.env.DSH_HOME, 'storages', 'dsh-hindsight-tuner', 'tuner.jsonl')
const workspace = join(scratch, 'workspace')
mkdirSync(workspace, { recursive: true })
writeFileSync(process.env.HINDSIGHT_CONFIG, JSON.stringify({
  serverMode: 'self-hosted',
  apiUrl,
  apiToken: 'tool-seed-token',
  bankId: 'tool-seed-bank',
  observationScopes: 'shared',
}, null, 2))

const store = createFileFactStore()
const registry = createFactRegistry({ store })
const passingValidators = {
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
  claim: 'Tool seed publishes verified conventions only',
  scope: { projectId: 'tool-seed-project' },
  evidenceRefs: [{ type: 'source-code', uri: 'package.json', contentHash: sha256('tool fact a') }],
})
const toolFactB = registry.add({
  type: 'architecture-fact',
  claim: 'The seed bridge writes fact documents with provenance anchors',
  scope: { projectId: 'tool-seed-project' },
  evidenceRefs: [{ type: 'source-code', uri: 'lib/facts/seed.js', contentHash: sha256('tool fact b') }],
})
const candidateOnly = registry.add({
  type: 'convention',
  claim: 'Unverified tool seed candidate must never be published',
  scope: { projectId: 'tool-seed-project' },
  evidenceRefs: [],
})
await registry.promote(toolFactA.factId, { validators: passingValidators })
await registry.promote(toolFactB.factId, { validators: passingValidators })
assert.equal(registry.get(candidateOnly.factId).status, 'candidate')

const { registerHindsightTools } = await import('../lib/memory-lane.js')
const registeredTools = []
registerHindsightTools({ tools: { register(definition) { registeredTools.push(definition) } } }, {
  allowMemoryRetain: true,
  factRegistry: true,
  observationScopes: 'shared',
})
const factTool = registeredTools.find((tool) => tool.name === 'hindsight_fact')
const toolExec = { agent: { session: { header: { cwd: workspace } } } }

await checkAsync('tool: hindsight_fact exposes the additive seed action and options', async () => {
  assert.ok(factTool, 'hindsight_fact tool registered')
  assert.deepEqual(
    factTool.parameters.properties.action.enum,
    ['list', 'get', 'stats', 'prune', 'add', 'verify', 'stale', 'invalidate', 'supersede', 'seed'],
  )
  assert.equal(factTool.parameters.properties.dryRun.type, 'boolean')
  assert.deepEqual(factTool.parameters.properties.statuses.items.enum, [...FACT_STATUSES])
  assert.ok(factTool.description.includes('seed verified facts'))
  assert.equal(factTool.parameters.required.includes('action'), true)
})

await checkAsync('tool: seed dry run plans ids without HTTP and journals dry-run', async () => {
  if (existsSync(journalPath)) unlinkSync(journalPath)
  serverRequests.length = 0
  mockMode = 'ok'
  const output = await factTool.execute({ action: 'seed', dryRun: true }, toolExec)
  assert.match(output, /fact seed dry run: would upsert 2 document\(s\)/)
  assert.match(output, /factdoc-fact-/)
  assert.equal(seedRequests().length, 0, 'dry run must not contact the bank')
  flushJournal()
  const rows = existsSync(journalPath)
    ? readFileSync(journalPath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
    : []
  const dryRows = rows.filter((row) => row.event === 'fact_seed_dry_run')
  assert.equal(dryRows.length, 1)
  assert.equal(dryRows[0].count, 2)
  assert.equal(dryRows[0].bank, 'tool-seed-bank')
  const journalText = rows.map((row) => JSON.stringify(row)).join('\n')
  assert.equal(journalText.includes('Tool seed publishes verified conventions only'), false, 'no claim text in the journal')
  assert.equal(journalText.includes('[[fact:'), false, 'no anchors/evidence text in the journal')
})

await checkAsync('tool: real seed publishes only verified facts through the resolved bank', async () => {
  serverRequests.length = 0
  mockMode = 'ok'
  const output = await factTool.execute({ action: 'seed' }, toolExec)
  assert.match(output, /fact seed: upserted 2 fact document\(s\)/)
  const requests = seedRequests()
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, '/v1/default/banks/tool-seed-bank/memories')
  assert.equal(requests[0].headers.authorization, 'Bearer tool-seed-token')
  assert.equal(requests[0].body.items.length, 2)
  const documentIds = requests[0].body.items.map((item) => item.document_id).sort()
  assert.deepEqual(documentIds, [factDocumentId(toolFactA.factId), factDocumentId(toolFactB.factId)].sort())
  assert.equal(documentIds.includes(factDocumentId(candidateOnly.factId)), false, 'candidate fact was not seeded')
  assert.equal(requests[0].body.items.every((item) => item.tags.includes('source:fact')), true)
  flushJournal()
  const rows = existsSync(journalPath)
    ? readFileSync(journalPath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
    : []
  const okRow = rows.find((row) => row.event === 'fact_seed_ok')
  assert.ok(okRow, 'fact_seed_ok journal row present')
  assert.equal(okRow.count, 2)
  assert.equal(okRow.bank, 'tool-seed-bank')
  assert.equal(okRow.operationId, 'op-fact-seed-1')
})

await checkAsync('tool: seed refuses invalid statuses and respects retention gates', async () => {
  const badStatus = await factTool.execute({ action: 'seed', statuses: ['bogus'] }, toolExec)
  assert.match(badStatus, /unknown status "bogus"/)
  assert.equal(seedRequests().length, 1, 'invalid status never reached the bank')

  const refusedTools = []
  registerHindsightTools({ tools: { register(definition) { refusedTools.push(definition) } } }, {
    allowMemoryRetain: false,
    factRegistry: true,
  })
  assert.equal(
    refusedTools.some((tool) => tool.name === 'hindsight_fact'),
    false,
    'retention-disabled registration does not expose the fact tool at all',
  )

  const previous = process.env.HINDSIGHT_RETAIN_SESSIONS
  process.env.HINDSIGHT_RETAIN_SESSIONS = 'false'
  try {
    const gateTools = []
    registerHindsightTools({ tools: { register(definition) { gateTools.push(definition) } } }, {
      allowMemoryRetain: true,
      factRegistry: true,
    })
    const gated = await gateTools.find((tool) => tool.name === 'hindsight_fact').execute({ action: 'seed' }, toolExec)
    assert.match(gated, /Refused: memory retention is disabled/)
  } finally {
    if (previous === undefined) delete process.env.HINDSIGHT_RETAIN_SESSIONS
    else process.env.HINDSIGHT_RETAIN_SESSIONS = previous
  }
})

await checkAsync('tool: existing fact actions keep working alongside seed', async () => {
  const listOut = await factTool.execute({ action: 'list' }, toolExec)
  assert.match(listOut, /Facts \(3\)/)
  assert.match(listOut, new RegExp(toolFactA.factId))
  const getOut = await factTool.execute({ action: 'get', factId: toolFactA.factId }, toolExec)
  assert.equal(JSON.parse(getOut).status, 'verified')
  const unknownOut = await factTool.execute({ action: 'nope' }, toolExec)
  assert.match(unknownOut, /use list\|get\|stats\|prune\|add\|verify\|stale\|invalidate\|supersede\|seed/)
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
